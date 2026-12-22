-- Phase 41.41: explicit sale unit and unit label metadata for the 12 active products.
-- The quantity semantics are unchanged: one stock unit is one variant/package.
-- size_label, package_label, prices, stock and order snapshots are intentionally untouched.

WITH unit_mapping(legacy_id, sale_unit, unit_label) AS (
  VALUES
    ('avocado-hass',    'piece',    'шт'),
    ('bananas',         'kilogram', 'кг'),
    ('juice-orange',    'piece',    'шт'),
    ('milk-farm',       'piece',    'шт'),
    ('coffee-beans',    'package',  'упаковка'),
    ('honey-herbs',     'package',  'упаковка'),
    ('pasta-durum',     'package',  'упаковка'),
    ('cheese-gouda',    'package',  'упаковка'),
    ('tomatoes-cherry', 'package',  'упаковка'),
    ('bread-sourdough', 'package',  'упаковка'),
    ('tea-black',       'package',  'упаковка'),
    ('eggs-c1',         'package',  'упаковка')
)
UPDATE public.products p
   SET sale_unit = m.sale_unit
  FROM unit_mapping m
 WHERE p.store_id = '00000000-0000-0000-0000-000000000001'
   AND p.legacy_id = m.legacy_id;

WITH unit_mapping(legacy_id, unit_label) AS (
  VALUES
    ('avocado-hass',    'шт'),
    ('bananas',         'кг'),
    ('juice-orange',    'шт'),
    ('milk-farm',       'шт'),
    ('coffee-beans',    'упаковка'),
    ('honey-herbs',     'упаковка'),
    ('pasta-durum',     'упаковка'),
    ('cheese-gouda',    'упаковка'),
    ('tomatoes-cherry', 'упаковка'),
    ('bread-sourdough', 'упаковка'),
    ('tea-black',       'упаковка'),
    ('eggs-c1',         'упаковка')
)
UPDATE public.product_variants v
   SET unit_label = m.unit_label
  FROM unit_mapping m, public.products p
 WHERE v.store_id = '00000000-0000-0000-0000-000000000001'
   AND v.is_default
   AND p.id = v.product_id
   AND p.store_id = v.store_id
   AND p.legacy_id = m.legacy_id;
