"use strict";

const { before, after, test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

const { startApp } = require("../support/app-server");
const { openAdminClient } = require("../support/test-db");
const { TestHttpClient } = require("../support/http");
const fx = require("../support/fixtures");
const { beginHold, waitForLockWaiters, releaseHold } = require("../support/concurrency");
const { hashPassword } = require("../../customer-auth");
const { normalizeKzMobilePhone } = require("../../phone-utils");

const BUYER_PASSWORD = "Synthetic variant checkout buyer password 123";

let app;
let admin;
let owner;
let ownerClient;
let customer;

async function loginAs(user) {
  const client = new TestHttpClient(app.base);
  const result = await client.login(user.email, user.password);
  assert.equal(result.status, 200);
  return client;
}

function adminMutation(client) {
  return { ...client.csrfHeaders(), "X-Requested-With": "nissomarket-admin" };
}

async function makeFixture({ defaultPrice = 10000, altPrice = 15000, altSize = "1 л", altUnit = "бутылка", altActive = true } = {}) {
  const category = await fx.createCategory(admin, "checkout-variants-" + fx.uid("cat"));
  const product = await fx.createProduct(admin, {
    categoryId: category.id,
    name: "Checkout variant product " + fx.uid("product"),
    priceMinor: defaultPrice
  });
  const altId = crypto.randomUUID();
  const altSku = "ALT-" + crypto.randomUUID();
  await admin.query(
    `INSERT INTO public.product_variants(
       id, store_id, product_id, variant_key, size_label, sku, price_minor,
       compare_at_price_minor, unit_label, is_default, is_active
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,NULL,$8,false,$9)`,
    [altId, fx.STORE_ID, product.id, "alt-" + crypto.randomUUID().slice(0, 8), altSize, altSku, altPrice, altUnit, altActive]
  );
  await setStock(product.defaultVariantId, 20);
  await setStock(altId, 20);
  return {
    product,
    alt: { id: altId, sku: altSku, priceMinor: altPrice, sizeLabel: altSize, unitLabel: altUnit }
  };
}

async function setStock(variantId, onHand = 20) {
  await admin.query(
    `INSERT INTO public.store_inventory(store_id, variant_id, on_hand, reserved, safety_stock, version)
     VALUES ($1,$2,$3,0,0,0)
     ON CONFLICT (store_id, variant_id) DO UPDATE SET
       on_hand=EXCLUDED.on_hand, reserved=0, safety_stock=0, version=public.store_inventory.version+1, updated_at=now()`,
    [fx.STORE_ID, variantId, onHand]
  );
}

async function inventoryFor(variantId) {
  return (await admin.query(
    "SELECT on_hand, reserved FROM public.store_inventory WHERE store_id=$1 AND variant_id=$2",
    [fx.STORE_ID, variantId]
  )).rows[0] || null;
}

async function cartWith(items) {
  const client = new TestHttpClient(app.base);
  const cart = await client.request("/api/cart", { method: "POST", body: {} });
  assert.equal(cart.status, 201, JSON.stringify(cart.body));
  const cartToken = cart.body.cartToken;
  for (const item of items) {
    const added = await client.request("/api/cart/items", {
      method: "POST",
      headers: { "X-Cart-Token": cartToken },
      body: { productId: item.product.legacyId, variantId: item.variantId, quantity: item.quantity || 1 }
    });
    assert.equal(added.status, 200, JSON.stringify(added.body));
  }
  return { client, cartToken, cartId: cart.body.cart.id, cart: cart.body.cart };
}

function orderBody({ totalMinor, payment = "QR", method = "pickup", confirmPrice = false } = {}) {
  return {
    customer: {
      name: customer.name,
      phone: customer.phone,
      method,
      payment,
      comment: "variant checkout test",
      ...(method === "delivery" ? { address: "Synthetic address, Satpayev" } : {})
    },
    ...(method === "delivery" ? {
      deliveryDate: "2099-01-01",
      deliveryWindowStart: "2099-01-01T04:00:00.000Z",
      deliveryWindowEnd: "2099-01-01T06:00:00.000Z"
    } : {}),
    expectedTotalMinor: totalMinor,
    ...(confirmPrice ? { confirmPrice: true } : {})
  };
}

async function postOrder(cart, { totalMinor, key = fx.uid("variant-order"), payment = "QR", method = "pickup", confirmPrice = false } = {}) {
  return cart.client.request("/api/orders", {
    method: "POST",
    headers: { "X-Cart-Token": cart.cartToken, "Idempotency-Key": key },
    body: orderBody({ totalMinor, payment, method, confirmPrice })
  });
}

async function orderItems(orderId) {
  return (await admin.query(
    `SELECT id, line_no, product_id, variant_id, sku, name_ru, name_kk,
            size_label, package_label, unit_label, quantity, unit_price_minor,
            line_subtotal_minor, line_total_minor
       FROM public.order_items WHERE order_id=$1 ORDER BY line_no`,
    [orderId]
  )).rows;
}

async function counts() {
  const result = await admin.query(
    `SELECT (SELECT count(*)::int FROM public.orders) AS orders,
            (SELECT count(*)::int FROM public.order_items) AS order_items,
            (SELECT count(*)::int FROM public.payments) AS payments,
            (SELECT count(*)::int FROM public.stock_reservations) AS reservations,
            (SELECT count(*)::int FROM public.order_idempotency) AS idempotency`
  );
  return result.rows[0];
}

async function reservationsFor(orderId) {
  return (await admin.query(
    "SELECT variant_id, quantity, status FROM public.stock_reservations WHERE order_id=$1 ORDER BY variant_id",
    [orderId]
  )).rows;
}

async function setStatus(orderId, status, reason = "variant lifecycle test") {
  return ownerClient.request(`/api/admin/orders/${orderId}/status`, {
    method: "PATCH",
    headers: adminMutation(ownerClient),
    body: { status, reason }
  });
}

async function advance(orderId, statuses) {
  for (const status of statuses) {
    const changed = await setStatus(orderId, status);
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
  }
}

async function createBuyerAccount() {
  const phone = normalizeKzMobilePhone(fx.syntheticPhone());
  const created = await admin.query(
    `INSERT INTO public.customers(phone, full_name, email, phone_normalized, phone_normalized_state)
     VALUES ($1,'Legacy Buyer','variant-buyer@example.invalid',$1,'supported') RETURNING id, phone`,
    [phone]
  );
  const id = created.rows[0].id;
  await admin.query(
    `INSERT INTO public.customer_accounts(customer_id, password_hash, phone_verified_at, display_name)
     VALUES ($1,$2,now(),'Variant Buyer')`,
    [id, await hashPassword(BUYER_PASSWORD)]
  );
  return { id, phone, password: BUYER_PASSWORD };
}

async function loginBuyer(client, account) {
  return client.request("/api/customer-auth/login", {
    method: "POST",
    body: { phone: account.phone, password: account.password }
  });
}

before(async () => {
  admin = await openAdminClient();
  await fx.resetTestFixtures(admin);
  app = await startApp();
  owner = await fx.createUser(admin, { superAdmin: true, label: "variant-checkout-owner" });
  ownerClient = await loginAs(owner);
  customer = await fx.createCustomer(admin, { label: "variant checkout customer" });
});

after(async () => {
  try {
    if (app) await app.stop();
    if (admin) await fx.resetTestFixtures(admin);
  } finally {
    if (admin) await admin.end().catch(() => {});
  }
});

test("selected non-default variant is saved as the order item and returned as snapshot", async () => {
  const { product, alt } = await makeFixture();
  const cart = await cartWith([{ product, variantId: alt.id, quantity: 2 }]);
  const response = await postOrder(cart, { totalMinor: alt.priceMinor * 2 });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  const order = response.body.order;
  const rows = await orderItems(order.id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].variant_id, alt.id);
  assert.equal(rows[0].sku, alt.sku);
  assert.equal(rows[0].name_ru, product.name);
  assert.equal(rows[0].name_kk, product.name + " (KK)");
  assert.equal(rows[0].size_label, alt.sizeLabel);
  assert.equal(rows[0].package_label, alt.sizeLabel);
  assert.equal(rows[0].unit_label, alt.unitLabel);
  assert.equal(Number(rows[0].quantity), 2);
  assert.equal(Number(rows[0].unit_price_minor), alt.priceMinor);
  assert.equal(Number(rows[0].line_total_minor), alt.priceMinor * 2);
  assert.equal(order.items[0].variantId, alt.id);
  assert.equal(order.items[0].sku, alt.sku);
  assert.equal(order.items[0].nameKz, product.name + " (KK)");
  assert.equal(order.items[0].sizeLabel, alt.sizeLabel);
  assert.equal(order.items[0].packageLabel, alt.sizeLabel);
  assert.equal(order.items[0].unitLabel, alt.unitLabel);
  assert.equal(order.totalMinor, alt.priceMinor * 2);
  assert.equal(order.subtotalMinor, alt.priceMinor * 2);
  const payment = await admin.query("SELECT amount_minor FROM public.payments WHERE order_id=$1", [order.id]);
  assert.equal(Number(payment.rows[0].amount_minor), alt.priceMinor * 2);
  const inventory = await inventoryFor(alt.id);
  assert.equal(Number(inventory.reserved), 2);
  assert.equal(Number((await inventoryFor(product.defaultVariantId)).reserved), 0);
  assert.equal((await reservationsFor(order.id))[0].variant_id, alt.id);
});

