CREATE TABLE store_inventory (
  store_id uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  variant_id uuid NOT NULL,
  on_hand numeric(14,3) NOT NULL DEFAULT 0,
  reserved numeric(14,3) NOT NULL DEFAULT 0,
  safety_stock numeric(14,3) NOT NULL DEFAULT 0,
  version integer NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (store_id, variant_id),
  CONSTRAINT store_inventory_variant_same_store
    FOREIGN KEY (variant_id, store_id) REFERENCES product_variants(id, store_id)
    ON DELETE RESTRICT,
  CONSTRAINT store_inventory_nonnegative CHECK (on_hand >= 0 AND reserved >= 0 AND safety_stock >= 0),
  CONSTRAINT store_inventory_reserved_within_on_hand CHECK (reserved <= on_hand),
  CONSTRAINT store_inventory_version_nonnegative CHECK (version >= 0)
);
CREATE INDEX store_inventory_variant_idx ON store_inventory (variant_id);

CREATE TABLE inventory_movements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id uuid NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  variant_id uuid NOT NULL,
  movement_type text NOT NULL,
  on_hand_delta numeric(14,3) NOT NULL DEFAULT 0,
  reserved_delta numeric(14,3) NOT NULL DEFAULT 0,
  order_id uuid,
  reference_type text,
  reference_id text,
  reason text,
  actor_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  idempotency_key text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT inventory_movements_variant_same_store
    FOREIGN KEY (variant_id, store_id) REFERENCES product_variants(id, store_id)
    ON DELETE RESTRICT,
  CONSTRAINT inventory_movements_order_same_store
    FOREIGN KEY (order_id, store_id) REFERENCES orders(id, store_id)
    ON DELETE RESTRICT,
  CONSTRAINT inventory_movements_type CHECK (movement_type IN ('receipt','allocation','reservation','reservation_release','sale','return','adjustment','transfer_in','transfer_out','waste','stocktake')),
  CONSTRAINT inventory_movements_delta_nonzero CHECK (on_hand_delta <> 0 OR reserved_delta <> 0),
  CONSTRAINT inventory_movements_adjustment_reason CHECK (movement_type NOT IN ('adjustment','waste') OR length(btrim(coalesce(reason,''))) > 0)
);
CREATE UNIQUE INDEX inventory_movements_idempotency_unique
  ON inventory_movements (store_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX inventory_movements_store_variant_created_idx ON inventory_movements (store_id, variant_id, created_at);
CREATE INDEX inventory_movements_order_idx ON inventory_movements (order_id);
CREATE INDEX inventory_movements_type_created_idx ON inventory_movements (movement_type, created_at);

CREATE TABLE stock_reservations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL,
  order_item_id uuid NOT NULL,
  store_id uuid NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  variant_id uuid NOT NULL,
  quantity numeric(14,3) NOT NULL,
  status text NOT NULL DEFAULT 'active',
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  released_at timestamptz,
  consumed_at timestamptz,
  UNIQUE (order_item_id),
  UNIQUE (id, store_id),
  CONSTRAINT stock_reservations_quantity_positive CHECK (quantity > 0),
  CONSTRAINT stock_reservations_status CHECK (status IN ('active','released','consumed','expired')),
  CONSTRAINT stock_reservations_expiry_after_created CHECK (expires_at > created_at),
  CONSTRAINT stock_reservations_order_store_fk
    FOREIGN KEY (order_id, store_id) REFERENCES orders(id, store_id) ON DELETE RESTRICT,
  CONSTRAINT stock_reservations_item_order_store_fk
    FOREIGN KEY (order_item_id, order_id, store_id) REFERENCES order_items(id, order_id, store_id) ON DELETE RESTRICT,
  CONSTRAINT stock_reservations_variant_store_fk
    FOREIGN KEY (variant_id, store_id) REFERENCES product_variants(id, store_id) ON DELETE RESTRICT
);
CREATE INDEX stock_reservations_status_expires_idx ON stock_reservations (status, expires_at);
CREATE INDEX stock_reservations_store_variant_status_idx ON stock_reservations (store_id, variant_id, status);
