-- Persisted idempotency and least-privilege application grants.
CREATE OR REPLACE FUNCTION public.app_idempotency_begin(
  p_store uuid,
  p_scope text,
  p_key text,
  p_request_hash char(64)
) RETURNS TABLE(replay boolean, state text, response_status integer, response_body jsonb, error_code text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_id uuid;
  v_hash char(64);
  v_state text;
  v_status integer;
  v_body jsonb;
  v_error text;
BEGIN
  PERFORM public.app_assert_caller();

  INSERT INTO public.idempotency_keys(store_id, scope, key, request_hash, state, expires_at)
  VALUES (p_store, p_scope, p_key, p_request_hash, 'in_progress', now() + interval '7 days')
  ON CONFLICT (store_id, scope, key) DO NOTHING
  RETURNING id INTO v_id;

  IF v_id IS NOT NULL THEN
    RETURN QUERY SELECT false, 'in_progress'::text, NULL::integer, NULL::jsonb, NULL::text;
    RETURN;
  END IF;

  SELECT k.id, k.request_hash, k.state, k.response_status, k.response_body, k.error_code
    INTO v_id, v_hash, v_state, v_status, v_body, v_error
  FROM public.idempotency_keys k
  WHERE k.store_id = p_store AND k.scope = p_scope AND k.key = p_key
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'IDEMPOTENCY_RETRY' USING ERRCODE = 'P0001';
  END IF;
  IF v_hash <> p_request_hash THEN
    RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT' USING ERRCODE = 'P0001';
  END IF;

  RETURN QUERY SELECT true, v_state, v_status, v_body, v_error;
END;
$$;

CREATE OR REPLACE FUNCTION public.app_idempotency_complete(
  p_store uuid,
  p_scope text,
  p_key text,
  p_success boolean,
  p_response_status integer,
  p_response_body jsonb,
  p_error_code text DEFAULT NULL
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM public.app_assert_caller();
  UPDATE public.idempotency_keys
  SET state = CASE WHEN p_success THEN 'completed' ELSE 'failed' END,
      response_status = p_response_status,
      response_body = p_response_body,
      error_code = p_error_code,
      completed_at = now()
  WHERE store_id = p_store AND scope = p_scope AND key = p_key
    AND state = 'in_progress';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'IDEMPOTENCY_NOT_IN_PROGRESS' USING ERRCODE = 'P0001';
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.app_cleanup_idempotency()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_count integer;
BEGIN
  PERFORM public.app_assert_caller();
  DELETE FROM public.idempotency_keys
  WHERE expires_at < now()
    AND state IN ('completed','failed')
    AND (locked_at IS NULL OR locked_at < now() - interval '1 hour');
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;

ALTER FUNCTION public.app_idempotency_begin(uuid,text,text,char) OWNER TO nissomarket_owner;
ALTER FUNCTION public.app_idempotency_complete(uuid,text,text,boolean,integer,jsonb,text) OWNER TO nissomarket_owner;
ALTER FUNCTION public.app_cleanup_idempotency() OWNER TO nissomarket_owner;
REVOKE ALL ON FUNCTION public.app_idempotency_begin(uuid,text,text,char) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.app_idempotency_complete(uuid,text,text,boolean,integer,jsonb,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.app_cleanup_idempotency() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.app_idempotency_begin(uuid,text,text,char) TO nissomarket_app;
GRANT EXECUTE ON FUNCTION public.app_idempotency_complete(uuid,text,text,boolean,integer,jsonb,text) TO nissomarket_app;
GRANT EXECUTE ON FUNCTION public.app_cleanup_idempotency() TO nissomarket_app;

-- App can read everything it needs and insert only operational rows.
GRANT SELECT ON ALL TABLES IN SCHEMA public TO nissomarket_app;
GRANT INSERT ON public.orders, public.order_items, public.payments,
                 public.stock_reservations, public.inventory_movements,
                 public.outbox_events
TO nissomarket_app;
GRANT EXECUTE ON FUNCTION public.app_set_transition_context(uuid,text,text) TO nissomarket_app;

-- No direct UPDATE/DELETE for the app role anywhere.
REVOKE UPDATE, DELETE, TRUNCATE ON ALL TABLES IN SCHEMA public FROM nissomarket_app;
REVOKE INSERT ON public.refunds, public.refund_items, public.refund_status_history,
                public.payment_status_history, public.order_status_history,
                public.audit_logs, public.idempotency_keys
FROM nissomarket_app;

-- Owner/migrator retain administrative access; app is explicit.
GRANT USAGE ON SCHEMA public TO nissomarket_app;

REVOKE ALL ON public.schema_migrations FROM nissomarket_app;
