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
let owner;
let manager;
let support;
let category;
let product;
let customer;
const createdOrderIds = [];
const createdCartTokens = [];

async function loginAs(user) {
  const client = new TestHttpClient(app.base);
  const result = await client.login(user.email, user.password);
  assert.equal(result.status, 200);
  return client;
}

async function cartWithProduct(productLegacyId, quantity = 1) {
  const client = new TestHttpClient(app.base);
  const cart = await client.request("/api/cart", { method: "POST", body: {} });
  assert.equal(cart.status, 201);
  const cartToken = cart.body.cartToken;
  createdCartTokens.push(cartToken);
  const added = await client.request("/api/cart/items", {
    method: "POST",
    headers: { "X-Cart-Token": cartToken },
    body: { productId: productLegacyId, quantity }
  });
  assert.equal(added.status, 200, JSON.stringify(added.body));
  return { client, cartToken };
}

function orderBody(overrides = {}) {
  return {
    customer: {
      name: customer.name,
      phone: customer.phone,
      address: "Synthetic test address, Satpayev",
      method: "delivery",
      payment: "QR",
      comment: "synthetic test order"
    },
    ...overrides
  };
}

before(async () => {
  admin = await openAdminClient();
  await fx.resetTestFixtures(admin);
  app = await startApp();
  owner = await fx.createUser(admin, { superAdmin: true, label: "orders-owner" });
  manager = await fx.createUser(admin, { role: "manager", label: "orders-manager" });
  support = await fx.createUser(admin, { role: "support", label: "orders-support" });
  category = await fx.createCategory(admin, "orders");
  product = await fx.createProduct(admin, { categoryId: category.id, name: "Synthetic orders test product" });
  customer = await fx.createCustomer(admin, { label: "orders customer" });
});

after(async () => {
  try {
    if (app) await app.stop();
    if (admin) await fx.resetTestFixtures(admin);
  } finally {
    if (admin) await admin.end().catch(() => {});
  }
});

test("cart create/add/get works", async () => {
  const { client, cartToken } = await cartWithProduct(product.legacyId, 2);
  const cart = await client.request("/api/cart", { headers: { "X-Cart-Token": cartToken } });
  assert.equal(cart.status, 200);
  assert.equal(cart.body.cart.items.length, 1);
  assert.equal(cart.body.cart.items[0].quantity, 2);
});

test("order creation calculates totals, stores item snapshot and returns an access token", async () => {
  const info = await fx.createOrderViaApi(new TestHttpClient(app.base), admin, { product, customer });
  assert.equal(info.response.status, 201, JSON.stringify(info.response.body));
  assert.ok(info.order, "order response present");
  assert.ok(info.accessToken, "access token present");
  createdOrderIds.push(info.order.id);
  createdCartTokens.push(info.cartToken);
  assert.equal(info.order.totalMinor, info.totalMinor);
  assert.equal(info.order.subtotalMinor, info.subtotalMinor);
  assert.equal(info.order.deliveryMinor, info.deliveryMinor);
  assert.equal(info.order.itemCount, 1);
  assert.equal(info.order.customer.phone, customer.phone);
  assert.equal(info.order.items[0].quantity, 1);
  assert.match(info.order.number, /^NS-\d{8}-\d{6}$/);
});

test("order creation is idempotent for the same key and rejects a conflicting request", async () => {
  const { client, cartToken } = await cartWithProduct(product.legacyId, 1);
  const key = fx.uid("idem");
  createdCartTokens.push(cartToken);
  const settings = (await admin.query("SELECT settings FROM public.stores WHERE id=$1", [fx.STORE_ID])).rows[0].settings || {};
  const subtotal = Number(product.priceMinor);
  const delivery = subtotal >= Number(settings.free_delivery_from_minor || 0) ? 0 : Number(settings.delivery_fee_minor || 0);
  const body = orderBody({ expectedTotalMinor: subtotal + delivery });
  const first = await client.request("/api/orders", {
    method: "POST",
    headers: { "X-Cart-Token": cartToken, "Idempotency-Key": key },
    body
  });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  createdOrderIds.push(first.body.order.id);
  const replay = await client.request("/api/orders", {
    method: "POST",
    headers: { "X-Cart-Token": cartToken, "Idempotency-Key": key },
    body
  });
  assert.equal(replay.status, 201);
  assert.equal(replay.body.replayed, true);
  assert.equal(replay.body.order.id, first.body.order.id);
  const conflict = await client.request("/api/orders", {
    method: "POST",
    headers: { "X-Cart-Token": cartToken, "Idempotency-Key": key },
    body: orderBody({ customer: { ...body.customer, name: "Different name" }, expectedTotalMinor: subtotal + delivery })
  });
  assert.equal(conflict.status, 409);
});

