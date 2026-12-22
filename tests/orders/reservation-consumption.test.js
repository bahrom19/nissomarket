"use strict";

const { before, after, test } = require("node:test");
const assert = require("node:assert/strict");

const { startApp } = require("../support/app-server");
const { openAdminClient } = require("../support/test-db");
const { TestHttpClient } = require("../support/http");
const fx = require("../support/fixtures");

let app;
let admin;
let owner;
let customer;
let ownerClient;

async function loginAs(user) {
  const client = new TestHttpClient(app.base);
  const result = await client.login(user.email, user.password);
  assert.equal(result.status, 200);
  return client;
}

function adminMutation(client) {
  return { ...client.csrfHeaders(), "X-Requested-With": "nissomarket-admin" };
}

async function makeCategory(label) {
  return fx.createCategory(admin, label + "-" + fx.uid("cat"));
}

async function makeProduct(category, label) {
  return fx.createProduct(admin, {
    categoryId: category.id,
    name: label + " " + fx.uid("product"),
    priceMinor: 15000
  });
}

async function setStock(product, onHand) {
  return fx.ensureProductInventory(admin, product, { onHand, reserved: 0, safetyStock: 0, overwrite: true });
}

async function createOrder(product, { quantity = 1, payment = "QR", method = "pickup" } = {}) {
  const info = await fx.createOrderViaApi(new TestHttpClient(app.base), admin, {
    product,
    customer,
    quantity,
    payment,
    method,
    seedInventory: false,
    comment: "reservation consumption test"
  });
  assert.equal(info.response.status, 201, JSON.stringify(info.response.body));
  return info;
}

async function setStatus(orderId, status, reason = "reservation test", client = ownerClient) {
  return client.request(`/api/admin/orders/${orderId}/status`, {
    method: "PATCH",
    headers: adminMutation(client),
    body: { status, reason }
  });
}

async function advance(orderId, statuses) {
  for (const status of statuses) {
    const changed = await setStatus(orderId, status);
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
  }
}

async function completeOrder(order, client = ownerClient) {
  await advance(order.id, ["confirmed", "preparing", "ready", "completed"]);
  return client;
}

async function confirmPayment(order, client = ownerClient) {
  return client.request(`/api/admin/orders/${order.id}/payment/confirm`, {
    method: "POST",
    headers: adminMutation(client),
    body: { reason: "payment received" }
  });
}

async function inventoryFor(product) {
  return (await admin.query(
    `SELECT i.on_hand, i.reserved, i.safety_stock, i.version
       FROM public.store_inventory i
       JOIN public.product_variants v ON v.id=i.variant_id AND v.store_id=i.store_id
      WHERE v.product_id=$1 AND v.is_default`,
    [product.id]
  )).rows[0] || null;
}

async function reservationsFor(orderId) {
  return (await admin.query(
    `SELECT id, order_item_id, variant_id, quantity, status, consumed_at, released_at
       FROM public.stock_reservations
      WHERE order_id=$1 ORDER BY variant_id, id`,
    [orderId]
  )).rows;
}

async function movementsFor(orderId) {
  return (await admin.query(
    `SELECT movement_type, on_hand_delta, reserved_delta, reference_type, reference_id,
            reason, actor_user_id, idempotency_key
       FROM public.inventory_movements
      WHERE order_id=$1 ORDER BY created_at, id`,
    [orderId]
  )).rows;
}

async function orderStatus(orderId) {
  return (await admin.query("SELECT status FROM public.orders WHERE id=$1", [orderId])).rows[0].status;
}

async function orderItemId(orderId) {
  return (await admin.query("SELECT id FROM public.order_items WHERE order_id=$1 ORDER BY line_no LIMIT 1", [orderId])).rows[0].id;
}

before(async () => {
  admin = await openAdminClient();
  await fx.resetTestFixtures(admin);
  app = await startApp();
  owner = await fx.createUser(admin, { superAdmin: true, label: "consumption-owner" });
  customer = await fx.createCustomer(admin, { label: "consumption customer" });
  ownerClient = await loginAs(owner);
});

after(async () => {
  try {
    if (app) await app.stop();
    if (admin) await fx.resetTestFixtures(admin);
  } finally {
    if (admin) await admin.end().catch(() => {});
  }
});

