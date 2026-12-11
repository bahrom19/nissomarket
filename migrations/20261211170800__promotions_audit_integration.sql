CREATE TABLE promotions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  code text NOT NULL,
  type text NOT NULL,
  value bigint NOT NULL,
  min_subtotal_minor bigint NOT NULL DEFAULT 0,
  starts_at timestamptz NOT NULL,
  ends_at timestamptz,
  max_uses integer,
  max_uses_per_customer integer,
  used_count integer NOT NULL DEFAULT 0,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT promotions_code_nonempty CHECK (length(btrim(code)) > 0),
  CONSTRAINT promotions_type CHECK (type IN ('percent','fixed','free_delivery')),
  CONSTRAINT promotions_value CHECK (
    (type = 'percent' AND value BETWEEN 1 AND 10000)
    OR (type = 'fixed' AND value > 0)
    OR (type = 'free_delivery' AND value >= 0)
  ),
  CONSTRAINT promotions_min_subtotal CHECK (min_subtotal_minor >= 0),
  CONSTRAINT promotions_window CHECK (ends_at IS NULL OR ends_at > starts_at),
  CONSTRAINT promotions_limits CHECK (
    (max_uses IS NULL OR max_uses > 0)
    AND (max_uses_per_customer IS NULL OR max_uses_per_customer > 0)
  ),
  CONSTRAINT promotions_used_count CHECK (used_count >= 0)
);
CREATE UNIQUE INDEX promotions_store_lower_code ON promotions (store_id, lower(code));

CREATE TABLE promotion_redemptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  promotion_id uuid NOT NULL REFERENCES promotions(id) ON DELETE RESTRICT,
  order_id uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  customer_id uuid NOT NULL REFERENCES customers(id) ON DELETE RESTRICT,
  discount_minor bigint NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (promotion_id, order_id),
  CONSTRAINT promotion_redemptions_discount CHECK (discount_minor >= 0)
);
CREATE INDEX promotion_redemptions_promotion_idx ON promotion_redemptions (promotion_id);
CREATE INDEX promotion_redemptions_customer_idx ON promotion_redemptions (customer_id);

CREATE TABLE audit_logs (
  id bigserial PRIMARY KEY,
  store_id uuid REFERENCES stores(id) ON DELETE SET NULL,
  actor_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  action text NOT NULL,
  entity_type text NOT NULL,
  entity_id text NOT NULL,
  "before" jsonb,
  "after" jsonb,
  ip inet,
  user_agent text,
  request_id text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_logs_store_created_idx ON audit_logs (store_id, created_at);
CREATE INDEX audit_logs_entity_idx ON audit_logs (entity_type, entity_id);
CREATE INDEX audit_logs_actor_idx ON audit_logs (actor_user_id, created_at);

CREATE TABLE outbox_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  aggregate_type text NOT NULL,
  aggregate_id uuid NOT NULL,
  event_type text NOT NULL,
  payload jsonb NOT NULL,
  status text NOT NULL DEFAULT 'pending',
  attempts integer NOT NULL DEFAULT 0,
  available_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT outbox_events_aggregate_type CHECK (aggregate_type IN ('order','inventory')),
  CONSTRAINT outbox_events_status CHECK (status IN ('pending','processing','done','dead')),
  CONSTRAINT outbox_events_attempts CHECK (attempts >= 0)
);
CREATE INDEX outbox_events_status_available_idx ON outbox_events (status, available_at);

CREATE TABLE idempotency_keys (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  scope text NOT NULL,
  key text NOT NULL,
  request_hash char(64) NOT NULL,
  state text NOT NULL DEFAULT 'in_progress',
  response_status integer,
  response_body jsonb,
  error_code text,
  order_id uuid,
  locked_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  UNIQUE (store_id, scope, key),
  CONSTRAINT idempotency_keys_state CHECK (state IN ('in_progress','completed','failed')),
  CONSTRAINT idempotency_keys_scope CHECK (scope IN ('checkout','payment','refund','stockflow')),
  CONSTRAINT idempotency_keys_request_hash CHECK (request_hash ~ '^[0-9a-fA-F]{64}$'),
  CONSTRAINT idempotency_keys_order_store_fk
    FOREIGN KEY (order_id, store_id) REFERENCES orders(id, store_id) ON DELETE RESTRICT
);
CREATE INDEX idempotency_keys_expires_idx ON idempotency_keys (expires_at);
