-- Phase 41.5: checkout inventory reservations.
-- Checkout reserves stock; it never changes physical on_hand. Reservations are
-- linked to order items and released only by an explicit cancelled/expired
-- order transition. No automatic expiration rules are introduced.

CREATE OR REPLACE FUNCTION public.app_reserve_order_inventory(
  p_store_id uuid,
  p_order_id uuid,
  p_actor_user_id uuid DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_order public.orders%ROWTYPE;
  v_item_count integer;
  v_existing_count integer;
  v_active_count integer;
  v_unavailable jsonb;
  v_item record;
  v_reservation_id uuid;
BEGIN
  PERFORM public.app_inventory_assert_caller();

  IF p_store_id IS NULL OR p_order_id IS NULL THEN
    RAISE EXCEPTION 'INVALID_REQUEST' USING ERRCODE = 'P0001';
  END IF;

  SELECT * INTO v_order
    FROM public.orders
   WHERE id = p_order_id AND store_id = p_store_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ORDER_NOT_FOUND' USING ERRCODE = 'P0001';
  END IF;
  IF v_order.status <> 'pending' THEN
    RAISE EXCEPTION 'ORDER_NOT_RESERVABLE' USING ERRCODE = 'P0001';
  END IF;

  SELECT count(*)::int INTO v_item_count
    FROM public.order_items
   WHERE order_id = p_order_id AND store_id = p_store_id;
  IF v_item_count = 0 THEN
    RAISE EXCEPTION 'ORDER_HAS_NO_ITEMS' USING ERRCODE = 'P0001';
  END IF;

  SELECT count(*) FILTER (WHERE status = 'active')::int, count(*)::int
    INTO v_active_count, v_existing_count
    FROM public.stock_reservations
   WHERE order_id = p_order_id AND store_id = p_store_id;
  IF v_existing_count > 0 THEN
    IF v_existing_count = v_item_count AND v_active_count = v_item_count THEN
      RETURN jsonb_build_object('ok', true, 'replayed', true, 'reservationCount', v_item_count);
    END IF;
    RAISE EXCEPTION 'STOCK_STATE_CONFLICT' USING ERRCODE = 'P0001';
  END IF;

  -- Lock every inventory row in deterministic order before reading availability.
  PERFORM 1
    FROM public.store_inventory i
   WHERE i.store_id = p_store_id
     AND i.variant_id IN (
       SELECT DISTINCT oi.variant_id
         FROM public.order_items oi
        WHERE oi.order_id = p_order_id AND oi.store_id = p_store_id
     )
   ORDER BY i.variant_id
   FOR UPDATE;

  WITH required AS (
    SELECT oi.variant_id, sum(oi.quantity)::numeric AS requested
      FROM public.order_items oi
     WHERE oi.order_id = p_order_id AND oi.store_id = p_store_id
     GROUP BY oi.variant_id
  ), unavailable AS (
    SELECT oi.id AS order_item_id,
           coalesce(p.legacy_id, p.id::text) AS product_id,
           oi.name_ru AS name,
           oi.quantity,
           required.requested,
           CASE WHEN i.variant_id IS NULL THEN 0
                ELSE i.on_hand - i.reserved - i.safety_stock END AS available,
           CASE WHEN i.variant_id IS NULL THEN 'INVENTORY_NOT_CONFIGURED'
                ELSE 'INSUFFICIENT_STOCK' END AS reason
      FROM required
      JOIN public.order_items oi
        ON oi.order_id = p_order_id
       AND oi.store_id = p_store_id
       AND oi.variant_id = required.variant_id
      JOIN public.products p
        ON p.id = oi.product_id AND p.store_id = oi.store_id
      LEFT JOIN public.store_inventory i
        ON i.store_id = p_store_id AND i.variant_id = required.variant_id
     WHERE i.variant_id IS NULL
        OR (i.on_hand - i.reserved - i.safety_stock) < required.requested
  )
  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'orderItemId', order_item_id,
           'productId', product_id,
           'name', name,
           'quantity', quantity,
           'requested', requested,
           'available', available,
           'reason', reason
         ) ORDER BY product_id, order_item_id), '[]'::jsonb)
    INTO v_unavailable
    FROM unavailable;

  IF jsonb_array_length(v_unavailable) > 0 THEN
    RETURN jsonb_build_object('ok', false, 'unavailableItems', v_unavailable);
  END IF;

  FOR v_item IN
    SELECT oi.id, oi.variant_id, oi.quantity
      FROM public.order_items oi
     WHERE oi.order_id = p_order_id AND oi.store_id = p_store_id
     ORDER BY oi.variant_id, oi.id
  LOOP
    INSERT INTO public.stock_reservations(
      order_id, order_item_id, store_id, variant_id, quantity, status, expires_at
    ) VALUES (
      p_order_id, v_item.id, p_store_id, v_item.variant_id, v_item.quantity,
      'active', 'infinity'::timestamptz
    ) RETURNING id INTO v_reservation_id;

    UPDATE public.store_inventory
       SET reserved = reserved + v_item.quantity,
           version = version + 1,
           updated_at = now()
     WHERE store_id = p_store_id AND variant_id = v_item.variant_id;

    INSERT INTO public.inventory_movements(
      store_id, variant_id, movement_type, reserved_delta, order_id,
      reference_type, reference_id, reason, actor_user_id, idempotency_key
    ) VALUES (
      p_store_id, v_item.variant_id, 'reservation', v_item.quantity, p_order_id,
      'stock_reservation', v_reservation_id::text, 'Checkout reservation',
      p_actor_user_id, 'reserve:' || v_item.id::text
    );
  END LOOP;

  RETURN jsonb_build_object('ok', true, 'replayed', false, 'reservationCount', v_item_count);
