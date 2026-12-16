-- Hybrid status enforcement: service functions + database triggers.
-- All functions are SECURITY DEFINER, owned by nissomarket_owner, with a fixed
-- search_path and schema-qualified objects.

CREATE OR REPLACE FUNCTION public.app_assert_caller()
RETURNS void
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF session_user = 'nissomarket_app' THEN
    RETURN;
  END IF;
  IF pg_has_role(session_user, 'nissomarket_owner', 'member')
     OR pg_has_role(session_user, 'nissomarket_migrator', 'member')
     OR current_setting('is_superuser') = 'on' THEN
    RETURN;
  END IF;
  RAISE EXCEPTION 'FORBIDDEN_CALLER' USING ERRCODE = 'P0001';
END;
$$;

CREATE OR REPLACE FUNCTION public.app_has_permission(
  p_actor uuid,
  p_store uuid,
  p_permission text
) RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.users u
    WHERE u.id = p_actor
      AND u.status = 'active'
      AND u.is_super_admin
  ) OR EXISTS (
    SELECT 1
    FROM public.user_store_roles usr
    JOIN public.role_permissions rp ON rp.role_id = usr.role_id
    JOIN public.permissions p ON p.id = rp.permission_id
    WHERE usr.user_id = p_actor
      AND usr.store_id = p_store
      AND p.code = p_permission
  );
$$;

CREATE OR REPLACE FUNCTION public.order_transition_allowed(
  p_from text,
  p_to text
) RETURNS boolean
LANGUAGE sql IMMUTABLE
AS $$
  SELECT CASE
    WHEN p_from = 'pending' AND p_to IN ('confirmed','cancelled','expired') THEN true
    WHEN p_from = 'confirmed' AND p_to IN ('preparing','cancelled') THEN true
    WHEN p_from = 'preparing' AND p_to IN ('ready','cancelled') THEN true
    WHEN p_from = 'ready' AND p_to IN ('out_for_delivery','completed','cancelled') THEN true
    WHEN p_from = 'out_for_delivery' AND p_to IN ('completed','cancelled') THEN true
    ELSE false
  END;
$$;

CREATE OR REPLACE FUNCTION public.payment_transition_allowed(
  p_from text,
  p_to text
) RETURNS boolean
LANGUAGE sql IMMUTABLE
AS $$
  SELECT CASE
    WHEN p_from = 'pending' AND p_to IN ('authorized','paid','failed','cancelled') THEN true
    WHEN p_from = 'authorized' AND p_to IN ('paid','failed','cancelled') THEN true
    WHEN p_from = 'paid' AND p_to IN ('partially_refunded','refunded') THEN true
    WHEN p_from = 'partially_refunded' AND p_to IN ('partially_refunded','refunded') THEN true
    ELSE false
  END;
$$;

CREATE OR REPLACE FUNCTION public.refund_transition_allowed(
  p_from text,
  p_to text
) RETURNS boolean
LANGUAGE sql IMMUTABLE
AS $$
  SELECT CASE
    WHEN p_from = 'requested' AND p_to IN ('approved','cancelled') THEN true
    WHEN p_from = 'approved' AND p_to IN ('processing','cancelled') THEN true
    WHEN p_from = 'processing' AND p_to IN ('succeeded','failed') THEN true
    ELSE false
  END;
$$;

CREATE OR REPLACE FUNCTION public.reservation_transition_allowed(
  p_from text,
  p_to text
) RETURNS boolean
LANGUAGE sql IMMUTABLE
AS $$
  SELECT CASE
    WHEN p_from = 'active' AND p_to IN ('released','consumed','expired') THEN true
    ELSE false
  END;
$$;

