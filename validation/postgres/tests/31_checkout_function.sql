-- Validation-only implementation of the documented checkout/reservation pseudocode.
-- It is not production application code.
CREATE OR REPLACE FUNCTION validation_checkout(
  p_variant_id uuid,
  p_order_number text,
  p_idempotency_key text,
  p_hold_seconds numeric DEFAULT 0
) RETURNS uuid
LANGUAGE plpgsql
AS $$
DECLARE
  v_store_id uuid := '00000000-0000-0000-0000-000000000001';
  v_customer_id uuid := '00000000-0000-0000-0000-000000000401';
  v_product_id uuid;
  v_price bigint;
  v_on_hand numeric(14,3);
  v_reserved numeric(14,3);
  v_safety numeric(14,3);
  v_order_id uuid;
  v_order_item_id uuid;
BEGIN
  SELECT p.id, COALESCE(v.price_minor, p.base_price_minor)
    INTO v_product_id, v_price
  FROM product_variants v
  JOIN products p ON p.id = v.product_id AND p.store_id = v.store_id
  WHERE v.id = p_variant_id
    AND v.store_id = v_store_id
    AND v.is_active
    AND p.status = 'active';

  IF NOT FOUND THEN
    RAISE EXCEPTION 'UNKNOWN_OR_INACTIVE_VARIANT' USING ERRCODE = 'P0001';
  END IF;

  SELECT on_hand, reserved, safety_stock
    INTO v_on_hand, v_reserved, v_safety
  FROM store_inventory
  WHERE store_id = v_store_id AND variant_id = p_variant_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'MISSING_STORE_INVENTORY' USING ERRCODE = 'P0001';
  END IF;

  IF (v_on_hand - v_reserved - v_safety) < 1 THEN
    RAISE EXCEPTION 'OUT_OF_STOCK' USING ERRCODE = 'P0001';
  END IF;

  IF p_hold_seconds > 0 THEN
    PERFORM pg_sleep(p_hold_seconds);
  END IF;

  UPDATE store_inventory
  SET reserved = reserved + 1, version = version + 1, updated_at = now()
  WHERE store_id = v_store_id AND variant_id = p_variant_id;

  INSERT INTO orders (
    store_id, order_number, customer_id, status, payment_status, fulfillment_type,
    locale, currency, subtotal_minor, discount_minor, delivery_minor, total_minor,
    item_count, customer_name, customer_phone, idempotency_key, reserved_until
  )
  SELECT v_store_id, p_order_number, v_customer_id, 'pending', 'unpaid', 'pickup',
         'ru', 'KZT', v_price, 0, 0, v_price, 1, c.full_name, c.phone,
         p_idempotency_key, now() + interval '20 minutes'
  FROM customers c WHERE c.id = v_customer_id
  RETURNING id INTO v_order_id;

  INSERT INTO order_items (
    store_id, order_id, line_no, product_id, variant_id, sku, name_ru,
    quantity, unit_price_minor, line_subtotal_minor, line_discount_minor, line_total_minor
  )
  SELECT v_store_id, v_order_id, 1, v_product_id, p_variant_id,
         v.sku, COALESCE(t.name, 'Product'), 1, v_price, v_price, 0, v_price
  FROM product_variants v
  LEFT JOIN product_translations t
    ON t.product_id = v.product_id AND t.locale = 'ru'
  WHERE v.id = p_variant_id
  RETURNING id INTO v_order_item_id;

  INSERT INTO stock_reservations (
    order_id, order_item_id, store_id, variant_id, quantity, status, expires_at
  ) VALUES (
    v_order_id, v_order_item_id, v_store_id, p_variant_id, 1, 'active',
    now() + interval '20 minutes'
  );

  INSERT INTO inventory_movements (
    store_id, variant_id, movement_type, on_hand_delta, reserved_delta,
    order_id, reference_type, reference_id, idempotency_key
  ) VALUES (
    v_store_id, p_variant_id, 'reservation', 0, 1,
    v_order_id, 'order', p_order_number, p_idempotency_key || ':reservation'
  );

  RETURN v_order_id;
END;
$$;
