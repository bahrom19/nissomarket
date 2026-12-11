CREATE TABLE categories (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  parent_id uuid,
  code text NOT NULL,
  sort_order integer NOT NULL DEFAULT 0,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT categories_code_nonempty CHECK (length(btrim(code)) > 0),
  UNIQUE (store_id, code),
  UNIQUE (id, store_id),
  CONSTRAINT categories_parent_same_store
    FOREIGN KEY (parent_id, store_id) REFERENCES categories(id, store_id)
    ON DELETE RESTRICT
);
CREATE INDEX categories_store_parent_sort_idx ON categories (store_id, parent_id, sort_order);

CREATE TABLE category_translations (
  category_id uuid NOT NULL,
  store_id uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  locale text NOT NULL,
  name text NOT NULL,
  slug text NOT NULL,
  PRIMARY KEY (category_id, locale),
  CONSTRAINT category_translations_locale CHECK (locale IN ('ru','kk')),
  CONSTRAINT category_translations_category_same_store
    FOREIGN KEY (category_id, store_id) REFERENCES categories(id, store_id)
    ON DELETE CASCADE,
  UNIQUE (store_id, locale, slug)
);
CREATE INDEX category_translations_store_locale_idx ON category_translations (store_id, locale);

CREATE TABLE products (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id uuid NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  category_id uuid NOT NULL,
  legacy_id text,
  status text NOT NULL DEFAULT 'draft',
  sale_unit text NOT NULL,
  package_label text,
  net_content_amount numeric(14,3),
  net_content_unit text,
  base_price_minor bigint NOT NULL,
  compare_at_price_minor bigint,
  currency char(3) NOT NULL,
  badge_code text,
  is_featured boolean NOT NULL DEFAULT false,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  archived_at timestamptz,
  CONSTRAINT products_status CHECK (status IN ('draft','active','archived')),
  CONSTRAINT products_sale_unit CHECK (sale_unit IN ('piece','kilogram','litre','package')),
  CONSTRAINT products_net_content_unit CHECK (net_content_unit IS NULL OR net_content_unit IN ('g','ml','piece')),
  CONSTRAINT products_price_nonnegative CHECK (base_price_minor >= 0),
  CONSTRAINT products_compare_price CHECK (compare_at_price_minor IS NULL OR compare_at_price_minor >= base_price_minor),
  CONSTRAINT products_net_content_positive CHECK (net_content_amount IS NULL OR net_content_amount > 0),
  CONSTRAINT products_currency_uppercase CHECK (currency = upper(currency)),
  UNIQUE (id, store_id),
  CONSTRAINT products_category_same_store
    FOREIGN KEY (category_id, store_id) REFERENCES categories(id, store_id)
    ON DELETE RESTRICT
);
CREATE UNIQUE INDEX products_store_legacy_unique ON products (store_id, legacy_id) WHERE legacy_id IS NOT NULL;
CREATE INDEX products_store_status_idx ON products (store_id, status);
CREATE INDEX products_store_category_idx ON products (store_id, category_id);
CREATE INDEX products_store_featured_idx ON products (store_id, is_featured);

CREATE TABLE product_translations (
  product_id uuid NOT NULL,
  store_id uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  locale text NOT NULL,
  name text NOT NULL,
  slug text NOT NULL,
  short_description text,
  description text,
  details jsonb NOT NULL DEFAULT '[]'::jsonb,
  PRIMARY KEY (product_id, locale),
  CONSTRAINT product_translations_locale CHECK (locale IN ('ru','kk')),
  CONSTRAINT product_translations_details_array CHECK (jsonb_typeof(details) = 'array'),
  CONSTRAINT product_translations_product_same_store
    FOREIGN KEY (product_id, store_id) REFERENCES products(id, store_id)
    ON DELETE CASCADE,
  UNIQUE (store_id, locale, slug)
);
CREATE INDEX product_translations_search_idx
  ON product_translations USING gin (name gin_trgm_ops);
CREATE INDEX product_translations_store_locale_idx ON product_translations (store_id, locale);

CREATE TABLE product_images (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id uuid NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  storage_key text NOT NULL UNIQUE,
  alt_text text,
  mime_type text NOT NULL,
  byte_size bigint NOT NULL,
  width integer,
  height integer,
  checksum_sha256 char(64) NOT NULL,
  sort_order integer NOT NULL DEFAULT 0,
  is_primary boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT product_images_mime CHECK (mime_type IN ('image/jpeg','image/png','image/webp')),
  CONSTRAINT product_images_byte_size CHECK (byte_size >= 0),
  CONSTRAINT product_images_dimensions CHECK ((width IS NULL OR width > 0) AND (height IS NULL OR height > 0)),
  CONSTRAINT product_images_checksum CHECK (checksum_sha256 ~ '^[0-9a-fA-F]{64}$'),
  UNIQUE (product_id, sort_order)
);
CREATE INDEX product_images_product_idx ON product_images (product_id);
CREATE UNIQUE INDEX product_images_one_primary ON product_images (product_id) WHERE is_primary;

CREATE TABLE product_variants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id uuid NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  product_id uuid NOT NULL,
  variant_key text NOT NULL,
  size_label text,
  sku text NOT NULL,
  price_minor bigint,
  compare_at_price_minor bigint,
  unit_label text,
  is_default boolean NOT NULL DEFAULT false,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT product_variants_variant_key_nonempty CHECK (length(btrim(variant_key)) > 0),
  CONSTRAINT product_variants_sku_nonempty CHECK (length(btrim(sku)) > 0),
  CONSTRAINT product_variants_price CHECK (price_minor IS NULL OR price_minor >= 0),
  CONSTRAINT product_variants_compare CHECK (compare_at_price_minor IS NULL OR price_minor IS NULL OR compare_at_price_minor >= price_minor),
  UNIQUE (store_id, sku),
  UNIQUE (product_id, variant_key),
  UNIQUE (id, store_id),
  CONSTRAINT product_variants_product_same_store
    FOREIGN KEY (product_id, store_id) REFERENCES products(id, store_id)
    ON DELETE CASCADE
);
CREATE INDEX product_variants_product_active_idx ON product_variants (product_id, is_active);
CREATE INDEX product_variants_store_sku_idx ON product_variants (store_id, sku);
CREATE UNIQUE INDEX product_variants_one_default ON product_variants (product_id) WHERE is_default;