test("two variants of one product remain two distinct order items", async () => {
  const { product, alt } = await makeFixture({ defaultPrice: 10000, altPrice: 15000 });
  const cart = await cartWith([
    { product, variantId: product.defaultVariantId, quantity: 1 },
    { product, variantId: alt.id, quantity: 2 }
  ]);
  const total = 10000 + 15000 * 2;
  const response = await postOrder(cart, { totalMinor: total });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  const rows = await orderItems(response.body.order.id);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((row) => row.variant_id).sort(), [product.defaultVariantId, alt.id].sort());
  assert.equal(Number(rows.reduce((sum, row) => sum + Number(row.line_total_minor), 0)), total);
  assert.equal(response.body.order.totalMinor, total);
  assert.equal(new Set(rows.map((row) => row.sku)).size, 2);
  assert.equal(rows.some((row) => row.sku === alt.sku), true);
});

test("default inactive + selected active variant succeeds", async () => {
  const { product, alt } = await makeFixture();
  await admin.query("UPDATE public.product_variants SET is_active=false WHERE id=$1", [product.defaultVariantId]);
  const cart = await cartWith([{ product, variantId: alt.id, quantity: 1 }]);
  const response = await postOrder(cart, { totalMinor: alt.priceMinor });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  const rows = await orderItems(response.body.order.id);
  assert.equal(rows[0].variant_id, alt.id);
});

