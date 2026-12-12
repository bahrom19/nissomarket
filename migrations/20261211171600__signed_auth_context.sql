-- Signed Auth Context (HMAC-SHA256) for trusted actor binding.
-- The HMAC key lives in auth_keys (owner-only). The app role can verify through
-- SECURITY DEFINER wrappers but can neither read the key nor ask the database
-- to sign arbitrary contexts.

CREATE TABLE public.auth_keys (
  key_id text PRIMARY KEY,
  secret text NOT NULL,
  valid_from timestamptz NOT NULL DEFAULT now(),
  valid_until timestamptz,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT auth_keys_id_format CHECK (key_id ~ '^[A-Za-z0-9._-]{1,64}$'),
  CONSTRAINT auth_keys_secret_length CHECK (length(secret) >= 32),
  CONSTRAINT auth_keys_validity CHECK (valid_until IS NULL OR valid_until > valid_from)
);

CREATE TABLE public.auth_nonces (
  session_id uuid NOT NULL REFERENCES public.sessions(id) ON DELETE CASCADE,
  nonce text NOT NULL,
  request_id text NOT NULL,
  consumed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (session_id, nonce),
  CONSTRAINT auth_nonces_nonce_format CHECK (nonce ~ '^[A-Za-z0-9._-]{8,128}$'),
  CONSTRAINT auth_nonces_request_format CHECK (request_id ~ '^[A-Za-z0-9._:-]{8,128}$')
);

