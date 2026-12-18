-- Nissomarket 2.0 — Phase 23.1.5D
-- Ensure customer_order_claims.customer_id matches orders.customer_id.

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM public.customer_order_claims c
      JOIN public.orders o ON o.id = c.order_id
     WHERE c.customer_id <> o.customer_id
  ) THEN
    RAISE EXCEPTION 'CUSTOMER_ORDER_CLAIM_MISMATCH_EXISTS';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.customer_order_claim_matches_order()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.orders o
     WHERE o.id = NEW.order_id AND o.customer_id = NEW.customer_id
  ) THEN
    RAISE EXCEPTION 'CUSTOMER_ORDER_CLAIM_MISMATCH' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

ALTER FUNCTION public.customer_order_claim_matches_order() OWNER TO nissomarket_owner;
REVOKE ALL ON FUNCTION public.customer_order_claim_matches_order() FROM PUBLIC;

DROP TRIGGER IF EXISTS customer_order_claims_match_order ON public.customer_order_claims;
CREATE TRIGGER customer_order_claims_match_order
  BEFORE INSERT OR UPDATE ON public.customer_order_claims
  FOR EACH ROW EXECUTE FUNCTION public.customer_order_claim_matches_order();

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nissomarket_catalog') THEN
    GRANT EXECUTE ON FUNCTION public.customer_order_claim_matches_order() TO nissomarket_catalog;
  END IF;
END $$;
