-- Phase 41.7: initial stock CSV import.
-- Initial stock is an absolute opening balance. It only creates a store_inventory
-- row for a variant that has no inventory row yet. It never overwrites existing
-- stock. A zero opening balance is recorded as a receipt movement with a batch
-- reference; this is the only allowed zero-delta movement.

ALTER TABLE public.inventory_movements DROP CONSTRAINT inventory_movements_delta_nonzero;
ALTER TABLE public.inventory_movements
  ADD CONSTRAINT inventory_movements_delta_nonzero
  CHECK (on_hand_delta <> 0 OR reserved_delta <> 0 OR reference_type = 'inventory_import');

CREATE OR REPLACE FUNCTION public.app_import_initial_inventory(
  p_store_id uuid,
  p_batch_id uuid,
  p_actor_user_id uuid,
  p_request_hash char(64),
  p_items jsonb
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_key text;
  v_idem_id uuid;
  v_idem public.idempotency_keys%ROWTYPE;
  v_item_count integer;
  v_distinct_count integer;
  v_item record;
  v_variant record;
  v_default_count integer;
  v_inserted_variant uuid;
  v_movement public.inventory_movements%ROWTYPE;
  v_result jsonb;
  v_rows jsonb := '[]'::jsonb;
BEGIN
  PERFORM public.app_inventory_assert_caller();

  IF p_store_id IS NULL OR p_batch_id IS NULL OR p_actor_user_id IS NULL
     OR p_request_hash IS NULL THEN
    RAISE EXCEPTION 'INVALID_REQUEST' USING ERRCODE = 'P0001';
  END IF;
  IF p_request_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'INVALID_REQUEST' USING ERRCODE = 'P0001';
  END IF;
  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array'
     OR jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'IMPORT_EMPTY' USING ERRCODE = 'P0001';
  END IF;
  IF jsonb_array_length(p_items) > 5000 THEN
    RAISE EXCEPTION 'IMPORT_TOO_LARGE' USING ERRCODE = 'P0001';
  END IF;
  IF NOT public.app_has_permission(p_actor_user_id, p_store_id, 'inventory.adjust') THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = 'P0001';
  END IF;

  v_key := 'initial-stock:' || p_batch_id::text;

  INSERT INTO public.idempotency_keys(store_id, scope, key, request_hash, state, expires_at)
  VALUES (p_store_id, 'inventory', v_key, p_request_hash, 'in_progress', now() + interval '7 days')
  ON CONFLICT (store_id, scope, key) DO NOTHING
  RETURNING id INTO v_idem_id;

  IF v_idem_id IS NULL THEN
    SELECT * INTO v_idem
      FROM public.idempotency_keys
     WHERE store_id = p_store_id AND scope = 'inventory' AND key = v_key
     FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'IDEMPOTENCY_RETRY' USING ERRCODE = 'P0001';
    END IF;
    IF v_idem.request_hash <> p_request_hash THEN
      RAISE EXCEPTION 'IDEMPOTENCY_KEY_CONFLICT' USING ERRCODE = 'P0001';
    END IF;
    IF v_idem.state = 'completed' AND v_idem.response_body IS NOT NULL THEN
      RETURN v_idem.response_body || jsonb_build_object('replayed', true);
    END IF;
    RAISE EXCEPTION 'IDEMPOTENCY_IN_PROGRESS' USING ERRCODE = 'P0001';
  END IF;

  SELECT count(*)::int INTO v_item_count FROM jsonb_array_elements(p_items);
  SELECT count(DISTINCT e->>'variant_id')::int INTO v_distinct_count FROM jsonb_array_elements(p_items) e;
  IF v_item_count <> v_distinct_count THEN
    RAISE EXCEPTION 'IMPORT_DUPLICATE_VARIANT' USING ERRCODE = 'P0001';
  END IF;

  IF EXISTS (
    SELECT 1
      FROM jsonb_to_recordset(p_items) AS x(
        variant_id uuid, initial_on_hand numeric, reason text
      )
     WHERE x.variant_id IS NULL
        OR x.initial_on_hand IS NULL
        OR x.initial_on_hand < 0
        OR x.initial_on_hand > 99999999999.999
        OR x.initial_on_hand <> round(x.initial_on_hand, 3)
        OR nullif(btrim(coalesce(x.reason, '')), '') IS NULL
        OR char_length(btrim(x.reason)) > 500
  ) THEN
    RAISE EXCEPTION 'IMPORT_VALIDATION_FAILED' USING ERRCODE = 'P0001';
  END IF;

  FOR v_item IN
    SELECT x.variant_id, x.initial_on_hand, btrim(x.reason) AS reason
      FROM jsonb_to_recordset(p_items) AS x(
        variant_id uuid, initial_on_hand numeric, reason text
      )
     ORDER BY x.variant_id
  LOOP
    SELECT v.id, v.product_id, v.is_default, v.is_active,
           p.status AS product_status, c.is_active AS category_active
      INTO v_variant
      FROM public.product_variants v
      JOIN public.products p
        ON p.id = v.product_id AND p.store_id = v.store_id
      JOIN public.categories c
        ON c.id = p.category_id AND c.store_id = p.store_id
     WHERE v.id = v_item.variant_id AND v.store_id = p_store_id
     FOR SHARE OF v, p, c;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'IMPORT_VARIANT_NOT_FOUND' USING ERRCODE = 'P0001';
    END IF;
    IF v_variant.product_status <> 'active' THEN
      RAISE EXCEPTION 'IMPORT_PRODUCT_INACTIVE' USING ERRCODE = 'P0001';
    END IF;
    IF NOT v_variant.category_active THEN
      RAISE EXCEPTION 'IMPORT_CATEGORY_INACTIVE' USING ERRCODE = 'P0001';
    END IF;
    IF NOT v_variant.is_default THEN
      RAISE EXCEPTION 'IMPORT_VARIANT_NOT_DEFAULT' USING ERRCODE = 'P0001';
    END IF;
    IF NOT v_variant.is_active THEN
      RAISE EXCEPTION 'IMPORT_VARIANT_INACTIVE' USING ERRCODE = 'P0001';
    END IF;

    SELECT count(*)::int INTO v_default_count
      FROM public.product_variants
     WHERE product_id = v_variant.product_id
       AND store_id = p_store_id
       AND is_default;
    IF v_default_count <> 1 THEN
      RAISE EXCEPTION 'IMPORT_DEFAULT_VARIANT_AMBIGUOUS' USING ERRCODE = 'P0001';
    END IF;

    IF EXISTS (
      SELECT 1 FROM public.store_inventory
       WHERE store_id = p_store_id AND variant_id = v_item.variant_id
    ) THEN
      RAISE EXCEPTION 'INVENTORY_ALREADY_CONFIGURED' USING ERRCODE = 'P0001';
    END IF;
  END LOOP;

  FOR v_item IN
    SELECT x.variant_id, x.initial_on_hand, btrim(x.reason) AS reason
      FROM jsonb_to_recordset(p_items) AS x(
        variant_id uuid, initial_on_hand numeric, reason text
      )
     ORDER BY x.variant_id
  LOOP
    INSERT INTO public.store_inventory(
      store_id, variant_id, on_hand, reserved, safety_stock, version
    ) VALUES (
      p_store_id, v_item.variant_id, v_item.initial_on_hand, 0, 0, 0
    )
    ON CONFLICT (store_id, variant_id) DO NOTHING
    RETURNING variant_id INTO v_inserted_variant;

    IF v_inserted_variant IS NULL THEN
      RAISE EXCEPTION 'INVENTORY_ALREADY_CONFIGURED' USING ERRCODE = 'P0001';
    END IF;

    INSERT INTO public.inventory_movements(
      store_id, variant_id, movement_type, on_hand_delta, reserved_delta,
      reference_type, reference_id, reason, actor_user_id, idempotency_key,
      request_hash
    ) VALUES (
      p_store_id, v_item.variant_id, 'receipt', v_item.initial_on_hand, 0,
      'inventory_import', p_batch_id::text, v_item.reason, p_actor_user_id,
      'initial-stock:' || p_batch_id::text || ':' || v_item.variant_id::text,
      p_request_hash
    ) RETURNING * INTO v_movement;

    v_rows := v_rows || jsonb_build_array(jsonb_build_object(
      'variantId', v_item.variant_id,
      'initialOnHand', v_item.initial_on_hand,
      'reason', v_item.reason,
      'movementId', v_movement.id
    ));
  END LOOP;

  v_result := jsonb_build_object(
    'batchId', p_batch_id,
    'importedCount', v_item_count,
    'rows', v_rows,
    'replayed', false
  );

  UPDATE public.idempotency_keys
     SET state = 'completed',
         response_status = 200,
         response_body = v_result,
         completed_at = now()
   WHERE id = v_idem_id;

  RETURN v_result;
END;
$$;

ALTER FUNCTION public.app_import_initial_inventory(uuid,uuid,uuid,char,jsonb) OWNER TO nissomarket_owner;
REVOKE ALL ON FUNCTION public.app_import_initial_inventory(uuid,uuid,uuid,char,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.app_import_initial_inventory(uuid,uuid,uuid,char,jsonb) TO nissomarket_catalog;
