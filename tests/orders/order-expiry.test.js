"use strict";

const { before, after, test } = require("node:test");
const assert = require("node:assert/strict");
const { Client } = require("pg");

const { startApp } = require("../support/app-server");
const { openAdminClient } = require("../support/test-db");
const { TestHttpClient } = require("../support/http");
const fx = require("../support/fixtures");

const SYSTEM_ACTOR_ID = "0f4d0c4b-2a6e-4b1f-9d1f-6c2a7e5b8c01";
const ROLLOUT_CUTOFF = "2000-01-01T00:00:00.000Z";

let app;
let admin;
let owner;
let ownerClient;
let customer;
let category;

function delay(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

function adminMutation(client) {
  return { ...client.csrfHeaders(), "X-Requested-With": "nissomarket-admin" };
}

async function loginAs(user) {
  const client = new TestHttpClient(app.base);
  const result = await client.login(user.email, user.password);
  assert.equal(result.status, 200);
  return client;
}

async function makeProduct(label) {
  const product = await fx.createProduct(admin, {
    categoryId: category.id,
    name: label + " " + fx.uid("product"),
    priceMinor: 15000
  });
  await fx.ensureProductInventory(admin, product, { onHand: 100, reserved: 0, safetyStock: 0, overwrite: true });
  return product;
}

async function createOrder(product, { payment = "cash", method = "pickup", quantity = 1, appInstance = app } = {}) {
  const info = await fx.createOrderViaApi(new TestHttpClient(appInstance.base), admin, {
    product,
    customer,
    quantity,
    payment,
    method,
    seedInventory: false,
    comment: "order expiry policy test"
  });
  assert.equal(info.response.status, 201, JSON.stringify(info.response.body));
  return info.order;
}

async function dbNow() {
  return (await admin.query("SELECT now() AS now")).rows[0].now;
}

async function expireAt(now, client = admin, cutoff = ROLLOUT_CUTOFF) {
  const result = await client.query(
    "SELECT public.app_expire_stale_orders($1, $2, $3::timestamptz) AS result",
    [100, now, cutoff]
  );
  return result.rows[0].result;
}

async function expireFromOrder(orderId, minutes, client = admin, cutoff = ROLLOUT_CUTOFF) {
  const result = await client.query(
    "SELECT public.app_expire_stale_orders($1, o.placed_at + ($2::int * interval '1 minute'), $3::timestamptz) AS result FROM public.orders o WHERE o.id=$4",
    [100, minutes, cutoff, orderId]
  );
  return result.rows[0].result;
}

async function expireFromOrderAtOrderCutoff(orderId, minutes, cutoffOrderId, client = admin) {
  const result = await client.query(
    `SELECT public.app_expire_stale_orders(
       $1, target.placed_at + ($2::int * interval '1 minute'), cutoff_order.placed_at
     ) AS result
     FROM public.orders target
     JOIN public.orders cutoff_order ON cutoff_order.id=$3
     WHERE target.id=$4`,
    [100, minutes, cutoffOrderId, orderId]
  );
  return result.rows[0].result;
}

async function orderStatus(orderId) {
  return (await admin.query("SELECT status FROM public.orders WHERE id=$1", [orderId])).rows[0].status;
}

async function inventoryFor(product) {
  return (await admin.query(
    `SELECT i.on_hand, i.reserved, i.version
       FROM public.store_inventory i
       JOIN public.product_variants v ON v.id=i.variant_id AND v.store_id=i.store_id
      WHERE v.product_id=$1 AND v.is_default`,
    [product.id]
  )).rows[0];
}

async function reservationsFor(orderId) {
  return (await admin.query(
    `SELECT id, quantity, status, consumed_at, released_at
       FROM public.stock_reservations
      WHERE order_id=$1
      ORDER BY id`,
    [orderId]
  )).rows;
}

async function movementsFor(orderId) {
  return (await admin.query(
    `SELECT movement_type, on_hand_delta, reserved_delta, actor_user_id, reason
       FROM public.inventory_movements
      WHERE order_id=$1
      ORDER BY created_at, id`,
    [orderId]
  )).rows;
}


async function setStatus(orderId, status, reason = "expiry policy test") {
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

async function confirmPayment(orderId) {
  const response = await ownerClient.request(`/api/admin/orders/${orderId}/payment/confirm`, {
    method: "POST",
    headers: adminMutation(ownerClient),
    body: { reason: "expiry policy test payment" }
  });
  assert.equal(response.status, 200, JSON.stringify(response.body));
}

async function updatePaymentForTest(orderId, paymentStatus) {
  await admin.query("BEGIN");
  try {
    await admin.query("SELECT set_config('nissomarket.actor_user_id',$1,true)", [owner.id]);
    await admin.query("SELECT set_config('nissomarket.reason',$1,true)", ["expiry policy test payment state"]);
    await admin.query("SELECT set_config('nissomarket.request_id',$1,true)", ["expiry-payment-test"]);
    await admin.query(
      "UPDATE public.payments SET status=$1, paid_at=CASE WHEN $1='paid' THEN now() ELSE paid_at END WHERE order_id=$2",
      [paymentStatus, orderId]
    );
    await admin.query("COMMIT");
  } catch (error) {
    await admin.query("ROLLBACK");
    throw error;
  }
}

before(async () => {
  admin = await openAdminClient();
  await fx.resetTestFixtures(admin);
  app = await startApp();
  owner = await fx.createUser(admin, { superAdmin: true, label: "expiry-owner" });
  customer = await fx.createCustomer(admin, { label: "expiry customer" });
  category = await fx.createCategory(admin, "expiry-category");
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

test("the expiry service principal is active, non-superadmin and has only the transition/release permissions", async () => {
  const actor = (await admin.query(
    `SELECT u.id, u.status, u.is_super_admin, r.code AS role_code,
            array_agg(p.code ORDER BY p.code) AS permissions
       FROM public.users u
       JOIN public.user_store_roles usr ON usr.user_id=u.id
       JOIN public.roles r ON r.id=usr.role_id
       LEFT JOIN public.role_permissions rp ON rp.role_id=r.id
       LEFT JOIN public.permissions p ON p.id=rp.permission_id
      WHERE u.id=$1
      GROUP BY u.id, u.status, u.is_super_admin, r.code`,
    [SYSTEM_ACTOR_ID]
  )).rows[0];
  assert.ok(actor, "the service actor must exist");
  assert.equal(actor.status, "active");
  assert.equal(actor.is_super_admin, false);
  assert.equal(actor.role_code, "order_expiry_worker");
  assert.deepEqual(actor.permissions, ["inventory.adjust", "orders.update"]);
});

test("missing rollout cutoff makes the expiration function a no-op", async () => {
  const product = await makeProduct("Missing cutoff product");
  const order = await createOrder(product, { payment: "cash" });
  const base = await dbNow();
  const future = new Date(base.getTime() + 2 * 60 * 60 * 1000);

  const result = await expireAt(future, admin, null);
  assert.equal(result.skipped, true);
  assert.equal(result.expired, 0);
  assert.equal(await orderStatus(order.id), "pending");
  await setStatus(order.id, "cancelled");
});

test("rollout cutoff protects older pending orders while allowing newer eligible orders", async () => {
  const product = await makeProduct("Cutoff boundary product");
  const oldOrder = await createOrder(product, { payment: "cash" });
  await delay(20);
  const newOrder = await createOrder(product, { payment: "cash" });

  const result = await expireFromOrderAtOrderCutoff(newOrder.id, 60, oldOrder.id);
  assert.equal(result.expired, 1, JSON.stringify(result));
  assert.deepEqual(result.orderIds, [newOrder.id]);
  assert.equal(await orderStatus(newOrder.id), "expired");
  assert.equal(await orderStatus(oldOrder.id), "pending");
  await setStatus(oldOrder.id, "cancelled");
});

test("cash expires exactly at 60 minutes and remote/qr exactly at 30 minutes", async () => {
  const product = await makeProduct("Boundary product");

  const cashAt60 = await createOrder(product, { payment: "cash" });
  await delay(20);
  const cashBefore60 = await createOrder(product, { payment: "cash" });
  const cashResult = await expireFromOrder(cashAt60.id, 60);
  assert.equal(cashResult.expired, 1, JSON.stringify(cashResult));
  assert.deepEqual(cashResult.orderIds, [cashAt60.id]);
  assert.equal(await orderStatus(cashAt60.id), "expired");
  assert.equal(await orderStatus(cashBefore60.id), "pending");
  await setStatus(cashBefore60.id, "cancelled");

  const remoteAt30 = await createOrder(product, { payment: "remote" });
  await delay(20);
  const remoteBefore30 = await createOrder(product, { payment: "remote" });
  const remoteResult = await expireFromOrder(remoteAt30.id, 30);
  assert.equal(remoteResult.expired, 1, JSON.stringify(remoteResult));
  assert.deepEqual(remoteResult.orderIds, [remoteAt30.id]);
  assert.equal(await orderStatus(remoteAt30.id), "expired");
  assert.equal(await orderStatus(remoteBefore30.id), "pending");
  await setStatus(remoteBefore30.id, "cancelled");

  const qrAt30 = await createOrder(product, { payment: "QR" });
  await delay(20);
  const qrBefore30 = await createOrder(product, { payment: "QR" });
  const qrResult = await expireFromOrder(qrAt30.id, 30);
  assert.equal(qrResult.expired, 1, JSON.stringify(qrResult));
  assert.deepEqual(qrResult.orderIds, [qrAt30.id]);
  assert.equal(await orderStatus(qrAt30.id), "expired");
  assert.equal(await orderStatus(qrBefore30.id), "pending");
  await setStatus(qrBefore30.id, "cancelled");
});


test("authorized, paid and partially paid orders are never automatically expired", async () => {
  const product = await makeProduct("Payment state product");
  const base = await dbNow();
  const future = new Date(base.getTime() + 2 * 60 * 60 * 1000);
  const authorized = await createOrder(product, { payment: "cash" });
  const paid = await createOrder(product, { payment: "cash" });
  const partiallyPaid = await createOrder(product, { payment: "cash" });
  await updatePaymentForTest(authorized.id, "authorized");
  await confirmPayment(paid.id);
  await admin.query("UPDATE public.orders SET payment_status='partially_paid' WHERE id=$1", [partiallyPaid.id]);

  const result = await expireAt(future);
  assert.equal(result.expired, 0, JSON.stringify(result));
  assert.equal(await orderStatus(authorized.id), "pending");
  assert.equal(await orderStatus(paid.id), "pending");
  assert.equal(await orderStatus(partiallyPaid.id), "pending");
});

test("confirmed, preparing, ready, out_for_delivery, completed, cancelled and expired are excluded", async () => {
  const product = await makeProduct("Excluded status product");
  const base = await dbNow();
  const future = new Date(base.getTime() + 2 * 60 * 60 * 1000);
  const scenarios = [
    { status: "confirmed", steps: ["confirmed"], method: "pickup" },
    { status: "preparing", steps: ["confirmed", "preparing"], method: "pickup" },
    { status: "ready", steps: ["confirmed", "preparing", "ready"], method: "pickup" },
    { status: "out_for_delivery", steps: ["confirmed", "preparing", "ready", "out_for_delivery"], method: "delivery" },
    { status: "completed", steps: ["confirmed", "preparing", "ready", "completed"], method: "pickup" },
    { status: "cancelled", steps: ["cancelled"], method: "pickup" },
    { status: "expired", steps: ["expired"], method: "pickup" }
  ];
  const orders = [];
  for (const scenario of scenarios) {
    const order = await createOrder(product, { payment: "cash", method: scenario.method });
    await advance(order.id, scenario.steps);
    orders.push({ order, status: scenario.status });
  }

  const result = await expireAt(future);
  assert.equal(result.expired, 0, JSON.stringify(result));
  for (const { order, status } of orders) {
    assert.equal(await orderStatus(order.id), status);
  }
});

test("expiration releases the reservation exactly once and is idempotent on repeated runs", async () => {
  const product = await makeProduct("Release once product");
  const order = await createOrder(product, { payment: "cash" });
  const base = await dbNow();
  const future = new Date(base.getTime() + 2 * 60 * 60 * 1000);

  const beforeInventory = await inventoryFor(product);
  const beforeReservation = (await reservationsFor(order.id))[0];
  assert.equal(beforeReservation.status, "active");
  assert.equal(Number(beforeInventory.reserved), 1);

  const first = await expireAt(future);
  assert.equal(first.expired, 1);
  assert.deepEqual(first.orderIds, [order.id]);
  assert.equal(await orderStatus(order.id), "expired");
  const reservation = (await reservationsFor(order.id))[0];
  assert.equal(reservation.status, "released");
  assert.ok(reservation.released_at);
  const afterInventory = await inventoryFor(product);
  assert.equal(Number(afterInventory.on_hand), Number(beforeInventory.on_hand));
  assert.equal(Number(afterInventory.reserved), 0);
  const releases = (await movementsFor(order.id)).filter((movement) => movement.movement_type === "reservation_release");
  assert.equal(releases.length, 1);
  assert.equal(Number(releases[0].on_hand_delta), 0);
  assert.equal(Number(releases[0].reserved_delta), -1);
  assert.equal(releases[0].actor_user_id, SYSTEM_ACTOR_ID);
  const history = await admin.query(
    "SELECT actor_user_id FROM public.order_status_history WHERE order_id=$1 AND to_status='expired'",
    [order.id]
  );
  assert.equal(history.rowCount, 1);
  assert.equal(history.rows[0].actor_user_id, SYSTEM_ACTOR_ID);

  const second = await expireAt(future);
  assert.equal(second.expired, 0);
  assert.equal((await movementsFor(order.id)).filter((m) => m.movement_type === "reservation_release").length, 1);
  assert.equal(Number((await inventoryFor(product)).reserved), 0);
});

test("a concurrent admin transition serializes with expiration and is respected", async () => {
  const product = await makeProduct("Concurrent admin product");
  const order = await createOrder(product, { payment: "cash" });
  const base = await dbNow();
  const future = new Date(base.getTime() + 2 * 60 * 60 * 1000);

  const expiryClient = await openAdminClient();
  try {
    await admin.query("BEGIN");
    await admin.query(
      "SELECT public.app_transition_order($1,'confirmed',$2,'admin race','admin-race')",
      [order.id, owner.id]
    );
    const expiryPromise = expireAt(future, expiryClient);
    await delay(100);
    await admin.query("COMMIT");
    const result = await expiryPromise;
    assert.equal(result.expired, 0, JSON.stringify(result));
    assert.equal(await orderStatus(order.id), "confirmed");
    assert.equal((await reservationsFor(order.id))[0].status, "active");
  } catch (error) {
    await admin.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await expiryClient.end().catch(() => {});
  }
});

test("the expiration function is executable through the auth DB role used by the scheduler", async () => {
  const product = await makeProduct("Auth role product");
  const order = await createOrder(product, { payment: "cash" });
  const base = await dbNow();
  const future = new Date(base.getTime() + 2 * 60 * 60 * 1000);

  const authClient = new Client({
    connectionString: process.env.TEST_AUTH_DATABASE_URL,
    ssl: false,
    options: "-c role=nissomarket_auth"
  });
  try {
    await authClient.connect();
    const who = (await authClient.query("SELECT current_user AS role, session_user AS login")).rows[0];
    assert.equal(who.role, "nissomarket_auth");
    assert.equal(who.login, "nissomarket_auth_login");
    const result = await authClient.query(
      "SELECT public.app_expire_stale_orders($1,$2,$3::timestamptz) AS result",
      [100, future, ROLLOUT_CUTOFF]
    );
    const state = result.rows[0].result;
    assert.equal(state.expired, 1, JSON.stringify(state));
    assert.equal(await orderStatus(order.id), "expired");
  } finally {
    await authClient.end().catch(() => {});
  }
});

test("a second scheduler instance is skipped by the DB advisory lock", async () => {
  const product = await makeProduct("Advisory lock product");
  const order = await createOrder(product, { payment: "cash" });
  const base = await dbNow();
  const future = new Date(base.getTime() + 2 * 60 * 60 * 1000);

  const blocker = await openAdminClient();
  try {
    await blocker.query("BEGIN");
    await blocker.query("SELECT pg_advisory_xact_lock(hashtext('nissomarket:pending-order-expiry'),1)");
    const skipped = await expireAt(future);
    assert.equal(skipped.skipped, true);
    assert.equal(skipped.expired, 0);
    assert.equal(await orderStatus(order.id), "pending");
    await blocker.query("COMMIT");

    const processed = await expireAt(future);
    assert.equal(processed.expired, 1);
    assert.equal(await orderStatus(order.id), "expired");
  } catch (error) {
    await blocker.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await blocker.end().catch(() => {});
  }
});
