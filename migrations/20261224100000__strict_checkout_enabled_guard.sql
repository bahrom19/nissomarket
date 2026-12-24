-- Phase 42.7.44: strict checkout maintenance guard.
-- Allows order INSERT only when stores.settings.checkout_enabled is an explicit
-- JSON boolean true. Missing, null, false, strings, numbers and every other
-- JSON type are fail-closed with CHECKOUT_PAUSED.
--
-- The existing orders_checkout_maintenance_guard trigger remains bound to this
-- function. No table, data, trigger, advisory-lock or privilege contract is
-- weakened; owner and grants are restored to the migration-53 contract.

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

  IF jsonb_typeof(v_settings -> 'checkout_enabled') IS DISTINCT FROM 'boolean'
     OR (v_settings ->> 'checkout_enabled') IS DISTINCT FROM 'true' THEN
    RAISE EXCEPTION 'CHECKOUT_PAUSED' USING ERRCODE = 'P0001';
  END IF;

  RETURN NEW;
END;
$$;

ALTER FUNCTION public.app_guard_checkout_enabled_before_order() OWNER TO nissomarket_owner;

REVOKE ALL ON FUNCTION public.app_guard_checkout_enabled_before_order() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.app_guard_checkout_enabled_before_order()
  TO nissomarket_catalog, nissomarket_app;
