-- Refund balance is reserved at request time. All mutations lock the payment row.
CREATE OR REPLACE FUNCTION public.refund_balance_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_payment_amount bigint;
  v_reserved bigint;
  v_status text;
BEGIN
  IF TG_OP = 'INSERT' THEN
    v_status := NEW.status;
  ELSE
    v_status := NEW.status;
  END IF;

  IF v_status NOT IN ('requested','approved','processing','succeeded') THEN
    RETURN NEW;
  END IF;

  SELECT amount_minor INTO v_payment_amount
  FROM public.payments
  WHERE id = NEW.payment_id AND store_id = NEW.store_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'PAYMENT_NOT_FOUND' USING ERRCODE = 'P0001';
  END IF;

  SELECT COALESCE(sum(amount_minor),0) INTO v_reserved
  FROM public.refunds
  WHERE payment_id = NEW.payment_id
    AND store_id = NEW.store_id
    AND status IN ('requested','approved','processing','succeeded')
    AND id IS DISTINCT FROM NEW.id;

  IF v_reserved + NEW.amount_minor > v_payment_amount THEN
    RAISE EXCEPTION 'REFUND_EXCEEDS_PAYMENT' USING ERRCODE = 'P0001';
  END IF;

  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.refunds_before_insert()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF session_user = 'nissomarket_app' THEN
    IF NEW.status <> 'requested' THEN
      RAISE EXCEPTION 'INVALID_INITIAL_REFUND_STATUS' USING ERRCODE = 'P0001';
    END IF;
    IF coalesce(current_setting('nissomarket.actor_user_id', true),'') = '' THEN
      RAISE EXCEPTION 'ACTOR_REQUIRED' USING ERRCODE = 'P0001';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.refunds_before_status()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF NOT public.refund_transition_allowed(OLD.status, NEW.status) THEN
      RAISE EXCEPTION 'INVALID_TRANSITION' USING ERRCODE = 'P0001';
    END IF;
    IF coalesce(current_setting('nissomarket.actor_user_id', true),'') = '' THEN
      RAISE EXCEPTION 'ACTOR_REQUIRED' USING ERRCODE = 'P0001';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.refunds_after_insert()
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
  v_actor := nullif(current_setting('nissomarket.actor_user_id', true),'')::uuid;
  v_reason := nullif(current_setting('nissomarket.reason', true),'');
  v_request := nullif(current_setting('nissomarket.request_id', true),'');
  INSERT INTO public.refund_status_history(store_id, refund_id, from_status, to_status, actor_user_id, reason)
  VALUES (NEW.store_id, NEW.id, NULL, NEW.status, v_actor, v_reason);
  INSERT INTO public.audit_logs(store_id, actor_user_id, action, entity_type, entity_id, "before", "after", request_id)
  VALUES (NEW.store_id, v_actor, 'refund.status', 'refund', NEW.id::text,
          NULL, jsonb_build_object('status', NEW.status, 'amount_minor', NEW.amount_minor), v_request);
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.refunds_after_status()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_actor uuid;
  v_reason text;
  v_request text;
  v_succeeded bigint;
  v_payment_amount bigint;
  v_payment_status text;
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    v_actor := nullif(current_setting('nissomarket.actor_user_id', true),'')::uuid;
    v_reason := nullif(current_setting('nissomarket.reason', true),'');
    v_request := nullif(current_setting('nissomarket.request_id', true),'');
    INSERT INTO public.refund_status_history(store_id, refund_id, from_status, to_status, actor_user_id, reason)
    VALUES (NEW.store_id, NEW.id, OLD.status, NEW.status, v_actor, v_reason);
    INSERT INTO public.audit_logs(store_id, actor_user_id, action, entity_type, entity_id, "before", "after", request_id)
    VALUES (NEW.store_id, v_actor, 'refund.status', 'refund', NEW.id::text,
            jsonb_build_object('status', OLD.status), jsonb_build_object('status', NEW.status), v_request);
  END IF;

  IF NEW.status = 'succeeded' AND OLD.status IS DISTINCT FROM 'succeeded' THEN
    SELECT amount_minor INTO v_payment_amount
    FROM public.payments WHERE id = NEW.payment_id AND store_id = NEW.store_id;

    SELECT COALESCE(sum(amount_minor),0) INTO v_succeeded
    FROM public.refunds
    WHERE payment_id = NEW.payment_id AND store_id = NEW.store_id AND status = 'succeeded';

    v_payment_status := CASE WHEN v_succeeded >= v_payment_amount THEN 'refunded' ELSE 'partially_refunded' END;
    UPDATE public.payments
    SET status = v_payment_status, updated_at = now()
    WHERE id = NEW.payment_id
      AND store_id = NEW.store_id
      AND status IS DISTINCT FROM v_payment_status;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.app_refundable_balance(p_payment_id uuid)
