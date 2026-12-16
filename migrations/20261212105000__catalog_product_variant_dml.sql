DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='nissomarket_catalog') THEN
    GRANT INSERT, UPDATE ON public.product_variants TO nissomarket_catalog;
  END IF;
END $$;
