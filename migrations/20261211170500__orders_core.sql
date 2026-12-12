CREATE TABLE order_counters (
  store_id uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  period char(8) NOT NULL,
  last_value bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (store_id, period),
  CONSTRAINT order_counters_period_length CHECK (length(period) = 8),
  CONSTRAINT order_counters_nonnegative CHECK (last_value >= 0)
);

CREATE TABLE orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id uuid NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  order_number text NOT NULL UNIQUE,
  customer_id uuid NOT NULL REFERENCES customers(id) ON DELETE RESTRICT,
  status text NOT NULL DEFAULT 'pending',
  payment_status text NOT NULL DEFAULT 'unpaid',
  fulfillment_type text NOT NULL,
  locale text NOT NULL DEFAULT 'ru',
  currency char(3) NOT NULL,
  subtotal_minor bigint NOT NULL,
  discount_minor bigint NOT NULL DEFAULT 0,
  delivery_minor bigint NOT NULL DEFAULT 0,
  total_minor bigint NOT NULL,
  item_count numeric(14,3) NOT NULL,
  customer_name text NOT NULL,
  customer_phone text NOT NULL,
  delivery_address jsonb,
  comment text,
  idempotency_key text NOT NULL,
  public_token_hash text,
  public_token_expires_at timestamptz,
  public_token_revoked_at timestamptz,
  placed_at timestamptz NOT NULL DEFAULT now(),
  reserved_until timestamptz,
  confirmed_at timestamptz,
  completed_at timestamptz,
  cancelled_at timestamptz,
  cancellation_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  version integer NOT NULL DEFAULT 0,
  UNIQUE (id, store_id),
  UNIQUE (store_id, idempotency_key),
  CONSTRAINT orders_order_number_nonempty CHECK (length(btrim(order_number)) > 0),
  CONSTRAINT orders_status CHECK (status IN ('pending','confirmed','preparing','ready','out_for_delivery','completed','cancelled','expired')),
  CONSTRAINT orders_payment_status CHECK (payment_status IN ('unpaid','pending','partially_paid','paid','partially_refunded','refunded','failed')),
  CONSTRAINT orders_fulfillment CHECK (fulfillment_type IN ('delivery','pickup')),
  CONSTRAINT orders_locale CHECK (locale IN ('ru','kk')),
  CONSTRAINT orders_currency_uppercase CHECK (currency = upper(currency)),
  CONSTRAINT orders_money_nonnegative CHECK (subtotal_minor >= 0 AND discount_minor >= 0 AND delivery_minor >= 0 AND total_minor >= 0),
  CONSTRAINT orders_total_formula CHECK (total_minor = subtotal_minor - discount_minor + delivery_minor),
  CONSTRAINT orders_delivery_address CHECK (fulfillment_type = 'pickup' OR delivery_address IS NOT NULL),
  CONSTRAINT orders_item_count_nonnegative CHECK (item_count >= 0),
  CONSTRAINT orders_version_nonnegative CHECK (version >= 0),
  CONSTRAINT orders_token_pair CHECK ((public_token_hash IS NULL AND public_token_expires_at IS NULL) OR (public_token_hash IS NOT NULL AND public_token_expires_at IS NOT NULL)),
  CONSTRAINT orders_token_hash_length CHECK (public_token_hash IS NULL OR length(public_token_hash) >= 32)
);
CREATE UNIQUE INDEX orders_public_token_unique ON orders (public_token_hash) WHERE public_token_hash IS NOT NULL;
CREATE INDEX orders_store_status_placed_idx ON orders (store_id, status, placed_at DESC);
CREATE INDEX orders_customer_placed_idx ON orders (customer_id, placed_at DESC);
CREATE INDEX orders_customer_phone_idx ON orders (customer_phone);
CREATE INDEX orders_pending_reserved_idx ON orders (reserved_until) WHERE status = 'pending';

CREATE TABLE order_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id uuid NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  order_id uuid NOT NULL,
  line_no integer NOT NULL,
  product_id uuid NOT NULL,
  variant_id uuid NOT NULL,
  sku text NOT NULL,
  name_ru text NOT NULL,
  name_kk text,
  unit_label text,
  quantity numeric(14,3) NOT NULL,
  unit_price_minor bigint NOT NULL,
  line_subtotal_minor bigint NOT NULL,
  line_discount_minor bigint NOT NULL DEFAULT 0,
  line_total_minor bigint NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (order_id, line_no),
  UNIQUE (id, store_id),
  UNIQUE (id, order_id, store_id),
  CONSTRAINT order_items_line_no_positive CHECK (line_no > 0),
  CONSTRAINT order_items_quantity_positive CHECK (quantity > 0),
  CONSTRAINT order_items_money_nonnegative CHECK (unit_price_minor >= 0 AND line_subtotal_minor >= 0 AND line_discount_minor >= 0 AND line_total_minor >= 0),
  CONSTRAINT order_items_line_total_formula CHECK (line_total_minor = line_subtotal_minor - line_discount_minor),
  CONSTRAINT order_items_order_store_fk
    FOREIGN KEY (order_id, store_id) REFERENCES orders(id, store_id) ON DELETE CASCADE,
  CONSTRAINT order_items_product_store_fk
    FOREIGN KEY (product_id, store_id) REFERENCES products(id, store_id) ON DELETE RESTRICT,
  CONSTRAINT order_items_variant_store_fk
    FOREIGN KEY (variant_id, store_id) REFERENCES product_variants(id, store_id) ON DELETE RESTRICT
);
CREATE INDEX order_items_order_idx ON order_items (order_id);
CREATE INDEX order_items_store_variant_idx ON order_items (store_id, variant_id);
CREATE INDEX order_items_product_idx ON order_items (product_id);

CREATE TABLE order_status_history (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  from_status text,
  to_status text NOT NULL,
  actor_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT order_status_history_from CHECK (from_status IS NULL OR from_status IN ('pending','confirmed','preparing','ready','out_for_delivery','completed','cancelled','expired')),
  CONSTRAINT order_status_history_to CHECK (to_status IN ('pending','confirmed','preparing','ready','out_for_delivery','completed','cancelled','expired'))
);
CREATE INDEX order_status_history_order_idx ON order_status_history (order_id, created_at);
