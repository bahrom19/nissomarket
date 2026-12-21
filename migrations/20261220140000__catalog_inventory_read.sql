-- Phase 33.2: read-only inventory visibility for the product admin.
-- The runtime catalog role may only read inventory rows and movement history.
-- Inventory writes, reservations and checkout integration remain out of scope.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='nissomarket_catalog') THEN
    GRANT SELECT ON public.store_inventory, public.inventory_movements
      TO nissomarket_catalog;
  END IF;
END $$;
