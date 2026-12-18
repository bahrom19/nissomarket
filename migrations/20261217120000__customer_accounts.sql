-- Nissomarket 2.0 — Phase 23.1.4
-- Buyer authentication core: separate account, session and verification tables.
--
-- No changes to public.customers, public.orders or staff users/sessions.
-- No customer_auth_events table, no customer DB role, no new infrastructure.
-- customer_order_claims is compatibility-only in this phase; no claim code is added.

CREATE TABLE public.customer_accounts (
  customer_id uuid PRIMARY KEY REFERENCES public.customers(id) ON DELETE CASCADE,
  password_hash text NOT NULL,
  password_changed_at timestamptz NOT NULL DEFAULT now(),
  phone_verified_at timestamptz,
  status text NOT NULL DEFAULT 'active',
  failed_login_count integer NOT NULL DEFAULT 0,
  locked_until timestamptz,
  last_login_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT customer_accounts_status CHECK (status IN ('active', 'suspended')),
  CONSTRAINT customer_accounts_password_hash_nonempty CHECK (length(btrim(password_hash)) > 0),
  CONSTRAINT customer_accounts_failed_login_nonnegative CHECK (failed_login_count >= 0)
);

CREATE TABLE public.customer_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES public.customer_accounts(customer_id) ON DELETE CASCADE,
  token_hash char(64) NOT NULL,
  csrf_hash char(64) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  ip text,
  user_agent text,
  CONSTRAINT customer_sessions_token_hash_unique UNIQUE (token_hash),
  CONSTRAINT customer_sessions_token_hash_format CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT customer_sessions_csrf_hash_format CHECK (csrf_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT customer_sessions_expiry CHECK (expires_at > created_at)
);
CREATE INDEX customer_sessions_customer_idx
  ON public.customer_sessions (customer_id, created_at DESC);
CREATE INDEX customer_sessions_expiry_idx
  ON public.customer_sessions (expires_at);

CREATE TABLE public.customer_verification_challenges (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  phone text NOT NULL,
  customer_id uuid REFERENCES public.customers(id) ON DELETE SET NULL,
  purpose text NOT NULL,
  code_hash char(64) NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  expires_at timestamptz NOT NULL,
  verified_at timestamptz,
  consumed_at timestamptz,
  ticket_hash char(64),
  ticket_expires_at timestamptz,
  ip text,
  user_agent text,
  provider text,
  provider_message_id text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT customer_challenges_phone_format CHECK (phone ~ '^[+]7[0-9]{10}$'),
  CONSTRAINT customer_challenges_purpose CHECK (purpose IN ('registration', 'recovery')),
  CONSTRAINT customer_challenges_code_hash_format CHECK (code_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT customer_challenges_attempts CHECK (attempts BETWEEN 0 AND 5),
  CONSTRAINT customer_challenges_ticket_pair CHECK ((ticket_hash IS NULL) = (ticket_expires_at IS NULL)),
  CONSTRAINT customer_challenges_ticket_hash_format CHECK (ticket_hash IS NULL OR ticket_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT customer_challenges_expiry CHECK (expires_at > created_at)
);
CREATE INDEX customer_challenges_phone_purpose_idx
  ON public.customer_verification_challenges (phone, purpose, created_at DESC);
CREATE INDEX customer_challenges_expiry_idx
  ON public.customer_verification_challenges (expires_at);
CREATE UNIQUE INDEX customer_challenges_ticket_hash_unique
  ON public.customer_verification_challenges (ticket_hash) WHERE ticket_hash IS NOT NULL;

-- Compatibility-only table: no claim API/service is implemented in this phase.
CREATE TABLE public.customer_order_claims (
  order_id uuid PRIMARY KEY REFERENCES public.orders(id) ON DELETE CASCADE,
  customer_id uuid NOT NULL REFERENCES public.customers(id) ON DELETE CASCADE,
  claimed_at timestamptz NOT NULL DEFAULT now(),
  claim_method text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT customer_order_claims_method CHECK (claim_method IN ('session', 'access_token', 'support'))
);
CREATE INDEX customer_order_claims_customer_idx
  ON public.customer_order_claims (customer_id, claimed_at DESC);

ALTER TABLE public.customer_accounts OWNER TO nissomarket_owner;
ALTER TABLE public.customer_sessions OWNER TO nissomarket_owner;
ALTER TABLE public.customer_verification_challenges OWNER TO nissomarket_owner;
ALTER TABLE public.customer_order_claims OWNER TO nissomarket_owner;

REVOKE ALL ON public.customer_accounts, public.customer_sessions,
  public.customer_verification_challenges, public.customer_order_claims FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nissomarket_app') THEN
    REVOKE ALL ON public.customer_accounts, public.customer_sessions,
      public.customer_verification_challenges, public.customer_order_claims FROM nissomarket_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nissomarket_catalog') THEN
    REVOKE ALL ON public.customer_accounts, public.customer_sessions,
      public.customer_verification_challenges, public.customer_order_claims FROM nissomarket_catalog;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nissomarket_auth') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.customer_accounts,
      public.customer_sessions, public.customer_verification_challenges TO nissomarket_auth;
    GRANT SELECT ON public.customers TO nissomarket_auth;
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.public_rate_limits TO nissomarket_auth;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nissomarket_catalog') THEN
    -- Claim reads/inserts will be used only after a separate claims phase.
    GRANT SELECT, INSERT ON public.customer_order_claims TO nissomarket_catalog;
  END IF;
END $$;
