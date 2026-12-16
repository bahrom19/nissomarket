-- Add an explicit emergency scope, separate from account and trusted-client-IP
-- buckets, plus bounded retention cleanup for rate-limit and auth audit records.
ALTER TABLE public.auth_rate_limits DROP CONSTRAINT auth_rate_limit_scope;
ALTER TABLE public.auth_rate_limits
  ADD CONSTRAINT auth_rate_limit_scope CHECK (scope IN ('account','ip','emergency'));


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
      locked_until = CASE WHEN attempt_count + 1 >= p_limit THEN now() + make_interval(secs => p_lock_seconds) ELSE NULL END,
      updated_at = now()
  WHERE scope = p_scope AND identifier = p_identifier
  RETURNING locked_until INTO v_locked;
  RETURN v_locked;
END;
$$;

ALTER FUNCTION public.auth_rate_limit_begin(text,text,integer,integer,integer) OWNER TO nissomarket_owner;
REVOKE ALL ON FUNCTION public.auth_rate_limit_begin(text,text,integer,integer,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.auth_rate_limit_begin(text,text,integer,integer,integer) TO nissomarket_auth;

CREATE OR REPLACE FUNCTION public.auth_rate_limit_cleanup(
  p_retention_days integer DEFAULT 30,
  p_batch integer DEFAULT 1000
) RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_count integer;
BEGIN
  IF p_retention_days < 1 OR p_batch < 1 OR p_batch > 10000 THEN
    RAISE EXCEPTION 'AUTH_CLEANUP_INVALID' USING ERRCODE = 'P0001';
  END IF;
  DELETE FROM public.auth_rate_limits
  WHERE ctid IN (
    SELECT ctid FROM public.auth_rate_limits
    WHERE updated_at < now() - make_interval(days => p_retention_days)
      AND (locked_until IS NULL OR locked_until < now())
    LIMIT p_batch
  );
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;

CREATE OR REPLACE FUNCTION public.auth_event_cleanup(
  p_retention_days integer DEFAULT 90,
  p_batch integer DEFAULT 1000
) RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_count integer;
BEGIN
  IF p_retention_days < 1 OR p_batch < 1 OR p_batch > 10000 THEN
    RAISE EXCEPTION 'AUTH_CLEANUP_INVALID' USING ERRCODE = 'P0001';
  END IF;
  DELETE FROM public.auth_events
  WHERE ctid IN (
    SELECT ctid FROM public.auth_events
    WHERE created_at < now() - make_interval(days => p_retention_days)
    LIMIT p_batch
  );
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;

ALTER FUNCTION public.auth_rate_limit_cleanup(integer,integer) OWNER TO nissomarket_owner;
ALTER FUNCTION public.auth_event_cleanup(integer,integer) OWNER TO nissomarket_owner;
REVOKE ALL ON FUNCTION public.auth_rate_limit_cleanup(integer,integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.auth_event_cleanup(integer,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.auth_rate_limit_cleanup(integer,integer) TO nissomarket_auth;
GRANT EXECUTE ON FUNCTION public.auth_event_cleanup(integer,integer) TO nissomarket_auth;
