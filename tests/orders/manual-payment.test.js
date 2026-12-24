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

async function loginAs(user) {
  const client = new TestHttpClient(app.base);
  const result = await client.login(user.email, user.password);
  assert.equal(result.status, 200);
  return client;
}

function adminMutation(client, body = {}) {
  return { ...client.csrfHeaders(), "X-Requested-With": "nissomarket-admin" };
}

async function cartWithProduct(quantity = 1) {
  const client = new TestHttpClient(app.base);
  const cart = await client.request("/api/cart", { method: "POST", body: {} });
  assert.equal(cart.status, 201);
  const cartToken = cart.body.cartToken;
  const added = await client.request("/api/cart/items", {
    method: "POST",
    headers: { "X-Cart-Token": cartToken },
    body: { productId: product.legacyId, variantId: product.defaultVariantId, quantity }
  });
  assert.equal(added.status, 200, JSON.stringify(added.body));
  return { client, cartToken };
}

function pickupOrderBody({ payment, paymentMethod } = {}) {
  const body = {
    customer: {
      name: customer.name,
      phone: customer.phone,
      method: "pickup",
      ...(payment === undefined ? {} : { payment }),
      comment: "manual payment test"
    },
    expectedTotalMinor: product.priceMinor
  };
  if (paymentMethod !== undefined) body.paymentMethod = paymentMethod;
  return body;
}

async function createOrder(payment = "QR") {
  const info = await fx.createOrderViaApi(new TestHttpClient(app.base), admin, {
    product,
    customer,
    payment,
    method: "pickup"
  });
  assert.equal(info.response.status, 201, JSON.stringify(info.response.body));
  return info;
}

async function paymentRow(orderId) {
  return (await admin.query(
    "SELECT id, method, status, amount_minor, currency, paid_at FROM public.payments WHERE order_id=$1 ORDER BY created_at DESC LIMIT 1",
    [orderId]
  )).rows[0];
}

before(async () => {
  admin = await openAdminClient();
  await fx.resetTestFixtures(admin);
  app = await startApp();
  owner = await fx.createUser(admin, { superAdmin: true, label: "payment-owner" });
  manager = await fx.createUser(admin, { role: "manager", label: "payment-manager" });
  support = await fx.createUser(admin, { role: "support", label: "payment-support" });
  category = await fx.createCategory(admin, "manual-payment");
  product = await fx.createProduct(admin, {
    categoryId: category.id,
    name: "Synthetic manual payment product",
    priceMinor: 15000
  });
  customer = await fx.createCustomer(admin, { label: "manual payment customer" });
});

after(async () => {
  try {
    if (app) await app.stop();
    if (admin) await fx.resetTestFixtures(admin);
  } finally {
    if (admin) await admin.end().catch(() => {});
  }
});

test("order creation creates one pending payment for each approved method", async () => {
  for (const [label, code] of [["Наличные", "cash"], ["QR", "qr"], ["Удалённая оплата", "remote"]]) {
    const info = await createOrder(label);
    assert.equal(info.order.paymentMethod, code);
    const payment = await paymentRow(info.order.id);
    assert.ok(payment, "payment row exists");
    assert.equal(payment.method, code);
    assert.equal(payment.status, "pending");
    assert.equal(Number(payment.amount_minor), info.totalMinor);
    assert.equal(payment.currency, "KZT");
    assert.equal(payment.paid_at, null);
    const order = (await admin.query("SELECT payment_status FROM public.orders WHERE id=$1", [info.order.id])).rows[0];
    assert.equal(order.payment_status, "unpaid");
  }
});