test("selected inactive variant is rejected variant-specifically without fallback", async () => {
  const { product, alt } = await makeFixture();
  const cart = await cartWith([
    { product, variantId: product.defaultVariantId, quantity: 1 },
    { product, variantId: alt.id, quantity: 1 }
  ]);
  await admin.query("UPDATE public.product_variants SET is_active=false WHERE id=$1", [alt.id]);
  const before = await counts();
  const response = await postOrder(cart, { totalMinor: 10000 + 15000 });
  assert.equal(response.status, 409, JSON.stringify(response.body));
  assert.equal(response.body.code, "CART_ITEMS_UNAVAILABLE");
  assert.equal(response.body.unavailableItems.length, 1);
  assert.equal(response.body.unavailableItems[0].variantId, alt.id);
  assert.equal(response.body.unavailableItems[0].reason, "VARIANT_INACTIVE");
  assert.equal(response.body.unavailableItems[0].sku, alt.sku);
  assert.equal(response.body.unavailableItems[0].sizeLabel, alt.sizeLabel);
  assert.deepEqual(await counts(), before);
  const cartRow = await admin.query("SELECT status FROM public.carts WHERE id=$1", [cart.cartId]);
  assert.equal(cartRow.rows[0].status, "active");
});

test("price change quote and confirmation use the selected variant price", async () => {
  const { product, alt } = await makeFixture({ altPrice: 15000 });
  const cart = await cartWith([{ product, variantId: alt.id, quantity: 1 }]);
  const key = fx.uid("variant-price");
  await admin.query("UPDATE public.product_variants SET price_minor=17000 WHERE id=$1", [alt.id]);
  const rejected = await postOrder(cart, { totalMinor: 15000, key });
  assert.equal(rejected.status, 409, JSON.stringify(rejected.body));
  assert.equal(rejected.body.code, "PRICE_CHANGED");
  assert.equal(rejected.body.currentTotalMinor, 17000);
  assert.equal(rejected.body.items.length, 1);
  assert.equal(rejected.body.items[0].variantId, alt.id);
  assert.equal(rejected.body.items[0].sku, alt.sku);
  assert.equal(rejected.body.items[0].sizeLabel, alt.sizeLabel);
  assert.equal(rejected.body.items[0].unitLabel, alt.unitLabel);
  assert.equal(rejected.body.items[0].previousUnitPriceMinor, 15000);
  assert.equal(rejected.body.items[0].currentUnitPriceMinor, 17000);
  assert.equal(rejected.body.items[0].quantity, 1);
  const accepted = await postOrder(cart, { totalMinor: 17000, key, confirmPrice: true });
  assert.equal(accepted.status, 201, JSON.stringify(accepted.body));
  const rows = await orderItems(accepted.body.order.id);
  assert.equal(Number(rows[0].unit_price_minor), 17000);
  assert.equal(Number(rows[0].line_total_minor), 17000);
  assert.equal(accepted.body.order.totalMinor, 17000);
  const payment = await admin.query("SELECT amount_minor FROM public.payments WHERE order_id=$1", [accepted.body.order.id]);
  assert.equal(Number(payment.rows[0].amount_minor), 17000);
});

