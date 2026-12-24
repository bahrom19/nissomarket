"use strict";

const { before, after, test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

const { startApp } = require("../support/app-server");
const { openAdminClient } = require("../support/test-db");
const { TestHttpClient } = require("../support/http");
const fx = require("../support/fixtures");

let app;
let admin;
let customer;

function wait(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

async function makeCategory(label) {
  return fx.createCategory(admin, label + "-" + fx.uid("cat"));
}

async function makeProduct(category, label, priceMinor = 15000) {
  return fx.createProduct(admin, {
    categoryId: category.id,
    name: label + " " + fx.uid("product"),
    priceMinor
  });
}

async function cartWith(products) {
  const client = new TestHttpClient(app.base);
  const cart = await client.request("/api/cart", { method: "POST", body: {} });
  assert.equal(cart.status, 201);
  const cartToken = cart.body.cartToken;
  for (const product of products) {
    const added = await client.request("/api/cart/items", {
      method: "POST",
      headers: { "X-Cart-Token": cartToken },
      body: { productId: product.legacyId, variantId: product.defaultVariantId, quantity: 1 }
    });
    assert.equal(added.status, 200, JSON.stringify(added.body));
  }
  return { client, cartToken };
}

function orderBody(totalMinor) {
  return {
    customer: {
      name: customer.name,
      phone: customer.phone,
      method: "pickup",
      payment: "QR",
      comment: "checkout revalidation test"
    },
    expectedTotalMinor: totalMinor
  };
}

function postOrder({ client, cartToken, key, totalMinor }) {
  return client.request("/api/orders", {
    method: "POST",
    headers: { "X-Cart-Token": cartToken, "Idempotency-Key": key },
    body: orderBody(totalMinor)
  });
}

async function counts() {
  const order = await admin.query("SELECT count(*)::int AS n FROM public.orders");
  const payment = await admin.query("SELECT count(*)::int AS n FROM public.payments");
  return { orders: order.rows[0].n, payments: payment.rows[0].n };
}

async function assertRejected(response, expectedReason) {
  assert.equal(response.status, 409, JSON.stringify(response.body));
  assert.equal(response.body.code, "CART_ITEMS_UNAVAILABLE");
  assert.match(response.body.error, /недоступн/i);
  assert.ok(Array.isArray(response.body.unavailableItems));
  assert.ok(response.body.unavailableItems.some((item) => item.reason === expectedReason));
  return response.body.unavailableItems;
}

before(async () => {
  admin = await openAdminClient();
  await fx.resetTestFixtures(admin);
  app = await startApp();
  customer = await fx.createCustomer(admin, { label: "revalidation customer" });
});

after(async () => {
  try {
    if (app) await app.stop();
    if (admin) await fx.resetTestFixtures(admin);
  } finally {
    if (admin) await admin.end().catch(() => {});
  }
});

test("active product still checks out normally", async () => {
  const category = await makeCategory("revalidation-active");
  const product = await makeProduct(category, "Active product");
  await fx.ensureProductInventory(admin, product, { onHand: 1000 });
  const cart = await cartWith([product]);
  const response = await postOrder({ ...cart, key: fx.uid("revalidate-active"), totalMinor: product.priceMinor });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  assert.ok(response.body.order);
  const payment = await admin.query("SELECT status FROM public.payments WHERE order_id=$1", [response.body.order.id]);
  assert.equal(payment.rows[0].status, "pending");
});

test("deactivated product is rejected, remains in cart and creates no order or payment", async () => {
  const category = await makeCategory("revalidation-product");
  const product = await makeProduct(category, "Product to deactivate");
  const cart = await cartWith([product]);
  await admin.query("UPDATE public.products SET status='archived' WHERE id=$1", [product.id]);
  const beforeCounts = await counts();
  const key = fx.uid("revalidate-product");
  const first = await postOrder({ ...cart, key, totalMinor: product.priceMinor });
  const items = await assertRejected(first, "PRODUCT_INACTIVE");
  assert.equal(items[0].productId, product.legacyId);
  assert.match(items[0].name, /Product to deactivate/);
  const second = await postOrder({ ...cart, key, totalMinor: product.priceMinor });
  await assertRejected(second, "PRODUCT_INACTIVE");
  const afterCounts = await counts();
  assert.deepEqual(afterCounts, beforeCounts);
  const idempotency = await admin.query("SELECT count(*)::int AS n FROM public.order_idempotency WHERE idempotency_key=$1", [key]);
  assert.equal(idempotency.rows[0].n, 0);
  const cartRow = await admin.query(
    "SELECT c.status, count(ci.*)::int AS items FROM public.carts c JOIN public.cart_items ci ON ci.cart_id=c.id WHERE c.token_hash=$1 GROUP BY c.id",
    [crypto.createHash("sha256").update(cart.cartToken).digest("hex")]
  );
  assert.equal(cartRow.rows[0].status, "active");
  assert.equal(cartRow.rows[0].items, 1);
});

test("inactive category is rejected at checkout", async () => {
  const category = await makeCategory("revalidation-category");
  const product = await makeProduct(category, "Category product");
  const cart = await cartWith([product]);
  await admin.query("UPDATE public.categories SET is_active=false WHERE id=$1", [category.id]);
  const beforeCounts = await counts();
  const response = await postOrder({ ...cart, key: fx.uid("revalidate-category"), totalMinor: product.priceMinor });
  await assertRejected(response, "CATEGORY_INACTIVE");
  assert.deepEqual(await counts(), beforeCounts);
});

test("inactive default variant is rejected at checkout", async () => {
  const category = await makeCategory("revalidation-variant");
  const product = await makeProduct(category, "Variant product");
  const cart = await cartWith([product]);
  await admin.query("UPDATE public.product_variants SET is_active=false WHERE product_id=$1 AND is_default", [product.id]);
  const beforeCounts = await counts();
  const response = await postOrder({ ...cart, key: fx.uid("revalidate-variant"), totalMinor: product.priceMinor });
  const items = await assertRejected(response, "VARIANT_INACTIVE");
  assert.equal(items.length, 1);
  assert.deepEqual(await counts(), beforeCounts);
});

test("mixed cart rejects the whole order without partial order or payment", async () => {
  const category = await makeCategory("revalidation-mixed");
  const available = await makeProduct(category, "Available product");
  const unavailable = await makeProduct(category, "Unavailable product");
  const cart = await cartWith([available, unavailable]);
  await admin.query("UPDATE public.products SET status='archived' WHERE id=$1", [unavailable.id]);
  const beforeCounts = await counts();
  const response = await postOrder({
    ...cart,
    key: fx.uid("revalidate-mixed"),
    totalMinor: available.priceMinor + unavailable.priceMinor
  });
  const items = await assertRejected(response, "PRODUCT_INACTIVE");
  assert.equal(items.length, 1);
  assert.equal(items[0].productId, unavailable.legacyId);
  assert.deepEqual(await counts(), beforeCounts);
  const orderForAvailable = await admin.query(
    "SELECT count(*)::int AS n FROM public.order_items oi JOIN public.products p ON p.id=oi.product_id WHERE p.id=$1",
    [available.id]
  );
  assert.equal(orderForAvailable.rows[0].n, 0);
});

test("concurrent deactivation is serialized and the checkout sees the committed unavailable state", async () => {
  const category = await makeCategory("revalidation-concurrent");
  const product = await makeProduct(category, "Concurrent product");
  const cart = await cartWith([product]);
  const beforeCounts = await counts();
  const blocker = await openAdminClient();
  try {
    await blocker.query("BEGIN");
    await blocker.query("UPDATE public.products SET status='archived' WHERE id=$1", [product.id]);
    const request = postOrder({ ...cart, key: fx.uid("revalidate-concurrent"), totalMinor: product.priceMinor });
    await wait(250);
    await blocker.query("COMMIT");
    const response = await request;
    await assertRejected(response, "PRODUCT_INACTIVE");
  } finally {
    await blocker.query("ROLLBACK").catch(() => {});
    await blocker.end().catch(() => {});
  }
  assert.deepEqual(await counts(), beforeCounts);
});
