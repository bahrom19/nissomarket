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

async function makeProduct(category, label, priceMinor = 15000) {
  return fx.createProduct(admin, {
    categoryId: category.id,
    name: label + " " + fx.uid("product"),
    priceMinor
  });
}

async function setStock(product, { onHand = 0, reserved = 0, safetyStock = 0 } = {}) {
  return fx.ensureProductInventory(admin, product, { onHand, reserved, safetyStock, overwrite: true });
}

async function cartWith(items) {
  const client = new TestHttpClient(app.base);
  const cart = await client.request("/api/cart", { method: "POST", body: {} });
  assert.equal(cart.status, 201);
  const cartToken = cart.body.cartToken;
  for (const { product, quantity = 1 } of items) {
    const added = await client.request("/api/cart/items", {
      method: "POST",
      headers: { "X-Cart-Token": cartToken },
      body: { productId: product.legacyId, variantId: product.defaultVariantId, quantity }
    });
    assert.equal(added.status, 200, JSON.stringify(added.body));
  }
  return { client, cartToken };
}

function postOrder(cart, { key, totalMinor }) {
  return cart.client.request("/api/orders", {
    method: "POST",
    headers: { "X-Cart-Token": cart.cartToken, "Idempotency-Key": key },
    body: {
      customer: {
        name: customer.name,
        phone: customer.phone,
        method: "pickup",
        payment: "QR",
        comment: "checkout inventory test"
      },
      expectedTotalMinor: totalMinor
    }
  });
}

async function counts() {
  const result = await admin.query(
    `SELECT (SELECT count(*)::int FROM public.orders) AS orders,
            (SELECT count(*)::int FROM public.payments) AS payments,
            (SELECT count(*)::int FROM public.stock_reservations) AS reservations`
  );
  return result.rows[0];
}

async function inventoryFor(product) {
  const result = await admin.query(
    `SELECT i.on_hand, i.reserved, i.safety_stock, i.version
       FROM public.store_inventory i
       JOIN public.product_variants v ON v.id=i.variant_id AND v.store_id=i.store_id
      WHERE v.product_id=$1 AND v.is_default`,
    [product.id]
  );
  return result.rows[0] || null;
}

async function reservationsFor(orderId) {
  return (await admin.query(
    `SELECT id, order_id, order_item_id, variant_id, quantity, status, released_at
       FROM public.stock_reservations
      WHERE order_id=$1 ORDER BY variant_id, id`,
    [orderId]
  )).rows;
}

async function movementsFor(orderId) {
  return (await admin.query(
    `SELECT movement_type, on_hand_delta, reserved_delta, reference_type, reference_id, idempotency_key
       FROM public.inventory_movements
      WHERE order_id=$1 ORDER BY created_at, id`,
    [orderId]
  )).rows;
}

async function createOrder(product, quantity = 1) {
  const cart = await cartWith([{ product, quantity }]);
  const response = await postOrder(cart, {
    key: fx.uid("inventory-order"),
    totalMinor: product.priceMinor * quantity
  });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return { ...cart, response, order: response.body.order };
}

before(async () => {
  admin = await openAdminClient();
  await fx.resetTestFixtures(admin);
  app = await startApp();
  owner = await fx.createUser(admin, { superAdmin: true, label: "inventory-owner" });
  customer = await fx.createCustomer(admin, { label: "inventory customer" });
});

after(async () => {
  try {
    if (app) await app.stop();
    if (admin) await fx.resetTestFixtures(admin);
  } finally {
    if (admin) await admin.end().catch(() => {});
  }
});

test("checkout reserves available stock without reducing on_hand", async () => {
  const category = await makeCategory("inventory-active");
  const product = await makeProduct(category, "Inventory active");
  await setStock(product, { onHand: 5 });
  const { response, order } = await createOrder(product, 2);
  assert.equal(response.status, 201);

  const inventory = await inventoryFor(product);
  assert.equal(Number(inventory.on_hand), 5);
  assert.equal(Number(inventory.reserved), 2);
  assert.equal(Number(inventory.safety_stock), 0);
  const reservations = await reservationsFor(order.id);
  assert.equal(reservations.length, 1);
  assert.equal(reservations[0].order_id, order.id);
  assert.equal(reservations[0].quantity, "2.000");
  assert.equal(reservations[0].status, "active");
  assert.equal(reservations[0].released_at, null);
  const orderItemId = (await admin.query("SELECT id FROM public.order_items WHERE order_id=$1", [order.id])).rows[0].id;
  assert.equal(reservations[0].order_item_id, orderItemId);
  const movements = await movementsFor(order.id);
  assert.equal(movements.length, 1);
  assert.equal(movements[0].movement_type, "reservation");
  assert.equal(Number(movements[0].on_hand_delta), 0);
  assert.equal(Number(movements[0].reserved_delta), 2);
  assert.equal(movements[0].reference_type, "stock_reservation");
  assert.equal(movements[0].reference_id, reservations[0].id);
});