RETURNS TABLE(amount_minor bigint, reserved_minor bigint, succeeded_minor bigint, remaining_minor bigint)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT p.amount_minor,
         COALESCE(sum(r.amount_minor) FILTER (WHERE r.status IN ('requested','approved','processing')),0)::bigint,
         COALESCE(sum(r.amount_minor) FILTER (WHERE r.status = 'succeeded'),0)::bigint,
         p.amount_minor
           - COALESCE(sum(r.amount_minor) FILTER (WHERE r.status IN ('requested','approved','processing','succeeded')),0)::bigint
  FROM public.payments p
  LEFT JOIN public.refunds r ON r.payment_id = p.id AND r.store_id = p.store_id
  WHERE p.id = p_payment_id
  GROUP BY p.id, p.amount_minor;
$$;

CREATE OR REPLACE FUNCTION public.app_request_refund(
  p_payment_id uuid,
  p_amount_minor bigint,
  p_reason text,
  p_idempotency_key text,
  p_actor uuid,
  p_request_id text
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_store uuid;
  v_order uuid;
  v_amount bigint;
  v_currency char(3);
  v_payment_status text;
  v_remaining bigint;
  v_refund_id uuid;
BEGIN
  PERFORM public.app_assert_caller();
  SELECT store_id, order_id, amount_minor, currency, status
    INTO v_store, v_order, v_amount, v_currency, v_payment_status
  FROM public.payments
  WHERE id = p_payment_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'PAYMENT_NOT_FOUND' USING ERRCODE = 'P0001';
  END IF;
  IF v_payment_status NOT IN ('paid','partially_refunded') THEN
    RAISE EXCEPTION 'PAYMENT_NOT_REFUNDABLE' USING ERRCODE = 'P0001';
  END IF;
  IF NOT public.app_has_permission(p_actor, v_store, 'refunds.write') THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = 'P0001';
  END IF;
  IF p_amount_minor IS NULL OR p_amount_minor <= 0 THEN
    RAISE EXCEPTION 'REFUND_AMOUNT_INVALID' USING ERRCODE = 'P0001';
  END IF;

  SELECT remaining_minor INTO v_remaining
  FROM public.app_refundable_balance(p_payment_id);

  IF p_amount_minor > v_remaining THEN
    RAISE EXCEPTION 'REFUND_EXCEEDS_PAYMENT' USING ERRCODE = 'P0001';
  END IF;

  PERFORM public.app_set_transition_context(p_actor, p_reason, p_request_id);

  INSERT INTO public.refunds(
    store_id, order_id, payment_id, amount_minor, currency, reason,
    status, idempotency_key, requested_by
  ) VALUES (
    v_store, v_order, p_payment_id, p_amount_minor, v_currency, p_reason,
    'requested', p_idempotency_key, p_actor
  ) RETURNING id INTO v_refund_id;

  RETURN v_refund_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.app_transition_refund(
  p_refund_id uuid,
  p_to_status text,
  p_actor uuid,
  p_reason text,
  p_request_id text,
  p_provider_reference text DEFAULT NULL
) RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_store uuid;
  v_payment uuid;
  v_status text;
  v_permission text;
BEGIN
  PERFORM public.app_assert_caller();
  SELECT store_id, payment_id INTO v_store, v_payment
  FROM public.refunds WHERE id = p_refund_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'REFUND_NOT_FOUND' USING ERRCODE = 'P0001';
  END IF;

  -- Lock order: payment first, then refund.
  PERFORM 1 FROM public.payments WHERE id = v_payment FOR UPDATE;
  SELECT status INTO v_status
  FROM public.refunds WHERE id = p_refund_id FOR UPDATE;

  IF NOT public.refund_transition_allowed(v_status, p_to_status) THEN
    IF v_status = p_to_status THEN
      RAISE EXCEPTION 'REFUND_ALREADY_PROCESSED' USING ERRCODE = 'P0001';
    END IF;
    RAISE EXCEPTION 'INVALID_TRANSITION' USING ERRCODE = 'P0001';
  END IF;

  v_permission := CASE WHEN p_to_status = 'approved' THEN 'refunds.approve' ELSE 'refunds.write' END;
  IF NOT public.app_has_permission(p_actor, v_store, v_permission) THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = 'P0001';
  END IF;

  PERFORM public.app_set_transition_context(p_actor, p_reason, p_request_id);
  UPDATE public.refunds
  SET status = p_to_status,
      provider_reference = COALESCE(p_provider_reference, provider_reference),
      processed_at = CASE WHEN p_to_status IN ('succeeded','failed') THEN now() ELSE processed_at END,
      updated_at = now()
  WHERE id = p_refund_id;
  RETURN p_to_status;
END;
$$;

DROP TRIGGER IF EXISTS refunds_balance_guard ON public.refunds;
CREATE TRIGGER refunds_balance_guard BEFORE INSERT OR UPDATE OF amount_minor, status ON public.refunds
FOR EACH ROW EXECUTE FUNCTION public.refund_balance_guard();
DROP TRIGGER IF EXISTS refunds_before_insert ON public.refunds;
CREATE TRIGGER refunds_before_insert BEFORE INSERT ON public.refunds
FOR EACH ROW EXECUTE FUNCTION public.refunds_before_insert();
DROP TRIGGER IF EXISTS refunds_before_status ON public.refunds;
CREATE TRIGGER refunds_before_status BEFORE UPDATE OF status ON public.refunds
FOR EACH ROW EXECUTE FUNCTION public.refunds_before_status();
DROP TRIGGER IF EXISTS refunds_after_insert ON public.refunds;
CREATE TRIGGER refunds_after_insert AFTER INSERT ON public.refunds
FOR EACH ROW EXECUTE FUNCTION public.refunds_after_insert();
DROP TRIGGER IF EXISTS refunds_after_status ON public.refunds;
CREATE TRIGGER refunds_after_status AFTER UPDATE OF status ON public.refunds
FOR EACH ROW EXECUTE FUNCTION public.refunds_after_status();

ALTER FUNCTION public.refund_balance_guard() OWNER TO nissomarket_owner;
ALTER FUNCTION public.refunds_before_insert() OWNER TO nissomarket_owner;
ALTER FUNCTION public.refunds_before_status() OWNER TO nissomarket_owner;
ALTER FUNCTION public.refunds_after_insert() OWNER TO nissomarket_owner;
ALTER FUNCTION public.refunds_after_status() OWNER TO nissomarket_owner;
ALTER FUNCTION public.app_refundable_balance(uuid) OWNER TO nissomarket_owner;
ALTER FUNCTION public.app_request_refund(uuid,bigint,text,text,uuid,text) OWNER TO nissomarket_owner;
ALTER FUNCTION public.app_transition_refund(uuid,text,uuid,text,text,text) OWNER TO nissomarket_owner;

REVOKE ALL ON FUNCTION public.refund_balance_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.refunds_before_insert() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.refunds_before_status() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.refunds_after_insert() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.refunds_after_status() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.app_refundable_balance(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.app_request_refund(uuid,bigint,text,text,uuid,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.app_transition_refund(uuid,text,uuid,text,text,text) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.app_refundable_balance(uuid) TO nissomarket_app;
GRANT EXECUTE ON FUNCTION public.app_request_refund(uuid,bigint,text,text,uuid,text) TO nissomarket_app;
GRANT EXECUTE ON FUNCTION public.app_transition_refund(uuid,text,uuid,text,text,text) TO nissomarket_app;
