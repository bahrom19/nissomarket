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
let manager;
let support;
let customer;
let ownerClient;
let managerClient;
let supportClient;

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

async function createOrder(product, quantity = 1) {
  const info = await fx.createOrderViaApi(new TestHttpClient(app.base), admin, {
    product,
    customer,
    quantity,
    payment: "QR",
    method: "pickup",
    seedInventory: false,
    comment: "order return test"
  });
  assert.equal(info.response.status, 201, JSON.stringify(info.response.body));
  return info.order;
}

async function setStatus(orderId, status, reason = "return test") {
  return ownerClient.request(`/api/admin/orders/${orderId}/status`, {
    method: "PATCH",
    headers: adminMutation(ownerClient),
    body: { status, reason }
  });
}

async function completeOrder(product, quantity = 1) {
  const order = await createOrder(product, quantity);
  for (const status of ["confirmed", "preparing", "ready", "completed"]) {
    const changed = await setStatus(order.id, status);
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
  }
  const item = (await admin.query(
    "SELECT id, variant_id FROM public.order_items WHERE order_id=$1 ORDER BY line_no LIMIT 1",
    [order.id]
  )).rows[0];
  return { order, item };
}

async function inventoryFor(product) {
  return (await admin.query(
    `SELECT i.on_hand, i.reserved, i.safety_stock
       FROM public.store_inventory i
       JOIN public.product_variants v ON v.id=i.variant_id AND v.store_id=i.store_id
      WHERE v.product_id=$1 AND v.is_default`,
    [product.id]
  )).rows[0];
}

