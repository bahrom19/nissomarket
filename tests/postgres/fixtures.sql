INSERT INTO users (id, email, full_name, password_hash, status, is_super_admin)
VALUES ('00000000-0000-0000-0000-00000000a001', 'app@example.invalid', 'App Actor', '$argon2id$v=19$m=65536,t=3,p=4$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', 'active', true);

INSERT INTO customers (id, phone, full_name, locale)
VALUES ('00000000-0000-0000-0000-00000000b001', '+77000000001', 'Test Customer', 'ru');

INSERT INTO products (id, store_id, category_id, legacy_id, status, sale_unit, base_price_minor, currency)
VALUES ('00000000-0000-0000-0000-00000000c001',
        '00000000-0000-0000-0000-000000000001',
        '00000000-0000-0000-0000-000000003001',
        'foundation-product','active','piece',100000,'KZT');

INSERT INTO product_variants (id, store_id, product_id, variant_key, sku, price_minor, is_default)
VALUES ('00000000-0000-0000-0000-00000000c002',
        '00000000-0000-0000-0000-000000000001',
        '00000000-0000-0000-0000-00000000c001','default','NS-FOUNDATION-1',100000,true);

INSERT INTO store_inventory (store_id, variant_id, on_hand, reserved, safety_stock)
VALUES ('00000000-0000-0000-0000-000000000001',
        '00000000-0000-0000-0000-00000000c002',10,0,0);

INSERT INTO orders (id, store_id, order_number, customer_id, status, payment_status,
  fulfillment_type, locale, currency, subtotal_minor, discount_minor, delivery_minor,
  total_minor, item_count, customer_name, customer_phone, idempotency_key)
VALUES ('00000000-0000-0000-0000-00000000d001',
        '00000000-0000-0000-0000-000000000001',
        'NS-SAT-FOUNDATION-000001',
        '00000000-0000-0000-0000-00000000b001',
        'pending','paid','pickup','ru','KZT',100000,0,0,100000,1,
        'Test Customer','+77000000001','foundation-order-1');

INSERT INTO order_items (id, store_id, order_id, line_no, product_id, variant_id, sku,
  name_ru, quantity, unit_price_minor, line_subtotal_minor, line_discount_minor, line_total_minor)
VALUES ('00000000-0000-0000-0000-00000000d002',
        '00000000-0000-0000-0000-000000000001',
        '00000000-0000-0000-0000-00000000d001',1,
        '00000000-0000-0000-0000-00000000c001',
        '00000000-0000-0000-0000-00000000c002',
        'NS-FOUNDATION-1','Foundation Product',1,100000,100000,0,100000);

INSERT INTO payments (id, store_id, order_id, method, status, amount_minor, currency)
VALUES
 ('00000000-0000-0000-0000-00000000e001','00000000-0000-0000-0000-000000000001',
  '00000000-0000-0000-0000-00000000d001','cash','paid',100000,'KZT'),
 ('00000000-0000-0000-0000-00000000e002','00000000-0000-0000-0000-000000000001',
  '00000000-0000-0000-0000-00000000d001','qr','paid',100000,'KZT');

INSERT INTO stock_reservations (id, order_id, order_item_id, store_id, variant_id, quantity, status, expires_at)
VALUES ('00000000-0000-0000-0000-00000000f001',
        '00000000-0000-0000-0000-00000000d001',
        '00000000-0000-0000-0000-00000000d002',
        '00000000-0000-0000-0000-000000000001',
        '00000000-0000-0000-0000-00000000c002',1,'active',now() + interval '30 minutes');
