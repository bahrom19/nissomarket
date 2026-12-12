-- Two-phase failure accounting:
--   attempt_count = in-flight reservations (short preflight transaction)
--   failure_count = finalized authentication failures (only real failures)
-- Successful login releases its reservation and clears account failures; it
-- never increments failure_count. Emergency row locks are only held in short
-- preflight/finalization transactions, never during Argon2.

ALTER TABLE public.auth_rate_limits
  ADD COLUMN IF NOT EXISTS failure_count integer NOT NULL DEFAULT 0;
ALTER TABLE public.auth_rate_limits
  ADD CONSTRAINT auth_rate_limit_failure_nonnegative CHECK (failure_count >= 0);

CREATE OR REPLACE FUNCTION public.auth_rate_limit_reserve(
  p_scope text, p_identifier text, p_limit integer,
  p_window_seconds integer, p_lock_seconds integer
) RETURNS TABLE(allowed boolean, locked_until timestamptz, attempt_count integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_locked timestamptz; v_count integer; v_window timestamptz;
BEGIN
  IF p_scope NOT IN ('account','ip','emergency') OR p_limit < 1 OR p_window_seconds < 1 OR p_lock_seconds < 1 THEN
    RAISE EXCEPTION 'AUTH_RATE_LIMIT_INVALID' USING ERRCODE = 'P0001';
  END IF;
  INSERT INTO public.auth_rate_limits(scope, identifier) VALUES (p_scope, p_identifier)
  ON CONFLICT (scope, identifier) DO NOTHING;
  SELECT r.locked_until, r.attempt_count, r.window_start INTO v_locked, v_count, v_window
  FROM public.auth_rate_limits r WHERE r.scope = p_scope AND r.identifier = p_identifier FOR UPDATE;
  IF v_locked IS NOT NULL AND v_locked > now() THEN
    RETURN QUERY SELECT false, v_locked, v_count; RETURN;
  END IF;
  IF (v_locked IS NOT NULL AND v_locked <= now())
     OR (v_window IS NOT NULL AND v_window < now() - make_interval(secs => p_window_seconds)) THEN
    UPDATE public.auth_rate_limits AS r
    SET window_start = now(), attempt_count = 0, failure_count = 0, locked_until = NULL, updated_at = now()
    WHERE r.scope = p_scope AND r.identifier = p_identifier;
    v_locked := NULL; v_count := 0;
  END IF;
  IF v_count >= p_limit THEN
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

DROP FUNCTION IF EXISTS public.auth_rate_limit_status(text,text);
CREATE OR REPLACE FUNCTION public.auth_rate_limit_status(
  p_scope text, p_identifier text
) RETURNS TABLE(locked_until timestamptz, attempt_count integer, failure_count integer)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT r.locked_until, r.attempt_count, r.failure_count
  FROM public.auth_rate_limits r
  WHERE r.scope = p_scope AND r.identifier = p_identifier;
$$;

CREATE OR REPLACE FUNCTION public.auth_rate_limit_success(
  p_scope text, p_identifier text, p_clear_failures boolean
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  UPDATE public.auth_rate_limits AS r
  SET attempt_count = greatest(r.attempt_count - 1, 0),
      failure_count = CASE WHEN p_clear_failures THEN 0 ELSE r.failure_count END,
      updated_at = now()
  WHERE r.scope = p_scope AND r.identifier = p_identifier;
END;
$$;

CREATE OR REPLACE FUNCTION public.auth_rate_limit_fail_attempt(
  p_scope text, p_identifier text, p_limit integer, p_lock_seconds integer
) RETURNS timestamptz
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_locked timestamptz; v_failures integer;
BEGIN
  UPDATE public.auth_rate_limits AS r
  SET attempt_count = greatest(r.attempt_count - 1, 0),
      failure_count = r.failure_count + 1,
      updated_at = now()
  WHERE r.scope = p_scope AND r.identifier = p_identifier
  RETURNING r.failure_count, r.locked_until INTO v_failures, v_locked;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF v_failures >= p_limit AND (v_locked IS NULL OR v_locked <= now()) THEN
    UPDATE public.auth_rate_limits AS r
    SET locked_until = now() + make_interval(secs => p_lock_seconds), updated_at = now()
    WHERE r.scope = p_scope AND r.identifier = p_identifier
    RETURNING r.locked_until INTO v_locked;
  END IF;
  RETURN v_locked;
END;
$$;

CREATE OR REPLACE FUNCTION public.auth_rate_limit_cleanup(
  p_retention_days integer DEFAULT 30,
  p_batch integer DEFAULT 1000
) RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_count integer;
BEGIN
  IF p_retention_days < 1 OR p_batch < 1 OR p_batch > 10000 THEN
    RAISE EXCEPTION 'AUTH_CLEANUP_INVALID' USING ERRCODE = 'P0001';
  END IF;
  -- Recover in-flight reservations left by a crashed process; this never
  -- touches finalized failure_count.
  UPDATE public.auth_rate_limits
  SET attempt_count = 0, updated_at = now()
  WHERE updated_at < now() - interval '10 minutes'
    AND attempt_count > 0
    AND (locked_until IS NULL OR locked_until <= now());
  DELETE FROM public.auth_rate_limits
  WHERE ctid IN (
    SELECT ctid FROM public.auth_rate_limits
    WHERE updated_at < now() - make_interval(days => p_retention_days)
      AND (locked_until IS NULL OR locked_until < now())
      AND attempt_count = 0 AND failure_count = 0
    LIMIT p_batch
  );
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;

ALTER FUNCTION public.auth_rate_limit_status(text,text) OWNER TO nissomarket_owner;
ALTER FUNCTION public.auth_rate_limit_success(text,text,boolean) OWNER TO nissomarket_owner;
ALTER FUNCTION public.auth_rate_limit_fail_attempt(text,text,integer,integer) OWNER TO nissomarket_owner;
ALTER FUNCTION public.auth_rate_limit_cleanup(integer,integer) OWNER TO nissomarket_owner;
REVOKE ALL ON FUNCTION public.auth_rate_limit_status(text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.auth_rate_limit_success(text,text,boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.auth_rate_limit_fail_attempt(text,text,integer,integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.auth_rate_limit_cleanup(integer,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.auth_rate_limit_status(text,text) TO nissomarket_auth;
GRANT EXECUTE ON FUNCTION public.auth_rate_limit_success(text,text,boolean) TO nissomarket_auth;
GRANT EXECUTE ON FUNCTION public.auth_rate_limit_fail_attempt(text,text,integer,integer) TO nissomarket_auth;
GRANT EXECUTE ON FUNCTION public.auth_rate_limit_cleanup(integer,integer) TO nissomarket_auth;
