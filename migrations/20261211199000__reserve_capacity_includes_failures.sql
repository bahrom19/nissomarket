-- Capacity must count finalized failures plus in-flight reservations; otherwise
-- finalizing failures lowers attempt_count and lets new concurrent attempts
-- slip past the account/emergency/IP limit.
CREATE OR REPLACE FUNCTION public.auth_rate_limit_reserve(
  p_scope text, p_identifier text, p_limit integer,
  p_window_seconds integer, p_lock_seconds integer
) RETURNS TABLE(allowed boolean, locked_until timestamptz, attempt_count integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_locked timestamptz; v_count integer; v_failures integer; v_window timestamptz;
BEGIN
  IF p_scope NOT IN ('account','ip','emergency') OR p_limit < 1 OR p_window_seconds < 1 OR p_lock_seconds < 1 THEN
    RAISE EXCEPTION 'AUTH_RATE_LIMIT_INVALID' USING ERRCODE = 'P0001';
  END IF;
  INSERT INTO public.auth_rate_limits(scope, identifier) VALUES (p_scope, p_identifier)
  ON CONFLICT (scope, identifier) DO NOTHING;
  SELECT r.locked_until, r.attempt_count, r.failure_count, r.window_start
    INTO v_locked, v_count, v_failures, v_window
  FROM public.auth_rate_limits r
  WHERE r.scope = p_scope AND r.identifier = p_identifier
  FOR UPDATE;
  IF v_locked IS NOT NULL AND v_locked > now() THEN
    RETURN QUERY SELECT false, v_locked, v_count; RETURN;
  END IF;
  IF (v_locked IS NOT NULL AND v_locked <= now())
     OR (v_window IS NOT NULL AND v_window < now() - make_interval(secs => p_window_seconds)) THEN
    UPDATE public.auth_rate_limits AS r
    SET window_start = now(), attempt_count = 0, failure_count = 0, locked_until = NULL, updated_at = now()
    WHERE r.scope = p_scope AND r.identifier = p_identifier;
    v_locked := NULL; v_count := 0; v_failures := 0;
  END IF;
  IF v_count + v_failures >= p_limit THEN
    RETURN QUERY SELECT false, NULL::timestamptz, v_count; RETURN;
  END IF;
  UPDATE public.auth_rate_limits AS r
  SET attempt_count = r.attempt_count + 1, updated_at = now()
  WHERE r.scope = p_scope AND r.identifier = p_identifier
  RETURNING r.attempt_count, r.locked_until INTO v_count, v_locked;
  RETURN QUERY SELECT true, v_locked, v_count;
END;
$$;
ALTER FUNCTION public.auth_rate_limit_reserve(text,text,integer,integer,integer) OWNER TO nissomarket_owner;
REVOKE ALL ON FUNCTION public.auth_rate_limit_reserve(text,text,integer,integer,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.auth_rate_limit_reserve(text,text,integer,integer,integer) TO nissomarket_auth;