CREATE TABLE public.auth_operations (
  request_id text PRIMARY KEY,
  session_id uuid NOT NULL REFERENCES public.sessions(id) ON DELETE CASCADE,
  actor_id uuid NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
  store_id uuid NOT NULL REFERENCES public.stores(id) ON DELETE CASCADE,
  operation text NOT NULL,
  request_hash char(64) NOT NULL,
  response jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.auth_keys OWNER TO nissomarket_owner;
ALTER TABLE public.auth_nonces OWNER TO nissomarket_owner;
ALTER TABLE public.auth_operations OWNER TO nissomarket_owner;

-- App never sees HMAC keys, nonces, operation responses, session secrets or
-- password hashes. It only gets the safe user projection and signed wrappers.
REVOKE ALL ON public.auth_keys, public.auth_nonces, public.auth_operations FROM nissomarket_app;
REVOKE ALL ON public.sessions FROM nissomarket_app;
REVOKE ALL ON public.users FROM nissomarket_app;
GRANT SELECT (id, email, phone, full_name, status, is_super_admin, last_login_at)
  ON public.users TO nissomarket_app;

-- Constant-time hex comparison to avoid early-exit signature comparisons.
CREATE OR REPLACE FUNCTION public.auth_timing_safe_equal(p_left text, p_right text)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_a bytea;
  v_b bytea;
  v_diff integer := 0;
  v_i integer;
BEGIN
  IF p_left IS NULL OR p_right IS NULL
     OR p_left !~ '^[0-9a-f]{64}$' OR p_right !~ '^[0-9a-f]{64}$' THEN
    RETURN false;
  END IF;
  v_a := decode(p_left, 'hex');
  v_b := decode(p_right, 'hex');
  IF length(v_a) <> length(v_b) THEN
    RETURN false;
  END IF;
  FOR v_i IN 0..length(v_a) - 1 LOOP
    v_diff := v_diff | (get_byte(v_a, v_i) # get_byte(v_b, v_i));
  END LOOP;
  RETURN v_diff = 0;
END;
$$;

ALTER FUNCTION public.auth_timing_safe_equal(text,text) OWNER TO nissomarket_owner;
REVOKE ALL ON FUNCTION public.auth_timing_safe_equal(text,text) FROM PUBLIC;

-- Verify canonical context:
-- v1|key_id|actor_id|store_id|session_id|issued_epoch|expires_epoch|nonce|request_id
CREATE OR REPLACE FUNCTION public.auth_verify_context(
  p_context text,
  p_signature text,
  p_lock_session boolean DEFAULT true
) RETURNS TABLE(actor_id uuid, store_id uuid, session_id uuid, request_id text,
                nonce text, key_id text, issued_at timestamptz, expires_at timestamptz)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_parts text[];
  v_key_id text;
  v_actor uuid;
  v_store uuid;
  v_session uuid;
  v_issued bigint;
  v_expires bigint;
  v_nonce text;
  v_request text;
  v_secret text;
  v_expected text;
  v_key public.auth_keys%ROWTYPE;
  v_sess public.sessions%ROWTYPE;
  v_user_status text;
BEGIN
  IF p_context IS NULL OR length(p_context) < 40 OR length(p_context) > 2048 THEN
    RAISE EXCEPTION 'AUTH_CONTEXT_MALFORMED' USING ERRCODE = 'P0001';
  END IF;
  IF p_signature IS NULL OR p_signature !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'AUTH_SIGNATURE_MALFORMED' USING ERRCODE = 'P0001';
  END IF;

  v_parts := string_to_array(p_context, '|');
  IF cardinality(v_parts) <> 9 OR v_parts[1] <> 'v1' THEN
    RAISE EXCEPTION 'AUTH_CONTEXT_MALFORMED' USING ERRCODE = 'P0001';
  END IF;
  v_key_id := v_parts[2];
  BEGIN
    v_actor := v_parts[3]::uuid;
    v_store := v_parts[4]::uuid;
    v_session := v_parts[5]::uuid;
    v_issued := v_parts[6]::bigint;
    v_expires := v_parts[7]::bigint;
  EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range THEN
    RAISE EXCEPTION 'AUTH_CONTEXT_MALFORMED' USING ERRCODE = 'P0001';
  END;
  v_nonce := v_parts[8];
  v_request := v_parts[9];
  IF v_nonce !~ '^[A-Za-z0-9._-]{8,128}$'
     OR v_request !~ '^[A-Za-z0-9._:-]{8,128}$' THEN
    RAISE EXCEPTION 'AUTH_CONTEXT_MALFORMED' USING ERRCODE = 'P0001';
  END IF;

  SELECT * INTO v_key
  FROM public.auth_keys k
  WHERE k.key_id = v_key_id
    AND k.is_active
    AND k.valid_from <= now()
    AND (k.valid_until IS NULL OR k.valid_until > now());
  IF NOT FOUND THEN
    RAISE EXCEPTION 'AUTH_KEY_INVALID' USING ERRCODE = 'P0001';
  END IF;

  v_expected := encode(public.hmac(p_context, v_key.secret, 'sha256'), 'hex');
  IF NOT public.auth_timing_safe_equal(v_expected, p_signature) THEN
    RAISE EXCEPTION 'AUTH_SIGNATURE_INVALID' USING ERRCODE = 'P0001';
  END IF;

  IF v_issued > extract(epoch FROM now())::bigint + 30
     OR v_expires <= extract(epoch FROM now())::bigint
     OR v_expires <= v_issued
     OR v_expires - v_issued > 900 THEN
    RAISE EXCEPTION 'AUTH_CONTEXT_EXPIRED' USING ERRCODE = 'P0001';
  END IF;

  IF p_lock_session THEN
    SELECT * INTO v_sess FROM public.sessions s WHERE s.id = v_session FOR UPDATE;
  ELSE
    SELECT * INTO v_sess FROM public.sessions s WHERE s.id = v_session;
  END IF;
  IF NOT FOUND
     OR v_sess.user_id <> v_actor
     OR v_sess.store_id IS DISTINCT FROM v_store
     OR v_sess.revoked_at IS NOT NULL
     OR v_sess.expires_at <= now()
     OR v_sess.expires_at < to_timestamp(v_expires) THEN
    RAISE EXCEPTION 'AUTH_SESSION_INVALID' USING ERRCODE = 'P0001';
  END IF;

  SELECT status INTO v_user_status FROM public.users u WHERE u.id = v_actor;
  IF v_user_status IS DISTINCT FROM 'active' THEN
    RAISE EXCEPTION 'AUTH_ACTOR_INACTIVE' USING ERRCODE = 'P0001';
  END IF;

  RETURN QUERY SELECT v_actor, v_store, v_session, v_request, v_nonce, v_key_id,
                      to_timestamp(v_issued), to_timestamp(v_expires);
END;
$$;

ALTER FUNCTION public.auth_verify_context(text,text,boolean) OWNER TO nissomarket_owner;
REVOKE ALL ON FUNCTION public.auth_verify_context(text,text,boolean) FROM PUBLIC;

-- Consume a nonce after an operation succeeds. Replay of the same request is
-- handled by auth_operations before this is called.
CREATE OR REPLACE FUNCTION public.auth_consume_nonce(p_session uuid, p_nonce text, p_request text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  INSERT INTO public.auth_nonces(session_id, nonce, request_id)
  VALUES (p_session, p_nonce, p_request);
EXCEPTION WHEN unique_violation THEN
  RAISE EXCEPTION 'AUTH_CONTEXT_REPLAYED' USING ERRCODE = 'P0001';
END;
$$;

ALTER FUNCTION public.auth_consume_nonce(uuid,text,text) OWNER TO nissomarket_owner;
REVOKE ALL ON FUNCTION public.auth_consume_nonce(uuid,text,text) FROM PUBLIC;

-- Canonical request hash. Kept deterministic so same request_id with different
-- payload is a conflict, not a silent replay.
CREATE OR REPLACE FUNCTION public.auth_request_hash(p_context text, p_operation text, p_payload text)
RETURNS char(64)
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT encode(public.digest(p_context || '|' || p_operation || '|' || coalesce(p_payload,''), 'sha256'), 'hex')::char(64);
$$;

ALTER FUNCTION public.auth_request_hash(text,text,text) OWNER TO nissomarket_owner;
REVOKE ALL ON FUNCTION public.auth_request_hash(text,text,text) FROM PUBLIC;

-- Signed wrappers: app never chooses actor_id/store_id/session_id.
CREATE OR REPLACE FUNCTION public.app_signed_transition_order(
  p_context text, p_signature text, p_order_id uuid, p_to_status text,
  p_reason text, p_idempotency_key text
) RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_ctx record;
  v_hash char(64);
  v_existing public.auth_operations%ROWTYPE;
  v_result text;
BEGIN
  PERFORM public.app_assert_caller();
  SELECT * INTO v_ctx FROM public.auth_verify_context(p_context, p_signature, true);
  v_hash := public.auth_request_hash(p_context, 'transition_order',
    p_order_id::text || '|' || p_to_status || '|' || coalesce(p_reason,'') || '|' || coalesce(p_idempotency_key,''));
  SELECT * INTO v_existing FROM public.auth_operations WHERE request_id = v_ctx.request_id FOR UPDATE;
  IF FOUND THEN
    IF v_existing.operation = 'transition_order' AND v_existing.request_hash = v_hash
       AND v_existing.actor_id = v_ctx.actor_id AND v_existing.store_id = v_ctx.store_id
       AND v_existing.session_id = v_ctx.session_id THEN
      RETURN v_existing.response #>> '{}';
    END IF;
    RAISE EXCEPTION 'AUTH_REQUEST_CONFLICT' USING ERRCODE = 'P0001';
  END IF;
  v_result := public.app_transition_order(p_order_id, p_to_status, v_ctx.actor_id, p_reason, v_ctx.request_id);
  INSERT INTO public.auth_operations(request_id, session_id, actor_id, store_id, operation, request_hash, response)
  VALUES (v_ctx.request_id, v_ctx.session_id, v_ctx.actor_id, v_ctx.store_id, 'transition_order', v_hash, to_jsonb(v_result));
  PERFORM public.auth_consume_nonce(v_ctx.session_id, v_ctx.nonce, v_ctx.request_id);
  RETURN v_result;
END;
$$;

CREATE OR REPLACE FUNCTION public.app_signed_transition_payment(
  p_context text, p_signature text, p_payment_id uuid, p_to_status text,
  p_reason text, p_idempotency_key text
) RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_ctx record; v_hash char(64); v_existing public.auth_operations%ROWTYPE; v_result text;
BEGIN
  PERFORM public.app_assert_caller();
  SELECT * INTO v_ctx FROM public.auth_verify_context(p_context, p_signature, true);
  v_hash := public.auth_request_hash(p_context, 'transition_payment',
    p_payment_id::text || '|' || p_to_status || '|' || coalesce(p_reason,'') || '|' || coalesce(p_idempotency_key,''));
  SELECT * INTO v_existing FROM public.auth_operations WHERE request_id = v_ctx.request_id FOR UPDATE;
  IF FOUND THEN
    IF v_existing.operation = 'transition_payment' AND v_existing.request_hash = v_hash
       AND v_existing.actor_id = v_ctx.actor_id AND v_existing.store_id = v_ctx.store_id
       AND v_existing.session_id = v_ctx.session_id THEN
      RETURN v_existing.response #>> '{}';
    END IF;
    RAISE EXCEPTION 'AUTH_REQUEST_CONFLICT' USING ERRCODE = 'P0001';
  END IF;
  v_result := public.app_transition_payment(p_payment_id, p_to_status, v_ctx.actor_id, p_reason, v_ctx.request_id);
  INSERT INTO public.auth_operations(request_id, session_id, actor_id, store_id, operation, request_hash, response)
  VALUES (v_ctx.request_id, v_ctx.session_id, v_ctx.actor_id, v_ctx.store_id, 'transition_payment', v_hash, to_jsonb(v_result));
  PERFORM public.auth_consume_nonce(v_ctx.session_id, v_ctx.nonce, v_ctx.request_id);
  RETURN v_result;
END;
$$;

CREATE OR REPLACE FUNCTION public.app_signed_transition_reservation(
  p_context text, p_signature text, p_reservation_id uuid, p_to_status text,
  p_reason text, p_idempotency_key text
) RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_ctx record; v_hash char(64); v_existing public.auth_operations%ROWTYPE; v_result text;
BEGIN
  PERFORM public.app_assert_caller();
  SELECT * INTO v_ctx FROM public.auth_verify_context(p_context, p_signature, true);
  v_hash := public.auth_request_hash(p_context, 'transition_reservation',
    p_reservation_id::text || '|' || p_to_status || '|' || coalesce(p_reason,'') || '|' || coalesce(p_idempotency_key,''));
  SELECT * INTO v_existing FROM public.auth_operations WHERE request_id = v_ctx.request_id FOR UPDATE;
  IF FOUND THEN
    IF v_existing.operation = 'transition_reservation' AND v_existing.request_hash = v_hash
       AND v_existing.actor_id = v_ctx.actor_id AND v_existing.store_id = v_ctx.store_id
       AND v_existing.session_id = v_ctx.session_id THEN
      RETURN v_existing.response #>> '{}';
    END IF;
    RAISE EXCEPTION 'AUTH_REQUEST_CONFLICT' USING ERRCODE = 'P0001';
  END IF;
  v_result := public.app_transition_reservation(p_reservation_id, p_to_status, v_ctx.actor_id, p_reason, v_ctx.request_id);
  INSERT INTO public.auth_operations(request_id, session_id, actor_id, store_id, operation, request_hash, response)
  VALUES (v_ctx.request_id, v_ctx.session_id, v_ctx.actor_id, v_ctx.store_id, 'transition_reservation', v_hash, to_jsonb(v_result));
  PERFORM public.auth_consume_nonce(v_ctx.session_id, v_ctx.nonce, v_ctx.request_id);
  RETURN v_result;
END;
$$;

CREATE OR REPLACE FUNCTION public.app_signed_request_refund(
  p_context text, p_signature text, p_payment_id uuid, p_amount_minor bigint,
  p_reason text, p_idempotency_key text
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_ctx record; v_hash char(64); v_existing public.auth_operations%ROWTYPE; v_result uuid;
BEGIN
  PERFORM public.app_assert_caller();
  SELECT * INTO v_ctx FROM public.auth_verify_context(p_context, p_signature, true);
  v_hash := public.auth_request_hash(p_context, 'request_refund',
    p_payment_id::text || '|' || p_amount_minor::text || '|' || coalesce(p_reason,'') || '|' || coalesce(p_idempotency_key,''));
  SELECT * INTO v_existing FROM public.auth_operations WHERE request_id = v_ctx.request_id FOR UPDATE;
  IF FOUND THEN
    IF v_existing.operation = 'request_refund' AND v_existing.request_hash = v_hash
       AND v_existing.actor_id = v_ctx.actor_id AND v_existing.store_id = v_ctx.store_id
       AND v_existing.session_id = v_ctx.session_id THEN
      RETURN (v_existing.response #>> '{}')::uuid;
    END IF;
    RAISE EXCEPTION 'AUTH_REQUEST_CONFLICT' USING ERRCODE = 'P0001';
  END IF;
  v_result := public.app_request_refund(p_payment_id, p_amount_minor, p_reason, p_idempotency_key, v_ctx.actor_id, v_ctx.request_id);
  INSERT INTO public.auth_operations(request_id, session_id, actor_id, store_id, operation, request_hash, response)
  VALUES (v_ctx.request_id, v_ctx.session_id, v_ctx.actor_id, v_ctx.store_id, 'request_refund', v_hash, to_jsonb(v_result));
  PERFORM public.auth_consume_nonce(v_ctx.session_id, v_ctx.nonce, v_ctx.request_id);
  RETURN v_result;
END;
$$;

CREATE OR REPLACE FUNCTION public.app_signed_transition_refund(
  p_context text, p_signature text, p_refund_id uuid, p_to_status text,
  p_reason text, p_idempotency_key text, p_provider_reference text DEFAULT NULL
) RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_ctx record; v_hash char(64); v_existing public.auth_operations%ROWTYPE; v_result text;
BEGIN
  PERFORM public.app_assert_caller();
  SELECT * INTO v_ctx FROM public.auth_verify_context(p_context, p_signature, true);
  v_hash := public.auth_request_hash(p_context, 'transition_refund',
    p_refund_id::text || '|' || p_to_status || '|' || coalesce(p_reason,'') || '|' || coalesce(p_idempotency_key,'') || '|' || coalesce(p_provider_reference,''));
  SELECT * INTO v_existing FROM public.auth_operations WHERE request_id = v_ctx.request_id FOR UPDATE;
  IF FOUND THEN
    IF v_existing.operation = 'transition_refund' AND v_existing.request_hash = v_hash
       AND v_existing.actor_id = v_ctx.actor_id AND v_existing.store_id = v_ctx.store_id
       AND v_existing.session_id = v_ctx.session_id THEN
      RETURN v_existing.response #>> '{}';
    END IF;
    RAISE EXCEPTION 'AUTH_REQUEST_CONFLICT' USING ERRCODE = 'P0001';
  END IF;
  v_result := public.app_transition_refund(p_refund_id, p_to_status, v_ctx.actor_id, p_reason, v_ctx.request_id, p_provider_reference);
  INSERT INTO public.auth_operations(request_id, session_id, actor_id, store_id, operation, request_hash, response)
  VALUES (v_ctx.request_id, v_ctx.session_id, v_ctx.actor_id, v_ctx.store_id, 'transition_refund', v_hash, to_jsonb(v_result));
  PERFORM public.auth_consume_nonce(v_ctx.session_id, v_ctx.nonce, v_ctx.request_id);
  RETURN v_result;
END;
$$;

ALTER FUNCTION public.app_signed_transition_order(text,text,uuid,text,text,text) OWNER TO nissomarket_owner;
ALTER FUNCTION public.app_signed_transition_payment(text,text,uuid,text,text,text) OWNER TO nissomarket_owner;
ALTER FUNCTION public.app_signed_transition_reservation(text,text,uuid,text,text,text) OWNER TO nissomarket_owner;
ALTER FUNCTION public.app_signed_request_refund(text,text,uuid,bigint,text,text) OWNER TO nissomarket_owner;
ALTER FUNCTION public.app_signed_transition_refund(text,text,uuid,text,text,text,text) OWNER TO nissomarket_owner;

REVOKE ALL ON FUNCTION public.app_signed_transition_order(text,text,uuid,text,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.app_signed_transition_payment(text,text,uuid,text,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.app_signed_transition_reservation(text,text,uuid,text,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.app_signed_request_refund(text,text,uuid,bigint,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.app_signed_transition_refund(text,text,uuid,text,text,text,text) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.app_signed_transition_order(text,text,uuid,text,text,text) TO nissomarket_app;
GRANT EXECUTE ON FUNCTION public.app_signed_transition_payment(text,text,uuid,text,text,text) TO nissomarket_app;
GRANT EXECUTE ON FUNCTION public.app_signed_transition_reservation(text,text,uuid,text,text,text) TO nissomarket_app;
GRANT EXECUTE ON FUNCTION public.app_signed_request_refund(text,text,uuid,bigint,text,text) TO nissomarket_app;
GRANT EXECUTE ON FUNCTION public.app_signed_transition_refund(text,text,uuid,text,text,text,text) TO nissomarket_app;

-- Legacy actor-taking functions are no longer an app entry point.
REVOKE EXECUTE ON FUNCTION public.app_transition_order(uuid,text,uuid,text,text) FROM nissomarket_app;
REVOKE EXECUTE ON FUNCTION public.app_transition_payment(uuid,text,uuid,text,text) FROM nissomarket_app;
REVOKE EXECUTE ON FUNCTION public.app_transition_reservation(uuid,text,uuid,text,text) FROM nissomarket_app;
REVOKE EXECUTE ON FUNCTION public.app_request_refund(uuid,bigint,text,text,uuid,text) FROM nissomarket_app;
REVOKE EXECUTE ON FUNCTION public.app_transition_refund(uuid,text,uuid,text,text,text) FROM nissomarket_app;