test("checkout rejects missing or unsupported payment methods", async () => {
  for (const [name, body] of [
    ["missing", pickupOrderBody()],
    ["unsupported", pickupOrderBody({ paymentMethod: "card_online" })]
  ]) {
    const { client, cartToken } = await cartWithProduct();
    const key = fx.uid("invalid-payment-" + name);
    const response = await client.request("/api/orders", {
      method: "POST",
      headers: { "X-Cart-Token": cartToken, "Idempotency-Key": key },
      body
    });
    assert.equal(response.status, 400, JSON.stringify(response.body));
    assert.match(response.body.error, /способ оплаты/i);
    const count = await admin.query(
      "SELECT count(*)::int AS n FROM public.orders WHERE idempotency_key=$1",
      [key]
    );
    assert.equal(count.rows[0].n, 0);
  }
});

test("admin confirms received payment, syncs order status and writes history", async () => {
  const info = await createOrder("QR");
  const payment = await paymentRow(info.order.id);
  const ownerClient = await loginAs(owner);
  const response = await ownerClient.request(`/api/admin/orders/${info.order.id}/payment/confirm`, {
    method: "POST",
    headers: adminMutation(ownerClient, { reason: "cash received" }),
    body: { reason: "cash received" }
  });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.equal(response.body.ok, true);
  assert.equal(response.body.payment.orderId, info.order.id);
  assert.equal(response.body.payment.paymentId, payment.id);
  assert.equal(response.body.payment.paymentStatus, "paid");
  assert.equal(response.body.payment.orderPaymentStatus, "paid");
  assert.equal(response.body.payment.replayed, false);

  const paid = await paymentRow(info.order.id);
  assert.equal(paid.status, "paid");
  assert.ok(paid.paid_at);
  const order = (await admin.query("SELECT payment_status FROM public.orders WHERE id=$1", [info.order.id])).rows[0];
  assert.equal(order.payment_status, "paid");
  const history = (await admin.query(
    "SELECT from_status, to_status, actor_user_id, reason FROM public.payment_status_history WHERE payment_id=$1 ORDER BY created_at",
    [payment.id]
  )).rows;
  assert.equal(history.length, 1);
  assert.deepEqual([history[0].from_status, history[0].to_status], ["pending", "paid"]);
  assert.ok(history[0].actor_user_id);
  assert.equal(history[0].reason, "cash received");
  const audit = (await admin.query(
    "SELECT count(*)::int AS n FROM public.audit_logs WHERE action='payment.status' AND entity_id=$1",
    [payment.id]
  )).rows[0];
  assert.equal(audit.n, 1);

  const publicView = await new TestHttpClient(app.base).request(`/api/orders/${info.order.id}`, {
    headers: { "X-Order-Token": info.accessToken }
  });
  assert.equal(publicView.status, 200);
  assert.equal(publicView.body.order.paymentStatus, "paid");
  assert.equal(publicView.body.order.paymentMethod, "qr");
});

test("repeated and concurrent payment confirmation stays idempotent", async () => {
  const info = await createOrder("Наличные");
  const payment = await paymentRow(info.order.id);
  const ownerClient = await loginAs(owner);
  const ownerClient2 = await loginAs(owner);
  const path = `/api/admin/orders/${info.order.id}/payment/confirm`;
  const [first, second] = await Promise.all([
    ownerClient.request(path, { method: "POST", headers: adminMutation(ownerClient), body: { reason: "received" } }),
    ownerClient2.request(path, { method: "POST", headers: adminMutation(ownerClient2), body: { reason: "received" } })
  ]);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(second.status, 200, JSON.stringify(second.body));
  assert.equal([first.body.payment.replayed, second.body.payment.replayed].filter(Boolean).length, 1);

  const paidAt = (await admin.query("SELECT paid_at::text FROM public.payments WHERE id=$1", [payment.id])).rows[0].paid_at;
  const repeat = await ownerClient.request(path, { method: "POST", headers: adminMutation(ownerClient), body: { reason: "again" } });
  assert.equal(repeat.status, 200, JSON.stringify(repeat.body));
  assert.equal(repeat.body.payment.replayed, true);
  const after = (await admin.query("SELECT paid_at::text FROM public.payments WHERE id=$1", [payment.id])).rows[0].paid_at;
  assert.equal(after, paidAt);
  const historyCount = (await admin.query(
    "SELECT count(*)::int AS n FROM public.payment_status_history WHERE payment_id=$1",
    [payment.id]
  )).rows[0].n;
  assert.equal(historyCount, 1);
});

