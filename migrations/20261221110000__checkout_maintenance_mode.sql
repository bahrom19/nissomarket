-- Phase 41.20/41.22: server- and database-enforced checkout maintenance mode.
-- Ordered after 53 and before 54 so the guard can be installed before the
-- Phase 41.3-41.8 rollout. It depends only on objects available at migration 53.

-- Coordinate with new checkout transactions (shared advisory lock held for
-- the whole transaction). Then drain old-app checkout transactions that have
-- already read stores / touched orders before installing the DB guard.
SELECT pg_advisory_xact_lock(hashtext('nissomarket:checkout:maintenance'), 1);
LOCK TABLE public.stores IN ACCESS EXCLUSIVE MODE;
LOCK TABLE public.orders IN ACCESS EXCLUSIVE MODE;

CREATE OR REPLACE FUNCTION public.app_set_store_checkout_enabled(
  p_store_id uuid,
  p_actor_user_id uuid,
  p_enabled boolean,
  p_request_id text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_settings jsonb;
  v_current boolean;
  v_has_key boolean := false;
  v_changed boolean := false;
BEGIN
  PERFORM public.app_assert_caller();

  IF p_store_id IS NULL OR p_actor_user_id IS NULL OR p_enabled IS NULL THEN
    RAISE EXCEPTION 'INVALID_REQUEST' USING ERRCODE = 'P0001';
  END IF;

  IF NOT public.app_has_permission(p_actor_user_id, p_store_id, 'settings.write') THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = 'P0001';
  END IF;

  -- Exclusive checkout gate: new checkout transactions hold the shared form
  -- from the start of their transaction until commit/rollback. Acquiring the
  -- exclusive lock waits for every checkout that started before the pause
  -- request and makes later checkouts wait until this transaction ends.
  PERFORM pg_advisory_xact_lock(hashtext('nissomarket:checkout:maintenance'), 1);

  SELECT settings
    INTO v_settings
    FROM public.stores
   WHERE id = p_store_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'STORE_NOT_FOUND' USING ERRCODE = 'P0001';
  END IF;

  v_has_key := v_settings ? 'checkout_enabled';
  v_current := COALESCE((v_settings ->> 'checkout_enabled')::boolean, true);

  IF v_current = p_enabled AND v_has_key THEN
    RETURN jsonb_build_object(
      'changed', false,
      'checkoutEnabled', v_current,
      'previous', v_current
    );
  END IF;

  UPDATE public.stores
     SET settings = jsonb_set(
           COALESCE(v_settings, '{}'::jsonb),
           '{checkout_enabled}',
           to_jsonb(p_enabled),
           true
         ),
         updated_at = now()
   WHERE id = p_store_id;

  INSERT INTO public.audit_logs(
    store_id, actor_user_id, action, entity_type, entity_id,
    "before", "after", request_id
  ) VALUES (
    p_store_id,
    p_actor_user_id,
    'checkout_mode.updated',
    'store',
    p_store_id::text,
    jsonb_build_object('checkout_enabled', v_current),
    jsonb_build_object('checkout_enabled', p_enabled),
    NULLIF(LEFT(COALESCE(p_request_id, ''), 200), '')
  );

  v_changed := true;
  RETURN jsonb_build_object(
    'changed', v_changed,
    'checkoutEnabled', p_enabled,
    'previous', v_current
  );
END;
$$;

-- DB-level guard for every caller, including the old application that has no
-- application-level maintenance check. The shared advisory lock is the same
-- namespace used by the maintenance function and new checkout transactions.
CREATE OR REPLACE FUNCTION public.app_guard_checkout_enabled_before_order()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_settings jsonb;
BEGIN
  PERFORM pg_advisory_xact_lock_shared(hashtext('nissomarket:checkout:maintenance'), 1);

  SELECT settings
    INTO v_settings
    FROM public.stores
   WHERE id = NEW.store_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'CHECKOUT_PAUSED' USING ERRCODE = 'P0001';
  END IF;

  -- Fail closed for a missing/unreadable key: every existing store is set to
  -- false by this migration, and new stores receive an explicit true default.
  IF NOT COALESCE((COALESCE(v_settings, '{}'::jsonb) ->> 'checkout_enabled')::boolean, false) THEN
    RAISE EXCEPTION 'CHECKOUT_PAUSED' USING ERRCODE = 'P0001';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS orders_checkout_maintenance_guard ON public.orders;
CREATE TRIGGER orders_checkout_maintenance_guard
BEFORE INSERT ON public.orders
FOR EACH ROW EXECUTE FUNCTION public.app_guard_checkout_enabled_before_order();

-- Existing stores start paused atomically with the trigger installation.
-- Other settings keys are preserved. Every store receives one system audit row.
WITH stores_before AS (
  SELECT id,
         COALESCE((settings ->> 'checkout_enabled')::boolean, true) AS previous_enabled
    FROM public.stores
), stores_updated AS (
  UPDATE public.stores s
     SET settings = jsonb_set(
           COALESCE(s.settings, '{}'::jsonb),
           '{checkout_enabled}',
           'false'::jsonb,
           true
         ),
         updated_at = now()
    FROM stores_before b
   WHERE s.id = b.id
  RETURNING s.id
)
INSERT INTO public.audit_logs(
  store_id, actor_user_id, action, entity_type, entity_id,
  "before", "after", request_id
)
SELECT b.id,
       NULL,
       'checkout_mode.migration_paused',
       'store',
       b.id::text,
       jsonb_build_object('checkout_enabled', b.previous_enabled),
       jsonb_build_object('checkout_enabled', false),
       'migration:20261221110000'
  FROM stores_before b
  JOIN stores_updated u ON u.id = b.id;

-- New stores are explicitly enabled by default. The guard itself fails closed
-- for a missing key, so an absent/corrupt setting cannot bypass maintenance.
ALTER TABLE public.stores
  ALTER COLUMN settings SET DEFAULT '{"checkout_enabled": true}'::jsonb;

ALTER FUNCTION public.app_set_store_checkout_enabled(uuid, uuid, boolean, text)
  OWNER TO nissomarket_owner;
REVOKE ALL ON FUNCTION public.app_set_store_checkout_enabled(uuid, uuid, boolean, text)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.app_set_store_checkout_enabled(uuid, uuid, boolean, text)
  TO nissomarket_auth;

ALTER FUNCTION public.app_guard_checkout_enabled_before_order()
  OWNER TO nissomarket_owner;
REVOKE ALL ON FUNCTION public.app_guard_checkout_enabled_before_order()
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.app_guard_checkout_enabled_before_order()
  TO nissomarket_catalog, nissomarket_app;
