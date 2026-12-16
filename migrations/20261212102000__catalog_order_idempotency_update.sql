DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='nissomarket_catalog') THEN
    GRANT UPDATE ON public.order_idempotency TO nissomarket_catalog;
  END IF;
END $$;
