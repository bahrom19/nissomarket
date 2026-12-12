-- Expected SQLSTATEs: 23503 FK, 23505 unique, 23514 check.
SELECT validation_negative('product category from another store', $sql$
  INSERT INTO products (store_id, category_id, status, sale_unit, base_price_minor, currency)
  VALUES ('00000000-0000-0000-0000-000000000002',
          '00000000-0000-0000-0000-000000003001',
          'active','piece',100000,'KZT')
$sql$, '23503');

SELECT validation_negative('variant product/store mismatch', $sql$
  INSERT INTO product_variants (store_id, product_id, variant_key, sku, is_default)
  VALUES ('00000000-0000-0000-0000-000000000002',
          '00000000-0000-0000-0000-000000000501',
          'mismatch','NS-MISMATCH',false)
$sql$, '23503');

SELECT validation_negative('duplicate variant sku within store', $sql$
  INSERT INTO product_variants (store_id, product_id, variant_key, sku, is_default)
  VALUES ('00000000-0000-0000-0000-000000000001',
          '00000000-0000-0000-0000-000000000501',
          'other','NS-TEST-1',false)
$sql$, '23505');

SELECT validation_negative('duplicate product legacy id within store', $sql$
  INSERT INTO products (store_id, category_id, legacy_id, status, sale_unit, base_price_minor, currency)
  VALUES ('00000000-0000-0000-0000-000000000001',
          '00000000-0000-0000-0000-000000003001',
          'test-product','active','piece',100000,'KZT')
$sql$, '23505');

SELECT validation_negative('category parent from another store', $sql$
  INSERT INTO categories (store_id, parent_id, code)
  VALUES ('00000000-0000-0000-0000-000000000002',
          '00000000-0000-0000-0000-000000003001',
          'bad-parent')
$sql$, '23503');

SELECT validation_negative('duplicate category translation slug', $sql$
  WITH c AS (
    INSERT INTO categories (store_id, code)
    VALUES ('00000000-0000-0000-0000-000000000001','new-category')
    RETURNING id
  )
  INSERT INTO category_translations (category_id, store_id, locale, name, slug)
  SELECT id, '00000000-0000-0000-0000-000000000001', 'ru', 'New', 'ovoshchi-frukty-zelen' FROM c
$sql$, '23505');

SELECT validation_negative('second primary product image', $sql$
  INSERT INTO product_images (product_id, storage_key, mime_type, byte_size, checksum_sha256, is_primary, sort_order)
  VALUES ('00000000-0000-0000-0000-000000000501','uploads/test-product-2.jpg','image/jpeg',100,repeat('b',64),true,1)
$sql$, '23505');

SELECT validation_negative('negative product price', $sql$
  INSERT INTO products (store_id, category_id, status, sale_unit, base_price_minor, currency)
  VALUES ('00000000-0000-0000-0000-000000000001',
          '00000000-0000-0000-0000-000000003001','active','piece',-1,'KZT')
$sql$, '23514');

SELECT validation_negative('invalid product sale unit', $sql$
  INSERT INTO products (store_id, category_id, status, sale_unit, base_price_minor, currency)
  VALUES ('00000000-0000-0000-0000-000000000001',
          '00000000-0000-0000-0000-000000003001','active','bogus',100000,'KZT')
$sql$, '23514');

SELECT validation_negative('order item product from another store', $sql$
  WITH p AS (
    INSERT INTO products (store_id, category_id, status, sale_unit, base_price_minor, currency)
    VALUES ('00000000-0000-0000-0000-000000000002',
            '00000000-0000-0000-0000-000000000302','active','piece',100000,'KZT')
    RETURNING id
  ), v AS (
    INSERT INTO product_variants (store_id, product_id, variant_key, sku, is_default)
    SELECT '00000000-0000-0000-0000-000000000002', id, 'default', 'NS-OTHER-STORE', true FROM p
    RETURNING id
  )
  INSERT INTO order_items (store_id, order_id, line_no, product_id, variant_id, sku,
                           name_ru, quantity, unit_price_minor, line_subtotal_minor,
                           line_discount_minor, line_total_minor)
  SELECT '00000000-0000-0000-0000-000000000001',
         '00000000-0000-0000-0000-000000000701', 2, p.id, v.id, 'NS-OTHER-STORE',
         'Other', 1, 100000, 100000, 0, 100000
  FROM p, v
$sql$, '23503');

