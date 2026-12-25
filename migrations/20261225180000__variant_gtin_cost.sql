-- Variant-level GTIN and purchase cost.
--
-- GTIN is stored as raw text: leading zeroes, short/invalid values and duplicate
-- values must survive unchanged. There is deliberately no format check or
-- uniqueness constraint here; validation is an import/reporting concern.
-- Purchase cost is stored separately from retail price and compare-at price.
ALTER TABLE public.product_variants
  ADD COLUMN gtin text,
  ADD COLUMN cost_price_minor bigint;

ALTER TABLE public.product_variants
  ADD CONSTRAINT product_variants_cost_nonnegative
  CHECK (cost_price_minor IS NULL OR cost_price_minor >= 0);

CREATE INDEX product_variants_store_gtin_idx
  ON public.product_variants (store_id, gtin)
  WHERE gtin IS NOT NULL;

COMMENT ON COLUMN public.product_variants.gtin IS
  'Raw GTIN/barcode exactly as received; no normalization or check-digit enforcement.';
COMMENT ON COLUMN public.product_variants.cost_price_minor IS
  'Purchase cost in minor currency units; independent of price_minor/compare_at_price_minor.';
