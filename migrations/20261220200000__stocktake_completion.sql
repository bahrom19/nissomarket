-- Phase 35.3: atomic stocktake completion.
-- All corrections are applied through the existing adjustment operation.

ALTER TABLE public.stocktakes
  ADD COLUMN completion_result jsonb;

ALTER TABLE public.stocktake_items
  ADD COLUMN applied_delta numeric(14,3),
  ADD COLUMN adjustment_movement_id uuid REFERENCES public.inventory_movements(id) ON DELETE SET NULL,
  ADD COLUMN applied_at timestamptz;

CREATE OR REPLACE FUNCTION public.app_complete_stocktake(
  p_store_id uuid,
  p_stocktake_id uuid,
  p_actor_user_id uuid
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_stocktake public.stocktakes%ROWTYPE;
  v_item record;
  v_inventory record;
  v_result jsonb;
  v_summary jsonb;
  v_uncounted_count integer := 0;
  v_uncounted jsonb := '[]'::jsonb;
  v_conflicts jsonb := '[]'::jsonb;
  v_below_reserved jsonb := '[]'::jsonb;
  v_items_count integer := 0;
  v_applied_count integer := 0;
  v_unchanged_count integer := 0;
  v_total_delta numeric := 0;
  v_total_abs_delta numeric := 0;
  v_item_delta numeric;
  v_now timestamptz := now();
  v_reason text;
  v_key text;
BEGIN
  PERFORM public.app_inventory_assert_caller();

  IF p_store_id IS NULL OR p_stocktake_id IS NULL OR p_actor_user_id IS NULL THEN
    RAISE EXCEPTION 'INVALID_REQUEST' USING ERRCODE = 'P0001';
  END IF;

  IF NOT public.app_has_permission(p_actor_user_id, p_store_id, 'inventory.adjust') THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = 'P0001';
  END IF;

  SELECT * INTO v_stocktake
    FROM public.stocktakes
   WHERE id = p_stocktake_id AND store_id = p_store_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'STOCKTAKE_NOT_FOUND' USING ERRCODE = 'P0001';
  END IF;

  IF v_stocktake.status = 'completed' THEN
    IF v_stocktake.completion_result IS NOT NULL THEN
      RETURN v_stocktake.completion_result || jsonb_build_object('replayed', true);
    END IF;
    RETURN jsonb_build_object(
      'stocktakeId', p_stocktake_id,
      'status', 'completed',
      'replayed', true,
      'completedBy', v_stocktake.completed_by,
      'completedAt', v_stocktake.completed_at
    );
  END IF;

  IF v_stocktake.status = 'cancelled' THEN
    RAISE EXCEPTION 'STOCKTAKE_ALREADY_CANCELLED' USING ERRCODE = 'P0001';
  END IF;

  IF v_stocktake.status <> 'open' THEN
    RAISE EXCEPTION 'STOCKTAKE_CLOSED' USING ERRCODE = 'P0001';
  END IF;

  SELECT count(*)::int INTO v_items_count
    FROM public.stocktake_items
   WHERE stocktake_id = p_stocktake_id AND store_id = p_store_id;

  IF v_items_count = 0 THEN
    RAISE EXCEPTION 'STOCKTAKE_INCOMPLETE' USING ERRCODE = 'P0001';
  END IF;

  SELECT count(*)::int INTO v_uncounted_count
    FROM public.stocktake_items
   WHERE stocktake_id = p_stocktake_id
     AND store_id = p_store_id
     AND actual_on_hand IS NULL;

  IF v_uncounted_count > 0 THEN
    SELECT coalesce(jsonb_agg(jsonb_build_object(
             'itemId', i.id,
             'variantId', i.variant_id,
             'productId', coalesce(p.legacy_id, p.id::text)
           ) ORDER BY i.variant_id, i.id), '[]'::jsonb)
      INTO v_uncounted
      FROM public.stocktake_items i
      JOIN public.product_variants v
        ON v.id = i.variant_id AND v.store_id = i.store_id
      JOIN public.products p
        ON p.id = v.product_id AND p.store_id = i.store_id
     WHERE i.stocktake_id = p_stocktake_id
       AND i.store_id = p_store_id
       AND i.actual_on_hand IS NULL;

    RAISE EXCEPTION 'STOCKTAKE_INCOMPLETE'
      USING ERRCODE = 'P0001',
            DETAIL = jsonb_build_object('uncounted', v_uncounted)::text;
  END IF;

  -- Deterministic lock order prevents lost updates and lock-order inversions.
  PERFORM 1
    FROM public.store_inventory i
   WHERE i.store_id = p_store_id
     AND i.variant_id IN (
       SELECT si.variant_id
         FROM public.stocktake_items si
        WHERE si.stocktake_id = p_stocktake_id
          AND si.store_id = p_store_id
     )
   ORDER BY i.variant_id
   FOR UPDATE;

  FOR v_item IN
    SELECT i.id, i.variant_id, i.actual_on_hand, i.baseline_on_hand, i.baseline_version,
           i.baseline_reserved, i.baseline_safety_stock,
           coalesce(p.legacy_id, p.id::text) AS product_id
      FROM public.stocktake_items i
      JOIN public.product_variants v
        ON v.id = i.variant_id AND v.store_id = i.store_id
      JOIN public.products p
        ON p.id = v.product_id AND p.store_id = i.store_id
     WHERE i.stocktake_id = p_stocktake_id
       AND i.store_id = p_store_id
     ORDER BY i.variant_id, i.id
  LOOP
    SELECT * INTO v_inventory
      FROM public.store_inventory
     WHERE store_id = p_store_id AND variant_id = v_item.variant_id;

    IF NOT FOUND OR v_inventory.version <> v_item.baseline_version THEN
      v_conflicts := v_conflicts || jsonb_build_array(jsonb_build_object(
        'itemId', v_item.id,
        'variantId', v_item.variant_id,
        'productId', v_item.product_id,
        'baselineVersion', v_item.baseline_version,
        'currentVersion', v_inventory.version,
        'baselineOnHand', v_item.baseline_on_hand,
        'currentOnHand', v_inventory.on_hand,
        'baselineReserved', v_item.baseline_reserved,
        'currentReserved', v_inventory.reserved,
        'actualOnHand', v_item.actual_on_hand
      ));
    ELSIF v_item.actual_on_hand < v_inventory.reserved THEN
      v_below_reserved := v_below_reserved || jsonb_build_array(jsonb_build_object(
        'itemId', v_item.id,
        'variantId', v_item.variant_id,
        'productId', v_item.product_id,
        'actualOnHand', v_item.actual_on_hand,
        'currentReserved', v_inventory.reserved,
        'currentOnHand', v_inventory.on_hand,
        'baselineOnHand', v_item.baseline_on_hand
      ));
    END IF;
  END LOOP;

  IF jsonb_array_length(v_conflicts) > 0 THEN
    RAISE EXCEPTION 'STOCKTAKE_VERSION_CONFLICT'
      USING ERRCODE = 'P0001',
            DETAIL = jsonb_build_object('conflicts', v_conflicts)::text;
  END IF;

  IF jsonb_array_length(v_below_reserved) > 0 THEN
    RAISE EXCEPTION 'STOCKTAKE_BELOW_RESERVED'
      USING ERRCODE = 'P0001',
            DETAIL = jsonb_build_object('positions', v_below_reserved)::text;
  END IF;

  -- Validation is complete; only now apply all corrections in this transaction.
  FOR v_item IN
    SELECT i.id, i.variant_id, i.actual_on_hand, i.baseline_version
      FROM public.stocktake_items i
     WHERE i.stocktake_id = p_stocktake_id
       AND i.store_id = p_store_id
     ORDER BY i.variant_id, i.id
  LOOP
    SELECT * INTO v_inventory
      FROM public.store_inventory
     WHERE store_id = p_store_id AND variant_id = v_item.variant_id;

    IF v_item.actual_on_hand = v_inventory.on_hand THEN
      v_item_delta := 0;
      UPDATE public.stocktake_items
         SET applied_delta = 0,
             adjustment_movement_id = NULL,
             applied_at = v_now,
             updated_at = v_now
       WHERE id = v_item.id
         AND stocktake_id = p_stocktake_id
         AND store_id = p_store_id;
      v_unchanged_count := v_unchanged_count + 1;
    ELSE
      v_reason := 'Инвентаризация ' || p_stocktake_id::text;
      v_key := 'stocktake:' || p_stocktake_id::text || ':' || v_item.id::text;
      v_result := public.app_apply_inventory_operation(
        p_store_id,
        v_item.variant_id,
        'adjustment',
        v_item.actual_on_hand,
        v_reason,
        p_actor_user_id,
        v_key,
        v_item.baseline_version
      );
      v_item_delta := coalesce((v_result->'movement'->>'onHandDelta')::numeric, 0);
      UPDATE public.stocktake_items
         SET applied_delta = v_item_delta,
             adjustment_movement_id = (v_result->'movement'->>'id')::uuid,
             applied_at = v_now,
             updated_at = v_now
       WHERE id = v_item.id
         AND stocktake_id = p_stocktake_id
         AND store_id = p_store_id;
      v_applied_count := v_applied_count + 1;
    END IF;

    v_total_delta := v_total_delta + v_item_delta;
    v_total_abs_delta := v_total_abs_delta + abs(v_item_delta);
  END LOOP;

  v_summary := jsonb_build_object(
    'stocktakeId', p_stocktake_id,
    'status', 'completed',
    'replayed', false,
    'completedBy', p_actor_user_id,
    'completedAt', v_now,
    'itemsCount', v_items_count,
    'appliedCount', v_applied_count,
    'unchangedCount', v_unchanged_count,
    'totalDelta', v_total_delta,
    'totalAbsoluteDelta', v_total_abs_delta
  );

  UPDATE public.stocktakes
     SET status = 'completed',
         completed_by = p_actor_user_id,
         completed_at = v_now,
         completion_result = v_summary
   WHERE id = p_stocktake_id AND store_id = p_store_id;

  RETURN v_summary;
END;
$$;

ALTER FUNCTION public.app_complete_stocktake(uuid,uuid,uuid) OWNER TO nissomarket_owner;
REVOKE ALL ON FUNCTION public.app_complete_stocktake(uuid,uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.app_complete_stocktake(uuid,uuid,uuid) TO nissomarket_catalog;
