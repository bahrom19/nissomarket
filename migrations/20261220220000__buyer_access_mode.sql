-- Phase 37.13: store-level buyer access mode switch.
-- guest = buyer auth is disabled; authenticated = password login is available
-- when the required customer-auth secrets are configured. OTP provider,
-- registration and recovery remain independently disabled.

ALTER TABLE public.stores
  ADD COLUMN buyer_access_mode text NOT NULL DEFAULT 'guest',
  ADD CONSTRAINT stores_buyer_access_mode_check
    CHECK (buyer_access_mode IN ('guest', 'authenticated'));

CREATE OR REPLACE FUNCTION public.app_set_buyer_access_mode(
  p_store_id uuid,
  p_actor_user_id uuid,
  p_mode text,
  p_request_id text DEFAULT NULL,
  p_ip inet DEFAULT NULL,
  p_user_agent text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_previous text;
  v_mode text := lower(btrim(coalesce(p_mode, '')));
  v_revoked integer := 0;
BEGIN
  PERFORM public.app_assert_caller();

  IF p_store_id IS NULL OR p_actor_user_id IS NULL OR v_mode NOT IN ('guest', 'authenticated') THEN
    RAISE EXCEPTION 'INVALID_ACCESS_MODE' USING ERRCODE = 'P0001';
  END IF;

  IF NOT public.app_has_permission(p_actor_user_id, p_store_id, 'settings.write') THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = 'P0001';
  END IF;

  SELECT buyer_access_mode
    INTO v_previous
    FROM public.stores
   WHERE id = p_store_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'STORE_NOT_FOUND' USING ERRCODE = 'P0001';
  END IF;

  IF v_previous = v_mode THEN
    RETURN jsonb_build_object(
      'changed', false,
      'previousMode', v_previous,
      'mode', v_mode,
      'revokedSessions', 0
    );
  END IF;

  UPDATE public.stores
     SET buyer_access_mode = v_mode,
         updated_at = now()
   WHERE id = p_store_id;

  -- The current deployment is single-store. Revoking all buyer sessions on a
  -- mode change prevents stale cookies from surviving the switch.
  UPDATE public.customer_sessions
     SET revoked_at = now()
   WHERE revoked_at IS NULL;
  GET DIAGNOSTICS v_revoked = ROW_COUNT;

  INSERT INTO public.audit_logs(
    store_id, actor_user_id, action, entity_type, entity_id,
    "before", "after", ip, user_agent, request_id
  ) VALUES (
    p_store_id,
    p_actor_user_id,
    'buyer_access_mode.updated',
    'store',
    p_store_id::text,
    jsonb_build_object('mode', v_previous),
    jsonb_build_object('mode', v_mode),
    p_ip,
    nullif(left(coalesce(p_user_agent, ''), 500), ''),
    nullif(left(coalesce(p_request_id, ''), 200), '')
  );

  RETURN jsonb_build_object(
    'changed', true,
    'previousMode', v_previous,
    'mode', v_mode,
    'revokedSessions', v_revoked
  );
END;
$$;

ALTER FUNCTION public.app_set_buyer_access_mode(uuid, uuid, text, text, inet, text)
  OWNER TO nissomarket_owner;

REVOKE ALL ON FUNCTION public.app_set_buyer_access_mode(uuid, uuid, text, text, inet, text)
  FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.app_set_buyer_access_mode(uuid, uuid, text, text, inet, text)
  TO nissomarket_auth;
