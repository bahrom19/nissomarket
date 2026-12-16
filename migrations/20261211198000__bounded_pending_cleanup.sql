-- Bound stale pending-reservation recovery to p_batch rows per cleanup call.
-- Only old in-flight reservations are reset; finalized failure_count, active
-- locked buckets and recent reservations are untouched.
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
  WITH stale AS (
    SELECT ctid FROM public.auth_rate_limits
    WHERE updated_at < now() - interval '10 minutes'
      AND attempt_count > 0
      AND (locked_until IS NULL OR locked_until <= now())
    LIMIT p_batch
  )
  UPDATE public.auth_rate_limits AS r
  SET attempt_count = 0
  WHERE r.ctid IN (SELECT ctid FROM stale);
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
ALTER FUNCTION public.auth_rate_limit_cleanup(integer,integer) OWNER TO nissomarket_owner;
REVOKE ALL ON FUNCTION public.auth_rate_limit_cleanup(integer,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.auth_rate_limit_cleanup(integer,integer) TO nissomarket_auth;