async function returnsFor(orderId) {
  return (await admin.query(
    `SELECT id, order_id, order_item_id, variant_id, quantity, disposition, reason,
            actor_user_id, idempotency_key
       FROM public.inventory_returns
      WHERE order_id=$1 ORDER BY created_at, id`,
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

function returnItem(client, orderId, itemId, body, key) {
  return client.request(`/api/admin/orders/${orderId}/items/${itemId}/returns`, {
    method: "POST",
    headers: { ...adminMutation(client), "Idempotency-Key": key },
    body
  });
}

before(async () => {
  admin = await openAdminClient();
  await fx.resetTestFixtures(admin);
  app = await startApp();
  owner = await fx.createUser(admin, { superAdmin: true, label: "returns-owner" });
  manager = await fx.createUser(admin, { role: "manager", label: "returns-manager" });
  support = await fx.createUser(admin, { role: "support", label: "returns-support" });
  customer = await fx.createCustomer(admin, { label: "returns customer" });
  ownerClient = await loginAs(owner);
  managerClient = await loginAs(manager);
  supportClient = await loginAs(support);
});

after(async () => {
  try {
    if (app) await app.stop();
    if (admin) await fx.resetTestFixtures(admin);
  } finally {
    if (admin) await admin.end().catch(() => {});
  }
});

test("partial sellable returns restock stock, replay safely and never exceed consumed quantity", async () => {
  const category = await makeCategory("returns-partial");
  const product = await makeProduct(category, "Partial returns");
  await fx.ensureProductInventory(admin, product, { onHand: 10, reserved: 0, safetyStock: 0, overwrite: true });
  const { order, item } = await completeOrder(product, 3);
  assert.equal(Number((await inventoryFor(product)).on_hand), 7);

  const firstKey = fx.uid("return-key");
  const firstBody = { quantity: "1", disposition: "receipt", reason: "customer returned one" };
  const first = await returnItem(ownerClient, order.id, item.id, firstBody, firstKey);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.result.replayed, false);
  assert.equal(Number(first.body.result.quantity), 1);
  assert.equal(Number(first.body.result.remainingConsumed), 2);
  assert.equal(Number((await inventoryFor(product)).on_hand), 8);
  const firstReturns = await returnsFor(order.id);
  assert.equal(firstReturns.length, 1);
  assert.equal(firstReturns[0].disposition, "receipt");
  assert.equal(Number(firstReturns[0].quantity), 1);
  assert.equal(firstReturns[0].actor_user_id, owner.id);
  const firstMovement = (await movementsFor(order.id)).find((movement) => movement.movement_type === "receipt" && movement.reference_type === "inventory_return");
  assert.ok(firstMovement);
  assert.equal(Number(firstMovement.on_hand_delta), 1);
  assert.equal(Number(firstMovement.reserved_delta), 0);
  assert.equal(firstMovement.reference_id, firstReturns[0].id);
  assert.equal(firstMovement.actor_user_id, owner.id);
  assert.equal(firstMovement.reason, "customer returned one");

  const replayed = await returnItem(ownerClient, order.id, item.id, firstBody, firstKey);
  assert.equal(replayed.status, 200, JSON.stringify(replayed.body));
  assert.equal(replayed.body.result.replayed, true);
  assert.equal((await returnsFor(order.id)).length, 1);
  assert.equal(Number((await inventoryFor(product)).on_hand), 8);

  const conflict = await returnItem(ownerClient, order.id, item.id, {
    quantity: "1", disposition: "waste", reason: "customer returned one"
  }, firstKey);
  assert.equal(conflict.status, 409, JSON.stringify(conflict.body));
  assert.equal(conflict.body.code, "IDEMPOTENCY_KEY_CONFLICT");
  assert.equal((await returnsFor(order.id)).length, 1);

  const tooMany = await returnItem(ownerClient, order.id, item.id, {
    quantity: "3", disposition: "receipt", reason: "too many"
  }, fx.uid("return-plus"));
  assert.equal(tooMany.status, 409, JSON.stringify(tooMany.body));
  assert.equal(tooMany.body.code, "RETURN_EXCEEDS_CONSUMED");
  assert.equal((await returnsFor(order.id)).length, 1);
  assert.equal(Number((await inventoryFor(product)).on_hand), 8);

  const second = await returnItem(ownerClient, order.id, item.id, {
    quantity: "2", disposition: "receipt", reason: "remaining return"
  }, fx.uid("return-rest"));
  assert.equal(second.status, 200, JSON.stringify(second.body));
  assert.equal(Number(second.body.result.remainingConsumed), 0);
  assert.equal(Number((await inventoryFor(product)).on_hand), 10);
  assert.equal((await returnsFor(order.id)).length, 2);
  const over = await returnItem(ownerClient, order.id, item.id, {
    quantity: "1", disposition: "receipt", reason: "one more"
  }, fx.uid("return-over"));
  assert.equal(over.status, 409, JSON.stringify(over.body));
  assert.equal(over.body.code, "RETURN_EXCEEDS_CONSUMED");
  assert.equal(Number((await inventoryFor(product)).on_hand), 10);
  assert.equal((await returnsFor(order.id)).length, 2);
});

test("unsuitable returned goods are recorded as waste without increasing on-hand stock", async () => {
  const category = await makeCategory("returns-waste");
  const product = await makeProduct(category, "Waste returns");
  await fx.ensureProductInventory(admin, product, { onHand: 5, reserved: 0, safetyStock: 0, overwrite: true });
  const { order, item } = await completeOrder(product, 2);
  assert.equal(Number((await inventoryFor(product)).on_hand), 3);

  const waste = await returnItem(ownerClient, order.id, item.id, {
    quantity: "1", disposition: "waste", reason: "damaged package"
  }, fx.uid("return-waste"));
  assert.equal(waste.status, 200, JSON.stringify(waste.body));
  assert.equal(waste.body.result.disposition, "waste");
  assert.equal(Number((await inventoryFor(product)).on_hand), 3);
  const returns = await returnsFor(order.id);
  assert.equal(returns.length, 1);
  assert.equal(returns[0].disposition, "waste");
  const movement = (await movementsFor(order.id)).find((entry) => entry.movement_type === "waste" && entry.reference_type === "inventory_return");
  assert.ok(movement);
  assert.equal(Number(movement.on_hand_delta), 0);
  assert.equal(Number(movement.reserved_delta), 0);
  assert.equal(movement.actor_user_id, owner.id);
  assert.equal(movement.reason, "damaged package");

  const sellable = await returnItem(ownerClient, order.id, item.id, {
    quantity: "1", disposition: "receipt", reason: "second item intact"
  }, fx.uid("return-receipt"));
  assert.equal(sellable.status, 200, JSON.stringify(sellable.body));
  assert.equal(Number((await inventoryFor(product)).on_hand), 4);
  assert.equal((await returnsFor(order.id)).length, 2);
});

test("returns require a completed order, consume idempotency and respect roles/CSRF", async () => {
  const category = await makeCategory("returns-guard");
  const product = await makeProduct(category, "Returns guard");
  await fx.ensureProductInventory(admin, product, { onHand: 5, reserved: 0, safetyStock: 0, overwrite: true });
  const order = await createOrder(product, 1);
  const item = (await admin.query("SELECT id FROM public.order_items WHERE order_id=$1 LIMIT 1", [order.id])).rows[0];
  const beforeComplete = await returnItem(ownerClient, order.id, item.id, {
    quantity: "1", disposition: "receipt", reason: "not completed yet"
  }, fx.uid("return-pending"));
  assert.equal(beforeComplete.status, 409, JSON.stringify(beforeComplete.body));
  assert.equal(beforeComplete.body.code, "RETURN_ORDER_NOT_COMPLETED");
  assert.equal((await returnsFor(order.id)).length, 0);

  for (const status of ["confirmed", "preparing", "ready", "completed"]) {
    assert.equal((await setStatus(order.id, status)).status, 200);
  }
  const noCsrf = await ownerClient.request(`/api/admin/orders/${order.id}/items/${item.id}/returns`, {
    method: "POST",
    headers: { "X-Requested-With": "nissomarket-admin", "Idempotency-Key": fx.uid("return-nocsrf") },
    body: { quantity: "1", disposition: "receipt", reason: "no csrf" }
  });
  assert.equal(noCsrf.status, 403);
  const forbidden = await returnItem(supportClient, order.id, item.id, {
    quantity: "1", disposition: "receipt", reason: "support cannot return"
  }, fx.uid("return-support"));
  assert.equal(forbidden.status, 403);
  assert.equal((await returnsFor(order.id)).length, 0);

  const managerReturn = await returnItem(managerClient, order.id, item.id, {
    quantity: "1", disposition: "receipt", reason: "manager approved"
  }, fx.uid("return-manager"));
  assert.equal(managerReturn.status, 200, JSON.stringify(managerReturn.body));
  assert.equal((await returnsFor(order.id)).length, 1);
});

test("concurrent returns cannot restore more than the consumed quantity", async () => {
  const category = await makeCategory("returns-race");
  const product = await makeProduct(category, "Returns race");
  await fx.ensureProductInventory(admin, product, { onHand: 5, reserved: 0, safetyStock: 0, overwrite: true });
  const { order, item } = await completeOrder(product, 2);
  assert.equal(Number((await inventoryFor(product)).on_hand), 3);
  const [first, second] = await Promise.all([
    returnItem(ownerClient, order.id, item.id, { quantity: "2", disposition: "receipt", reason: "race one" }, fx.uid("return-race-one")),
    returnItem(managerClient, order.id, item.id, { quantity: "2", disposition: "receipt", reason: "race two" }, fx.uid("return-race-two"))
  ]);
  assert.deepEqual([first.status, second.status].sort(), [200, 409], JSON.stringify([first.body, second.body]));
  const failed = first.status === 409 ? first : second;
  assert.equal(failed.body.code, "RETURN_EXCEEDS_CONSUMED");
  assert.equal((await returnsFor(order.id)).length, 1);
  assert.equal(Number((await inventoryFor(product)).on_hand), 5);
});
