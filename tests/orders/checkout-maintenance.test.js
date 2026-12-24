"use strict";

const { before, after, test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

const { startApp } = require("../support/app-server");
const { openAdminClient } = require("../support/test-db");
const { TestHttpClient } = require("../support/http");
const fx = require("../support/fixtures");
const { hashPassword } = require("../../customer-auth");

const STORE_ID = fx.STORE_ID;
const PASSWORD = "Synthetic checkout maintenance buyer password 123";

let app;
let admin;
let owner;
let manager;
let category;
let product;
let guestCustomer;
let buyerAccount;
let originalSettings;
let originalBuyerMode;

function sha256(value) {
  return crypto.createHash("sha256").update(String(value)).digest("hex");
}

async function loginAdmin(user) {
  const client = new TestHttpClient(app.base);
  const result = await client.login(user.email, user.password);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  return client;
}

async function setCheckoutRaw(value) {
  if (value === null) {
    await admin.query(
      "UPDATE public.stores SET settings = settings - 'checkout_enabled' WHERE id=$1",
      [STORE_ID]
    );
    return;
  }
  await admin.query(
    `UPDATE public.stores
        SET settings = jsonb_set(COALESCE(settings, '{}'::jsonb), '{checkout_enabled}', to_jsonb($2::boolean), true)
      WHERE id=$1`,
    [STORE_ID, value]
  );
}

async function setModeRaw(mode) {
  await admin.query("UPDATE public.stores SET buyer_access_mode=$1 WHERE id=$2", [mode, STORE_ID]);
}

async function checkoutCounts() {
  const result = await admin.query(
    `SELECT (SELECT count(*)::int FROM public.orders) AS orders,
            (SELECT count(*)::int FROM public.payments) AS payments,
            (SELECT count(*)::int FROM public.stock_reservations) AS reservations`
  );
  return result.rows[0];
}

async function reservedFor(productId) {
  const result = await admin.query(
    `SELECT i.reserved, i.on_hand
       FROM public.store_inventory i
       JOIN public.product_variants v ON v.id=i.variant_id AND v.store_id=i.store_id
      WHERE v.product_id=$1 AND v.is_default`,
    [productId]
  );
  return result.rows[0] || null;
}

async function auditCount() {
  const result = await admin.query(
    "SELECT count(*)::int AS n FROM public.audit_logs WHERE action='checkout_mode.updated' AND store_id=$1",
    [STORE_ID]
  );
  return result.rows[0].n;
}

function setBuyerCookie(client, token) {
  client.jar.cookies.set("nissomarket_customer_session", token);
}

async function createBuyerSession(customerId) {
  const token = crypto.randomBytes(32).toString("base64url");
  const csrf = crypto.randomBytes(32).toString("base64url");
  await admin.query(
    `INSERT INTO public.customer_sessions(customer_id, token_hash, csrf_hash, expires_at)
     VALUES ($1,$2,$3,now()+interval '1 day')`,
    [customerId, sha256(token), sha256(csrf)]
  );
  return { token, csrf };
}

async function guestOrder() {
  return fx.createOrderViaApi(new TestHttpClient(app.base), admin, {
    product,
    customer: guestCustomer,
    method: "pickup",
    payment: "QR"
  });
}

async function ownerSetCheckout(client, enabled) {
  return client.request("/api/admin/settings/checkout", {
    method: "PUT",
    headers: client.csrfHeaders(),
    body: { enabled }
  });
}

before(async () => {
  admin = await openAdminClient();
  await fx.resetTestFixtures(admin);
  const stored = await admin.query(
    "SELECT settings, buyer_access_mode FROM public.stores WHERE id=$1",
    [STORE_ID]
  );
  originalSettings = stored.rows[0].settings;
  originalBuyerMode = stored.rows[0].buyer_access_mode;
  await admin.query(
    `UPDATE public.stores
        SET settings = (COALESCE(settings, '{}'::jsonb) - 'checkout_enabled')
                       || '{"phase4120_preserve":"keep"}'::jsonb,
            buyer_access_mode='guest'
      WHERE id=$1`,
    [STORE_ID]
  );

  app = await startApp({ buyerAccessMode: "guest" });
  owner = await fx.createUser(admin, { role: "owner", label: "checkout-maintenance-owner" });
  manager = await fx.createUser(admin, { role: "manager", label: "checkout-maintenance-manager" });
  category = await fx.createCategory(admin, "checkout-maintenance");
  product = await fx.createProduct(admin, {
    categoryId: category.id,
    name: "Synthetic checkout maintenance product",
    priceMinor: 125000
  });
  await fx.ensureProductInventory(admin, product, { onHand: 1000 });
  guestCustomer = await fx.createCustomer(admin, { label: "checkout maintenance guest" });

  buyerAccount = await fx.createCustomer(admin, { label: "checkout maintenance buyer" });
  await admin.query(
    `INSERT INTO public.customer_accounts(customer_id, password_hash, phone_verified_at, display_name)
     VALUES ($1,$2,now(),'Checkout Maintenance Buyer')`,
    [buyerAccount.id, await hashPassword(PASSWORD)]
  );
});

after(async () => {
  try {
    if (app) await app.stop();
    if (admin) {
      await admin.query("UPDATE public.stores SET settings=$2, buyer_access_mode=$3 WHERE id=$1", [
        STORE_ID, originalSettings, originalBuyerMode
      ]);
      await fx.resetTestFixtures(admin);
    }
  } finally {
    if (admin) await admin.end().catch(() => {});
  }
});

test("admin API reports a missing key as paused; missing key is fail-closed by the DB guard and RBAC/CSRF/body validation", async () => {
  await setModeRaw("guest");
  await setCheckoutRaw(null);
  const publicClient = new TestHttpClient(app.base);
  assert.equal((await publicClient.request("/api/admin/settings/checkout")).status, 401);

  const ownerClient = await loginAdmin(owner);
  const managerClient = await loginAdmin(manager);
  const ownerRead = await ownerClient.request("/api/admin/settings/checkout");
  assert.equal(ownerRead.status, 200);
  assert.equal(ownerRead.body.checkoutEnabled, false);
  assert.equal(ownerRead.body.canWrite, true);

  const managerRead = await managerClient.request("/api/admin/settings/checkout");
  assert.equal(managerRead.status, 200);
  assert.equal(managerRead.body.checkoutEnabled, false);
  assert.equal(managerRead.body.canWrite, false);
  const managerWrite = await ownerSetCheckout(managerClient, false);
  assert.equal(managerWrite.status, 403);
  await assert.rejects(
    admin.query(
      "SELECT public.app_set_store_checkout_enabled($1,$2,$3::boolean,$4)",
      [STORE_ID, manager.id, false, "checkout-rbac-test"]
    ),
    /FORBIDDEN/
  );
  await assert.rejects(
    admin.query(
      "SELECT public.app_set_store_checkout_enabled($1,$2,$3::boolean,$4)",
      [STORE_ID, owner.id, null, "checkout-null-test"]
    ),
    /INVALID_REQUEST/
  );

  assert.equal((await ownerClient.request("/api/admin/settings/checkout", {
    method: "PUT",
    body: { enabled: false }
  })).status, 403);
  for (const invalid of ["false", 0, 1, null, {}, []]) {
    const response = await ownerSetCheckout(ownerClient, invalid);
    assert.equal(response.status, 400, JSON.stringify({ invalid, body: response.body }));
  }

  const blocked = await guestOrder();
  assert.equal(blocked.response.status, 503, JSON.stringify(blocked.response.body));
  assert.equal(blocked.response.body.code, "CHECKOUT_PAUSED");
  assert.equal((await admin.query("SELECT settings FROM public.stores WHERE id=$1", [STORE_ID])).rows[0].settings.checkout_enabled, undefined);
  const repaired = await ownerSetCheckout(ownerClient, true);
  assert.equal(repaired.status, 200, JSON.stringify(repaired.body));
  assert.equal(repaired.body.changed, true);
  const allowed = await guestOrder();
  assert.equal(allowed.response.status, 201, JSON.stringify(allowed.response.body));
  assert.equal((await admin.query("SELECT settings FROM public.stores WHERE id=$1", [STORE_ID])).rows[0].settings.checkout_enabled, true);
});

test("owner pause is idempotent, audited and preserves every other store setting", async () => {
  await setCheckoutRaw(true);
  const ownerClient = await loginAdmin(owner);
  const beforeRead = await ownerClient.request("/api/admin/settings/checkout");
  assert.equal(beforeRead.status, 200);
  assert.equal(beforeRead.body.checkoutEnabled, true);

  const settingsBefore = (await admin.query("SELECT settings FROM public.stores WHERE id=$1", [STORE_ID])).rows[0].settings;
  const auditsBefore = await auditCount();
  const paused = await ownerSetCheckout(ownerClient, false);
  assert.equal(paused.status, 200, JSON.stringify(paused.body));
  assert.equal(paused.body.checkoutEnabled, false);
  assert.equal(paused.body.changed, true);
  assert.equal(await auditCount(), auditsBefore + 1);

  const settingsAfter = (await admin.query("SELECT settings FROM public.stores WHERE id=$1", [STORE_ID])).rows[0].settings;
  assert.deepEqual(settingsAfter.checkout_enabled, false);
  assert.deepEqual({ ...settingsAfter, checkout_enabled: undefined }, { ...settingsBefore, checkout_enabled: undefined });

  const audit = await admin.query(
    `SELECT actor_user_id, entity_type, entity_id, "before", "after", request_id
       FROM public.audit_logs
      WHERE action='checkout_mode.updated'
      ORDER BY id DESC LIMIT 1`
  );
  assert.equal(audit.rows[0].actor_user_id, owner.id);
  assert.equal(audit.rows[0].entity_type, "store");
  assert.equal(audit.rows[0].entity_id, STORE_ID);
  assert.deepEqual(audit.rows[0].before, { checkout_enabled: true });
  assert.deepEqual(audit.rows[0].after, { checkout_enabled: false });
  assert.ok(audit.rows[0].request_id);

  const noop = await ownerSetCheckout(ownerClient, false);
  assert.equal(noop.status, 200);
  assert.equal(noop.body.changed, false);
  assert.equal(await auditCount(), auditsBefore + 1);

  const resumed = await ownerSetCheckout(ownerClient, true);
  assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
  assert.equal(resumed.body.checkoutEnabled, true);
  assert.equal(resumed.body.changed, true);
  assert.equal(await auditCount(), auditsBefore + 2);
});

test("paused guest checkout returns 503 CHECKOUT_PAUSED and creates no order, payment or reservation", async () => {
  await setModeRaw("guest");
  await setCheckoutRaw(true);
  const ownerClient = await loginAdmin(owner);
  assert.equal((await ownerSetCheckout(ownerClient, false)).status, 200);

  const before = await checkoutCounts();
  const inventoryBefore = await reservedFor(product.id);
  const attempt = await guestOrder();
  assert.equal(attempt.response.status, 503, JSON.stringify(attempt.response.body));
  assert.equal(attempt.response.body.code, "CHECKOUT_PAUSED");
  assert.equal(attempt.order, null);
  assert.deepEqual(await checkoutCounts(), before);
  assert.deepEqual(await reservedFor(product.id), inventoryBefore);

  assert.equal((await ownerSetCheckout(ownerClient, true)).status, 200);
  const allowed = await guestOrder();
  assert.equal(allowed.response.status, 201, JSON.stringify(allowed.response.body));
});

test("paused authenticated buyer checkout returns 503 CHECKOUT_PAUSED and creates no lifecycle rows", async () => {
  await setModeRaw("authenticated");
  await setCheckoutRaw(true);
  const ownerClient = await loginAdmin(owner);
  assert.equal((await ownerSetCheckout(ownerClient, false)).status, 200);

  const session = await createBuyerSession(buyerAccount.id);
  const buyerClient = new TestHttpClient(app.base);
  setBuyerCookie(buyerClient, session.token);
  const before = await checkoutCounts();
  const inventoryBefore = await reservedFor(product.id);
  const attempt = await fx.createOrderViaApi(buyerClient, admin, {
    product,
    customer: { name: buyerAccount.name, phone: buyerAccount.phone },
    method: "pickup",
    payment: "QR"
  });
  assert.equal(attempt.response.status, 503, JSON.stringify(attempt.response.body));
  assert.equal(attempt.response.body.code, "CHECKOUT_PAUSED");
  assert.equal(attempt.order, null);
  assert.deepEqual(await checkoutCounts(), before);
  assert.deepEqual(await reservedFor(product.id), inventoryBefore);

  assert.equal((await ownerSetCheckout(ownerClient, true)).status, 200);
  const allowed = await fx.createOrderViaApi(buyerClient, admin, {
    product,
    customer: { name: buyerAccount.name, phone: buyerAccount.phone },
    method: "pickup",
    payment: "QR"
  });
  assert.equal(allowed.response.status, 201, JSON.stringify(allowed.response.body));
  await setModeRaw("guest");
});

test("guest order fails closed for non-boolean checkout_enabled values", async () => {
  await setModeRaw("guest");
  const invalidValues = [
    ["string-true", "true"],
    ["number-one", 1],
    ["null", null]
  ];
  try {
    for (const [label, value] of invalidValues) {
      await admin.query(
        `UPDATE public.stores
            SET settings = jsonb_set(COALESCE(settings, '{}'::jsonb), '{checkout_enabled}', $2::jsonb, true)
          WHERE id=$1`,
        [STORE_ID, JSON.stringify(value)]
      );
      const before = await checkoutCounts();
      const inventoryBefore = await reservedFor(product.id);
      const attempt = await guestOrder();
      assert.equal(attempt.response.status, 503, `${label}: ${JSON.stringify(attempt.response.body)}`);
      assert.equal(attempt.response.body.code, "CHECKOUT_PAUSED", label);
      assert.equal(attempt.order, null, label);
      assert.deepEqual(await checkoutCounts(), before, label);
      assert.deepEqual(await reservedFor(product.id), inventoryBefore, label);
    }
  } finally {
    await setCheckoutRaw(true);
  }
});
