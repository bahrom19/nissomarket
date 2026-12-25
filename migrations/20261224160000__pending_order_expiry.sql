-- Phase 42.7.79: safe automatic expiration of stale unpaid pending orders.
--
-- The worker is a service principal with no known/usable password. It is created
-- for migration/operations use and receives only the permissions required by the
-- existing order-transition and reservation-release paths: orders.update and
-- inventory.adjust. It cannot cancel orders, confirm payments, or edit settings.
-- The scheduler never authenticates as or requires the password of a human user.

CREATE OR REPLACE FUNCTION public.app_seed_order_expiry_system_actor()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_role_id uuid := '0f4d0c4b-2a6e-4b1f-9d1f-6c2a7e5b8c02';
  v_user_id uuid := '0f4d0c4b-2a6e-4b1f-9d1f-6c2a7e5b8c01';
  v_store_id uuid := '00000000-0000-0000-0000-000000000001';
  v_role uuid;
  v_permission uuid;
  v_inventory_permission uuid;
BEGIN
  INSERT INTO public.roles(id, code, name, description, is_system)
  VALUES (
    v_role_id,
    'order_expiry_worker',
    'Order expiry worker',
    'Automatic expiration of stale unpaid pending orders',
    true
  )
  ON CONFLICT (code) DO UPDATE
    SET name = EXCLUDED.name,
        description = EXCLUDED.description,
        is_system = true;

  SELECT id INTO v_role FROM public.roles WHERE code = 'order_expiry_worker';
  SELECT id INTO v_permission FROM public.permissions WHERE code = 'orders.update';
  SELECT id INTO v_inventory_permission FROM public.permissions WHERE code = 'inventory.adjust';
  IF v_permission IS NULL OR v_inventory_permission IS NULL THEN
    RAISE EXCEPTION 'ORDER_EXPIRY_PERMISSION_MISSING' USING ERRCODE = 'P0001';
  END IF;

  DELETE FROM public.role_permissions
   WHERE role_id = v_role
     AND permission_id NOT IN (v_permission, v_inventory_permission);
  INSERT INTO public.role_permissions(role_id, permission_id)
  VALUES (v_role, v_permission), (v_role, v_inventory_permission)
  ON CONFLICT DO NOTHING;

  INSERT INTO public.users(id, email, full_name, password_hash, status, is_super_admin)
  VALUES (
    v_user_id,
    'order-expiry-worker@nissomarket.invalid',
    'Order Expiry Worker',
    '$argon2id$v=19$m=65536,t=3,p=2$4frF2hJh5/A11x6M0dZGUQ$3IjkDuY2e0Ef52Z+/3KEX/xmcl4qb1GSc7G/l/ZNdug',
    'active',
    false
  )
  ON CONFLICT (id) DO UPDATE
    SET email = EXCLUDED.email,
        full_name = EXCLUDED.full_name,
        password_hash = EXCLUDED.password_hash,
        status = 'active',
        is_super_admin = false,
        updated_at = now();

  INSERT INTO public.user_store_roles(user_id, store_id, role_id)
  VALUES (v_user_id, v_store_id, v_role)
  ON CONFLICT (user_id, store_id) DO UPDATE
    SET role_id = EXCLUDED.role_id;
END;
$$;

SELECT public.app_seed_order_expiry_system_actor();

ALTER FUNCTION public.app_seed_order_expiry_system_actor() OWNER TO nissomarket_owner;
REVOKE ALL ON FUNCTION public.app_seed_order_expiry_system_actor() FROM PUBLIC;

DROP FUNCTION IF EXISTS public.app_expire_stale_orders(integer, timestamptz);

