-- Validation-only implementation of the documented refund approval protocol.
CREATE OR REPLACE FUNCTION validation_approve_refund(
  p_refund_id uuid,
  p_actor uuid,
  p_hold_seconds numeric DEFAULT 0
) RETURNS uuid
LANGUAGE plpgsql
AS $$
DECLARE
  v_store_id uuid;
  v_order_id uuid;
  v_payment_id uuid;
  v_amount bigint;
  v_status text;
  v_payment_amount bigint;
  v_already bigint;
BEGIN
  SELECT r.store_id, r.order_id, r.payment_id, r.amount_minor, r.status
    INTO v_store_id, v_order_id, v_payment_id, v_amount, v_status
  FROM refunds r
  WHERE r.id = p_refund_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'REFUND_NOT_FOUND' USING ERRCODE = 'P0001';
  END IF;
  IF v_status <> 'requested' THEN
    RAISE EXCEPTION 'REFUND_ALREADY_PROCESSED' USING ERRCODE = 'P0001';
  END IF;

  -- Serialize all refund approvals for this payment.
  SELECT amount_minor INTO v_payment_amount
  FROM payments
  WHERE id = v_payment_id AND store_id = v_store_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'PAYMENT_NOT_FOUND' USING ERRCODE = 'P0001';
  END IF;

  SELECT COALESCE(sum(amount_minor),0) INTO v_already
  FROM refunds
  WHERE payment_id = v_payment_id
    AND store_id = v_store_id
    AND status IN ('approved','processing','succeeded');

  IF v_already + v_amount > v_payment_amount THEN
    RAISE EXCEPTION 'REFUND_EXCEEDS_PAYMENT' USING ERRCODE = 'P0001';
  END IF;

  IF p_hold_seconds > 0 THEN
    PERFORM pg_sleep(p_hold_seconds);
  END IF;

  UPDATE refunds
  SET status='approved', approved_by=p_actor, updated_at=now()
  WHERE id=p_refund_id AND status='requested';

  INSERT INTO refund_status_history (
    store_id, refund_id, from_status, to_status, actor_user_id, reason
  ) VALUES (
    v_store_id, p_refund_id, 'requested', 'approved', p_actor, 'validation approval'
  );

  INSERT INTO audit_logs (
    store_id, actor_user_id, action, entity_type, entity_id, "before", "after"
  ) VALUES (
    v_store_id, p_actor, 'refund.approve', 'refund', p_refund_id::text,
    jsonb_build_object('status','requested'),
    jsonb_build_object('status','approved','amount_minor',v_amount)
  );

  RETURN p_refund_id;
END;
$$;
