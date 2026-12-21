-- Phase 34.4: manual actual-stock adjustment on top of the manual inventory operation function.
-- No table grants are added to the runtime role.

CREATE OR REPLACE FUNCTION public.app_apply_inventory_operation(
  p_store_id uuid,
  p_variant_id uuid,
  p_operation text,
  p_quantity numeric,
  p_reason text,
  p_actor_user_id uuid,
  p_idempotency_key text,
  p_expected_version integer DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_quantity numeric := p_quantity;
  v_reason text;
  v_key text;
  v_request_hash char(64);
  v_idem_id uuid;
  v_idem public.idempotency_keys%ROWTYPE;
  v_inventory public.store_inventory%ROWTYPE;
  v_movement public.inventory_movements%ROWTYPE;
  v_existing_movement public.inventory_movements%ROWTYPE;
  v_new_on_hand numeric;
  v_movement_type text;
  v_on_hand_delta numeric;
  v_result jsonb;
BEGIN
  PERFORM public.app_inventory_assert_caller();

  IF p_operation IS NULL OR p_operation NOT IN ('receipt', 'waste', 'adjustment') THEN
    RAISE EXCEPTION 'INVALID_OPERATION' USING ERRCODE = 'P0001';
  END IF;
  IF p_store_id IS NULL OR p_variant_id IS NULL OR p_actor_user_id IS NULL THEN
    RAISE EXCEPTION 'INVALID_REQUEST' USING ERRCODE = 'P0001';
  END IF;
  IF p_operation = 'adjustment' THEN
    IF v_quantity IS NULL OR v_quantity < 0 THEN
      RAISE EXCEPTION 'INVALID_ACTUAL_ON_HAND' USING ERRCODE = 'P0001';
    END IF;
  ELSE
    IF v_quantity IS NULL OR v_quantity <= 0 THEN
      RAISE EXCEPTION 'INVALID_QUANTITY' USING ERRCODE = 'P0001';
    END IF;
  END IF;
  IF v_quantity <> round(v_quantity, 3) THEN
    IF p_operation = 'adjustment' THEN
      RAISE EXCEPTION 'INVALID_ACTUAL_ON_HAND' USING ERRCODE = 'P0001';
    END IF;
    RAISE EXCEPTION 'INVALID_QUANTITY_PRECISION' USING ERRCODE = 'P0001';
  END IF;
  IF v_quantity > 99999999999.999 THEN
    IF p_operation = 'adjustment' THEN
      RAISE EXCEPTION 'INVALID_ACTUAL_ON_HAND' USING ERRCODE = 'P0001';
    END IF;
    RAISE EXCEPTION 'INVALID_QUANTITY' USING ERRCODE = 'P0001';
  END IF;

  v_reason := nullif(btrim(coalesce(p_reason, '')), '');
  IF v_reason IS NOT NULL AND char_length(v_reason) > 500 THEN
    RAISE EXCEPTION 'INVALID_REASON' USING ERRCODE = 'P0001';
  END IF;
  IF p_operation IN ('waste', 'adjustment') AND v_reason IS NULL THEN
    RAISE EXCEPTION 'REASON_REQUIRED' USING ERRCODE = 'P0001';
  END IF;

  v_key := btrim(coalesce(p_idempotency_key, ''));
  IF v_key = '' OR char_length(v_key) > 200 THEN
    RAISE EXCEPTION 'INVALID_IDEMPOTENCY_KEY' USING ERRCODE = 'P0001';
  END IF;
  IF p_operation = 'adjustment' AND p_expected_version IS NULL THEN
    RAISE EXCEPTION 'EXPECTED_VERSION_REQUIRED' USING ERRCODE = 'P0001';
  END IF;
  IF p_expected_version IS NOT NULL AND p_expected_version < 0 THEN
    RAISE EXCEPTION 'INVALID_EXPECTED_VERSION' USING ERRCODE = 'P0001';
  END IF;

  IF NOT public.app_has_permission(p_actor_user_id, p_store_id, 'inventory.adjust') THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = 'P0001';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.product_variants v
    WHERE v.id = p_variant_id AND v.store_id = p_store_id AND v.is_default
  ) THEN
    RAISE EXCEPTION 'INVENTORY_VARIANT_NOT_FOUND' USING ERRCODE = 'P0001';
  END IF;

  v_request_hash := encode(public.digest(jsonb_build_object(
    'storeId', p_store_id::text,
    'variantId', p_variant_id::text,
    'operation', p_operation,
    'quantity', trim(to_char(v_quantity, 'FM999999999999999999.000')),
    'reason', v_reason,
    'expectedVersion', p_expected_version
  )::text, 'sha256'), 'hex')::char(64);

  INSERT INTO public.idempotency_keys(store_id, scope, key, request_hash, state, expires_at)
  VALUES (p_store_id, 'inventory', v_key, v_request_hash, 'in_progress', now() + interval '7 days')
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
    IF v_idem.request_hash <> v_request_hash THEN
      RAISE EXCEPTION 'IDEMPOTENCY_KEY_CONFLICT' USING ERRCODE = 'P0001';
    END IF;
    IF v_idem.state = 'completed' AND v_idem.response_body IS NOT NULL THEN
      RETURN v_idem.response_body || jsonb_build_object('replayed', true);
    END IF;
    RAISE EXCEPTION 'IDEMPOTENCY_IN_PROGRESS' USING ERRCODE = 'P0001';
  END IF;

  -- Fallback for a movement written before the idempotency response row exists,
  -- for example after a legacy/expired response row. It still prevents a second movement.
  SELECT * INTO v_existing_movement
    FROM public.inventory_movements
   WHERE store_id = p_store_id AND idempotency_key = v_key
   LIMIT 1;
  IF FOUND THEN
    IF v_existing_movement.request_hash IS NOT NULL AND v_existing_movement.request_hash = v_request_hash THEN
      SELECT * INTO v_inventory
        FROM public.store_inventory
       WHERE store_id = p_store_id AND variant_id = p_variant_id;
      v_result := jsonb_build_object(
        'replayed', true,
        'inventory', jsonb_build_object(
          'variantId', p_variant_id,
          'onHand', coalesce(v_inventory.on_hand, 0),
          'reserved', coalesce(v_inventory.reserved, 0),
          'safetyStock', coalesce(v_inventory.safety_stock, 0),
          'available', coalesce(v_inventory.on_hand, 0) - coalesce(v_inventory.reserved, 0) - coalesce(v_inventory.safety_stock, 0),
          'inventoryConfigured', v_inventory.variant_id IS NOT NULL,
          'inventoryVersion', v_inventory.version
        ),
        'movement', jsonb_build_object(
          'id', v_existing_movement.id,
          'movementType', v_existing_movement.movement_type,
          'onHandDelta', v_existing_movement.on_hand_delta,
          'reservedDelta', v_existing_movement.reserved_delta,
          'reason', v_existing_movement.reason,
          'actorUserId', v_existing_movement.actor_user_id,
          'createdAt', v_existing_movement.created_at
        )
      );
      UPDATE public.idempotency_keys
         SET state = 'completed', response_status = 200, response_body = v_result, completed_at = now()
       WHERE id = v_idem_id;
      RETURN v_result;
    END IF;
    RAISE EXCEPTION 'IDEMPOTENCY_KEY_CONFLICT' USING ERRCODE = 'P0001';
  END IF;

  IF p_operation = 'receipt' THEN
    -- The first receipt may establish a missing inventory row. The INSERT/ON CONFLICT
    -- followed by SELECT FOR UPDATE is safe under concurrent first operations.
    INSERT INTO public.store_inventory(store_id, variant_id, on_hand, reserved, safety_stock, version)
    VALUES (p_store_id, p_variant_id, 0, 0, 0, 0)
    ON CONFLICT (store_id, variant_id) DO NOTHING;

    SELECT * INTO v_inventory
      FROM public.store_inventory
     WHERE store_id = p_store_id AND variant_id = p_variant_id
     FOR UPDATE;
  ELSE
    -- Waste and adjustment never create inventory; they must have an existing locked row.
    SELECT * INTO v_inventory
      FROM public.store_inventory
     WHERE store_id = p_store_id AND variant_id = p_variant_id
     FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'INVENTORY_NOT_FOUND' USING ERRCODE = 'P0001';
    END IF;
  END IF;

  IF p_expected_version IS NOT NULL AND v_inventory.version <> p_expected_version THEN
    RAISE EXCEPTION 'INVENTORY_VERSION_CONFLICT' USING ERRCODE = 'P0001';
  END IF;

  IF p_operation = 'receipt' THEN
    v_new_on_hand := v_inventory.on_hand + v_quantity;
    v_movement_type := 'receipt';
    v_on_hand_delta := v_quantity;
    IF v_new_on_hand > 99999999999.999 THEN
      RAISE EXCEPTION 'INVENTORY_OVERFLOW' USING ERRCODE = 'P0001';
    END IF;
  ELSIF p_operation = 'waste' THEN
    v_new_on_hand := v_inventory.on_hand - v_quantity;
    v_movement_type := 'waste';
    v_on_hand_delta := -v_quantity;
    IF v_new_on_hand < 0 OR v_new_on_hand < v_inventory.reserved THEN
      RAISE EXCEPTION 'INSUFFICIENT_STOCK' USING ERRCODE = 'P0001';
    END IF;
  ELSE
    v_new_on_hand := v_quantity;
    v_movement_type := 'adjustment';
    v_on_hand_delta := v_new_on_hand - v_inventory.on_hand;
    IF v_new_on_hand < 0 OR v_new_on_hand < v_inventory.reserved THEN
      RAISE EXCEPTION 'INVENTORY_BELOW_RESERVED' USING ERRCODE = 'P0001';
    END IF;
    IF v_new_on_hand = v_inventory.on_hand THEN
      RAISE EXCEPTION 'NO_STOCK_CHANGE' USING ERRCODE = 'P0001';
    END IF;
  END IF;

  INSERT INTO public.inventory_movements(
    store_id, variant_id, movement_type, on_hand_delta, reserved_delta,
    reason, actor_user_id, idempotency_key, request_hash
  ) VALUES (
    p_store_id, p_variant_id, v_movement_type, v_on_hand_delta, 0,
    v_reason, p_actor_user_id, v_key, v_request_hash
  ) RETURNING * INTO v_movement;

  UPDATE public.store_inventory
     SET on_hand = v_new_on_hand,
         version = v_inventory.version + 1,
         updated_at = now()
   WHERE store_id = p_store_id AND variant_id = p_variant_id
   RETURNING * INTO v_inventory;

  v_result := jsonb_build_object(
    'replayed', false,
    'inventory', jsonb_build_object(
      'variantId', p_variant_id,
      'onHand', v_inventory.on_hand,
      'reserved', v_inventory.reserved,
      'safetyStock', v_inventory.safety_stock,
      'available', v_inventory.on_hand - v_inventory.reserved - v_inventory.safety_stock,
      'inventoryConfigured', true,
      'inventoryVersion', v_inventory.version
    ),
    'movement', jsonb_build_object(
      'id', v_movement.id,
      'movementType', v_movement.movement_type,
      'onHandDelta', v_movement.on_hand_delta,
      'reservedDelta', v_movement.reserved_delta,
      'reason', v_movement.reason,
      'actorUserId', v_movement.actor_user_id,
      'createdAt', v_movement.created_at
    )
  );

  UPDATE public.idempotency_keys
     SET state = 'completed', response_status = 200, response_body = v_result, completed_at = now()
   WHERE id = v_idem_id;

  RETURN v_result;
END;
$$;

ALTER FUNCTION public.app_apply_inventory_operation(uuid,uuid,text,numeric,text,uuid,text,integer) OWNER TO nissomarket_owner;
REVOKE ALL ON FUNCTION public.app_apply_inventory_operation(uuid,uuid,text,numeric,text,uuid,text,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.app_apply_inventory_operation(uuid,uuid,text,numeric,text,uuid,text,integer)
  TO nissomarket_catalog;
