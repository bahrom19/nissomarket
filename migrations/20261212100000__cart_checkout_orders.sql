-- Phase 16: guest carts, default product variants and order idempotency.
-- Additive only. No existing table/column is dropped or rewritten.

CREATE TABLE public.carts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id uuid NOT NULL REFERENCES public.stores(id) ON DELETE CASCADE,
  token_hash char(64) NOT NULL UNIQUE,
  status text NOT NULL DEFAULT 'active',
  currency char(3) NOT NULL DEFAULT 'KZT',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  CONSTRAINT carts_status CHECK (status IN ('active','converted','expired')),
  CONSTRAINT carts_currency CHECK (currency = upper(currency))
);
CREATE INDEX carts_store_status_idx ON public.carts (store_id, status, created_at DESC);

CREATE TABLE public.cart_items (
  cart_id uuid NOT NULL REFERENCES public.carts(id) ON DELETE CASCADE,
  store_id uuid NOT NULL REFERENCES public.stores(id) ON DELETE CASCADE,
  product_id uuid NOT NULL REFERENCES public.products(id) ON DELETE RESTRICT,
  quantity integer NOT NULL,
  unit_price_minor bigint NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (cart_id, product_id),
  CONSTRAINT cart_items_quantity CHECK (quantity > 0 AND quantity <= 99),
  CONSTRAINT cart_items_price CHECK (unit_price_minor >= 0),
  CONSTRAINT cart_items_product_same_store FOREIGN KEY (product_id, store_id)
    REFERENCES public.products(id, store_id) ON DELETE RESTRICT
);
CREATE INDEX cart_items_product_idx ON public.cart_items (product_id);

-- One default variant per product; no inventory rows or stock are invented.
INSERT INTO public.product_variants(
  store_id, product_id, variant_key, size_label, sku, price_minor,
  compare_at_price_minor, unit_label, is_default, is_active
)
SELECT p.store_id, p.id, 'default', p.package_label,
       'LEGACY-' || COALESCE(p.legacy_id, p.id::text),
       p.base_price_minor, p.compare_at_price_minor, 'default', true, true
  FROM public.products p
 WHERE NOT EXISTS (
   SELECT 1 FROM public.product_variants v
    WHERE v.product_id = p.id AND v.variant_key = 'default'
 )
ON CONFLICT DO NOTHING;

CREATE TABLE public.order_idempotency (
  store_id uuid NOT NULL REFERENCES public.stores(id) ON DELETE CASCADE,
  idempotency_key text NOT NULL,
  request_hash char(64) NOT NULL,
  order_id uuid NOT NULL REFERENCES public.orders(id) ON DELETE RESTRICT,
  response jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (store_id, idempotency_key),
  CONSTRAINT order_idempotency_key_format CHECK (idempotency_key ~ '^[A-Za-z0-9._:-]{8,128}$'),
  CONSTRAINT order_idempotency_hash CHECK (request_hash ~ '^[0-9a-f]{64}$')
);
CREATE INDEX order_idempotency_order_idx ON public.order_idempotency (order_id);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='nissomarket_catalog') THEN
    GRANT SELECT ON public.carts, public.cart_items, public.orders, public.order_items,
      public.order_counters, public.customers, public.product_variants
      TO nissomarket_catalog;
    GRANT INSERT, UPDATE, DELETE ON public.carts, public.cart_items TO nissomarket_catalog;
    GRANT INSERT ON public.orders, public.order_items, public.order_counters,
      public.customers, public.order_idempotency, public.audit_logs
      TO nissomarket_catalog;
    GRANT UPDATE ON public.orders, public.order_items, public.customers TO nissomarket_catalog;
    GRANT DELETE ON public.order_idempotency TO nissomarket_catalog;
  END IF;
END $$;