CREATE OR REPLACE FUNCTION public.app_expire_stale_orders(
  p_limit integer DEFAULT 100,
  p_now timestamptz DEFAULT now(),
  p_cutoff timestamptz DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_system_actor uuid := '0f4d0c4b-2a6e-4b1f-9d1f-6c2a7e5b8c01';
  v_limit integer := LEAST(GREATEST(coalesce(p_limit, 100), 1), 500);
  v_candidate record;
  v_order public.orders%ROWTYPE;
  v_expired integer := 0;
  v_examined integer := 0;
  v_cutoff timestamptz;
  v_request_id text;
  v_order_ids jsonb := '[]'::jsonb;
BEGIN
  PERFORM public.app_assert_caller();

  IF p_now IS NULL THEN
    RAISE EXCEPTION 'ORDER_EXPIRY_NOW_REQUIRED' USING ERRCODE = 'P0001';
  END IF;
  IF p_cutoff IS NULL THEN
    RETURN jsonb_build_object(
      'skipped', true,
      'reason', 'cutoff_missing',
      'expired', 0,
      'examined', 0,
      'orderIds', '[]'::jsonb
    );
  END IF;

  -- Transaction-scoped advisory lock: one scheduler instance processes a batch
  -- at a time. Other instances return a clean skipped result and retry later.
  IF NOT pg_try_advisory_xact_lock(hashtext('nissomarket:pending-order-expiry'), 1) THEN
    RETURN jsonb_build_object(
      'skipped', true,
      'expired', 0,
      'examined', 0,
      'orderIds', '[]'::jsonb
    );
  END IF;

  FOR v_candidate IN
    SELECT o.id
      FROM public.orders o
     WHERE o.status = 'pending'
       AND o.payment_status IN ('unpaid', 'pending')
       AND o.placed_at > p_cutoff
       AND (
         (o.payment_method = 'cash' AND o.placed_at <= p_now - interval '60 minutes')
         OR (o.payment_method IN ('remote', 'qr') AND o.placed_at <= p_now - interval '30 minutes')
       )
       AND EXISTS (
         SELECT 1
           FROM public.payments p
          WHERE p.order_id = o.id
            AND p.store_id = o.store_id
       )
       AND NOT EXISTS (
         SELECT 1
           FROM public.payments p
          WHERE p.order_id = o.id
            AND p.store_id = o.store_id
            AND p.status IN ('authorized', 'paid', 'partially_paid', 'partially_refunded', 'refunded')
       )
     ORDER BY o.placed_at, o.id
     LIMIT v_limit
  LOOP
    -- Lock and recheck after locking. A concurrent admin transition or payment
    -- confirmation either wins before this lock (and is respected) or waits and
    -- observes the terminal expired state.
    SELECT * INTO v_order
      FROM public.orders o
     WHERE o.id = v_candidate.id
     FOR UPDATE;

    IF NOT FOUND THEN
      CONTINUE;
    END IF;
    IF v_order.status <> 'pending' THEN
      CONTINUE;
    END IF;
    IF v_order.payment_status NOT IN ('unpaid', 'pending') THEN
      CONTINUE;
    END IF;
    IF v_order.placed_at <= p_cutoff THEN
      CONTINUE;
    END IF;

    IF v_order.payment_method = 'cash' THEN
      v_cutoff := p_now - interval '60 minutes';
    ELSIF v_order.payment_method IN ('remote', 'qr') THEN
      v_cutoff := p_now - interval '30 minutes';
    ELSE
      CONTINUE;
    END IF;
    IF v_order.placed_at > v_cutoff THEN
      CONTINUE;
    END IF;

    IF NOT EXISTS (
      SELECT 1
        FROM public.payments p
       WHERE p.order_id = v_order.id
         AND p.store_id = v_order.store_id
    ) THEN
      CONTINUE;
    END IF;
    IF EXISTS (
      SELECT 1
        FROM public.payments p
       WHERE p.order_id = v_order.id
         AND p.store_id = v_order.store_id
         AND p.status IN ('authorized', 'paid', 'partially_paid', 'partially_refunded', 'refunded')
    ) THEN
      CONTINUE;
    END IF;

    v_examined := v_examined + 1;
    v_request_id := 'order-expiry:' || v_order.id::text;
    PERFORM public.app_transition_order(
      v_order.id,
      'expired',
      v_system_actor,
      'Automatic expiration of stale unpaid pending order',
      v_request_id
    );
    v_expired := v_expired + 1;
    v_order_ids := v_order_ids || jsonb_build_array(v_order.id);
  END LOOP;

  RETURN jsonb_build_object(
    'skipped', false,
    'expired', v_expired,
    'examined', v_examined,
    'orderIds', v_order_ids
  );
END;
$$;

ALTER FUNCTION public.app_expire_stale_orders(integer, timestamptz, timestamptz) OWNER TO nissomarket_owner;
REVOKE ALL ON FUNCTION public.app_expire_stale_orders(integer, timestamptz, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.app_expire_stale_orders(integer, timestamptz, timestamptz) TO nissomarket_auth;
