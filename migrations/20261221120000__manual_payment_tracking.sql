-- Phase 41.3: manual payment tracking.
-- The catalog runtime creates one pending payment with every guest/buyer order.
-- Payment status still changes only through app_transition_payment(), wrapped by
-- the signed admin operation below. The same transaction keeps the order-level
-- payment_status and the payment's paid_at in sync.

GRANT SELECT, INSERT ON public.payments TO nissomarket_catalog;

CREATE OR REPLACE FUNCTION public.app_signed_confirm_order_payment(
  p_context text,
  p_signature text,
  p_order_id uuid,
  p_reason text,
  p_idempotency_key text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_ctx record;
  v_hash char(64);
  v_existing public.auth_operations%ROWTYPE;
  v_order public.orders%ROWTYPE;
  v_payment public.payments%ROWTYPE;
  v_paid_at timestamptz := now();
  v_was_paid boolean := false;
  v_result jsonb;
BEGIN
  PERFORM public.app_assert_caller();
  SELECT * INTO v_ctx FROM public.auth_verify_context(p_context, p_signature, true);
  v_hash := public.auth_request_hash(
    p_context,
    'confirm_order_payment',
    p_order_id::text || '|' || coalesce(p_reason, '') || '|' || coalesce(p_idempotency_key, '')
  );

  SELECT * INTO v_existing
    FROM public.auth_operations
   WHERE request_id = v_ctx.request_id
   FOR UPDATE;
  IF FOUND THEN
    IF v_existing.operation = 'confirm_order_payment'
       AND v_existing.request_hash = v_hash
       AND v_existing.actor_id = v_ctx.actor_id
       AND v_existing.store_id = v_ctx.store_id
       AND v_existing.session_id = v_ctx.session_id THEN
      RETURN v_existing.response;
    END IF;
    RAISE EXCEPTION 'AUTH_REQUEST_CONFLICT' USING ERRCODE = 'P0001';
  END IF;

  IF NOT public.app_has_permission(v_ctx.actor_id, v_ctx.store_id, 'payments.write') THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = 'P0001';
  END IF;

  SELECT * INTO v_order
    FROM public.orders
   WHERE id = p_order_id AND store_id = v_ctx.store_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ORDER_NOT_FOUND' USING ERRCODE = 'P0001';
  END IF;

  SELECT * INTO v_payment
    FROM public.payments
   WHERE order_id = p_order_id AND store_id = v_order.store_id
   ORDER BY created_at DESC, id DESC
   LIMIT 1
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'PAYMENT_NOT_FOUND' USING ERRCODE = 'P0001';
  END IF;

  v_was_paid := v_payment.status = 'paid';

  IF v_payment.status <> 'paid' THEN
    IF v_order.status IN ('cancelled', 'expired') THEN
      RAISE EXCEPTION 'ORDER_NOT_PAYABLE' USING ERRCODE = 'P0001';
    END IF;
    IF v_payment.status NOT IN ('pending', 'authorized') THEN
      RAISE EXCEPTION 'PAYMENT_NOT_PAYABLE' USING ERRCODE = 'P0001';
    END IF;
    PERFORM public.app_transition_payment(
      v_payment.id, 'paid', v_ctx.actor_id, coalesce(p_reason, ''), v_ctx.request_id
    );
    UPDATE public.payments
       SET paid_at = coalesce(paid_at, v_paid_at), updated_at = now()
     WHERE id = v_payment.id;
  ELSIF v_order.payment_status <> 'paid' THEN
    UPDATE public.payments
       SET paid_at = coalesce(paid_at, v_paid_at), updated_at = now()
     WHERE id = v_payment.id;
  END IF;

  IF v_order.payment_status <> 'paid' THEN
    UPDATE public.orders
       SET payment_status = 'paid', version = version + 1, updated_at = now()
     WHERE id = v_order.id;
  END IF;

  SELECT * INTO v_payment FROM public.payments WHERE id = v_payment.id;
  SELECT * INTO v_order FROM public.orders WHERE id = v_order.id;

  v_result := jsonb_build_object(
    'orderId', v_order.id,
    'paymentId', v_payment.id,
    'paymentMethod', v_payment.method,
    'paymentStatus', v_payment.status,
    'orderPaymentStatus', v_order.payment_status,
    'paidAt', v_payment.paid_at,
    'replayed', v_was_paid
  );

  INSERT INTO public.auth_operations(
    request_id, session_id, actor_id, store_id, operation, request_hash, response
  ) VALUES (
    v_ctx.request_id, v_ctx.session_id, v_ctx.actor_id, v_ctx.store_id,
    'confirm_order_payment', v_hash, v_result
  );
  PERFORM public.auth_consume_nonce(v_ctx.session_id, v_ctx.nonce, v_ctx.request_id);
  RETURN v_result;
END;
$$;

ALTER FUNCTION public.app_signed_confirm_order_payment(text,text,uuid,text,text) OWNER TO nissomarket_owner;
REVOKE ALL ON FUNCTION public.app_signed_confirm_order_payment(text,text,uuid,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.app_signed_confirm_order_payment(text,text,uuid,text,text) TO nissomarket_auth;
