-- Phase 35.9: optimistic concurrency for stocktake item actual values.
-- Only item actual edits are protected. Inventory movement logic and completion are unchanged.

ALTER TABLE public.stocktake_items
  ADD COLUMN version integer NOT NULL DEFAULT 0
  CHECK (version >= 0);

DROP FUNCTION public.app_set_stocktake_item_actual(uuid, uuid, uuid, numeric, uuid);

CREATE OR REPLACE FUNCTION public.app_set_stocktake_item_actual(
  p_store_id uuid,
  p_stocktake_id uuid,
  p_item_id uuid,
  p_actual_on_hand numeric,
  p_actor_user_id uuid,
  p_expected_version integer
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_actual numeric := p_actual_on_hand;
  v_stocktake public.stocktakes%ROWTYPE;
  v_item public.stocktake_items%ROWTYPE;
BEGIN
  PERFORM public.app_inventory_assert_caller();

  IF p_store_id IS NULL OR p_stocktake_id IS NULL OR p_item_id IS NULL OR p_actor_user_id IS NULL OR p_expected_version IS NULL THEN
    RAISE EXCEPTION 'INVALID_REQUEST' USING ERRCODE = 'P0001';
  END IF;
  IF p_expected_version < 0 THEN
    RAISE EXCEPTION 'INVALID_REQUEST' USING ERRCODE = 'P0001';
  END IF;
  IF v_actual IS NULL OR v_actual < 0 THEN
    RAISE EXCEPTION 'INVALID_ACTUAL_ON_HAND' USING ERRCODE = 'P0001';
  END IF;
  IF v_actual <> round(v_actual, 3) THEN
    RAISE EXCEPTION 'INVALID_ACTUAL_ON_HAND' USING ERRCODE = 'P0001';
  END IF;
  IF v_actual > 99999999999.999 THEN
    RAISE EXCEPTION 'INVALID_ACTUAL_ON_HAND' USING ERRCODE = 'P0001';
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
  IF v_stocktake.status <> 'open' THEN
    RAISE EXCEPTION 'STOCKTAKE_CLOSED' USING ERRCODE = 'P0001';
  END IF;

  SELECT * INTO v_item
    FROM public.stocktake_items
   WHERE id = p_item_id
     AND stocktake_id = p_stocktake_id
     AND store_id = p_store_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'STOCKTAKE_ITEM_NOT_FOUND' USING ERRCODE = 'P0001';
  END IF;

  IF v_item.version <> p_expected_version THEN
    RAISE EXCEPTION 'STOCKTAKE_ITEM_VERSION_CONFLICT'
      USING ERRCODE = 'P0001',
            DETAIL = jsonb_build_object(
              'itemId', v_item.id,
              'variantId', v_item.variant_id,
              'expectedVersion', p_expected_version,
              'currentVersion', v_item.version,
              'currentActualOnHand', v_item.actual_on_hand
            )::text;
  END IF;

  UPDATE public.stocktake_items
     SET actual_on_hand = v_actual,
         counted_by = p_actor_user_id,
         counted_at = now(),
         updated_at = now(),
         version = version + 1
   WHERE id = p_item_id
     AND stocktake_id = p_stocktake_id
     AND store_id = p_store_id
     AND version = p_expected_version
   RETURNING * INTO v_item;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'STOCKTAKE_ITEM_VERSION_CONFLICT'
      USING ERRCODE = 'P0001',
            DETAIL = jsonb_build_object(
              'itemId', p_item_id,
              'variantId', v_item.variant_id,
              'expectedVersion', p_expected_version,
              'currentVersion', v_item.version,
              'currentActualOnHand', v_item.actual_on_hand
            )::text;
  END IF;

  RETURN jsonb_build_object(
    'stocktakeId', v_item.stocktake_id,
    'itemId', v_item.id,
    'variantId', v_item.variant_id,
    'actualOnHand', v_item.actual_on_hand,
    'countedBy', v_item.counted_by,
    'countedAt', v_item.counted_at,
    'version', v_item.version
  );
END;
$$;

ALTER FUNCTION public.app_set_stocktake_item_actual(uuid, uuid, uuid, numeric, uuid, integer) OWNER TO nissomarket_owner;

REVOKE ALL ON FUNCTION public.app_set_stocktake_item_actual(uuid, uuid, uuid, numeric, uuid, integer) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.app_set_stocktake_item_actual(uuid, uuid, uuid, numeric, uuid, integer) TO nissomarket_catalog;
