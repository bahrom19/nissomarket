-- Forward fix: allow the attempt that reaches the threshold to be verified
-- (so a correct password is not rejected before Argon2 verification); the next
-- attempt is blocked. Replaces only the function body from 20261211192000.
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
  IF p_scope NOT IN ('account','ip','emergency') OR p_limit < 1 OR p_window_seconds < 1 OR p_lock_seconds < 1 THEN
    RAISE EXCEPTION 'AUTH_RATE_LIMIT_INVALID' USING ERRCODE = 'P0001';
  END IF;
  INSERT INTO public.auth_rate_limits(scope, identifier)
  VALUES (p_scope, p_identifier)
  ON CONFLICT (scope, identifier) DO NOTHING;
  SELECT locked_until, attempt_count INTO v_locked, v_count
  FROM public.auth_rate_limits
  WHERE scope = p_scope AND identifier = p_identifier
  FOR UPDATE;
  -- A lock that has expired starts a fresh counter; otherwise a single old
  -- attempt would immediately re-lock the account forever.
  IF v_locked IS NOT NULL AND v_locked <= now() THEN
    UPDATE public.auth_rate_limits
    SET window_start = now(), attempt_count = 0, locked_until = NULL, updated_at = now()
    WHERE scope = p_scope AND identifier = p_identifier;
    v_locked := NULL;
    v_count := 0;
  END IF;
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
      locked_until = CASE WHEN attempt_count + 1 > p_limit THEN now() + make_interval(secs => p_lock_seconds) ELSE NULL END,
      updated_at = now()
  WHERE scope = p_scope AND identifier = p_identifier
  RETURNING locked_until INTO v_locked;
  RETURN v_locked;
END;
$$;

ALTER FUNCTION public.auth_rate_limit_begin(text,text,integer,integer,integer) OWNER TO nissomarket_owner;
REVOKE ALL ON FUNCTION public.auth_rate_limit_begin(text,text,integer,integer,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.auth_rate_limit_begin(text,text,integer,integer,integer) TO nissomarket_auth;
