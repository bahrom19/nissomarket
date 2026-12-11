CREATE TABLE payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id uuid NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  order_id uuid NOT NULL,
  method text NOT NULL,
  status text NOT NULL DEFAULT 'pending',
  amount_minor bigint NOT NULL,
  currency char(3) NOT NULL,
  provider text,
  provider_reference text,
  idempotency_key text,
  paid_at timestamptz,
  raw_payload jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT payments_method CHECK (method IN ('cash','remote','qr','card_online')),
  CONSTRAINT payments_status CHECK (status IN ('pending','authorized','paid','failed','cancelled','partially_refunded','refunded')),
  CONSTRAINT payments_amount_positive CHECK (amount_minor > 0),
  CONSTRAINT payments_currency_uppercase CHECK (currency = upper(currency)),
  UNIQUE (id, store_id),
  UNIQUE (id, order_id, store_id),
  CONSTRAINT payments_order_store_fk
    FOREIGN KEY (order_id, store_id) REFERENCES orders(id, store_id) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX payments_idempotency_unique
  ON payments (store_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE UNIQUE INDEX payments_provider_reference_unique
  ON payments (store_id, provider, provider_reference) WHERE provider_reference IS NOT NULL;
CREATE INDEX payments_order_status_idx ON payments (order_id, status);
CREATE INDEX payments_store_paid_idx ON payments (store_id, paid_at);

CREATE TABLE payment_status_history (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id uuid NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  payment_id uuid NOT NULL,
  from_status text,
  to_status text NOT NULL,
  actor_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT payment_status_history_from CHECK (from_status IS NULL OR from_status IN ('pending','authorized','paid','failed','cancelled','partially_refunded','refunded')),
  CONSTRAINT payment_status_history_to CHECK (to_status IN ('pending','authorized','paid','failed','cancelled','partially_refunded','refunded')),
  CONSTRAINT payment_status_history_payment_same_store
    FOREIGN KEY (payment_id, store_id) REFERENCES payments(id, store_id) ON DELETE CASCADE
);
CREATE INDEX payment_status_history_payment_idx ON payment_status_history (payment_id, created_at);

CREATE TABLE refunds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id uuid NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  order_id uuid NOT NULL,
  payment_id uuid NOT NULL,
  amount_minor bigint NOT NULL,
  currency char(3) NOT NULL,
  reason text NOT NULL,
  status text NOT NULL DEFAULT 'requested',
  provider text,
  provider_reference text,
  idempotency_key text NOT NULL,
  provider_idempotency_key text,
  requested_by uuid REFERENCES users(id) ON DELETE SET NULL,
  approved_by uuid REFERENCES users(id) ON DELETE SET NULL,
  failure_reason text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  UNIQUE (store_id, idempotency_key),
  UNIQUE (id, store_id),
  UNIQUE (id, order_id, store_id),
  CONSTRAINT refunds_amount_positive CHECK (amount_minor > 0),
  CONSTRAINT refunds_currency_uppercase CHECK (currency = upper(currency)),
  CONSTRAINT refunds_reason_nonempty CHECK (length(btrim(reason)) > 0),
  CONSTRAINT refunds_status CHECK (status IN ('requested','approved','processing','succeeded','failed','cancelled')),
  CONSTRAINT refunds_order_store_fk
    FOREIGN KEY (order_id, store_id) REFERENCES orders(id, store_id) ON DELETE RESTRICT,
  CONSTRAINT refunds_payment_order_store_fk
    FOREIGN KEY (payment_id, order_id, store_id) REFERENCES payments(id, order_id, store_id) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX refunds_provider_reference_unique
  ON refunds (store_id, provider, provider_reference) WHERE provider_reference IS NOT NULL;
CREATE INDEX refunds_order_status_idx ON refunds (order_id, status);
CREATE INDEX refunds_payment_created_idx ON refunds (payment_id, created_at);

CREATE TABLE refund_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id uuid NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  order_id uuid NOT NULL,
  refund_id uuid NOT NULL,
  order_item_id uuid NOT NULL,
  quantity numeric(14,3) NOT NULL,
  amount_minor bigint NOT NULL,
  restock boolean NOT NULL DEFAULT false,
  UNIQUE (refund_id, order_item_id),
  CONSTRAINT refund_items_quantity_positive CHECK (quantity > 0),
  CONSTRAINT refund_items_amount_positive CHECK (amount_minor > 0),
  CONSTRAINT refund_items_refund_order_store_fk
    FOREIGN KEY (refund_id, order_id, store_id) REFERENCES refunds(id, order_id, store_id) ON DELETE CASCADE,
  CONSTRAINT refund_items_item_order_store_fk
    FOREIGN KEY (order_item_id, order_id, store_id) REFERENCES order_items(id, order_id, store_id) ON DELETE RESTRICT
);

CREATE TABLE refund_status_history (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id uuid NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  refund_id uuid NOT NULL,
  from_status text,
  to_status text NOT NULL,
  actor_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT refund_status_history_from CHECK (from_status IS NULL OR from_status IN ('requested','approved','processing','succeeded','failed','cancelled')),
  CONSTRAINT refund_status_history_to CHECK (to_status IN ('requested','approved','processing','succeeded','failed','cancelled')),
  CONSTRAINT refund_status_history_refund_same_store
    FOREIGN KEY (refund_id, store_id) REFERENCES refunds(id, store_id) ON DELETE CASCADE
);
CREATE INDEX refund_status_history_refund_idx ON refund_status_history (refund_id, created_at);

CREATE UNIQUE INDEX refunds_provider_idempotency_unique
  ON refunds (store_id, provider, provider_idempotency_key)
  WHERE provider_idempotency_key IS NOT NULL;