test("payment confirmation enforces authentication and permissions", async () => {
  const info = await createOrder("QR");
  const path = `/api/admin/orders/${info.order.id}/payment/confirm`;
  const anonymous = new TestHttpClient(app.base);
  const anonymousResponse = await anonymous.request(path, { method: "POST", body: { reason: "anon" } });
  assert.equal(anonymousResponse.status, 401);

  const supportClient = await loginAs(support);
  const forbidden = await supportClient.request(path, {
    method: "POST",
    headers: adminMutation(supportClient),
    body: { reason: "support" }
  });
  assert.equal(forbidden.status, 403);

  const managerClient = await loginAs(manager);
  const allowed = await managerClient.request(path, {
    method: "POST",
    headers: adminMutation(managerClient),
    body: { reason: "manager received" }
  });
  assert.equal(allowed.status, 200, JSON.stringify(allowed.body));
  assert.equal(allowed.body.payment.paymentStatus, "paid");
});

test("cancelled orders cannot have payment confirmed", async () => {
  const info = await createOrder("QR");
  const ownerClient = await loginAs(owner);
  const cancelled = await ownerClient.request(`/api/admin/orders/${info.order.id}/status`, {
    method: "PATCH",
    headers: adminMutation(ownerClient, { status: "cancelled", reason: "test cancellation" }),
    body: { status: "cancelled", reason: "test cancellation" }
  });
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
  const response = await ownerClient.request(`/api/admin/orders/${info.order.id}/payment/confirm`, {
    method: "POST",
    headers: adminMutation(ownerClient, { reason: "cash received" }),
    body: { reason: "cash received" }
  });
  assert.equal(response.status, 409, JSON.stringify(response.body));
  assert.equal(response.body.code, "ORDER_NOT_PAYABLE");
  const payment = await paymentRow(info.order.id);
  assert.equal(payment.status, "pending");
  const order = (await admin.query("SELECT payment_status, status FROM public.orders WHERE id=$1", [info.order.id])).rows[0];
  assert.deepEqual(order, { payment_status: "unpaid", status: "cancelled" });
  const historyCount = (await admin.query(
    "SELECT count(*)::int AS n FROM public.payment_status_history WHERE payment_id=$1",
    [payment.id]
  )).rows[0].n;
  assert.equal(historyCount, 0);
});

test("legacy orders without a payment row cannot be confirmed", async () => {
  const info = await createOrder("QR");
  await admin.query("DELETE FROM public.payments WHERE order_id=$1", [info.order.id]);
  const ownerClient = await loginAs(owner);
  const response = await ownerClient.request(`/api/admin/orders/${info.order.id}/payment/confirm`, {
    method: "POST",
    headers: adminMutation(ownerClient, { reason: "cash received" }),
    body: { reason: "cash received" }
  });
  assert.equal(response.status, 404, JSON.stringify(response.body));
  assert.equal(response.body.code, "PAYMENT_NOT_FOUND");
});

test("admin orders expose payment capability and payment method", async () => {
  const ownerClient = await loginAs(owner);
  const supportClient = await loginAs(support);
  const ownerList = await ownerClient.request("/api/admin/orders?limit=5");
  assert.equal(ownerList.status, 200);
  assert.equal(ownerList.body.canConfirmPayment, true);
  const supportList = await supportClient.request("/api/admin/orders?limit=5");
  assert.equal(supportList.status, 200);
  assert.equal(supportList.body.canConfirmPayment, false);
  assert.ok(ownerList.body.orders.some((order) => "paymentMethod" in order));
});
