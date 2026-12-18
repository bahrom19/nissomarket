-- Buyer account address book support.
-- Keep legacy (account_id IS NULL) addresses untouched and allow one default for each scope.

DROP INDEX IF EXISTS public.customer_addresses_one_default;

CREATE UNIQUE INDEX IF NOT EXISTS customer_addresses_one_default_legacy
  ON public.customer_addresses (customer_id)
  WHERE is_default AND account_id IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS customer_addresses_one_default_account
  ON public.customer_addresses (account_id)
  WHERE is_default AND account_id IS NOT NULL;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nissomarket_auth') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.customer_addresses TO nissomarket_auth;
  END IF;
END $$;
