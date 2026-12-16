-- Request-specific pending reservations with leases. The aggregate
-- attempt_count remains a compatibility/counter cache, but capacity and
-- cleanup use individual reservation rows, not updated_at age.

CREATE TABLE public.auth_rate_limit_reservations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  scope text NOT NULL CHECK (scope IN ('account','ip','emergency')),
  identifier text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  lease_expires_at timestamptz NOT NULL,
  finalized_at timestamptz,
  outcome text CHECK (outcome IN ('failed','succeeded','released'))
);
CREATE INDEX auth_rate_limit_reservations_active_lease
  ON public.auth_rate_limit_reservations (lease_expires_at)
  WHERE finalized_at IS NULL;
CREATE INDEX auth_rate_limit_reservations_bucket_active
  ON public.auth_rate_limit_reservations (scope, identifier, lease_expires_at)
  WHERE finalized_at IS NULL;
CREATE INDEX auth_rate_limit_reservations_finalized
  ON public.auth_rate_limit_reservations (finalized_at)
  WHERE finalized_at IS NOT NULL;

REVOKE ALL ON TABLE public.auth_rate_limit_reservations FROM PUBLIC;
REVOKE ALL ON TABLE public.auth_rate_limit_reservations FROM nissomarket_app;
REVOKE ALL ON TABLE public.auth_rate_limit_reservations FROM nissomarket_auth;

