-- Phase 41.8: reserve -> consume on completed, and explicit stock returns.
-- Payment confirmation never consumes inventory. A completed order consumes its
-- active reservations exactly once. Completed orders cannot be cancelled by the
-- existing order transition rules.

CREATE TABLE public.inventory_returns (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id uuid NOT NULL REFERENCES public.stores(id) ON DELETE RESTRICT,
  order_id uuid NOT NULL,
  order_item_id uuid NOT NULL,
  variant_id uuid NOT NULL,
  quantity numeric(14,3) NOT NULL,
  disposition text NOT NULL,
  reason text NOT NULL,
  actor_user_id uuid REFERENCES public.users(id) ON DELETE SET NULL,
  idempotency_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT inventory_returns_quantity_positive CHECK (quantity > 0),
  CONSTRAINT inventory_returns_disposition CHECK (disposition IN ('receipt','waste')),
  CONSTRAINT inventory_returns_reason_nonempty CHECK (length(btrim(reason)) > 0),
  CONSTRAINT inventory_returns_idempotency_format CHECK (idempotency_key ~ '^[A-Za-z0-9._:-]{8,128}$'),
  UNIQUE (store_id, idempotency_key),
  CONSTRAINT inventory_returns_order_store_fk
    FOREIGN KEY (order_id, store_id) REFERENCES public.orders(id, store_id) ON DELETE RESTRICT,
  CONSTRAINT inventory_returns_item_order_store_fk
    FOREIGN KEY (order_item_id, order_id, store_id) REFERENCES public.order_items(id, order_id, store_id) ON DELETE RESTRICT,
  CONSTRAINT inventory_returns_variant_store_fk
    FOREIGN KEY (variant_id, store_id) REFERENCES public.product_variants(id, store_id) ON DELETE RESTRICT
);

CREATE INDEX inventory_returns_order_item_idx ON public.inventory_returns (order_item_id, created_at);
ALTER TABLE public.inventory_returns OWNER TO nissomarket_owner;
GRANT SELECT ON public.inventory_returns TO nissomarket_catalog;

ALTER TABLE public.inventory_movements DROP CONSTRAINT inventory_movements_delta_nonzero;
ALTER TABLE public.inventory_movements
  ADD CONSTRAINT inventory_movements_delta_nonzero
  CHECK (on_hand_delta <> 0 OR reserved_delta <> 0 OR reference_type IN ('inventory_import','inventory_return'));