test("expected total mismatch is rejected even when the price did not change", async () => {
  const { product, alt } = await makeFixture();
  const cart = await cartWith([{ product, variantId: alt.id, quantity: 1 }]);
  const before = await counts();
  const response = await postOrder(cart, { totalMinor: alt.priceMinor - 1 });
  assert.equal(response.status, 409, JSON.stringify(response.body));
  assert.equal(response.body.code, "ORDER_TOTAL_MISMATCH");
  assert.equal(response.body.currentTotalMinor, alt.priceMinor);
  assert.equal(response.body.items[0].variantId, alt.id);
  assert.deepEqual(await counts(), before);
  const cartRow = await admin.query("SELECT status FROM public.carts WHERE id=$1", [cart.cartId]);
  assert.equal(cartRow.rows[0].status, "active");
});

test("idempotency replays the same order and conflicts when variant composition changes at the same total", async () => {
  const { product, alt } = await makeFixture({ defaultPrice: 10000, altPrice: 10000 });
  const cart = await cartWith([{ product, variantId: alt.id, quantity: 1 }]);
  const key = fx.uid("variant-idempotency");
  const before = await counts();
  const first = await postOrder(cart, { totalMinor: 10000, key });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  const replay = await postOrder(cart, { totalMinor: 10000, key });
  assert.equal(replay.status, 201, JSON.stringify(replay.body));
  assert.equal(replay.body.replayed, true);
  assert.equal(replay.body.order.id, first.body.order.id);
  assert.equal((await counts()).orders, before.orders + 1);
  await admin.query(
    "UPDATE public.cart_items SET variant_id=$1 WHERE cart_id=$2",
    [product.defaultVariantId, cart.cartId]
  );
  const conflict = await postOrder(cart, { totalMinor: 10000, key });
  assert.equal(conflict.status, 409, JSON.stringify(conflict.body));
  assert.equal(conflict.body.error, "Idempotency key conflict");
  assert.equal((await counts()).orders, before.orders + 1);
});