SELECT validation_negative('duplicate reservation for order item', $sql$
  INSERT INTO stock_reservations (order_id, order_item_id, store_id, variant_id, quantity, status, expires_at)
  VALUES ('00000000-0000-0000-0000-000000000701',
          '00000000-0000-0000-0000-000000000702',
          '00000000-0000-0000-0000-000000000001',
          '00000000-0000-0000-0000-000000000601',1,'active',now() + interval '30 minutes')
$sql$, '23505');

SELECT validation_negative('reservation store mismatch', $sql$
  WITH o AS (
    INSERT INTO orders (store_id, order_number, customer_id, status, payment_status,
      fulfillment_type, locale, currency, subtotal_minor, discount_minor, delivery_minor,
      total_minor, item_count, customer_name, customer_phone, idempotency_key)
    VALUES ('00000000-0000-0000-0000-000000000001','NS-SAT-VALIDATION-000004',
      '00000000-0000-0000-0000-000000000401','pending','unpaid','pickup','ru','KZT',
      100000,0,0,100000,1,'Test Customer','+77001112233','fixture-order-4')
    RETURNING id
  ), i AS (
    INSERT INTO order_items (store_id, order_id, line_no, product_id, variant_id, sku,
                             name_ru, quantity, unit_price_minor, line_subtotal_minor,
                             line_discount_minor, line_total_minor)
    SELECT '00000000-0000-0000-0000-000000000001', o.id, 1,
           '00000000-0000-0000-0000-000000000501',
           '00000000-0000-0000-0000-000000000601',
           'NS-TEST-1','Тестовый товар',1,100000,100000,0,100000
    FROM o
    RETURNING id, order_id
  )
  INSERT INTO stock_reservations (order_id, order_item_id, store_id, variant_id, quantity, status, expires_at)
  SELECT i.order_id, i.id, '00000000-0000-0000-0000-000000000002',
         '00000000-0000-0000-0000-000000000601',1,'active',now() + interval '30 minutes'
  FROM i
$sql$, '23503');

SELECT validation_negative('inventory movement store mismatch', $sql$
  INSERT INTO inventory_movements (store_id, variant_id, movement_type, on_hand_delta, reserved_delta, reason)
  VALUES ('00000000-0000-0000-0000-000000000002',
          '00000000-0000-0000-0000-000000000601','adjustment',1,0,'test')
$sql$, '23503');

SELECT validation_negative('negative on_hand', $sql$
  UPDATE store_inventory SET on_hand = -1
  WHERE store_id='00000000-0000-0000-0000-000000000001'
    AND variant_id='00000000-0000-0000-0000-000000000601'
$sql$, '23514');

SELECT validation_negative('reserved greater than on_hand', $sql$
  UPDATE store_inventory SET reserved = 2
  WHERE store_id='00000000-0000-0000-0000-000000000001'
    AND variant_id='00000000-0000-0000-0000-000000000601'
$sql$, '23514');

SELECT validation_negative('invalid reservation status', $sql$
  INSERT INTO stock_reservations (order_id, order_item_id, store_id, variant_id, quantity, status, expires_at)
  VALUES ('00000000-0000-0000-0000-000000000701',
          '00000000-0000-0000-0000-000000000702',
          '00000000-0000-0000-0000-000000000001',
          '00000000-0000-0000-0000-000000000601',1,'bogus',now() + interval '30 minutes')
$sql$, '23514');

SELECT validation_negative('reservation expiry before creation', $sql$
  INSERT INTO stock_reservations (order_id, order_item_id, store_id, variant_id, quantity, status, expires_at)
  VALUES ('00000000-0000-0000-0000-000000000701',
          '00000000-0000-0000-0000-000000000702',
          '00000000-0000-0000-0000-000000000001',
          '00000000-0000-0000-0000-000000000601',1,'active',now() - interval '1 second')
$sql$, '23514');

