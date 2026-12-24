"use strict";

const { before, after, test } = require("node:test");
const assert = require("node:assert/strict");

const { startApp } = require("../support/app-server");
const { openAdminClient } = require("../support/test-db");
const { TestHttpClient } = require("../support/http");
const fx = require("../support/fixtures");

const STORE_ID = fx.STORE_ID;
let app;
let admin;
let owner;
let ownerClient;
let category;
let product;
let customer;
let originalSettings;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, label, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(50);
  }
  throw new Error("Timed out waiting for " + label);
}

async function loginAdmin(user) {
  const client = new TestHttpClient(app.base);
  const result = await client.login(user.email, user.password);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  return client;
}

async function makeCart(product, quantity = 1) {
  const client = new TestHttpClient(app.base);
  const cart = await client.request("/api/cart", { method: "POST", body: {} });
  assert.equal(cart.status, 201, JSON.stringify(cart.body));
  const added = await client.request("/api/cart/items", {
    method: "POST",
    headers: { "X-Cart-Token": cart.body.cartToken },
    body: { productId: product.legacyId, variantId: product.defaultVariantId, quantity }
  });
  assert.equal(added.status, 200, JSON.stringify(added.body));
  return { client, cartToken: cart.body.cartToken, quantity };
}

function orderBody(quantity) {
  return {
    customer: {
      name: customer.name,
      phone: customer.phone,
      method: "pickup",
      payment: "QR",
      comment: "checkout maintenance concurrency test"
    },
    expectedTotalMinor: product.priceMinor * quantity
  };
}

function postOrder(cart, key) {
  return cart.client.request("/api/orders", {
    method: "POST",
    headers: { "X-Cart-Token": cart.cartToken, "Idempotency-Key": key },
    body: orderBody(cart.quantity)
  });
}

async function lockState() {
  const result = await admin.query(
    `SELECT
       count(*) FILTER (WHERE locktype='advisory' AND objsubid=2 AND mode='ShareLock' AND granted)::int AS shared_granted,
       count(*) FILTER (WHERE locktype='advisory' AND objsubid=2 AND mode='ShareLock' AND NOT granted)::int AS shared_waiting,
       count(*) FILTER (WHERE locktype='advisory' AND objsubid=2 AND mode='ExclusiveLock' AND NOT granted)::int AS exclusive_waiting,
       count(*) FILTER (WHERE locktype='advisory' AND objsubid=2 AND mode='ExclusiveLock' AND granted)::int AS exclusive_granted
     FROM pg_locks
     WHERE database=(SELECT oid FROM pg_database WHERE datname=current_database())`
  );
  return result.rows[0];
}

async function counts() {
  const result = await admin.query(
    `SELECT (SELECT count(*)::int FROM public.orders) AS orders,
            (SELECT count(*)::int FROM public.payments) AS payments,
            (SELECT count(*)::int FROM public.stock_reservations) AS reservations`
  );
  return result.rows[0];
}

async function pause(ownerClient) {
  return ownerClient.request("/api/admin/settings/checkout", {
    method: "PUT",
    headers: ownerClient.csrfHeaders(),
    body: { enabled: false }
  });
}

async function resume(ownerClient) {
  return ownerClient.request("/api/admin/settings/checkout", {
    method: "PUT",
    headers: ownerClient.csrfHeaders(),
    body: { enabled: true }
  });
}

before(async () => {
  admin = await openAdminClient();
  await fx.resetTestFixtures(admin);
  const stored = await admin.query("SELECT settings FROM public.stores WHERE id=$1", [STORE_ID]);
  originalSettings = stored.rows[0].settings;
  await admin.query(
    `UPDATE public.stores
        SET settings = jsonb_set(COALESCE(settings, '{}'::jsonb), '{checkout_enabled}', 'true'::jsonb, true)
      WHERE id=$1`,
    [STORE_ID]
  );
  app = await startApp({ buyerAccessMode: "guest" });
  owner = await fx.createUser(admin, { role: "owner", label: "checkout-concurrency-owner" });
  category = await fx.createCategory(admin, "checkout-concurrency");
  product = await fx.createProduct(admin, {
    categoryId: category.id,
    name: "Synthetic checkout concurrency product",
    priceMinor: 9900
  });
  await fx.ensureProductInventory(admin, product, { onHand: 1000 });
  customer = await fx.createCustomer(admin, { label: "checkout concurrency customer" });
  ownerClient = await loginAdmin(owner);
});