test("invalid order requests are rejected", async () => {
  const { client, cartToken } = await cartWithProduct(product.legacyId, 1);
  const noKey = await client.request("/api/orders", { method: "POST", headers: { "X-Cart-Token": cartToken }, body: orderBody({ expectedTotalMinor: product.priceMinor }) });
  assert.equal(noKey.status, 400);
  const badPhone = await client.request("/api/orders", {
    method: "POST",
    headers: { "X-Cart-Token": cartToken, "Idempotency-Key": fx.uid("bad-phone") },
    body: orderBody({ customer: { ...orderBody().customer, phone: "123" } })
  });
  assert.equal(badPhone.status, 400);

  const emptyClient = new TestHttpClient(app.base);
  const emptyCart = await emptyClient.request("/api/cart", { method: "POST", body: {} });
  assert.equal(emptyCart.status, 201);
  createdCartTokens.push(emptyCart.body.cartToken);
  const empty = await emptyClient.request("/api/orders", {
    method: "POST",
    headers: { "X-Cart-Token": emptyCart.body.cartToken, "Idempotency-Key": fx.uid("empty") },
    body: orderBody({ expectedTotalMinor: 0 })
  });
  assert.equal(empty.status, 400);

  const client2 = new TestHttpClient(app.base);
  const cart2 = await client2.request("/api/cart", { method: "POST", body: {} });
  createdCartTokens.push(cart2.body.cartToken);
  const missingProduct = await client2.request("/api/cart/items", {
    method: "POST",
    headers: { "X-Cart-Token": cart2.body.cartToken },
    body: { productId: "not-a-product", quantity: 1 }
  });
  assert.equal(missingProduct.status, 404);
});

test("price changes require explicit confirmation and recompute the total", async () => {
  const { client, cartToken } = await cartWithProduct(product.legacyId, 1);
  const oldPrice = Number(product.priceMinor);
  const settings = (await admin.query("SELECT settings FROM public.stores WHERE id=$1", [fx.STORE_ID])).rows[0].settings || {};
  const oldDelivery = oldPrice >= Number(settings.free_delivery_from_minor || 0) ? 0 : Number(settings.delivery_fee_minor || 0);
  const newPrice = oldPrice + 100;
  await admin.query("UPDATE public.products SET base_price_minor=$1 WHERE id=$2", [newPrice, product.id]);
  await admin.query("UPDATE public.product_variants SET price_minor=$1 WHERE product_id=$2 AND variant_key='default'", [newPrice, product.id]);
  try {
    const key = fx.uid("price-change");
    const current = await client.request("/api/orders", {
      method: "POST",
      headers: { "X-Cart-Token": cartToken, "Idempotency-Key": key },
      body: orderBody({ expectedTotalMinor: oldPrice + oldDelivery })
    });
    assert.equal(current.status, 409);
    assert.equal(current.body.code, "PRICE_CHANGED");
    const newDelivery = newPrice >= Number(settings.free_delivery_from_minor || 0) ? 0 : Number(settings.delivery_fee_minor || 0);
    const accepted = await client.request("/api/orders", {
      method: "POST",
      headers: { "X-Cart-Token": cartToken, "Idempotency-Key": key },
      body: orderBody({ confirmPrice: true, expectedTotalMinor: newPrice + newDelivery })
    });
    assert.equal(accepted.status, 201, JSON.stringify(accepted.body));
    assert.equal(accepted.body.order.totalMinor, newPrice + newDelivery);
    createdOrderIds.push(accepted.body.order.id);
  } finally {
    await admin.query("UPDATE public.products SET base_price_minor=$1 WHERE id=$2", [oldPrice, product.id]);
    await admin.query("UPDATE public.product_variants SET price_minor=$1 WHERE product_id=$2 AND variant_key='default'", [oldPrice, product.id]);
  }
});

test("public order lookup requires the correct token; admin lookup requires a session", async () => {
  const info = await fx.createOrderViaApi(new TestHttpClient(app.base), admin, { product, customer });
  createdOrderIds.push(info.order.id);
  createdCartTokens.push(info.cartToken);
  const anonymous = new TestHttpClient(app.base);
  assert.equal((await anonymous.request(`/api/orders/${info.order.id}`, { headers: { "X-Order-Token": info.accessToken } })).status, 200);
  assert.equal((await anonymous.request(`/api/orders/${info.order.id}`, { headers: { "X-Order-Token": "wrong-token" } })).status, 404);

  assert.equal((await anonymous.request(`/api/admin/orders/${info.order.id}`)).status, 401);
  const ownerClient = await loginAs(owner);
  const detail = await ownerClient.request(`/api/admin/orders/${info.order.id}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.body.order.id, info.order.id);
  const supportClient = await loginAs(support);
  assert.equal((await supportClient.request(`/api/admin/orders/${info.order.id}`)).status, 200);
});

test("KNOWN P0 FINDING: public order lookup without X-Order-Token must be denied", { skip: "Discovered in audit: GET /api/orders/:uuid without X-Order-Token returns order data. Backend fix is outside Phase 22B.3 test-infrastructure authorization; see security report." }, async () => {
  const info = await fx.createOrderViaApi(new TestHttpClient(app.base), admin, { product, customer });
  createdOrderIds.push(info.order.id);
  createdCartTokens.push(info.cartToken);
  const anonymous = new TestHttpClient(app.base);
  assert.equal((await anonymous.request(`/api/orders/${info.order.id}`)).status, 404);
});

test("cart and checkout input validation rejects SQL-injection-like identifiers", async () => {
  const client = new TestHttpClient(app.base);
  const cart = await client.request("/api/cart", { method: "POST", body: {} });
  createdCartTokens.push(cart.body.cartToken);
  const result = await client.request("/api/cart/items", {
    method: "POST",
    headers: { "X-Cart-Token": cart.body.cartToken },
    body: { productId: "' OR 1=1 --", quantity: 1 }
  });
  assert.equal(result.status, 404);
});