END;
$$;

CREATE OR REPLACE FUNCTION public.app_release_order_inventory(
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
  v_active_count integer;
  v_reservation record;
  v_inventory public.store_inventory%ROWTYPE;
  v_released integer := 0;
BEGIN
  PERFORM public.app_assert_caller();

  IF p_store_id IS NULL OR p_order_id IS NULL THEN
    RAISE EXCEPTION 'INVALID_REQUEST' USING ERRCODE = 'P0001';
  END IF;

  SELECT * INTO v_order
    FROM public.orders
   WHERE id = p_order_id AND store_id = p_store_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ORDER_NOT_FOUND' USING ERRCODE = 'P0001';
  END IF;

  SELECT count(*)::int INTO v_active_count
    FROM public.stock_reservations
   WHERE order_id = p_order_id AND store_id = p_store_id AND status = 'active';
  IF v_active_count = 0 THEN
    RETURN jsonb_build_object('released', 0);
  END IF;
  IF p_actor_user_id IS NULL THEN
    RAISE EXCEPTION 'ACTOR_REQUIRED' USING ERRCODE = 'P0001';
  END IF;

  FOR v_reservation IN
    SELECT id, variant_id, quantity
      FROM public.stock_reservations
     WHERE order_id = p_order_id AND store_id = p_store_id AND status = 'active'
     ORDER BY variant_id, id
     FOR UPDATE
  LOOP
    SELECT * INTO v_inventory
      FROM public.store_inventory
     WHERE store_id = p_store_id AND variant_id = v_reservation.variant_id
     FOR UPDATE;
    IF NOT FOUND OR v_inventory.reserved < v_reservation.quantity THEN
      RAISE EXCEPTION 'INVENTORY_STATE_CONFLICT' USING ERRCODE = 'P0001';
    END IF;

    PERFORM public.app_transition_reservation(
      v_reservation.id, 'released', p_actor_user_id,
      coalesce(p_reason, 'Order cancellation'), p_request_id
    );

    UPDATE public.store_inventory
       SET reserved = v_inventory.reserved - v_reservation.quantity,
           version = v_inventory.version + 1,
           updated_at = now()
     WHERE store_id = p_store_id AND variant_id = v_reservation.variant_id;

    INSERT INTO public.inventory_movements(
      store_id, variant_id, movement_type, reserved_delta, order_id,
      reference_type, reference_id, reason, actor_user_id, idempotency_key
    ) VALUES (
      p_store_id, v_reservation.variant_id, 'reservation_release',
      -v_reservation.quantity, p_order_id, 'stock_reservation',
      v_reservation.id::text, coalesce(p_reason, 'Order cancellation'),
      p_actor_user_id, 'release:' || v_reservation.id::text
    );

    v_released := v_released + 1;
  END LOOP;

  RETURN jsonb_build_object('released', v_released);
END;
$$;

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
    PERFORM public.app_release_order_inventory(
      NEW.store_id, NEW.id, v_actor, v_reason, v_request
    );
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS orders_release_inventory_on_cancel ON public.orders;
CREATE TRIGGER orders_release_inventory_on_cancel
AFTER UPDATE OF status ON public.orders
FOR EACH ROW EXECUTE FUNCTION public.app_orders_release_inventory_on_cancel();

ALTER FUNCTION public.app_reserve_order_inventory(uuid,uuid,uuid) OWNER TO nissomarket_owner;
ALTER FUNCTION public.app_release_order_inventory(uuid,uuid,uuid,text,text) OWNER TO nissomarket_owner;
ALTER FUNCTION public.app_orders_release_inventory_on_cancel() OWNER TO nissomarket_owner;

REVOKE ALL ON FUNCTION public.app_reserve_order_inventory(uuid,uuid,uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.app_release_order_inventory(uuid,uuid,uuid,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.app_orders_release_inventory_on_cancel() FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.app_reserve_order_inventory(uuid,uuid,uuid) TO nissomarket_catalog;