CREATE OR REPLACE FUNCTION public.app_consume_order_inventory(
  p_store_id uuid,
  p_order_id uuid,
  p_actor_user_id uuid,
  p_reason text,
  p_request_id text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_order public.orders%ROWTYPE;
  v_item record;
  v_reservation public.stock_reservations%ROWTYPE;
  v_inventory public.store_inventory%ROWTYPE;
  v_reason text;
  v_item_count integer := 0;
  v_consumed integer := 0;
BEGIN
  PERFORM public.app_assert_caller();

  IF p_store_id IS NULL OR p_order_id IS NULL THEN
    RAISE EXCEPTION 'INVALID_REQUEST' USING ERRCODE = 'P0001';
  END IF;
  IF p_actor_user_id IS NULL THEN
    RAISE EXCEPTION 'ACTOR_REQUIRED' USING ERRCODE = 'P0001';
  END IF;
  IF NOT public.app_has_permission(p_actor_user_id, p_store_id, 'inventory.adjust') THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = 'P0001';
  END IF;

  SELECT * INTO v_order
    FROM public.orders
   WHERE id = p_order_id AND store_id = p_store_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ORDER_NOT_FOUND' USING ERRCODE = 'P0001';
  END IF;
  IF v_order.status <> 'completed' THEN
    RAISE EXCEPTION 'ORDER_NOT_COMPLETED' USING ERRCODE = 'P0001';
  END IF;

  v_reason := coalesce(nullif(btrim(coalesce(p_reason, '')), ''), 'Order completed');
  SELECT count(*)::int INTO v_item_count
    FROM public.order_items
   WHERE order_id = p_order_id AND store_id = p_store_id;
  IF v_item_count = 0 THEN
    RAISE EXCEPTION 'ORDER_HAS_NO_ITEMS' USING ERRCODE = 'P0001';
  END IF;

  FOR v_item IN
    SELECT id, variant_id, quantity
      FROM public.order_items
     WHERE order_id = p_order_id AND store_id = p_store_id
     ORDER BY variant_id, id
  LOOP
    SELECT * INTO v_reservation
      FROM public.stock_reservations
     WHERE order_id = p_order_id
       AND order_item_id = v_item.id
       AND store_id = p_store_id
     FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'RESERVATION_NOT_FOUND' USING ERRCODE = 'P0001';
    END IF;
    IF v_reservation.status = 'consumed' THEN
      CONTINUE;
    END IF;
    IF v_reservation.status <> 'active' THEN
      RAISE EXCEPTION 'RESERVATION_NOT_ACTIVE' USING ERRCODE = 'P0001';
    END IF;
    IF v_reservation.quantity <> v_item.quantity THEN
      RAISE EXCEPTION 'RESERVATION_QUANTITY_MISMATCH' USING ERRCODE = 'P0001';
    END IF;

    SELECT * INTO v_inventory
      FROM public.store_inventory
     WHERE store_id = p_store_id AND variant_id = v_item.variant_id
     FOR UPDATE;
    IF NOT FOUND OR v_inventory.reserved < v_item.quantity OR v_inventory.on_hand < v_item.quantity THEN
      RAISE EXCEPTION 'RESERVATION_INSUFFICIENT' USING ERRCODE = 'P0001';
    END IF;

    PERFORM public.app_transition_reservation(
      v_reservation.id, 'consumed', p_actor_user_id, v_reason, p_request_id
    );

    UPDATE public.store_inventory
       SET on_hand = on_hand - v_item.quantity,
           reserved = reserved - v_item.quantity,
           version = version + 1,
           updated_at = now()
     WHERE store_id = p_store_id AND variant_id = v_item.variant_id;

    INSERT INTO public.inventory_movements(
      store_id, variant_id, movement_type, on_hand_delta, reserved_delta,
      order_id, reference_type, reference_id, reason, actor_user_id, idempotency_key
    ) VALUES (
      p_store_id, v_item.variant_id, 'sale', -v_item.quantity, -v_item.quantity,
      p_order_id, 'stock_reservation', v_reservation.id::text, v_reason,
      p_actor_user_id, 'consume:' || v_reservation.id::text
    );

    v_consumed := v_consumed + 1;
  END LOOP;

  RETURN jsonb_build_object('consumed', v_consumed, 'replayed', v_consumed = 0);
END;
$$;

CREATE OR REPLACE FUNCTION public.app_orders_consume_inventory_on_complete()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_actor uuid;
  v_reason text;
  v_request text;
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status AND NEW.status = 'completed' THEN
    v_actor := nullif(current_setting('nissomarket.actor_user_id', true), '')::uuid;
    v_reason := nullif(current_setting('nissomarket.reason', true), '');
    v_request := nullif(current_setting('nissomarket.request_id', true), '');
    PERFORM public.app_consume_order_inventory(
      NEW.store_id, NEW.id, v_actor, v_reason, v_request
    );
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS orders_consume_inventory_on_complete ON public.orders;
CREATE TRIGGER orders_consume_inventory_on_complete
AFTER UPDATE OF status ON public.orders
FOR EACH ROW EXECUTE FUNCTION public.app_orders_consume_inventory_on_complete();

CREATE OR REPLACE FUNCTION public.app_orders_release_inventory_on_cancel()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_actor uuid;
  v_reason text;
  v_request text;
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status
     AND NEW.status IN ('cancelled', 'expired') THEN
    v_actor := nullif(current_setting('nissomarket.actor_user_id', true), '')::uuid;
    v_reason := nullif(current_setting('nissomarket.reason', true), '');
    v_request := nullif(current_setting('nissomarket.request_id', true), '');
    IF NEW.status = 'cancelled'
       AND OLD.status IN ('preparing', 'ready', 'out_for_delivery')
       AND nullif(btrim(coalesce(v_reason, '')), '') IS NULL THEN
      RAISE EXCEPTION 'CANCELLATION_REASON_REQUIRED' USING ERRCODE = 'P0001';
    END IF;
    PERFORM public.app_release_order_inventory(
      NEW.store_id, NEW.id, v_actor, v_reason, v_request
    );
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.app_record_order_return(
  p_store_id uuid,
  p_order_id uuid,
  p_order_item_id uuid,
  p_quantity numeric,
  p_disposition text,
  p_reason text,
  p_actor_user_id uuid,
  p_idempotency_key text,
  p_request_hash char(64),
  p_request_id text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_key text;
  v_idem_id uuid;
  v_idem public.idempotency_keys%ROWTYPE;
  v_order public.orders%ROWTYPE;
  v_item public.order_items%ROWTYPE;
  v_reservation public.stock_reservations%ROWTYPE;
  v_inventory public.store_inventory%ROWTYPE;
  v_return public.inventory_returns%ROWTYPE;
  v_reason text;
  v_returned numeric;
  v_remaining numeric;
  v_result jsonb;
BEGIN
  PERFORM public.app_inventory_assert_caller();

  IF p_store_id IS NULL OR p_order_id IS NULL OR p_order_item_id IS NULL
     OR p_actor_user_id IS NULL OR p_quantity IS NULL
     OR p_disposition IS NULL OR p_reason IS NULL
     OR p_idempotency_key IS NULL OR p_request_hash IS NULL THEN
    RAISE EXCEPTION 'INVALID_REQUEST' USING ERRCODE = 'P0001';
  END IF;
  IF p_request_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'INVALID_REQUEST' USING ERRCODE = 'P0001';
  END IF;
  IF p_quantity <= 0 OR p_quantity > 99999999999.999 OR p_quantity <> round(p_quantity, 3) THEN
    RAISE EXCEPTION 'INVALID_QUANTITY' USING ERRCODE = 'P0001';
  END IF;
  IF p_disposition NOT IN ('receipt', 'waste') THEN
    RAISE EXCEPTION 'INVALID_DISPOSITION' USING ERRCODE = 'P0001';
  END IF;
  IF nullif(btrim(coalesce(p_reason, '')), '') IS NULL THEN
    RAISE EXCEPTION 'REASON_REQUIRED' USING ERRCODE = 'P0001';
  END IF;
  IF NOT public.app_has_permission(p_actor_user_id, p_store_id, 'inventory.adjust') THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = 'P0001';
  END IF;

  v_key := 'order-return:' || p_idempotency_key;
  INSERT INTO public.idempotency_keys(store_id, scope, key, request_hash, state, expires_at)
  VALUES (p_store_id, 'inventory', v_key, p_request_hash, 'in_progress', now() + interval '7 days')
  ON CONFLICT (store_id, scope, key) DO NOTHING
  RETURNING id INTO v_idem_id;

  IF v_idem_id IS NULL THEN
    SELECT * INTO v_idem
      FROM public.idempotency_keys
     WHERE store_id = p_store_id AND scope = 'inventory' AND key = v_key
     FOR UPDATE;
    IF v_idem.request_hash <> p_request_hash THEN
      RAISE EXCEPTION 'IDEMPOTENCY_KEY_CONFLICT' USING ERRCODE = 'P0001';
    END IF;
    IF v_idem.state = 'completed' AND v_idem.response_body IS NOT NULL THEN
      RETURN v_idem.response_body || jsonb_build_object('replayed', true);
    END IF;
    RAISE EXCEPTION 'IDEMPOTENCY_IN_PROGRESS' USING ERRCODE = 'P0001';
  END IF;

  SELECT * INTO v_order
    FROM public.orders
   WHERE id = p_order_id AND store_id = p_store_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ORDER_NOT_FOUND' USING ERRCODE = 'P0001';
  END IF;
  IF v_order.status <> 'completed' THEN
    RAISE EXCEPTION 'RETURN_ORDER_NOT_COMPLETED' USING ERRCODE = 'P0001';
  END IF;

  SELECT * INTO v_item
    FROM public.order_items
   WHERE id = p_order_item_id AND order_id = p_order_id AND store_id = p_store_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ORDER_ITEM_NOT_FOUND' USING ERRCODE = 'P0001';
  END IF;

  SELECT * INTO v_reservation
    FROM public.stock_reservations
   WHERE order_item_id = p_order_item_id
     AND order_id = p_order_id
     AND store_id = p_store_id
   FOR UPDATE;
  IF NOT FOUND OR v_reservation.status <> 'consumed' THEN
    RAISE EXCEPTION 'CONSUMED_RESERVATION_NOT_FOUND' USING ERRCODE = 'P0001';
  END IF;

  SELECT coalesce(sum(quantity), 0) INTO v_returned
    FROM public.inventory_returns
   WHERE store_id = p_store_id AND order_item_id = p_order_item_id;
  v_remaining := v_reservation.quantity - v_returned;
  IF p_quantity > v_remaining THEN
    RAISE EXCEPTION 'RETURN_EXCEEDS_CONSUMED' USING ERRCODE = 'P0001';
  END IF;

  SELECT * INTO v_inventory
    FROM public.store_inventory
   WHERE store_id = p_store_id AND variant_id = v_reservation.variant_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'INVENTORY_NOT_FOUND' USING ERRCODE = 'P0001';
  END IF;

  v_reason := btrim(coalesce(p_reason, ''));
  INSERT INTO public.inventory_returns(
    store_id, order_id, order_item_id, variant_id, quantity,
    disposition, reason, actor_user_id, idempotency_key
  ) VALUES (
    p_store_id, p_order_id, p_order_item_id, v_reservation.variant_id, p_quantity,
    p_disposition, v_reason, p_actor_user_id, p_idempotency_key
  ) RETURNING * INTO v_return;

  IF p_disposition = 'receipt' THEN
    IF v_inventory.on_hand + p_quantity > 99999999999.999 THEN
      RAISE EXCEPTION 'INVENTORY_OVERFLOW' USING ERRCODE = 'P0001';
    END IF;
    UPDATE public.store_inventory
       SET on_hand = on_hand + p_quantity,
           version = version + 1,
           updated_at = now()
     WHERE store_id = p_store_id AND variant_id = v_reservation.variant_id;
    INSERT INTO public.inventory_movements(
      store_id, variant_id, movement_type, on_hand_delta, reserved_delta,
      order_id, reference_type, reference_id, reason, actor_user_id, idempotency_key
    ) VALUES (
      p_store_id, v_reservation.variant_id, 'receipt', p_quantity, 0,
      p_order_id, 'inventory_return', v_return.id::text, v_reason,
      p_actor_user_id, 'return:' || p_idempotency_key
    );
  ELSE
    INSERT INTO public.inventory_movements(
      store_id, variant_id, movement_type, on_hand_delta, reserved_delta,
      order_id, reference_type, reference_id, reason, actor_user_id, idempotency_key
    ) VALUES (
      p_store_id, v_reservation.variant_id, 'waste', 0, 0,
      p_order_id, 'inventory_return', v_return.id::text, v_reason,
      p_actor_user_id, 'return:' || p_idempotency_key
    );
  END IF;

  v_result := jsonb_build_object(
    'returnId', v_return.id,
    'orderId', p_order_id,
    'orderItemId', p_order_item_id,
    'variantId', v_reservation.variant_id,
    'quantity', p_quantity,
    'disposition', p_disposition,
    'reason', v_reason,
    'returnedTotal', v_returned + p_quantity,
    'remainingConsumed', v_remaining - p_quantity,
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

ALTER FUNCTION public.app_consume_order_inventory(uuid,uuid,uuid,text,text) OWNER TO nissomarket_owner;
ALTER FUNCTION public.app_orders_consume_inventory_on_complete() OWNER TO nissomarket_owner;
ALTER FUNCTION public.app_orders_release_inventory_on_cancel() OWNER TO nissomarket_owner;
ALTER FUNCTION public.app_record_order_return(uuid,uuid,uuid,numeric,text,text,uuid,text,char,text) OWNER TO nissomarket_owner;

REVOKE ALL ON FUNCTION public.app_consume_order_inventory(uuid,uuid,uuid,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.app_orders_consume_inventory_on_complete() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.app_orders_release_inventory_on_cancel() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.app_record_order_return(uuid,uuid,uuid,numeric,text,text,uuid,text,char,text) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.app_record_order_return(uuid,uuid,uuid,numeric,text,text,uuid,text,char,text) TO nissomarket_catalog;
GRANT SELECT ON public.stock_reservations TO nissomarket_catalog;