SELECT validation_negative('refund order/payment mismatch', $sql$
  WITH o AS (
    INSERT INTO orders (store_id, order_number, customer_id, status, payment_status,
      fulfillment_type, locale, currency, subtotal_minor, discount_minor, delivery_minor,
      total_minor, item_count, customer_name, customer_phone, idempotency_key)
    VALUES ('00000000-0000-0000-0000-000000000001','NS-SAT-VALIDATION-000002',
      '00000000-0000-0000-0000-000000000401','pending','unpaid','pickup','ru','KZT',
      100000,0,0,100000,1,'Test Customer','+77001112233','fixture-order-2')
    RETURNING id
  )
  INSERT INTO refunds (store_id, order_id, payment_id, amount_minor, currency, reason, idempotency_key)
  SELECT '00000000-0000-0000-0000-000000000001', o.id,
         '00000000-0000-0000-0000-000000000901', 1000, 'KZT', 'mismatch', 'refund-mismatch'
  FROM o
$sql$, '23503');

SELECT validation_negative('refund amount not positive', $sql$
  INSERT INTO refunds (store_id, order_id, payment_id, amount_minor, currency, reason, idempotency_key)
  VALUES ('00000000-0000-0000-0000-000000000001',
          '00000000-0000-0000-0000-000000000701',
          '00000000-0000-0000-0000-000000000901',0,'KZT','zero','refund-zero')
$sql$, '23514');

SELECT validation_negative('invalid payment status', $sql$
  INSERT INTO payments (store_id, order_id, method, status, amount_minor, currency)
  VALUES ('00000000-0000-0000-0000-000000000001',
          '00000000-0000-0000-0000-000000000701','cash','bogus',1000,'KZT')
$sql$, '23514');

SELECT validation_negative('invalid refund status', $sql$
  UPDATE refunds SET status='bogus'
  WHERE id='00000000-0000-0000-0000-000000000a01'
$sql$, '23514');

SELECT validation_negative('duplicate refund idempotency key', $sql$
  INSERT INTO refunds (store_id, order_id, payment_id, amount_minor, currency, reason, idempotency_key)
  VALUES ('00000000-0000-0000-0000-000000000001',
          '00000000-0000-0000-0000-000000000701',
          '00000000-0000-0000-0000-000000000901',1000,'KZT','dup','refund-key-1')
$sql$, '23505');

SELECT validation_negative('duplicate payment provider reference', $sql$
  WITH p AS (
    INSERT INTO payments (store_id, order_id, method, status, amount_minor, currency, provider, provider_reference)
    VALUES ('00000000-0000-0000-0000-000000000001',
            '00000000-0000-0000-0000-000000000701','qr','paid',1000,'KZT','manual','provider-ref-1')
    RETURNING id
  )
  INSERT INTO payments (store_id, order_id, method, status, amount_minor, currency, provider, provider_reference)
  VALUES ('00000000-0000-0000-0000-000000000001',
          '00000000-0000-0000-0000-000000000701','qr','paid',1000,'KZT','manual','provider-ref-1')
$sql$, '23505');

SELECT validation_negative('order guest token missing expiry', $sql$
  UPDATE orders SET public_token_hash = repeat('c',64), public_token_expires_at = NULL
  WHERE id='00000000-0000-0000-0000-000000000701'
$sql$, '23514');

SELECT validation_negative('duplicate order idempotency key', $sql$
  INSERT INTO orders (store_id, order_number, customer_id, status, payment_status,
    fulfillment_type, locale, currency, subtotal_minor, discount_minor, delivery_minor,
    total_minor, item_count, customer_name, customer_phone, idempotency_key)
  VALUES ('00000000-0000-0000-0000-000000000001','NS-SAT-VALIDATION-000003',
    '00000000-0000-0000-0000-000000000401','pending','unpaid','pickup','ru','KZT',
    100000,0,0,100000,1,'Test Customer','+77001112233','fixture-order-1')
$sql$, '23505');

SELECT validation_negative('invalid order status', $sql$
  UPDATE orders SET status='bogus'
  WHERE id='00000000-0000-0000-0000-000000000701'
$sql$, '23514');

SELECT validation_negative('order total mismatch', $sql$
  UPDATE orders SET total_minor=1
  WHERE id='00000000-0000-0000-0000-000000000701'
$sql$, '23514');

SELECT validation_negative('negative payment amount', $sql$
  INSERT INTO payments (store_id, order_id, method, status, amount_minor, currency)
  VALUES ('00000000-0000-0000-0000-000000000001',
          '00000000-0000-0000-0000-000000000701','cash','paid',-1,'KZT')
$sql$, '23514');

SELECT validation_negative('invalid privacy request status', $sql$
  INSERT INTO privacy_requests (request_type, status)
  VALUES ('access','bogus')
$sql$, '23514');

