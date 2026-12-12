-- The dedicated auth-service login may invoke the signed wrappers. It is still
-- not granted direct status-table mutation.
CREATE OR REPLACE FUNCTION public.app_assert_caller()
RETURNS void
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF session_user IN ('nissomarket_app','nissomarket_auth_login') THEN
    RETURN;
  END IF;
  IF pg_has_role(session_user, 'nissomarket_owner', 'member')
     OR pg_has_role(session_user, 'nissomarket_migrator', 'member')
     OR pg_has_role(session_user, 'nissomarket_auth', 'member')
     OR current_setting('is_superuser') = 'on' THEN
    RETURN;
  END IF;
  RAISE EXCEPTION 'FORBIDDEN_CALLER' USING ERRCODE = 'P0001';
END;
$$;
ALTER FUNCTION public.app_assert_caller() OWNER TO nissomarket_owner;
REVOKE ALL ON FUNCTION public.app_assert_caller() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.app_assert_caller() TO nissomarket_app, nissomarket_auth;