test("checkout rejects zero stock", async () => {
  const category = await makeCategory("inventory-zero");
  const product = await makeProduct(category, "Inventory zero");
  await setStock(product, { onHand: 0 });
  const before = await counts();
  const cart = await cartWith([{ product, quantity: 1 }]);
  const response = await postOrder(cart, { key: fx.uid("inventory-zero"), totalMinor: product.priceMinor });
  assert.equal(response.status, 409, JSON.stringify(response.body));
  assert.equal(response.body.code, "INSUFFICIENT_STOCK");
  const item = response.body.unavailableItems[0];
  assert.equal(item.reason, "INSUFFICIENT_STOCK");
  assert.equal(Number(item.available), 0);
  assert.equal(Number(item.requested), 1);
  assert.deepEqual(await counts(), before);
  const inventory = await inventoryFor(product);
  assert.equal(Number(inventory.reserved), 0);
});

test("checkout rejects insufficient stock and reports available quantity", async () => {
  const category = await makeCategory("inventory-insufficient");
  const product = await makeProduct(category, "Inventory insufficient");
  await setStock(product, { onHand: 2 });
  const before = await counts();
  const cart = await cartWith([{ product, quantity: 3 }]);
  const response = await postOrder(cart, { key: fx.uid("inventory-insufficient"), totalMinor: product.priceMinor * 3 });
  assert.equal(response.status, 409, JSON.stringify(response.body));
  assert.equal(response.body.code, "INSUFFICIENT_STOCK");
  assert.equal(response.body.unavailableItems[0].reason, "INSUFFICIENT_STOCK");
  assert.equal(Number(response.body.unavailableItems[0].available), 2);
  assert.equal(Number(response.body.unavailableItems[0].requested), 3);
  assert.deepEqual(await counts(), before);
  assert.equal(Number((await inventoryFor(product)).reserved), 0);
});

test("missing store_inventory row is unavailable and is not auto-created", async () => {
  const category = await makeCategory("inventory-empty");
  const product = await makeProduct(category, "Inventory empty");
  const before = await counts();
  const cart = await cartWith([{ product, quantity: 1 }]);
  const response = await postOrder(cart, { key: fx.uid("inventory-empty"), totalMinor: product.priceMinor });
  assert.equal(response.status, 409, JSON.stringify(response.body));
  assert.equal(response.body.code, "INSUFFICIENT_STOCK");
  assert.equal(response.body.unavailableItems[0].reason, "INVENTORY_NOT_CONFIGURED");
  assert.equal(Number(response.body.unavailableItems[0].available), 0);
  assert.deepEqual(await counts(), before);
  assert.equal(await inventoryFor(product), null);
});

test("safety stock and existing reservations reduce available quantity", async () => {
  const category = await makeCategory("inventory-safety");
  const product = await makeProduct(category, "Inventory safety");
  await setStock(product, { onHand: 5, reserved: 1, safetyStock: 2 });
  const rejectedCart = await cartWith([{ product, quantity: 3 }]);
  const rejected = await postOrder(rejectedCart, { key: fx.uid("inventory-safety-reject"), totalMinor: product.priceMinor * 3 });
  assert.equal(rejected.status, 409, JSON.stringify(rejected.body));
  assert.equal(Number(rejected.body.unavailableItems[0].available), 2);
  assert.equal(Number(rejected.body.unavailableItems[0].requested), 3);
  const acceptedCart = await cartWith([{ product, quantity: 2 }]);
  const accepted = await postOrder(acceptedCart, { key: fx.uid("inventory-safety-accept"), totalMinor: product.priceMinor * 2 });
  assert.equal(accepted.status, 201, JSON.stringify(accepted.body));
  const inventory = await inventoryFor(product);
  assert.equal(Number(inventory.reserved), 3);
});

test("two concurrent checkouts cannot both buy the last unit", async () => {
  const category = await makeCategory("inventory-concurrent");
  const product = await makeProduct(category, "Inventory last unit");
  await setStock(product, { onHand: 1 });
  const cartA = await cartWith([{ product, quantity: 1 }]);
  const cartB = await cartWith([{ product, quantity: 1 }]);
  const before = await counts();
  const [first, second] = await Promise.all([
    postOrder(cartA, { key: fx.uid("inventory-concurrent-a"), totalMinor: product.priceMinor }),
    postOrder(cartB, { key: fx.uid("inventory-concurrent-b"), totalMinor: product.priceMinor })
  ]);
  assert.deepEqual([first.status, second.status].sort(), [201, 409], JSON.stringify([first.body, second.body]));
  const after = await counts();
  assert.equal(after.orders, before.orders + 1);
  assert.equal(after.payments, before.payments + 1);
  assert.equal(after.reservations, before.reservations + 1);
  const inventory = await inventoryFor(product);
  assert.equal(Number(inventory.on_hand), 1);
  assert.equal(Number(inventory.reserved), 1);
});