CREATE OR REPLACE FUNCTION public.app_set_transition_context(
  p_actor uuid,
  p_reason text,
  p_request_id text
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM set_config('nissomarket.actor_user_id', p_actor::text, true);
  PERFORM set_config('nissomarket.reason', coalesce(p_reason,''), true);
  PERFORM set_config('nissomarket.request_id', coalesce(p_request_id,''), true);
END;
$$;

CREATE OR REPLACE FUNCTION public.app_transition_order(
  p_order_id uuid,
  p_to_status text,
  p_actor uuid,
  p_reason text,
  p_request_id text
) RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_store uuid;
  v_permission text;
BEGIN
  PERFORM public.app_assert_caller();
  SELECT store_id INTO v_store FROM public.orders WHERE id = p_order_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ORDER_NOT_FOUND' USING ERRCODE = 'P0001';
  END IF;
  v_permission := CASE WHEN p_to_status = 'cancelled' THEN 'orders.cancel' ELSE 'orders.update' END;
  IF NOT public.app_has_permission(p_actor, v_store, v_permission) THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = 'P0001';
  END IF;
  PERFORM public.app_set_transition_context(p_actor, p_reason, p_request_id);
  UPDATE public.orders
  SET status = p_to_status, version = version + 1, updated_at = now()
  WHERE id = p_order_id;
  RETURN p_to_status;
END;
$$;

CREATE OR REPLACE FUNCTION public.app_transition_payment(
  p_payment_id uuid,
  p_to_status text,
  p_actor uuid,
  p_reason text,
  p_request_id text
) RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_store uuid;
BEGIN
  PERFORM public.app_assert_caller();
  SELECT store_id INTO v_store FROM public.payments WHERE id = p_payment_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'PAYMENT_NOT_FOUND' USING ERRCODE = 'P0001';
  END IF;
  IF NOT public.app_has_permission(p_actor, v_store, 'payments.write') THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = 'P0001';
  END IF;
  PERFORM public.app_set_transition_context(p_actor, p_reason, p_request_id);
  UPDATE public.payments
  SET status = p_to_status, updated_at = now()
  WHERE id = p_payment_id;
  RETURN p_to_status;
END;
$$;

CREATE OR REPLACE FUNCTION public.app_transition_reservation(
  p_reservation_id uuid,
  p_to_status text,
  p_actor uuid,
  p_reason text,
  p_request_id text
) RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_store uuid;
BEGIN
  PERFORM public.app_assert_caller();
  SELECT store_id INTO v_store FROM public.stock_reservations WHERE id = p_reservation_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'RESERVATION_NOT_FOUND' USING ERRCODE = 'P0001';
  END IF;
  IF NOT public.app_has_permission(p_actor, v_store, 'inventory.adjust') THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = 'P0001';
  END IF;
  PERFORM public.app_set_transition_context(p_actor, p_reason, p_request_id);
  UPDATE public.stock_reservations
  SET status = p_to_status,
      released_at = CASE WHEN p_to_status IN ('released','expired') THEN now() ELSE released_at END,
      consumed_at = CASE WHEN p_to_status = 'consumed' THEN now() ELSE consumed_at END
  WHERE id = p_reservation_id;
  RETURN p_to_status;
END;
$$;

-- Order insert/status guards.
CREATE OR REPLACE FUNCTION public.orders_before_insert()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF session_user = 'nissomarket_app' THEN
    IF NEW.status <> 'pending' OR NEW.payment_status <> 'unpaid' THEN
      RAISE EXCEPTION 'INVALID_INITIAL_ORDER_STATUS' USING ERRCODE = 'P0001';
    END IF;
    IF coalesce(current_setting('nissomarket.actor_user_id', true),'') = '' THEN
      RAISE EXCEPTION 'ACTOR_REQUIRED' USING ERRCODE = 'P0001';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.orders_before_status()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF NOT public.order_transition_allowed(OLD.status, NEW.status) THEN
      RAISE EXCEPTION 'INVALID_TRANSITION' USING ERRCODE = 'P0001';
    END IF;
    IF coalesce(current_setting('nissomarket.actor_user_id', true),'') = '' THEN
      RAISE EXCEPTION 'ACTOR_REQUIRED' USING ERRCODE = 'P0001';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.orders_after_status()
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
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    v_actor := nullif(current_setting('nissomarket.actor_user_id', true),'')::uuid;
    v_reason := nullif(current_setting('nissomarket.reason', true),'');
    v_request := nullif(current_setting('nissomarket.request_id', true),'');
    INSERT INTO public.order_status_history(order_id, from_status, to_status, actor_user_id, reason)
    VALUES (NEW.id, OLD.status, NEW.status, v_actor, v_reason);
    INSERT INTO public.audit_logs(store_id, actor_user_id, action, entity_type, entity_id, "before", "after", request_id)
    VALUES (NEW.store_id, v_actor, 'order.status', 'order', NEW.id::text,
            jsonb_build_object('status', OLD.status), jsonb_build_object('status', NEW.status), v_request);
  END IF;
  RETURN NEW;
END;
$$;

-- Payment guards.
CREATE OR REPLACE FUNCTION public.payments_before_insert()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF session_user = 'nissomarket_app' AND NEW.status NOT IN ('pending','authorized') THEN
    RAISE EXCEPTION 'INVALID_INITIAL_PAYMENT_STATUS' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.payments_before_status()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF NOT public.payment_transition_allowed(OLD.status, NEW.status) THEN
      RAISE EXCEPTION 'INVALID_TRANSITION' USING ERRCODE = 'P0001';
    END IF;
    IF coalesce(current_setting('nissomarket.actor_user_id', true),'') = '' THEN
      RAISE EXCEPTION 'ACTOR_REQUIRED' USING ERRCODE = 'P0001';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.payments_after_status()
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
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    v_actor := nullif(current_setting('nissomarket.actor_user_id', true),'')::uuid;
    v_reason := nullif(current_setting('nissomarket.reason', true),'');
    v_request := nullif(current_setting('nissomarket.request_id', true),'');
    INSERT INTO public.payment_status_history(store_id, payment_id, from_status, to_status, actor_user_id, reason)
    VALUES (NEW.store_id, NEW.id, OLD.status, NEW.status, v_actor, v_reason);
    INSERT INTO public.audit_logs(store_id, actor_user_id, action, entity_type, entity_id, "before", "after", request_id)
    VALUES (NEW.store_id, v_actor, 'payment.status', 'payment', NEW.id::text,
            jsonb_build_object('status', OLD.status), jsonb_build_object('status', NEW.status), v_request);
  END IF;
  RETURN NEW;
END;
$$;

-- Reservation guards (audit only; inventory movements are written by the service).
CREATE OR REPLACE FUNCTION public.reservations_before_status()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF NOT public.reservation_transition_allowed(OLD.status, NEW.status) THEN
      RAISE EXCEPTION 'INVALID_TRANSITION' USING ERRCODE = 'P0001';
    END IF;
    IF coalesce(current_setting('nissomarket.actor_user_id', true),'') = '' THEN
      RAISE EXCEPTION 'ACTOR_REQUIRED' USING ERRCODE = 'P0001';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.reservations_after_status()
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
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    v_actor := nullif(current_setting('nissomarket.actor_user_id', true),'')::uuid;
    v_reason := nullif(current_setting('nissomarket.reason', true),'');
    v_request := nullif(current_setting('nissomarket.request_id', true),'');
    INSERT INTO public.audit_logs(store_id, actor_user_id, action, entity_type, entity_id, "before", "after", request_id)
    VALUES (NEW.store_id, v_actor, 'reservation.status', 'stock_reservation', NEW.id::text,
            jsonb_build_object('status', OLD.status), jsonb_build_object('status', NEW.status), v_request);
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS orders_before_insert ON public.orders;
CREATE TRIGGER orders_before_insert BEFORE INSERT ON public.orders
FOR EACH ROW EXECUTE FUNCTION public.orders_before_insert();
DROP TRIGGER IF EXISTS orders_before_status ON public.orders;
CREATE TRIGGER orders_before_status BEFORE UPDATE OF status ON public.orders
FOR EACH ROW EXECUTE FUNCTION public.orders_before_status();
DROP TRIGGER IF EXISTS orders_after_status ON public.orders;
CREATE TRIGGER orders_after_status AFTER UPDATE OF status ON public.orders
FOR EACH ROW EXECUTE FUNCTION public.orders_after_status();

DROP TRIGGER IF EXISTS payments_before_insert ON public.payments;
CREATE TRIGGER payments_before_insert BEFORE INSERT ON public.payments
FOR EACH ROW EXECUTE FUNCTION public.payments_before_insert();
DROP TRIGGER IF EXISTS payments_before_status ON public.payments;
CREATE TRIGGER payments_before_status BEFORE UPDATE OF status ON public.payments
FOR EACH ROW EXECUTE FUNCTION public.payments_before_status();
DROP TRIGGER IF EXISTS payments_after_status ON public.payments;
CREATE TRIGGER payments_after_status AFTER UPDATE OF status ON public.payments
FOR EACH ROW EXECUTE FUNCTION public.payments_after_status();

DROP TRIGGER IF EXISTS reservations_before_status ON public.stock_reservations;
CREATE TRIGGER reservations_before_status BEFORE UPDATE OF status ON public.stock_reservations
FOR EACH ROW EXECUTE FUNCTION public.reservations_before_status();
DROP TRIGGER IF EXISTS reservations_after_status ON public.stock_reservations;
CREATE TRIGGER reservations_after_status AFTER UPDATE OF status ON public.stock_reservations
FOR EACH ROW EXECUTE FUNCTION public.reservations_after_status();

DROP TRIGGER IF EXISTS order_items_immutable_update ON public.order_items;
CREATE TRIGGER order_items_immutable_update BEFORE UPDATE ON public.order_items
FOR EACH ROW EXECUTE FUNCTION public.prevent_mutation();
DROP TRIGGER IF EXISTS order_items_immutable_delete ON public.order_items;
CREATE TRIGGER order_items_immutable_delete BEFORE DELETE ON public.order_items
FOR EACH ROW EXECUTE FUNCTION public.prevent_mutation();

ALTER FUNCTION public.app_assert_caller() OWNER TO nissomarket_owner;
ALTER FUNCTION public.app_has_permission(uuid,uuid,text) OWNER TO nissomarket_owner;
ALTER FUNCTION public.order_transition_allowed(text,text) OWNER TO nissomarket_owner;
ALTER FUNCTION public.payment_transition_allowed(text,text) OWNER TO nissomarket_owner;
ALTER FUNCTION public.refund_transition_allowed(text,text) OWNER TO nissomarket_owner;
ALTER FUNCTION public.reservation_transition_allowed(text,text) OWNER TO nissomarket_owner;
ALTER FUNCTION public.app_set_transition_context(uuid,text,text) OWNER TO nissomarket_owner;
ALTER FUNCTION public.app_transition_order(uuid,text,uuid,text,text) OWNER TO nissomarket_owner;
ALTER FUNCTION public.app_transition_payment(uuid,text,uuid,text,text) OWNER TO nissomarket_owner;
ALTER FUNCTION public.app_transition_reservation(uuid,text,uuid,text,text) OWNER TO nissomarket_owner;
ALTER FUNCTION public.orders_before_insert() OWNER TO nissomarket_owner;
ALTER FUNCTION public.orders_before_status() OWNER TO nissomarket_owner;
ALTER FUNCTION public.orders_after_status() OWNER TO nissomarket_owner;
ALTER FUNCTION public.payments_before_insert() OWNER TO nissomarket_owner;
ALTER FUNCTION public.payments_before_status() OWNER TO nissomarket_owner;
ALTER FUNCTION public.payments_after_status() OWNER TO nissomarket_owner;
ALTER FUNCTION public.reservations_before_status() OWNER TO nissomarket_owner;
ALTER FUNCTION public.reservations_after_status() OWNER TO nissomarket_owner;

REVOKE ALL ON FUNCTION public.app_assert_caller() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.app_has_permission(uuid,uuid,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.order_transition_allowed(text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.payment_transition_allowed(text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.refund_transition_allowed(text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.reservation_transition_allowed(text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.app_set_transition_context(uuid,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.app_transition_order(uuid,text,uuid,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.app_transition_payment(uuid,text,uuid,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.app_transition_reservation(uuid,text,uuid,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.orders_before_insert() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.orders_before_status() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.orders_after_status() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.payments_before_insert() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.payments_before_status() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.payments_after_status() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.reservations_before_status() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.reservations_after_status() FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.app_transition_order(uuid,text,uuid,text,text) TO nissomarket_app;
GRANT EXECUTE ON FUNCTION public.app_transition_payment(uuid,text,uuid,text,text) TO nissomarket_app;
GRANT EXECUTE ON FUNCTION public.app_transition_reservation(uuid,text,uuid,text,text) TO nissomarket_app;
GRANT EXECUTE ON FUNCTION public.app_has_permission(uuid,uuid,text) TO nissomarket_app;
GRANT EXECUTE ON FUNCTION public.app_assert_caller() TO nissomarket_app;

-- Immutable order snapshot fields and no hard deletion.
CREATE OR REPLACE FUNCTION public.orders_protect_snapshot()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.order_number IS DISTINCT FROM OLD.order_number
     OR NEW.store_id IS DISTINCT FROM OLD.store_id
     OR NEW.customer_id IS DISTINCT FROM OLD.customer_id
     OR NEW.customer_name IS DISTINCT FROM OLD.customer_name
     OR NEW.customer_phone IS DISTINCT FROM OLD.customer_phone
     OR NEW.delivery_address IS DISTINCT FROM OLD.delivery_address
     OR NEW.fulfillment_type IS DISTINCT FROM OLD.fulfillment_type
     OR NEW.locale IS DISTINCT FROM OLD.locale
     OR NEW.currency IS DISTINCT FROM OLD.currency
     OR NEW.subtotal_minor IS DISTINCT FROM OLD.subtotal_minor
     OR NEW.discount_minor IS DISTINCT FROM OLD.discount_minor
     OR NEW.delivery_minor IS DISTINCT FROM OLD.delivery_minor
     OR NEW.total_minor IS DISTINCT FROM OLD.total_minor
     OR NEW.item_count IS DISTINCT FROM OLD.item_count
     OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key
     OR NEW.placed_at IS DISTINCT FROM OLD.placed_at THEN
    RAISE EXCEPTION 'IMMUTABLE_ORDER_SNAPSHOT' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS orders_protect_snapshot ON public.orders;
CREATE TRIGGER orders_protect_snapshot BEFORE UPDATE ON public.orders
FOR EACH ROW EXECUTE FUNCTION public.orders_protect_snapshot();
DROP TRIGGER IF EXISTS orders_prevent_delete ON public.orders;
CREATE TRIGGER orders_prevent_delete BEFORE DELETE ON public.orders
FOR EACH ROW EXECUTE FUNCTION public.prevent_mutation();

ALTER FUNCTION public.orders_protect_snapshot() OWNER TO nissomarket_owner;
REVOKE ALL ON FUNCTION public.orders_protect_snapshot() FROM PUBLIC;
