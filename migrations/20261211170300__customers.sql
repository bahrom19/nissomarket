CREATE TABLE customers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  phone text NOT NULL UNIQUE,
  email text,
  full_name text NOT NULL,
  locale text NOT NULL DEFAULT 'ru',
  anonymized_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT customers_email_lower CHECK (email IS NULL OR email = lower(email)),
  CONSTRAINT customers_locale CHECK (locale IN ('ru','kk')),
  CONSTRAINT customers_phone_nonempty CHECK (length(btrim(phone)) > 0)
);

CREATE TABLE customer_addresses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  label text,
  city text NOT NULL,
  street text NOT NULL,
  house text NOT NULL,
  apartment text,
  entrance text,
  floor text,
  comment text,
  latitude numeric(9,6),
  longitude numeric(9,6),
  is_default boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX customer_addresses_customer_idx ON customer_addresses (customer_id);
CREATE UNIQUE INDEX customer_addresses_one_default
  ON customer_addresses (customer_id) WHERE is_default;

CREATE TABLE customer_consents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  consent_type text NOT NULL,
  granted boolean NOT NULL,
  policy_version text NOT NULL,
  source text NOT NULL,
  granted_at timestamptz NOT NULL,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT customer_consents_type CHECK (consent_type IN ('personal_data','marketing','whatsapp_notifications')),
  CONSTRAINT customer_consents_source CHECK (source IN ('checkout','admin','import'))
);
CREATE INDEX customer_consents_customer_idx
  ON customer_consents (customer_id, consent_type, created_at DESC);

CREATE TABLE privacy_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid REFERENCES customers(id) ON DELETE SET NULL,
  request_type text NOT NULL,
  status text NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  handled_by uuid REFERENCES users(id) ON DELETE SET NULL,
  notes text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT privacy_requests_type CHECK (request_type IN ('access','correction','deletion','anonymization','portability')),
  CONSTRAINT privacy_requests_status CHECK (status IN ('received','verifying','in_progress','completed','rejected'))
);
CREATE INDEX privacy_requests_customer_idx ON privacy_requests (customer_id, received_at);
CREATE INDEX privacy_requests_status_idx ON privacy_requests (status, received_at);