test("completed order consumes its reservation exactly once and cannot be cancelled", async () => {
  const category = await makeCategory("completion");
  const product = await makeProduct(category, "Completion product");
  await setStock(product, 10);
  const { order } = await createOrder(product, { quantity: 3 });
  assert.equal(Number((await inventoryFor(product)).reserved), 3);
  const before = await movementsFor(order.id);
  assert.equal(before.filter((movement) => movement.movement_type === "sale").length, 0);

  await completeOrder(order);
  assert.equal(await orderStatus(order.id), "completed");
  const reservation = (await reservationsFor(order.id))[0];
  assert.equal(reservation.status, "consumed");
  assert.ok(reservation.consumed_at);
  assert.equal(reservation.released_at, null);
  const inventory = await inventoryFor(product);
  assert.equal(Number(inventory.on_hand), 7);
  assert.equal(Number(inventory.reserved), 0);
  const sales = (await movementsFor(order.id)).filter((movement) => movement.movement_type === "sale");
  assert.equal(sales.length, 1);
  assert.equal(Number(sales[0].on_hand_delta), -3);
  assert.equal(Number(sales[0].reserved_delta), -3);
  assert.equal(sales[0].reference_type, "stock_reservation");
  assert.equal(sales[0].reference_id, reservation.id);
  assert.equal(sales[0].actor_user_id, owner.id);
  assert.match(sales[0].reason, /reservation test/);

  const repeated = await setStatus(order.id, "completed");
  assert.equal(repeated.status, 200, JSON.stringify(repeated.body));
  assert.equal((await movementsFor(order.id)).filter((movement) => movement.movement_type === "sale").length, 1);
  assert.equal(Number((await inventoryFor(product)).on_hand), 7);

  const cancelled = await setStatus(order.id, "cancelled", "late cancellation");
  assert.notEqual(cancelled.status, 200, JSON.stringify(cancelled.body));
  assert.equal(await orderStatus(order.id), "completed");
  assert.equal((await reservationsFor(order.id))[0].status, "consumed");
  assert.equal(Number((await inventoryFor(product)).on_hand), 7);
});

test("concurrent completion is serialized and decrements stock only once", async () => {
  const category = await makeCategory("completion-race");
  const product = await makeProduct(category, "Completion race");
  await setStock(product, 10);
  const { order } = await createOrder(product, { quantity: 2 });
  await advance(order.id, ["confirmed", "preparing", "ready"]);
  const secondClient = await loginAs(owner);
  const [first, second] = await Promise.all([
    setStatus(order.id, "completed", "first completion", ownerClient),
    setStatus(order.id, "completed", "second completion", secondClient)
  ]);
  assert.deepEqual([first.status, second.status].sort(), [200, 200], JSON.stringify([first.body, second.body]));
  assert.equal(await orderStatus(order.id), "completed");
  assert.equal((await reservationsFor(order.id))[0].status, "consumed");
  const sales = (await movementsFor(order.id)).filter((movement) => movement.movement_type === "sale");
  assert.equal(sales.length, 1);
  const inventory = await inventoryFor(product);
  assert.equal(Number(inventory.on_hand), 8);
  assert.equal(Number(inventory.reserved), 0);
});

test("completion fails for missing or insufficient reservation and leaves the order unfinished", async () => {
  const category = await makeCategory("completion-missing");
  const missingProduct = await makeProduct(category, "Missing reservation");
  const insufficientProduct = await makeProduct(category, "Insufficient reservation");
  await setStock(missingProduct, 5);
  await setStock(insufficientProduct, 5);
  const missingOrder = (await createOrder(missingProduct, { quantity: 2 })).order;
  const insufficientOrder = (await createOrder(insufficientProduct, { quantity: 2 })).order;
  await advance(missingOrder.id, ["confirmed", "preparing", "ready"]);
  await advance(insufficientOrder.id, ["confirmed", "preparing", "ready"]);
  await admin.query("DELETE FROM public.stock_reservations WHERE order_id=$1", [missingOrder.id]);
  await admin.query("UPDATE public.store_inventory SET reserved=0 WHERE variant_id=(SELECT id FROM public.product_variants WHERE product_id=$1 AND is_default)", [insufficientProduct.id]);

  const missing = await setStatus(missingOrder.id, "completed", "missing reservation");
  assert.equal(missing.status, 409, JSON.stringify(missing.body));
  assert.equal(missing.body.code, "RESERVATION_NOT_FOUND");
  assert.equal(await orderStatus(missingOrder.id), "ready");
  const insufficient = await setStatus(insufficientOrder.id, "completed", "insufficient reservation");
  assert.equal(insufficient.status, 409, JSON.stringify(insufficient.body));
  assert.equal(insufficient.body.code, "RESERVATION_INSUFFICIENT");
  assert.equal(await orderStatus(insufficientOrder.id), "ready");
  assert.equal((await movementsFor(missingOrder.id)).filter((movement) => movement.movement_type === "sale").length, 0);
  assert.equal((await movementsFor(insufficientOrder.id)).filter((movement) => movement.movement_type === "sale").length, 0);
  assert.equal(Number((await inventoryFor(insufficientProduct)).on_hand), 5);
});

