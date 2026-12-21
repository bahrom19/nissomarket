#!/usr/bin/env bash
set -euo pipefail
# Local/integration only. Run as a PostgreSQL provisioning admin.
: "${PGHOST:?}"; : "${PGPORT:?}"; : "${PGDATABASE:?}"; : "${PGUSER:?}"
: "${CATALOG_DB_PASSWORD:?}"
psql -h "$PGHOST" -p "$PGPORT" -U "$PGUSER" -d "$PGDATABASE" -X -v ON_ERROR_STOP=1 <<SQL
DO \$\$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='nissomarket_catalog') THEN
    CREATE ROLE nissomarket_catalog NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='nissomarket_catalog_login') THEN
    CREATE ROLE nissomarket_catalog_login LOGIN;
  END IF;
END \$\$;
ALTER ROLE nissomarket_catalog_login PASSWORD '$CATALOG_DB_PASSWORD';
GRANT nissomarket_catalog TO nissomarket_catalog_login WITH INHERIT FALSE, SET TRUE;
GRANT USAGE ON SCHEMA public TO nissomarket_catalog;
GRANT SELECT ON public.categories, public.category_translations, public.stores,
  public.products, public.product_translations, public.product_images,
  public.store_inventory, public.inventory_movements TO nissomarket_catalog;
GRANT INSERT, UPDATE, DELETE ON public.products, public.product_translations,
  public.product_images TO nissomarket_catalog;
GRANT SELECT ON public.products, public.product_translations, public.product_images TO nissomarket_catalog;
SQL
