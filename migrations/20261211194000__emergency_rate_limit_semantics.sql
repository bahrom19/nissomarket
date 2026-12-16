-- Reservation-based failure accounting for login.
-- Attempts reserve capacity before credential verification; successful logins
-- release their reservation, failed logins finalize it. Account lockout is
-- checked before emergency capacity is reserved, so locked accounts cannot
-- consume emergency capacity.

CREATE OR REPLACE FUNCTION public.auth_rate_limit_status(
  p_scope text, p_identifier text
) RETURNS TABLE(locked_until timestamptz, attempt_count integer)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT r.locked_until, r.attempt_count
  FROM public.auth_rate_limits r
  WHERE r.scope = p_scope AND r.identifier = p_identifier;
$$;

CREATE OR REPLACE FUNCTION public.auth_rate_limit_reserve(
  p_scope text, p_identifier text, p_limit integer,
  p_window_seconds integer, p_lock_seconds integer
) RETURNS TABLE(allowed boolean, locked_until timestamptz, attempt_count integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_locked timestamptz;
  v_count integer;
  v_window timestamptz;
BEGIN
  IF p_scope NOT IN ('account','ip','emergency') OR p_limit < 1 OR p_window_seconds < 1 OR p_lock_seconds < 1 THEN
    RAISE EXCEPTION 'AUTH_RATE_LIMIT_INVALID' USING ERRCODE = 'P0001';
  END IF;
  INSERT INTO public.auth_rate_limits(scope, identifier)
  VALUES (p_scope, p_identifier)
  ON CONFLICT (scope, identifier) DO NOTHING;
  SELECT locked_until, attempt_count, window_start
    INTO v_locked, v_count, v_window
  FROM public.auth_rate_limits
  WHERE scope = p_scope AND identifier = p_identifier
  FOR UPDATE;

  IF v_locked IS NOT NULL AND v_locked > now() THEN
    RETURN QUERY SELECT false, v_locked, v_count;
    RETURN;
  END IF;
  IF (v_locked IS NOT NULL AND v_locked <= now())
     OR (v_window IS NOT NULL AND v_window < now() - make_interval(secs => p_window_seconds)) THEN
    UPDATE public.auth_rate_limits
    SET window_start = now(), attempt_count = 0, locked_until = NULL, updated_at = now()
    WHERE scope = p_scope AND identifier = p_identifier;
    v_locked := NULL; v_count := 0;
  END IF;
  IF v_count >= p_limit THEN
    RETURN QUERY SELECT false, NULL::timestamptz, v_count;
    RETURN;
  END IF;

  UPDATE public.auth_rate_limits
  SET attempt_count = attempt_count + 1, updated_at = now()
  WHERE scope = p_scope AND identifier = p_identifier
  RETURNING attempt_count, locked_until INTO v_count, v_locked;
  RETURN QUERY SELECT true, v_locked, v_count;
END;
$$;

CREATE OR REPLACE FUNCTION public.auth_rate_limit_release(
  p_scope text, p_identifier text
) RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_count integer;
BEGIN
  UPDATE public.auth_rate_limits
  SET attempt_count = greatest(attempt_count - 1, 0), updated_at = now()
  WHERE scope = p_scope AND identifier = p_identifier
  RETURNING attempt_count INTO v_count;
  RETURN coalesce(v_count, 0);
END;
$$;

CREATE OR REPLACE FUNCTION public.auth_rate_limit_fail(
  p_scope text, p_identifier text, p_limit integer, p_lock_seconds integer
) RETURNS timestamptz
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_locked timestamptz; v_count integer;
BEGIN
  SELECT locked_until, attempt_count INTO v_locked, v_count
  FROM public.auth_rate_limits
  WHERE scope = p_scope AND identifier = p_identifier
  FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF v_count >= p_limit AND (v_locked IS NULL OR v_locked <= now()) THEN
    UPDATE public.auth_rate_limits
    SET locked_until = now() + make_interval(secs => p_lock_seconds), updated_at = now()
    WHERE scope = p_scope AND identifier = p_identifier
    RETURNING locked_until INTO v_locked;
  END IF;
  RETURN v_locked;
END;
$$;

ALTER FUNCTION public.auth_rate_limit_status(text,text) OWNER TO nissomarket_owner;
ALTER FUNCTION public.auth_rate_limit_reserve(text,text,integer,integer,integer) OWNER TO nissomarket_owner;
ALTER FUNCTION public.auth_rate_limit_release(text,text) OWNER TO nissomarket_owner;
ALTER FUNCTION public.auth_rate_limit_fail(text,text,integer,integer) OWNER TO nissomarket_owner;
REVOKE ALL ON FUNCTION public.auth_rate_limit_status(text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.auth_rate_limit_reserve(text,text,integer,integer,integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.auth_rate_limit_release(text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.auth_rate_limit_fail(text,text,integer,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.auth_rate_limit_status(text,text) TO nissomarket_auth;
GRANT EXECUTE ON FUNCTION public.auth_rate_limit_reserve(text,text,integer,integer,integer) TO nissomarket_auth;
GRANT EXECUTE ON FUNCTION public.auth_rate_limit_release(text,text) TO nissomarket_auth;
GRANT EXECUTE ON FUNCTION public.auth_rate_limit_fail(text,text,integer,integer) TO nissomarket_auth;
