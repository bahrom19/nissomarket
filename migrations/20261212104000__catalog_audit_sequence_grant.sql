DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='nissomarket_catalog') THEN
    GRANT USAGE, SELECT ON SEQUENCE public.audit_logs_id_seq TO nissomarket_catalog;
  END IF;
END $$;