test("inventory reserve, consume and release use the selected variant", async () => {
  const { product, alt } = await makeFixture({ altPrice: 15000 });
  const cart = await cartWith([{ product, variantId: alt.id, quantity: 2 }]);
  const response = await postOrder(cart, { totalMinor: alt.priceMinor * 2 });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  const orderId = response.body.order.id;
  assert.equal((await reservationsFor(orderId))[0].variant_id, alt.id);
  assert.equal(Number((await inventoryFor(alt.id)).reserved), 2);
  assert.equal(Number((await inventoryFor(product.defaultVariantId)).reserved), 0);

  await advance(orderId, ["confirmed", "preparing", "ready", "completed"]);
  assert.equal(Number((await inventoryFor(alt.id)).on_hand), 18);
  assert.equal(Number((await inventoryFor(alt.id)).reserved), 0);
  assert.equal(Number((await inventoryFor(product.defaultVariantId)).on_hand), 20);
  assert.equal((await reservationsFor(orderId))[0].status, "consumed");

  const second = await makeFixture({ altPrice: 15000 });
  const secondCart = await cartWith([{ product: second.product, variantId: second.alt.id, quantity: 1 }]);
  const secondOrder = await postOrder(secondCart, { totalMinor: second.alt.priceMinor });
  assert.equal(secondOrder.status, 201, JSON.stringify(secondOrder.body));
  assert.equal(Number((await inventoryFor(second.alt.id)).reserved), 1);
  await advance(secondOrder.body.order.id, ["confirmed"]);
  const cancelled = await setStatus(secondOrder.body.order.id, "cancelled", "variant release test");
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
  assert.equal((await reservationsFor(secondOrder.body.order.id))[0].status, "released");
  assert.equal(Number((await inventoryFor(second.alt.id)).reserved), 0);
  assert.equal(Number((await inventoryFor(second.product.defaultVariantId)).reserved), 0);
});

test("stock shortage unavailable response identifies the selected variant", async () => {
  const { product, alt } = await makeFixture({ altPrice: 15000 });
  await setStock(alt.id, 0);
  const cart = await cartWith([{ product, variantId: alt.id, quantity: 1 }]);
  const before = await counts();
  const response = await postOrder(cart, { totalMinor: alt.priceMinor });
  assert.equal(response.status, 409, JSON.stringify(response.body));
  assert.equal(response.body.code, "INSUFFICIENT_STOCK");
  const item = response.body.unavailableItems[0];
  assert.equal(item.variantId, alt.id);
  assert.equal(item.sku, alt.sku);
  assert.equal(item.sizeLabel, alt.sizeLabel);
  assert.equal(item.unitLabel, alt.unitLabel);
  assert.equal(item.nameKz, product.name + " (KK)");
  assert.equal(item.reason, "INSUFFICIENT_STOCK");
  assert.deepEqual(await counts(), before);
  assert.equal(Number((await inventoryFor(alt.id)).reserved), 0);
  const cartRow = await admin.query("SELECT status FROM public.carts WHERE id=$1", [cart.cartId]);
  assert.equal(cartRow.rows[0].status, "active");
});

test("checkout locks the selected variant row during validation", async () => {
  const { product, alt } = await makeFixture();
  const cart = await cartWith([{ product, variantId: alt.id, quantity: 1 }]);
  const hold = await beginHold(admin, "SELECT id FROM public.product_variants WHERE id=$1 FOR UPDATE", [alt.id]);
  try {
    const pending = postOrder(cart, { totalMinor: alt.priceMinor });
    await waitForLockWaiters(admin, 1, 5000);
    assert.equal(hold.kind, "row");
    const stillPending = await Promise.race([
      pending.then(() => false, () => false),
      new Promise((resolve) => setTimeout(() => resolve(true), 100))
    ]);
    assert.equal(stillPending, true, "checkout must wait for the selected variant lock");
    await releaseHold(admin);
    const response = await pending;
    assert.equal(response.status, 201, JSON.stringify(response.body));
    assert.equal((await orderItems(response.body.order.id))[0].variant_id, alt.id);
  } finally {
    await releaseHold(admin);
  }
});

