-- Phase 42.7.3 / 42.7.15: atomic variant cart and order snapshot schema.
--
-- The former Migration 61 (20261223110000__order_items_variant_snapshot.sql)
-- is folded into this migration. Both files were untracked, no commit contained
-- either one, and no persistent environment had applied 60 or 61 when they were
-- consolidated. There is deliberately no separate Migration 61; schema 60-only
-- can no longer be committed by the migration runner.
--
-- scripts/migrate.sh applies this file inside one transaction; do not add
-- BEGIN/COMMIT here. Any failure must roll back the whole file to schema 59.
--
-- This migration is structural only. It does not change cart API, checkout,
-- order logic or frontend behavior. Backfill includes all cart rows, including
-- converted carts and carts whose expires_at is already in the past.

-- The composite unique key is required by the composite FK below. Add it only
-- when an equivalent unique constraint is not already present.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint c
     WHERE c.conrelid = 'public.product_variants'::regclass
       AND c.contype = 'u'
       AND (
         SELECT array_agg(a.attname::text ORDER BY k.ord)
           FROM unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord)
           JOIN pg_catalog.pg_attribute a
             ON a.attrelid = c.conrelid AND a.attnum = k.attnum
       ) = ARRAY['id', 'product_id', 'store_id']
  ) THEN
    ALTER TABLE public.product_variants
      ADD CONSTRAINT product_variants_id_product_store_key
      UNIQUE (id, product_id, store_id);
  END IF;
END $$;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM information_schema.columns
     WHERE table_schema = 'public'
       AND table_name = 'cart_items'
       AND column_name = 'variant_id'
  ) THEN
    RAISE EXCEPTION 'CART_ITEMS_VARIANT_ID_ALREADY_EXISTS';
  END IF;
END $$;

ALTER TABLE public.cart_items
  ADD COLUMN variant_id uuid;

CREATE TEMP TABLE cart_items_variant_preflight_before ON COMMIT DROP AS
SELECT count(*)::bigint AS item_count,
       COALESCE(sum(quantity), 0)::bigint AS quantity_sum,
       COALESCE(sum(unit_price_minor::numeric * quantity), 0)::numeric AS snapshot_total
  FROM public.cart_items;

-- Exact product/store/default match. No cart status or expiry filter.
UPDATE public.cart_items ci
   SET variant_id = v.id
  FROM public.product_variants v
 WHERE v.product_id = ci.product_id
   AND v.store_id = ci.store_id
   AND v.is_default = true;

DO $$
DECLARE
  before_row record;
  after_row record;
BEGIN
  SELECT * INTO before_row FROM cart_items_variant_preflight_before;
  SELECT count(*)::bigint AS item_count,
         COALESCE(sum(quantity), 0)::bigint AS quantity_sum,
         COALESCE(sum(unit_price_minor::numeric * quantity), 0)::numeric AS snapshot_total
    INTO after_row
    FROM public.cart_items;

  IF after_row.item_count <> before_row.item_count
     OR after_row.quantity_sum <> before_row.quantity_sum
     OR after_row.snapshot_total <> before_row.snapshot_total THEN
    RAISE EXCEPTION 'CART_ITEMS_BACKFILL_SNAPSHOT_CHANGED';
  END IF;

  IF EXISTS (SELECT 1 FROM public.cart_items WHERE variant_id IS NULL) THEN
    RAISE EXCEPTION 'CART_ITEMS_DEFAULT_VARIANT_MISSING';
  END IF;

  IF EXISTS (
    SELECT 1
      FROM public.cart_items
     GROUP BY cart_id, variant_id
    HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'CART_ITEMS_VARIANT_DUPLICATE';
  END IF;

  IF EXISTS (
    SELECT 1
      FROM public.cart_items ci
      LEFT JOIN public.product_variants v ON v.id = ci.variant_id
     WHERE v.id IS NULL
        OR v.product_id <> ci.product_id
        OR v.store_id <> ci.store_id
        OR v.is_default IS DISTINCT FROM true
  ) THEN
    RAISE EXCEPTION 'CART_ITEMS_VARIANT_LINK_INVALID';
  END IF;
END $$;

ALTER TABLE public.cart_items
  ALTER COLUMN variant_id SET NOT NULL;

ALTER TABLE public.cart_items
  ADD CONSTRAINT cart_items_variant_same_product
  FOREIGN KEY (variant_id, product_id, store_id)
  REFERENCES public.product_variants(id, product_id, store_id)
  ON DELETE RESTRICT;

-- Guard the destructive PK replacement. The old PK must still be the expected
-- product-based key before it is removed.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint c
     WHERE c.conrelid = 'public.cart_items'::regclass
       AND c.conname = 'cart_items_pkey'
       AND c.contype = 'p'
       AND (
         SELECT array_agg(a.attname::text ORDER BY k.ord)
           FROM unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord)
           JOIN pg_catalog.pg_attribute a
             ON a.attrelid = c.conrelid AND a.attnum = k.attnum
       ) = ARRAY['cart_id', 'product_id']
  ) THEN
    RAISE EXCEPTION 'CART_ITEMS_PK_UNEXPECTED';
  END IF;
END $$;

ALTER TABLE public.cart_items
  DROP CONSTRAINT cart_items_pkey;

ALTER TABLE public.cart_items
  ADD CONSTRAINT cart_items_pkey
  PRIMARY KEY (cart_id, variant_id);

CREATE INDEX IF NOT EXISTS cart_items_variant_idx
  ON public.cart_items(variant_id);

-- ---------------------------------------------------------------------------
-- Former Migration 61 (Phase 42.7.6B): order_items variant snapshot.
-- This section is intentionally part of the same atomic Migration 60.
-- It adds nullable historical snapshot columns and the composite
-- variant/product/store FK without rewriting historical order rows.
-- ---------------------------------------------------------------------------

-- The composite FK below relies on the unique key created above by this same
-- migration.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint c
     WHERE c.conrelid = 'public.product_variants'::regclass
       AND c.contype = 'u'
       AND (
         SELECT array_agg(a.attname::text ORDER BY k.ord)
           FROM unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord)
           JOIN pg_catalog.pg_attribute a
             ON a.attrelid = c.conrelid AND a.attnum = k.attnum
       ) = ARRAY['id', 'product_id', 'store_id']
  ) THEN
    RAISE EXCEPTION 'PRODUCT_VARIANTS_COMPOSITE_UNIQUE_MISSING';
  END IF;
END $$;

-- Do not repair historical rows automatically. A mismatched historical row must
-- stop the migration before the variant/product/store FK is introduced.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM public.order_items oi
      LEFT JOIN public.product_variants v
        ON v.id = oi.variant_id
       AND v.product_id = oi.product_id
       AND v.store_id = oi.store_id
     WHERE v.id IS NULL
  ) THEN
    RAISE EXCEPTION 'ORDER_ITEMS_VARIANT_PRODUCT_MISMATCH';
  END IF;
END $$;

ALTER TABLE public.order_items
  ADD COLUMN size_label text,
  ADD COLUMN package_label text;

ALTER TABLE public.order_items
  ADD CONSTRAINT order_items_variant_same_product
  FOREIGN KEY (variant_id, product_id, store_id)
  REFERENCES public.product_variants(id, product_id, store_id)
  ON DELETE RESTRICT;

-- Phase 42.7.18: allow the catalog-backed backend startup guard to read the
-- migration ledger. Schema 59 does not have this grant, so a 59 database cannot
-- satisfy the startup guard. The grant is inside atomic Migration 60 and is
-- rolled back with the migration on failure.
GRANT SELECT ON TABLE public.schema_migrations TO nissomarket_catalog;