CREATE OR REPLACE FUNCTION public.auth_rate_limit_reserve_lease(
  p_scope text, p_identifier text, p_limit integer,
  p_window_seconds integer, p_lock_seconds integer, p_lease_seconds integer
) RETURNS TABLE(allowed boolean, reservation_id uuid, locked_until timestamptz, attempt_count integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_locked timestamptz; v_count integer; v_failures integer; v_window timestamptz;
        v_active integer; v_id uuid;
BEGIN
  IF p_scope NOT IN ('account','ip','emergency') OR p_limit < 1
     OR p_window_seconds < 1 OR p_lock_seconds < 1 OR p_lease_seconds < 1 THEN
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
    RETURN QUERY SELECT false, NULL::uuid, v_locked, v_count; RETURN;
  END IF;
  IF (v_locked IS NOT NULL AND v_locked <= now())
     OR (v_window IS NOT NULL AND v_window < now() - make_interval(secs => p_window_seconds)) THEN
    UPDATE public.auth_rate_limits AS r
    SET window_start = now(), attempt_count = 0, failure_count = 0, locked_until = NULL, updated_at = now()
    WHERE r.scope = p_scope AND r.identifier = p_identifier;
    v_locked := NULL; v_count := 0; v_failures := 0;
  END IF;
  SELECT count(*)::integer INTO v_active
  FROM public.auth_rate_limit_reservations rr
  WHERE rr.scope = p_scope AND rr.identifier = p_identifier
    AND rr.finalized_at IS NULL AND rr.lease_expires_at > now();
  IF v_active + v_failures >= p_limit THEN
    RETURN QUERY SELECT false, NULL::uuid, NULL::timestamptz, v_count; RETURN;
  END IF;
  INSERT INTO public.auth_rate_limit_reservations(scope, identifier, lease_expires_at)
  VALUES (p_scope, p_identifier, now() + make_interval(secs => p_lease_seconds))
  RETURNING id INTO v_id;
  UPDATE public.auth_rate_limits AS r
  SET attempt_count = v_active + 1, updated_at = now()
  WHERE r.scope = p_scope AND r.identifier = p_identifier;
  RETURN QUERY SELECT true, v_id, v_locked, v_active + 1;
END;
$$;

CREATE OR REPLACE FUNCTION public.auth_rate_limit_heartbeat(
  p_ids uuid[], p_lease_seconds integer
) RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_count integer;
BEGIN
  IF p_lease_seconds < 1 THEN
    RAISE EXCEPTION 'AUTH_RATE_LIMIT_INVALID' USING ERRCODE = 'P0001';
  END IF;
  WITH refreshed AS (
    UPDATE public.auth_rate_limit_reservations r
    SET lease_expires_at = now() + make_interval(secs => p_lease_seconds)
    WHERE r.id = ANY(p_ids) AND r.finalized_at IS NULL AND r.lease_expires_at > now()
    RETURNING r.id
  )
  SELECT count(*)::integer INTO v_count FROM refreshed;
  RETURN v_count;
END;
$$;

CREATE OR REPLACE FUNCTION public.auth_rate_limit_finalize_failure(
  p_id uuid, p_limit integer, p_lock_seconds integer
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE r public.auth_rate_limit_reservations%ROWTYPE; v_failures integer; v_locked timestamptz;
BEGIN
  SELECT * INTO r FROM public.auth_rate_limit_reservations
  WHERE id = p_id FOR UPDATE;
  IF NOT FOUND OR r.finalized_at IS NOT NULL OR r.lease_expires_at <= now() THEN
    RETURN false;
  END IF;
  PERFORM 1 FROM public.auth_rate_limits b
  WHERE b.scope = r.scope AND b.identifier = r.identifier FOR UPDATE;
  UPDATE public.auth_rate_limit_reservations
  SET finalized_at = now(), outcome = 'failed' WHERE id = p_id;
  UPDATE public.auth_rate_limits b
  SET attempt_count = greatest(b.attempt_count - 1, 0),
      failure_count = b.failure_count + 1,
      updated_at = now()
  WHERE b.scope = r.scope AND b.identifier = r.identifier
  RETURNING b.failure_count, b.locked_until INTO v_failures, v_locked;
  IF v_failures >= p_limit AND (v_locked IS NULL OR v_locked <= now()) THEN
    UPDATE public.auth_rate_limits b
    SET locked_until = now() + make_interval(secs => p_lock_seconds), updated_at = now()
    WHERE b.scope = r.scope AND b.identifier = r.identifier;
  END IF;
  RETURN true;
END;
$$;

CREATE OR REPLACE FUNCTION public.auth_rate_limit_finalize_success(
  p_id uuid, p_clear_failures boolean
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE r public.auth_rate_limit_reservations%ROWTYPE;
BEGIN
  SELECT * INTO r FROM public.auth_rate_limit_reservations
  WHERE id = p_id FOR UPDATE;
  IF NOT FOUND OR r.finalized_at IS NOT NULL OR r.lease_expires_at <= now() THEN
    RETURN false;
  END IF;
  PERFORM 1 FROM public.auth_rate_limits b
  WHERE b.scope = r.scope AND b.identifier = r.identifier FOR UPDATE;
  UPDATE public.auth_rate_limit_reservations
  SET finalized_at = now(), outcome = 'succeeded' WHERE id = p_id;
  UPDATE public.auth_rate_limits b
  SET attempt_count = greatest(b.attempt_count - 1, 0),
      failure_count = CASE WHEN p_clear_failures THEN 0 ELSE b.failure_count END,
      updated_at = now()
  WHERE b.scope = r.scope AND b.identifier = r.identifier;
  RETURN true;
END;
$$;

CREATE OR REPLACE FUNCTION public.auth_rate_limit_release_reservation(
  p_id uuid
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE r public.auth_rate_limit_reservations%ROWTYPE;
BEGIN
  SELECT * INTO r FROM public.auth_rate_limit_reservations
  WHERE id = p_id FOR UPDATE;
  IF NOT FOUND OR r.finalized_at IS NOT NULL OR r.lease_expires_at <= now() THEN
    RETURN false;
  END IF;
  PERFORM 1 FROM public.auth_rate_limits b
  WHERE b.scope = r.scope AND b.identifier = r.identifier FOR UPDATE;
  UPDATE public.auth_rate_limit_reservations
  SET finalized_at = now(), outcome = 'released' WHERE id = p_id;
  UPDATE public.auth_rate_limits b
  SET attempt_count = greatest(b.attempt_count - 1, 0), updated_at = now()
  WHERE b.scope = r.scope AND b.identifier = r.identifier;
  RETURN true;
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
  -- Expired live reservations only. Active leases and finalized counters are
  -- never touched; SKIP LOCKED lets concurrent cleanup workers progress.
  WITH expired AS (
    SELECT id, scope, identifier
    FROM public.auth_rate_limit_reservations
    WHERE finalized_at IS NULL AND lease_expires_at <= now()
    ORDER BY lease_expires_at
    LIMIT p_batch
    FOR UPDATE SKIP LOCKED
  ), removed AS (
    DELETE FROM public.auth_rate_limit_reservations r
    USING expired e
    WHERE r.id = e.id
    RETURNING e.scope, e.identifier
  ), counts AS (
    SELECT scope, identifier, count(*)::integer AS n
    FROM removed GROUP BY scope, identifier
  )
  UPDATE public.auth_rate_limits b
  SET attempt_count = greatest(b.attempt_count - c.n, 0), updated_at = now()
  FROM counts c
  WHERE b.scope = c.scope AND b.identifier = c.identifier;

  -- Legacy orphan aggregate counters (no reservation row) are bounded too; a
  -- live request always has a row and is therefore never matched here.
  UPDATE public.auth_rate_limits b
  SET attempt_count = 0
  WHERE b.ctid IN (
    SELECT b2.ctid FROM public.auth_rate_limits b2
    WHERE b2.attempt_count > 0
      AND b2.updated_at < now() - interval '10 minutes'
      AND (b2.locked_until IS NULL OR b2.locked_until <= now())
      AND NOT EXISTS (
        SELECT 1 FROM public.auth_rate_limit_reservations rr
        WHERE rr.scope = b2.scope AND rr.identifier = b2.identifier
          AND rr.finalized_at IS NULL AND rr.lease_expires_at > now()
      )
    LIMIT p_batch
  );

  -- Retention applies only to finalized reservations.
  DELETE FROM public.auth_rate_limit_reservations
  WHERE id IN (
    SELECT id FROM public.auth_rate_limit_reservations
    WHERE finalized_at IS NOT NULL AND finalized_at < now() - make_interval(days => p_retention_days)
    ORDER BY finalized_at
    LIMIT p_batch
    FOR UPDATE SKIP LOCKED
  );

  -- Preserve the existing bounded empty-bucket cleanup.
  DELETE FROM public.auth_rate_limits b
  WHERE b.ctid IN (
    SELECT b2.ctid FROM public.auth_rate_limits b2
    WHERE b2.updated_at < now() - make_interval(days => p_retention_days)
      AND (b2.locked_until IS NULL OR b2.locked_until < now())
      AND b2.attempt_count = 0 AND b2.failure_count = 0
    LIMIT p_batch
  );
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;

ALTER TABLE public.auth_rate_limit_reservations OWNER TO nissomarket_owner;
ALTER FUNCTION public.auth_rate_limit_reserve_lease(text,text,integer,integer,integer,integer) OWNER TO nissomarket_owner;
ALTER FUNCTION public.auth_rate_limit_heartbeat(uuid[],integer) OWNER TO nissomarket_owner;
ALTER FUNCTION public.auth_rate_limit_finalize_failure(uuid,integer,integer) OWNER TO nissomarket_owner;
ALTER FUNCTION public.auth_rate_limit_finalize_success(uuid,boolean) OWNER TO nissomarket_owner;
ALTER FUNCTION public.auth_rate_limit_release_reservation(uuid) OWNER TO nissomarket_owner;
ALTER FUNCTION public.auth_rate_limit_cleanup(integer,integer) OWNER TO nissomarket_owner;

REVOKE ALL ON FUNCTION public.auth_rate_limit_reserve_lease(text,text,integer,integer,integer,integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.auth_rate_limit_heartbeat(uuid[],integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.auth_rate_limit_finalize_failure(uuid,integer,integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.auth_rate_limit_finalize_success(uuid,boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.auth_rate_limit_release_reservation(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.auth_rate_limit_cleanup(integer,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.auth_rate_limit_reserve_lease(text,text,integer,integer,integer,integer) TO nissomarket_auth;
GRANT EXECUTE ON FUNCTION public.auth_rate_limit_heartbeat(uuid[],integer) TO nissomarket_auth;
GRANT EXECUTE ON FUNCTION public.auth_rate_limit_finalize_failure(uuid,integer,integer) TO nissomarket_auth;
GRANT EXECUTE ON FUNCTION public.auth_rate_limit_finalize_success(uuid,boolean) TO nissomarket_auth;
GRANT EXECUTE ON FUNCTION public.auth_rate_limit_release_reservation(uuid) TO nissomarket_auth;
GRANT EXECUTE ON FUNCTION public.auth_rate_limit_cleanup(integer,integer) TO nissomarket_auth;