test("idempotency hash includes quantity and payment method", async () => {
  const { product, alt } = await makeFixture({ altPrice: 10000 });
  const quantityCart = await cartWith([{ product, variantId: alt.id, quantity: 1 }]);
  const quantityKey = fx.uid("quantity-key");
  const quantityFirst = await postOrder(quantityCart, { totalMinor: 10000, key: quantityKey });
  assert.equal(quantityFirst.status, 201, JSON.stringify(quantityFirst.body));
  await admin.query("UPDATE public.cart_items SET quantity=2 WHERE cart_id=$1", [quantityCart.cartId]);
  const changedQuantity = await postOrder(quantityCart, { totalMinor: 20000, key: quantityKey });
  assert.equal(changedQuantity.status, 409, JSON.stringify(changedQuantity.body));
  assert.equal(changedQuantity.body.error, "Idempotency key conflict");

  const paymentCart = await cartWith([{ product, variantId: alt.id, quantity: 1 }]);
  const paymentKey = fx.uid("payment-key");
  const paymentFirst = await postOrder(paymentCart, { totalMinor: 10000, key: paymentKey, payment: "QR" });
  assert.equal(paymentFirst.status, 201, JSON.stringify(paymentFirst.body));
  const changedPayment = await postOrder(paymentCart, { totalMinor: 10000, key: paymentKey, payment: "cash" });
  assert.equal(changedPayment.status, 409, JSON.stringify(changedPayment.body));
  assert.equal(changedPayment.body.error, "Idempotency key conflict");
});

test("concurrent repeated checkout with one key creates one order", async () => {
  const { product, alt } = await makeFixture({ altPrice: 10000 });
  const cart = await cartWith([{ product, variantId: alt.id, quantity: 1 }]);
  const key = fx.uid("concurrent-key");
  const before = await counts();
  const [first, second] = await Promise.all([
    postOrder(cart, { totalMinor: 10000, key }),
    postOrder(cart, { totalMinor: 10000, key })
  ]);
  assert.deepEqual([first.status, second.status], [201, 201], JSON.stringify([first.body, second.body]));
  assert.equal(first.body.order.id, second.body.order.id);
  assert.equal([first.body.replayed, second.body.replayed].filter(Boolean).length >= 1, true);
  assert.equal((await counts()).orders, before.orders + 1);
  assert.equal((await counts()).idempotency, before.idempotency + 1);
});

test("order snapshot does not follow later product, variant, price or label changes", async () => {
  const { product, alt } = await makeFixture({ altPrice: 15000 });
  const cart = await cartWith([{ product, variantId: alt.id, quantity: 1 }]);
  const created = await postOrder(cart, { totalMinor: alt.priceMinor });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  await admin.query(
    "UPDATE public.product_translations SET name='Changed RU' WHERE product_id=$1 AND locale='ru'",
    [product.id]
  );
  await admin.query(
    "UPDATE public.product_translations SET name='Changed KK' WHERE product_id=$1 AND locale='kk'",
    [product.id]
  );
  await admin.query(
    "UPDATE public.product_variants SET price_minor=19000, size_label='2 л', unit_label='ящик' WHERE id=$1",
    [alt.id]
  );
  const lookup = await cart.client.request(`/api/orders/${created.body.order.id}`, {
    headers: { "X-Order-Token": created.body.accessToken }
  });
  assert.equal(lookup.status, 200, JSON.stringify(lookup.body));
  const item = lookup.body.order.items[0];
  assert.equal(item.name, product.name);
  assert.equal(item.nameKz, product.name + " (KK)");
  assert.equal(item.sizeLabel, alt.sizeLabel);
  assert.equal(item.unitLabel, alt.unitLabel);
  assert.equal(item.unitPriceMinor, 15000);
});

