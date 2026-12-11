-- Dedicated auth-service DB identity. The general app role remains unable to read
-- password hashes, sessions or HMAC keys.
CREATE TABLE public.auth_rate_limits (
  scope text NOT NULL,
  identifier text NOT NULL,
  window_start timestamptz NOT NULL DEFAULT now(),
  attempt_count integer NOT NULL DEFAULT 0,
  locked_until timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (scope, identifier),
  CONSTRAINT auth_rate_limit_scope CHECK (scope IN ('account','ip')),
  CONSTRAINT auth_rate_limit_count CHECK (attempt_count >= 0)
);

CREATE TABLE public.auth_events (
  id bigserial PRIMARY KEY,
  event text NOT NULL,
  user_id uuid REFERENCES public.users(id) ON DELETE SET NULL,
  login text,
  ip inet,
  user_agent text,
  request_id text,
  detail jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX auth_events_user_created_idx ON public.auth_events(user_id, created_at);
CREATE INDEX auth_events_event_created_idx ON public.auth_events(event, created_at);

ALTER TABLE public.auth_rate_limits OWNER TO nissomarket_owner;
ALTER TABLE public.auth_events OWNER TO nissomarket_owner;

CREATE OR REPLACE FUNCTION public.auth_rate_limit_begin(
  p_scope text, p_identifier text, p_limit integer, p_window_seconds integer, p_lock_seconds integer
) RETURNS timestamptz
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_locked timestamptz;
  v_count integer;
BEGIN
  IF p_scope NOT IN ('account','ip') OR p_limit < 1 OR p_window_seconds < 1 OR p_lock_seconds < 1 THEN
    RAISE EXCEPTION 'AUTH_RATE_LIMIT_INVALID' USING ERRCODE = 'P0001';
  END IF;
  INSERT INTO public.auth_rate_limits(scope, identifier)
  VALUES (p_scope, p_identifier)
  ON CONFLICT (scope, identifier) DO NOTHING;
  SELECT locked_until, attempt_count INTO v_locked, v_count
  FROM public.auth_rate_limits
  WHERE scope = p_scope AND identifier = p_identifier
  FOR UPDATE;
  IF v_locked IS NOT NULL AND v_locked > now() THEN
    RETURN v_locked;
  END IF;
  IF (SELECT window_start FROM public.auth_rate_limits WHERE scope = p_scope AND identifier = p_identifier)
     < now() - make_interval(secs => p_window_seconds) THEN
    UPDATE public.auth_rate_limits
    SET window_start = now(), attempt_count = 0, locked_until = NULL, updated_at = now()
    WHERE scope = p_scope AND identifier = p_identifier;
    v_count := 0;
  END IF;
  UPDATE public.auth_rate_limits
  SET attempt_count = attempt_count + 1,
      locked_until = CASE WHEN attempt_count + 1 >= p_limit THEN now() + make_interval(secs => p_lock_seconds) ELSE NULL END,
      updated_at = now()
  WHERE scope = p_scope AND identifier = p_identifier
  RETURNING locked_until INTO v_locked;
  RETURN v_locked;
END;
$$;

CREATE OR REPLACE FUNCTION public.auth_rate_limit_clear(p_scope text, p_identifier text)
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  DELETE FROM public.auth_rate_limits WHERE scope = p_scope AND identifier = p_identifier;
$$;

ALTER FUNCTION public.auth_rate_limit_begin(text,text,integer,integer,integer) OWNER TO nissomarket_owner;
ALTER FUNCTION public.auth_rate_limit_clear(text,text) OWNER TO nissomarket_owner;
REVOKE ALL ON FUNCTION public.auth_rate_limit_begin(text,text,integer,integer,integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.auth_rate_limit_clear(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.auth_rate_limit_begin(text,text,integer,integer,integer) TO nissomarket_auth;
GRANT EXECUTE ON FUNCTION public.auth_rate_limit_clear(text,text) TO nissomarket_auth;

GRANT USAGE ON SCHEMA public TO nissomarket_auth;
GRANT SELECT ON public.users, public.sessions, public.stores, public.roles,
               public.permissions, public.role_permissions, public.user_store_roles
  TO nissomarket_auth;
GRANT INSERT, UPDATE ON public.sessions TO nissomarket_auth;
GRANT INSERT ON public.users TO nissomarket_auth;
GRANT UPDATE(password_hash, full_name, email, phone, status, is_super_admin,
             failed_login_count, locked_until, last_login_at, updated_at)
  ON public.users TO nissomarket_auth;
GRANT INSERT, DELETE ON public.user_store_roles TO nissomarket_auth;
GRANT INSERT ON public.auth_events TO nissomarket_auth;
GRANT INSERT ON public.audit_logs TO nissomarket_auth;

-- Auth service executes only the signed wrappers; it cannot update status tables.
GRANT EXECUTE ON FUNCTION public.app_signed_transition_order(text,text,uuid,text,text,text) TO nissomarket_auth;
GRANT EXECUTE ON FUNCTION public.app_signed_transition_payment(text,text,uuid,text,text,text) TO nissomarket_auth;
GRANT EXECUTE ON FUNCTION public.app_signed_transition_reservation(text,text,uuid,text,text,text) TO nissomarket_auth;
GRANT EXECUTE ON FUNCTION public.app_signed_request_refund(text,text,uuid,bigint,text,text) TO nissomarket_auth;
GRANT EXECUTE ON FUNCTION public.app_signed_transition_refund(text,text,uuid,text,text,text,text) TO nissomarket_auth;

REVOKE ALL ON public.auth_keys, public.auth_nonces, public.auth_operations FROM nissomarket_auth;
REVOKE ALL ON public.auth_keys, public.auth_nonces, public.auth_operations FROM nissomarket_app;
