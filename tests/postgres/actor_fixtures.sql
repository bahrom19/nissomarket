INSERT INTO users (id, email, full_name, password_hash, status, is_super_admin)
VALUES ('00000000-0000-0000-0000-00000000a002', 'regular@example.invalid', 'Regular Staff', '$argon2id$v=19$m=65536,t=3,p=4$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', 'active', false)
ON CONFLICT (id) DO NOTHING;

INSERT INTO orders (id, store_id, order_number, customer_id, status, payment_status,
  fulfillment_type, locale, currency, subtotal_minor, discount_minor, delivery_minor,
  total_minor, item_count, customer_name, customer_phone, idempotency_key)
VALUES ('00000000-0000-0000-0000-00000000d003',
        '00000000-0000-0000-0000-000000000001',
        'NS-SAT-FOUNDATION-000003',
        '00000000-0000-0000-0000-00000000b001',
        'pending','paid','pickup','ru','KZT',100000,0,0,100000,1,
        'Test Customer','+77000000001','actor-order-3');

INSERT INTO order_items (id, store_id, order_id, line_no, product_id, variant_id, sku,
  name_ru, quantity, unit_price_minor, line_subtotal_minor, line_discount_minor, line_total_minor)
VALUES ('00000000-0000-0000-0000-00000000d004',
        '00000000-0000-0000-0000-000000000001',
        '00000000-0000-0000-0000-00000000d003',1,
        '00000000-0000-0000-0000-00000000c001',
        '00000000-0000-0000-0000-00000000c002',
        'NS-FOUNDATION-1','Foundation Product',1,100000,100000,0,100000);

INSERT INTO payments (id, store_id, order_id, method, status, amount_minor, currency)
VALUES ('00000000-0000-0000-0000-00000000e008','00000000-0000-0000-0000-000000000001',
        '00000000-0000-0000-0000-00000000d003','qr','paid',100000,'KZT');