test("checkout waits for a concurrent cart row lock before creating the order", async () => {
  const { product, alt } = await makeFixture();
  const cart = await cartWith([{ product, variantId: alt.id, quantity: 1 }]);
  const hold = await beginHold(admin, "SELECT id FROM public.carts WHERE id=$1 FOR UPDATE", [cart.cartId]);
  try {
    const pending = postOrder(cart, { totalMinor: alt.priceMinor });
    await waitForLockWaiters(admin, 1, 5000);
    assert.equal(hold.kind, "row");
    const stillPending = await Promise.race([
      pending.then(() => false, () => false),
      new Promise((resolve) => setTimeout(() => resolve(true), 100))
    ]);
    assert.equal(stillPending, true, "checkout must wait for the cart row lock");
    await releaseHold(admin);
    const response = await pending;
    assert.equal(response.status, 201, JSON.stringify(response.body));
    assert.equal((await orderItems(response.body.order.id))[0].variant_id, alt.id);
  } finally {
    await releaseHold(admin);
  }
});

test("cart mutation failures do not leave converted carts, orders or inventory reservations", async () => {
  const { product, alt } = await makeFixture({ altPrice: 15000 });
  for (const table of ["order_items", "payments", "order_idempotency", "inventory_movements"]) {
    const cart = await cartWith([{ product, variantId: alt.id, quantity: 1 }]);
    const before = await counts();
    const suffix = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
    const trigger = "p4276_fail_" + suffix;
    const fn = "public.p4276_fail_fn_" + suffix;
    await admin.query(`CREATE OR REPLACE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'P4276_TRIGGER_FAILURE'; END $$;`);
    await admin.query(`CREATE TRIGGER ${trigger} BEFORE INSERT ON public.${table} FOR EACH ROW EXECUTE FUNCTION ${fn}();`);
    try {
      const response = await postOrder(cart, { totalMinor: alt.priceMinor });
      assert.notEqual(response.status, 201, `${table} trigger unexpectedly allowed checkout`);
    } finally {
      await admin.query(`DROP TRIGGER IF EXISTS ${trigger} ON public.${table}`).catch(() => {});
      await admin.query(`DROP FUNCTION IF EXISTS ${fn}()`).catch(() => {});
    }
    assert.deepEqual(await counts(), before, `${table} failure leaked rows`);
    const cartRow = await admin.query("SELECT status FROM public.carts WHERE id=$1", [cart.cartId]);
    assert.equal(cartRow.rows[0].status, "active", `${table} failure converted the cart`);
    assert.equal(Number((await inventoryFor(alt.id)).reserved), 0, `${table} failure kept a reservation`);
  }
});

test("guest checkout with selected variant works for all payment methods", async () => {
  const { product, alt } = await makeFixture({ altPrice: 15000 });
  for (const payment of ["cash", "remote", "qr"]) {
    const cart = await cartWith([{ product, variantId: alt.id, quantity: 1 }]);
    const response = await postOrder(cart, { totalMinor: alt.priceMinor, payment });
    assert.equal(response.status, 201, JSON.stringify(response.body));
    assert.equal(response.body.order.paymentMethod, payment);
    const paymentRow = await admin.query("SELECT amount_minor FROM public.payments WHERE order_id=$1", [response.body.order.id]);
    assert.equal(Number(paymentRow.rows[0].amount_minor), alt.priceMinor);
    assert.equal((await orderItems(response.body.order.id))[0].variant_id, alt.id);
  }
});

test("authenticated buyer checkout keeps the selected variant", async () => {
  const { product, alt } = await makeFixture({ altPrice: 15000 });
  const account = await createBuyerAccount();
  const client = new TestHttpClient(app.base);
  assert.equal((await loginBuyer(client, account)).status, 200);
  const cart = await cartWith([{ product, variantId: alt.id, quantity: 1 }]);
  const response = await client.request("/api/orders", {
    method: "POST",
    headers: { "X-Cart-Token": cart.cartToken, "Idempotency-Key": fx.uid("buyer-variant-order") },
    body: orderBody({ totalMinor: alt.priceMinor })
  });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  assert.equal((await orderItems(response.body.order.id))[0].variant_id, alt.id);
  const claim = await admin.query("SELECT customer_id FROM public.customer_order_claims WHERE order_id=$1", [response.body.order.id]);
  assert.equal(claim.rows[0].customer_id, account.id);
});
