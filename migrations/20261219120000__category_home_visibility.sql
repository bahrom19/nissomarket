-- Category home visibility controls for the storefront.
ALTER TABLE public.categories
  ADD COLUMN show_on_home boolean NOT NULL DEFAULT true;

-- Preserve the existing home behavior at migration time: categories without
-- active products were not displayed on the home page. Owners can change this
-- explicitly later through the admin panel.
UPDATE public.categories c
SET show_on_home = EXISTS (
  SELECT 1
  FROM public.products p
  WHERE p.category_id = c.id
    AND p.store_id = c.store_id
    AND p.status = 'active'
);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nissomarket_catalog') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE
      ON public.categories, public.category_translations
      TO nissomarket_catalog;
  END IF;
END $$;
