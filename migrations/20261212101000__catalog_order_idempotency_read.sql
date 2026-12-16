-- Catalog service needs SELECT for idempotency replay/locking.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='nissomarket_catalog') THEN
    GRANT SELECT ON public.order_idempotency TO nissomarket_catalog;
  END IF;
END $$;
