"use strict";

const { before, after, test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

const { startApp } = require("../support/app-server");
const { openAdminClient } = require("../support/test-db");
const { TestHttpClient } = require("../support/http");
const fx = require("../support/fixtures");
const { hashPassword } = require("../../customer-auth");

const PASSWORD = "Synthetic buyer access password 123";
const STORE_ID = fx.STORE_ID;

let app;
let admin;
let owner;
let manager;
let category;
let product;
let buyer;

function sha256(value) {
  return crypto.createHash("sha256").update(String(value)).digest("hex");
}

async function setModeRaw(mode) {
  await admin.query("UPDATE public.stores SET buyer_access_mode=$1 WHERE id=$2", [mode, STORE_ID]);
}

async function createBuyerAccount() {
  const customer = await fx.createCustomer(admin, { label: "buyer-access" });
  const passwordHash = await hashPassword(PASSWORD);
  await admin.query(
    `INSERT INTO public.customer_accounts(customer_id, password_hash, phone_verified_at, display_name)
     VALUES ($1,$2,now(),'Buyer Access')`,
    [customer.id, passwordHash]
  );
  return { ...customer, password: PASSWORD };
}

async function insertBuyerSession(customerId) {
  const token = crypto.randomBytes(32).toString("base64url");
  const csrf = crypto.randomBytes(32).toString("base64url");
  const inserted = await admin.query(
    `INSERT INTO public.customer_sessions(customer_id, token_hash, csrf_hash, expires_at)
     VALUES ($1,$2,$3,now()+interval '1 day') RETURNING id`,
    [customerId, sha256(token), sha256(csrf)]
  );
  return { id: inserted.rows[0].id, token, csrf };
}

function setBuyerCookie(client, token) {
  client.jar.cookies.set("nissomarket_customer_session", token);
}

async function loginBuyer(client, account) {
  return client.request("/api/customer-auth/login", {
    method: "POST",
    body: { phone: account.phone, password: account.password }
  });
}

async function loginAdmin(user) {
  const client = new TestHttpClient(app.base);
  const result = await client.login(user.email, user.password);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  return client;
}

async function auditCount() {
  const result = await admin.query(
    "SELECT count(*)::int AS n FROM public.audit_logs WHERE action='buyer_access_mode.updated' AND store_id=$1",
    [STORE_ID]
  );
  return result.rows[0].n;
}

async function claimCount(orderId) {
  const result = await admin.query(
    "SELECT count(*)::int AS n FROM public.customer_order_claims WHERE order_id=$1",
    [orderId]
  );
  return result.rows[0].n;
}

before(async () => {
  admin = await openAdminClient();
  await fx.resetTestFixtures(admin);
  app = await startApp({ buyerAccessMode: "authenticated" });
  owner = await fx.createUser(admin, { role: "owner", label: "access-owner" });
  manager = await fx.createUser(admin, { role: "manager", label: "access-manager" });
  category = await fx.createCategory(admin, "buyer-access");
  product = await fx.createProduct(admin, {
    categoryId: category.id,
    name: "Synthetic buyer access product",
    priceMinor: 125000
  });
  buyer = await createBuyerAccount();
});

after(async () => {
  try {
    if (app) await app.stop();
    await setModeRaw("guest");
    if (admin) await fx.resetTestFixtures(admin);
  } finally {
    if (admin) await admin.end().catch(() => {});
  }
});

test("public mode endpoint, RBAC, CSRF and same-mode no-op", async () => {
  await setModeRaw("authenticated");
  const publicClient = new TestHttpClient(app.base);
  const publicMode = await publicClient.request("/api/buyer-access-mode");
  assert.equal(publicMode.status, 200);
  assert.equal(publicMode.body.mode, "authenticated");
  assert.equal(publicMode.body.effectiveMode, "authenticated");
  assert.equal(publicMode.body.loginEnabled, true);

  assert.equal((await publicClient.request("/api/admin/settings/buyer-access-mode")).status, 401);

  const managerClient = await loginAdmin(manager);
  const managerRead = await managerClient.request("/api/admin/settings/buyer-access-mode");
  assert.equal(managerRead.status, 200);
  assert.equal(managerRead.body.canWrite, false);
  const managerWrite = await managerClient.request("/api/admin/settings/buyer-access-mode", {
    method: "PUT",
    headers: managerClient.csrfHeaders(),
    body: { mode: "guest" }
  });
  assert.equal(managerWrite.status, 403);

  const ownerClient = await loginAdmin(owner);
  const ownerRead = await ownerClient.request("/api/admin/settings/buyer-access-mode");
  assert.equal(ownerRead.status, 200);
  assert.equal(ownerRead.body.canWrite, true);

  assert.equal((await ownerClient.request("/api/admin/settings/buyer-access-mode", {
    method: "PUT",
    headers: ownerClient.csrfHeaders(),
    body: { mode: "invalid" }
  })).status, 400);

  assert.equal((await ownerClient.request("/api/admin/settings/buyer-access-mode", {
    method: "PUT",
    body: { mode: "guest" }
  })).status, 403);

  const session = await insertBuyerSession(buyer.id);
  const auditsBefore = await auditCount();
  const dbNoop = await admin.query(
    "SELECT public.app_set_buyer_access_mode($1,$2,$3,$4,NULL,NULL) AS result",
    [STORE_ID, owner.id, "authenticated", "phase3713-db-noop"]
  );
  assert.equal(dbNoop.rows[0].result.changed, false);
  assert.equal(dbNoop.rows[0].result.revokedSessions, 0);
  const noop = await ownerClient.request("/api/admin/settings/buyer-access-mode", {
    method: "PUT",
    headers: ownerClient.csrfHeaders(),
    body: { mode: "authenticated" }
  });
  assert.equal(noop.status, 200);
  assert.equal(noop.body.changed, false);
  assert.equal(noop.body.revokedSessions, 0);
  assert.equal(await auditCount(), auditsBefore);
  const retained = await admin.query("SELECT revoked_at FROM public.customer_sessions WHERE id=$1", [session.id]);
  assert.equal(retained.rows[0].revoked_at, null);

  const switched = await ownerClient.request("/api/admin/settings/buyer-access-mode", {
    method: "PUT",
    headers: ownerClient.csrfHeaders(),
    body: { mode: "guest" }
  });
  assert.equal(switched.status, 200, JSON.stringify(switched.body));
  assert.equal(switched.body.changed, true);
  assert.equal(switched.body.mode, "guest");
  assert.equal(switched.body.effectiveMode, "guest");
  assert.ok(switched.body.revokedSessions >= 1);
  assert.equal(await auditCount(), auditsBefore + 1);
  const revoked = await admin.query("SELECT revoked_at FROM public.customer_sessions WHERE id=$1", [session.id]);
  assert.ok(revoked.rows[0].revoked_at);

  const audit = await admin.query(
    `SELECT actor_user_id, "before", "after"
       FROM public.audit_logs
      WHERE action='buyer_access_mode.updated'
      ORDER BY id DESC LIMIT 1`
  );
  assert.equal(audit.rows[0].actor_user_id, owner.id);
  assert.deepEqual(audit.rows[0].before, { mode: "authenticated" });
  assert.deepEqual(audit.rows[0].after, { mode: "guest" });

  assert.equal((await ownerClient.request("/api/admin/orders")).status, 200);
  assert.equal((await ownerClient.request("/api/admin/settings/buyer-access-mode")).status, 200);
});

test("guest mode ignores buyer cookie for account access and checkout", async () => {
  await setModeRaw("guest");
  const ownerClient = await loginAdmin(owner);
  const session = await insertBuyerSession(buyer.id);
  const client = new TestHttpClient(app.base);
  setBuyerCookie(client, session.token);

  assert.equal((await client.request("/api/customer-auth/me")).status, 401);
  assert.equal((await client.request("/api/customer-account/profile")).status, 403);
  setBuyerCookie(client, session.token);

  const guestOrder = await fx.createOrderViaApi(client, admin, {
    product,
    customer: { name: buyer.name, phone: buyer.phone },
    payment: "QR"
  });
  assert.equal(guestOrder.response.status, 201, JSON.stringify(guestOrder.response.body));
  assert.equal(await claimCount(guestOrder.order.id), 0);

  const authenticatedSwitch = await ownerClient.request("/api/admin/settings/buyer-access-mode", {
    method: "PUT",
    headers: ownerClient.csrfHeaders(),
    body: { mode: "authenticated" }
  });
  assert.equal(authenticatedSwitch.status, 200);

  const buyerSession = await insertBuyerSession(buyer.id);
  const buyerClient = new TestHttpClient(app.base);
  setBuyerCookie(buyerClient, buyerSession.token);
  const buyerOrder = await fx.createOrderViaApi(buyerClient, admin, {
    product,
    customer: { name: buyer.name, phone: buyer.phone },
    payment: "QR"
  });
  assert.equal(buyerOrder.response.status, 201, JSON.stringify(buyerOrder.response.body));
  assert.equal(await claimCount(buyerOrder.order.id), 1);

  const guestInAuthenticated = await fx.createOrderViaApi(new TestHttpClient(app.base), admin, {
    product,
    customer: { name: "Synthetic guest in auth", phone: fx.syntheticPhone() },
    payment: "QR"
  });
  assert.equal(guestInAuthenticated.response.status, 201, JSON.stringify(guestInAuthenticated.response.body));
  assert.equal(await claimCount(guestInAuthenticated.order.id), 0);
});

test("authenticated production-like app allows password login but keeps OTP, registration and recovery disabled", async () => {
  const productionApp = await startApp({
    buyerAccessMode: "authenticated",
    customerAuthMode: "production",
    customerOtpMode: "disabled"
  });
  try {
    const client = new TestHttpClient(productionApp.base);
    const mode = await client.request("/api/buyer-access-mode");
    assert.equal(mode.status, 200);
    assert.equal(mode.body.mode, "authenticated");
    assert.equal(mode.body.effectiveMode, "authenticated");
    assert.equal(mode.body.loginEnabled, true);
    assert.equal(mode.body.otpEnabled, false);
    assert.equal(mode.body.registrationEnabled, false);
    assert.equal(mode.body.recoveryEnabled, false);

    assert.equal((await loginBuyer(client, buyer)).status, 200);
    assert.equal((await client.request("/api/customer-auth/register/start", {
      method: "POST",
      body: { phone: buyer.phone }
    })).status, 503);
    assert.equal((await client.request("/api/customer-auth/recovery/start", {
      method: "POST",
      body: { phone: buyer.phone }
    })).status, 503);
  } finally {
    await productionApp.stop();
  }
});

test("missing customer auth rate secret keeps effective mode guest and blocks enabling authenticated", async () => {
  const noSecretApp = await startApp({
    buyerAccessMode: "guest",
    customerRateLimitSecret: null
  });
  try {
    const ownerClient = new TestHttpClient(noSecretApp.base);
    assert.equal((await ownerClient.login(owner.email, owner.password)).status, 200);
    const publicMode = await new TestHttpClient(noSecretApp.base).request("/api/buyer-access-mode");
    assert.equal(publicMode.body.mode, "guest");

    const rejected = await ownerClient.request("/api/admin/settings/buyer-access-mode", {
      method: "PUT",
      headers: ownerClient.csrfHeaders(),
      body: { mode: "authenticated" }
    });
    assert.equal(rejected.status, 409);
    assert.equal(rejected.body.code, "CUSTOMER_AUTH_NOT_CONFIGURED");

    await setModeRaw("authenticated");
    const fallback = await new TestHttpClient(noSecretApp.base).request("/api/buyer-access-mode");
    assert.equal(fallback.status, 200);
    assert.equal(fallback.body.mode, "authenticated");
    assert.equal(fallback.body.effectiveMode, "guest");
    assert.equal(fallback.body.loginEnabled, false);
  } finally {
    await noSecretApp.stop();
    await setModeRaw("guest");
  }
});