after(async () => {
  try {
    if (app) await app.stop();
    if (admin) {
      await admin.query("UPDATE public.stores SET settings=$2 WHERE id=$1", [STORE_ID, originalSettings]);
      await fx.resetTestFixtures(admin);
    }
  } finally {
    if (admin) await admin.end().catch(() => {});
  }
});

test("pause waits for an already-started checkout and new checkouts get 503", async () => {
  const blocker = await openAdminClient();
  let blockedTransactionOpen = false;
  try {
    const cartA = await makeCart(product);
    const cartB = await makeCart(product);
    const beforeCounts = await counts();

    await blocker.query("BEGIN");
    blockedTransactionOpen = true;
    await blocker.query("SELECT pg_advisory_xact_lock(hashtext($1))", [cartA.cartToken]);

    const checkoutAPromise = postOrder(cartA, fx.uid("pause-checkout-a"));
    await waitFor(async () => (await lockState()).shared_granted >= 1, "in-flight checkout shared lock");

    const pausePromise = pause(ownerClient);
    await waitFor(async () => (await lockState()).exclusive_waiting >= 1, "pause waiting for the checkout");
    assert.equal((await admin.query("SELECT settings->>'checkout_enabled' AS enabled FROM public.stores WHERE id=$1", [STORE_ID])).rows[0].enabled, "true");

    const checkoutBPromise = postOrder(cartB, fx.uid("pause-checkout-b"));
    await waitFor(async () => (await lockState()).shared_waiting >= 1, "second checkout waiting behind the pause");

    const pauseStillPending = await Promise.race([
      pausePromise.then(() => false),
      sleep(250).then(() => true)
    ]);
    assert.equal(pauseStillPending, true, "pause must not be confirmed before the in-flight checkout finishes");

    await blocker.query("COMMIT");
    blockedTransactionOpen = false;

    const [checkoutA, pauseResponse] = await Promise.all([checkoutAPromise, pausePromise]);
    const checkoutB = await checkoutBPromise;
    assert.equal(checkoutA.status, 201, JSON.stringify(checkoutA.body));
    assert.equal(pauseResponse.status, 200, JSON.stringify(pauseResponse.body));
    assert.equal(pauseResponse.body.changed, true);
    assert.equal(checkoutB.status, 503, JSON.stringify(checkoutB.body));
    assert.equal(checkoutB.body.code, "CHECKOUT_PAUSED");
    assert.equal((await admin.query("SELECT settings->>'checkout_enabled' AS enabled FROM public.stores WHERE id=$1", [STORE_ID])).rows[0].enabled, "false");

    const orderA = await admin.query("SELECT placed_at FROM public.orders WHERE id=$1", [checkoutA.body.order.id]);
    const audit = await admin.query(
      `SELECT created_at FROM public.audit_logs
        WHERE action='checkout_mode.updated' ORDER BY id DESC LIMIT 1`
    );
    assert.ok(new Date(audit.rows[0].created_at) >= new Date(orderA.rows[0].placed_at));

    const cartC = await makeCart(product);
    const checkoutC = await postOrder(cartC, fx.uid("pause-checkout-c"));
    assert.equal(checkoutC.status, 503, JSON.stringify(checkoutC.body));
    assert.equal(checkoutC.body.code, "CHECKOUT_PAUSED");

    const afterPauseCounts = await counts();
    assert.equal(afterPauseCounts.orders, beforeCounts.orders + 1);
    assert.equal(afterPauseCounts.payments, beforeCounts.payments + 1);
    assert.equal(afterPauseCounts.reservations, beforeCounts.reservations + 1);

    const resumed = await resume(ownerClient);
    assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
    const cartD = await makeCart(product);
    const checkoutD = await postOrder(cartD, fx.uid("pause-checkout-d"));
    assert.equal(checkoutD.status, 201, JSON.stringify(checkoutD.body));
  } finally {
    if (blockedTransactionOpen) await blocker.query("ROLLBACK").catch(() => {});
    await blocker.end().catch(() => {});
  }
});