test("checkout reserves every product and movement in a multi-product cart", async () => {
  const category = await makeCategory("inventory-multi");
  const first = await makeProduct(category, "Inventory multi one");
  const second = await makeProduct(category, "Inventory multi two");
  await setStock(first, { onHand: 4 });
  await setStock(second, { onHand: 4 });
  const cart = await cartWith([{ product: first, quantity: 1 }, { product: second, quantity: 2 }]);
  const response = await postOrder(cart, {
    key: fx.uid("inventory-multi"),
    totalMinor: first.priceMinor + second.priceMinor * 2
  });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  const reservations = await reservationsFor(response.body.order.id);
  assert.equal(reservations.length, 2);
  assert.equal(Number((await inventoryFor(first)).reserved), 1);
  assert.equal(Number((await inventoryFor(second)).reserved), 2);
  assert.equal((await movementsFor(response.body.order.id)).filter((m) => m.movement_type === "reservation").length, 2);
});

test("mixed cart with one insufficient product leaves no partial reservations", async () => {
  const category = await makeCategory("inventory-partial");
  const available = await makeProduct(category, "Inventory partial available");
  const insufficient = await makeProduct(category, "Inventory partial insufficient");
  await setStock(available, { onHand: 5 });
  await setStock(insufficient, { onHand: 1 });
  const before = await counts();
  const cart = await cartWith([
    { product: available, quantity: 2 },
    { product: insufficient, quantity: 2 }
  ]);
  const response = await postOrder(cart, {
    key: fx.uid("inventory-partial"),
    totalMinor: available.priceMinor * 2 + insufficient.priceMinor * 2
  });
  assert.equal(response.status, 409, JSON.stringify(response.body));
  assert.equal(response.body.code, "INSUFFICIENT_STOCK");
  assert.deepEqual(await counts(), before);
  assert.equal(Number((await inventoryFor(available)).reserved), 0);
  assert.equal(Number((await inventoryFor(insufficient)).reserved), 0);
});

test("reusing an order idempotency key does not reserve stock twice", async () => {
  const category = await makeCategory("inventory-idempotent");
  const product = await makeProduct(category, "Inventory idempotent");
  await setStock(product, { onHand: 5 });
  const cart = await cartWith([{ product, quantity: 1 }]);
  const key = fx.uid("inventory-idempotent");
  const first = await postOrder(cart, { key, totalMinor: product.priceMinor });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  const afterFirst = await counts();
  const reservedAfterFirst = Number((await inventoryFor(product)).reserved);
  const second = await postOrder(cart, { key, totalMinor: product.priceMinor });
  assert.equal(second.status, 201, JSON.stringify(second.body));
  assert.equal(second.body.replayed, true);
  assert.equal(second.body.order.id, first.body.order.id);
  assert.deepEqual(await counts(), afterFirst);
  assert.equal(Number((await inventoryFor(product)).reserved), reservedAfterFirst);
});

test("cancellation releases reservations exactly once", async () => {
  const category = await makeCategory("inventory-cancel");
  const product = await makeProduct(category, "Inventory cancel");
  await setStock(product, { onHand: 5 });
  const { order } = await createOrder(product, 2);
  const beforeCancel = await inventoryFor(product);
  assert.equal(Number(beforeCancel.reserved), 2);
  const ownerClient = await loginAs(owner);
  const cancelBody = { status: "cancelled", reason: "customer cancellation" };
  const cancelled = await ownerClient.request(`/api/admin/orders/${order.id}/status`, {
    method: "PATCH",
    headers: adminMutation(ownerClient),
    body: cancelBody
  });
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
  const released = await reservationsFor(order.id);
  assert.equal(released[0].status, "released");
  assert.ok(released[0].released_at);
  const inventory = await inventoryFor(product);
  assert.equal(Number(inventory.on_hand), 5);
  assert.equal(Number(inventory.reserved), 0);
  const movements = await movementsFor(order.id);
  assert.equal(movements.filter((m) => m.movement_type === "reservation_release").length, 1);
  assert.equal(Number(movements.find((m) => m.movement_type === "reservation_release").reserved_delta), -2);

  const repeated = await ownerClient.request(`/api/admin/orders/${order.id}/status`, {
    method: "PATCH",
    headers: adminMutation(ownerClient),
    body: cancelBody
  });
  assert.equal(repeated.status, 200, JSON.stringify(repeated.body));
  assert.equal(Number((await inventoryFor(product)).reserved), 0);
  assert.equal((await movementsFor(order.id)).filter((m) => m.movement_type === "reservation_release").length, 1);
});

test("payment confirmation keeps the reservation until later order processing", async () => {
  const category = await makeCategory("inventory-payment");
  const product = await makeProduct(category, "Inventory payment");
  await setStock(product, { onHand: 5 });
  const { order } = await createOrder(product, 2);
  const ownerClient = await loginAs(owner);
  const confirmed = await ownerClient.request(`/api/admin/orders/${order.id}/payment/confirm`, {
    method: "POST",
    headers: adminMutation(ownerClient),
    body: { reason: "payment received" }
  });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  assert.equal(confirmed.body.payment.paymentStatus, "paid");
  const inventory = await inventoryFor(product);
  assert.equal(Number(inventory.on_hand), 5);
  assert.equal(Number(inventory.reserved), 2);
  assert.equal((await reservationsFor(order.id))[0].status, "active");
  assert.equal((await movementsFor(order.id)).filter((m) => m.movement_type === "reservation_release").length, 0);
});
