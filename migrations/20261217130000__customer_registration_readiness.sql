-- Nissomarket 2.0 — Phase 23.1.5B
-- Registration readiness and legacy-data isolation.
-- No customers.phone values are rewritten. No customer records are merged.
-- No normalized unique index is created until the phone data audit is approved.

ALTER TABLE public.customers
  ADD COLUMN phone_normalized text,
  ADD COLUMN phone_normalized_state text NOT NULL DEFAULT 'pending';

ALTER TABLE public.customers
  ADD CONSTRAINT customers_phone_normalized_format
    CHECK (phone_normalized IS NULL OR phone_normalized ~ '^[+]7[0-9]{10}$'),
  ADD CONSTRAINT customers_phone_normalized_state_check
    CHECK (phone_normalized_state IN ('pending', 'supported', 'unsupported', 'invalid')),
  ADD CONSTRAINT customers_phone_normalized_state_consistency
    CHECK (
      (phone_normalized_state = 'supported' AND phone_normalized IS NOT NULL)
      OR (phone_normalized_state <> 'supported' AND phone_normalized IS NULL)
    );

CREATE INDEX customers_phone_normalized_idx
  ON public.customers (phone_normalized);
CREATE INDEX customers_phone_normalized_pending_idx
  ON public.customers (phone_normalized_state) WHERE phone_normalized_state = 'pending';

ALTER TABLE public.customer_accounts
  ADD COLUMN display_name text;

ALTER TABLE public.customer_addresses
  ADD COLUMN account_id uuid REFERENCES public.customer_accounts(customer_id) ON DELETE SET NULL;

CREATE INDEX customer_addresses_account_idx
  ON public.customer_addresses (account_id);

ALTER TABLE public.customer_consents
  DROP CONSTRAINT customer_consents_source;
ALTER TABLE public.customer_consents
  ADD CONSTRAINT customer_consents_source
    CHECK (source IN ('checkout', 'admin', 'import', 'account'));

-- One active, unconsumed challenge per phone/purpose. The service must invalidate
-- older challenges and create the replacement inside one transaction.
CREATE UNIQUE INDEX customer_challenges_one_active
  ON public.customer_verification_challenges (phone, purpose)
  WHERE consumed_at IS NULL;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nissomarket_auth') THEN
    GRANT INSERT ON public.customers TO nissomarket_auth;
    GRANT SELECT, INSERT ON public.customer_consents TO nissomarket_auth;
  END IF;
END $$;