SELECT validation_positive('same SKU allowed in another store', $sql$
  WITH p AS (
    INSERT INTO products (store_id, category_id, status, sale_unit, base_price_minor, currency)
    VALUES ('00000000-0000-0000-0000-000000000002',
            '00000000-0000-0000-0000-000000000302','active','piece',100000,'KZT')
    RETURNING id
  )
  INSERT INTO product_variants (store_id, product_id, variant_key, sku, is_default)
  SELECT '00000000-0000-0000-0000-000000000002', id, 'default', 'NS-TEST-1', true FROM p
$sql$);

SELECT validation_negative('inventory movement update is blocked', $sql$
  UPDATE inventory_movements SET reason='changed'
  WHERE id='00000000-0000-0000-0000-000000000701'
$sql$, '55000');

SELECT validation_negative('inventory movement delete is blocked', $sql$
  DELETE FROM inventory_movements WHERE id='00000000-0000-0000-0000-000000000701'
$sql$, '55000');

SELECT validation_negative('audit log update is blocked', $sql$
  UPDATE audit_logs SET action='changed' WHERE action='fixture'
$sql$, '55000');

SELECT validation_negative('audit log delete is blocked', $sql$
  DELETE FROM audit_logs WHERE action='fixture'
$sql$, '55000');

SELECT validation_negative('cannot delete product referenced by order item', $sql$
  DELETE FROM products WHERE id='00000000-0000-0000-0000-000000000501'
$sql$, '23503');

SELECT validation_negative('cannot delete category referenced by product', $sql$
  DELETE FROM categories WHERE id='00000000-0000-0000-0000-000000003001'
$sql$, '23503');

SELECT validation_negative('cannot delete customer referenced by order', $sql$
  DELETE FROM customers WHERE id='00000000-0000-0000-0000-000000000401'
$sql$, '23503');

SELECT validation_negative('cannot delete payment referenced by refund', $sql$
  DELETE FROM payments WHERE id='00000000-0000-0000-0000-000000000901'
$sql$, '23503');

SELECT validation_negative('zero order item quantity', $sql$
  INSERT INTO order_items (store_id, order_id, line_no, product_id, variant_id, sku,
                           name_ru, quantity, unit_price_minor, line_subtotal_minor,
                           line_discount_minor, line_total_minor)
  VALUES ('00000000-0000-0000-0000-000000000001',
          '00000000-0000-0000-0000-000000000701', 99,
          '00000000-0000-0000-0000-000000000501',
          '00000000-0000-0000-0000-000000000601',
          'NS-TEST-1','Тестовый товар',0,100000,0,0,0)
$sql$, '23514');

SELECT validation_negative('zero inventory movement delta', $sql$
  INSERT INTO inventory_movements (store_id, variant_id, movement_type, on_hand_delta, reserved_delta)
  VALUES ('00000000-0000-0000-0000-000000000001',
          '00000000-0000-0000-0000-000000000601','receipt',0,0)
$sql$, '23514');

SELECT validation_negative('duplicate payment idempotency key', $sql$
  WITH p AS (
    INSERT INTO payments (store_id, order_id, method, status, amount_minor, currency, idempotency_key)
    VALUES ('00000000-0000-0000-0000-000000000001',
            '00000000-0000-0000-0000-000000000701','cash','paid',1000,'KZT','payment-key-1')
    RETURNING id
  )
  INSERT INTO payments (store_id, order_id, method, status, amount_minor, currency, idempotency_key)
  VALUES ('00000000-0000-0000-0000-000000000001',
          '00000000-0000-0000-0000-000000000701','cash','paid',1000,'KZT','payment-key-1')
$sql$, '23505');

SELECT validation_negative('negative order item unit price', $sql$
  INSERT INTO order_items (store_id, order_id, line_no, product_id, variant_id, sku,
                           name_ru, quantity, unit_price_minor, line_subtotal_minor,
                           line_discount_minor, line_total_minor)
  VALUES ('00000000-0000-0000-0000-000000000001',
          '00000000-0000-0000-0000-000000000701', 98,
          '00000000-0000-0000-0000-000000000501',
          '00000000-0000-0000-0000-000000000601',
          'NS-TEST-1','Тестовый товар',1,-1,0,0,0)
$sql$, '23514');
