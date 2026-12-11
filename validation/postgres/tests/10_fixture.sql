INSERT INTO stores (id, code, name, city, address, currency, locale_default)
VALUES ('00000000-0000-0000-0000-000000000002','test-store-2','Test Store 2','Сатпаев','Test address','KZT','ru');

INSERT INTO categories (id, store_id, code, sort_order)
VALUES ('00000000-0000-0000-0000-000000000302','00000000-0000-0000-0000-000000000002','test-category-2',1);

INSERT INTO customers (id, phone, full_name, locale)
VALUES ('00000000-0000-0000-0000-000000000401','+77001112233','Test Customer','ru');

INSERT INTO products (
  id, store_id, category_id, legacy_id, status, sale_unit, base_price_minor, currency
) VALUES (
  '00000000-0000-0000-0000-000000000501',
  '00000000-0000-0000-0000-000000000001',
  '00000000-0000-0000-0000-000000003001',
  'test-product', 'active', 'piece', 100000, 'KZT'
);

INSERT INTO product_translations (product_id, store_id, locale, name, slug, details)
VALUES ('00000000-0000-0000-0000-000000000501','00000000-0000-0000-0000-000000000001','ru','Тестовый товар','test-product','[]'::jsonb);

INSERT INTO product_images (
  id, product_id, storage_key, mime_type, byte_size, checksum_sha256, is_primary
) VALUES (
  '00000000-0000-0000-0000-000000000551',
  '00000000-0000-0000-0000-000000000501',
  'uploads/test-product.jpg','image/jpeg',100,
  repeat('a',64), true
);

INSERT INTO product_variants (
  id, store_id, product_id, variant_key, sku, price_minor, is_default
) VALUES (
  '00000000-0000-0000-0000-000000000601',
  '00000000-0000-0000-0000-000000000001',
  '00000000-0000-0000-0000-000000000501',
  'default','NS-TEST-1',100000,true
);

INSERT INTO store_inventory (store_id, variant_id, on_hand, reserved, safety_stock)
VALUES ('00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000601',1,1,0);

INSERT INTO orders (
  id, store_id, order_number, customer_id, status, payment_status,
  fulfillment_type, locale, currency, subtotal_minor, discount_minor,
  delivery_minor, total_minor, item_count, customer_name, customer_phone,
  idempotency_key
) VALUES (
  '00000000-0000-0000-0000-000000000701',
  '00000000-0000-0000-0000-000000000001',
  'NS-SAT-VALIDATION-000001',
  '00000000-0000-0000-0000-000000000401',
  'pending','unpaid','pickup','ru','KZT',
  100000,0,0,100000,1,'Test Customer','+77001112233','fixture-order-1'
);

INSERT INTO order_items (
  id, store_id, order_id, line_no, product_id, variant_id, sku,
  name_ru, quantity, unit_price_minor, line_subtotal_minor,
  line_discount_minor, line_total_minor
) VALUES (
  '00000000-0000-0000-0000-000000000702',
  '00000000-0000-0000-0000-000000000001',
  '00000000-0000-0000-0000-000000000701',
  1,'00000000-0000-0000-0000-000000000501','00000000-0000-0000-0000-000000000601',
  'NS-TEST-1','Тестовый товар',1,100000,100000,0,100000
);

INSERT INTO stock_reservations (
  id, order_id, order_item_id, store_id, variant_id, quantity, status, expires_at
) VALUES (
  '00000000-0000-0000-0000-000000000801',
  '00000000-0000-0000-0000-000000000701',
  '00000000-0000-0000-0000-000000000702',
  '00000000-0000-0000-0000-000000000001',
  '00000000-0000-0000-0000-000000000601',
  1,'active', now() + interval '30 minutes'
);



INSERT INTO audit_logs (
  store_id, action, entity_type, entity_id, "before", "after"
) VALUES (
  '00000000-0000-0000-0000-000000000001',
  'fixture', 'test', 'fixture', NULL, '{"ok":true}'::jsonb
);

INSERT INTO inventory_movements (
  id, store_id, variant_id, movement_type, on_hand_delta, reserved_delta,
  reference_type, reference_id, idempotency_key
) VALUES (
  '00000000-0000-0000-0000-000000000701',
  '00000000-0000-0000-0000-000000000001',
  '00000000-0000-0000-0000-000000000601',
  'receipt', 1, 0, 'manual', 'fixture', 'fixture-receipt-1'
);

INSERT INTO payments (
  id, store_id, order_id, method, status, amount_minor, currency, provider
) VALUES (
  '00000000-0000-0000-0000-000000000901',
  '00000000-0000-0000-0000-000000000001',
  '00000000-0000-0000-0000-000000000701',
  'cash','paid',100000,'KZT','manual'
);

INSERT INTO refunds (
  id, store_id, order_id, payment_id, amount_minor, currency, reason,
  status, provider, idempotency_key
) VALUES
  ('00000000-0000-0000-0000-000000000a01',
   '00000000-0000-0000-0000-000000000001',
   '00000000-0000-0000-0000-000000000701',
   '00000000-0000-0000-0000-000000000901',
   60000,'KZT','refund one','requested','manual','refund-key-1'),
  ('00000000-0000-0000-0000-000000000a02',
   '00000000-0000-0000-0000-000000000001',
   '00000000-0000-0000-0000-000000000701',
   '00000000-0000-0000-0000-000000000901',
   60000,'KZT','refund two','requested','manual','refund-key-2');