test("cancellation after assembly needs a reason, releases the reservation and keeps stock available", async () => {
  const category = await makeCategory("cancel-assembly");
  const product = await makeProduct(category, "Cancel assembled");
  await setStock(product, 20);
  const preparingOrder = (await createOrder(product, { quantity: 1 })).order;
  const readyOrder = (await createOrder(product, { quantity: 1 })).order;
  const deliveryOrder = (await createOrder(product, { quantity: 1, method: "delivery" })).order;
  await advance(preparingOrder.id, ["confirmed", "preparing"]);
  await advance(readyOrder.id, ["confirmed", "preparing", "ready"]);
  await advance(deliveryOrder.id, ["confirmed", "preparing", "ready", "out_for_delivery"]);

  const noReason = await setStatus(readyOrder.id, "cancelled", "");
  assert.equal(noReason.status, 400, JSON.stringify(noReason.body));
  assert.equal(noReason.body.code, "CANCELLATION_REASON_REQUIRED");
  assert.equal(await orderStatus(readyOrder.id), "ready");
  assert.equal((await reservationsFor(readyOrder.id))[0].status, "active");
  assert.equal(Number((await inventoryFor(product)).reserved), 3);

  for (const { order, reason } of [
    { order: preparingOrder, reason: "customer changed mind" },
    { order: readyOrder, reason: "courier refused" },
    { order: deliveryOrder, reason: "damaged on route" }
  ]) {
    const cancelled = await setStatus(order.id, "cancelled", reason);
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
    const reservation = (await reservationsFor(order.id))[0];
    assert.equal(reservation.status, "released");
    assert.ok(reservation.released_at);
    const release = (await movementsFor(order.id)).find((movement) => movement.movement_type === "reservation_release");
    assert.ok(release);
    assert.equal(release.reason, reason);
    assert.equal(Number(release.on_hand_delta), 0);
    assert.equal(Number(release.reserved_delta), -1);
    const history = (await admin.query(
      "SELECT reason FROM public.order_status_history WHERE order_id=$1 AND to_status='cancelled' ORDER BY created_at DESC LIMIT 1",
      [order.id]
    )).rows[0];
    assert.equal(history.reason, reason);
  }
  const inventory = await inventoryFor(product);
  assert.equal(Number(inventory.on_hand), 20);
  assert.equal(Number(inventory.reserved), 0);
});

test("cash, QR and remote payment confirmation does not consume; completion does", async () => {
  const category = await makeCategory("payment-methods");
  const product = await makeProduct(category, "Payment methods");
  await setStock(product, 20);
  const orders = [];
  for (const payment of ["cash", "QR", "remote"]) {
    const { order } = await createOrder(product, { quantity: 1, payment });
    orders.push(order);
    const confirmed = await confirmPayment(order);
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
    const reservation = (await reservationsFor(order.id))[0];
    assert.equal(reservation.status, "active");
    assert.equal((await movementsFor(order.id)).filter((movement) => movement.movement_type === "sale").length, 0);
  }
  let inventory = await inventoryFor(product);
  assert.equal(Number(inventory.on_hand), 20);
  assert.equal(Number(inventory.reserved), 3);
  for (const order of orders) await completeOrder(order);
  inventory = await inventoryFor(product);
  assert.equal(Number(inventory.on_hand), 17);
  assert.equal(Number(inventory.reserved), 0);
  for (const order of orders) {
    assert.equal((await movementsFor(order.id)).filter((movement) => movement.movement_type === "sale").length, 1);
  }
});
