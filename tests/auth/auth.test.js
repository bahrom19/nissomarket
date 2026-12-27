"use strict";

const { before, after, test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

const { startApp, STORE_ID } = require("../support/app-server");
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
let orderInfo;

const sessions = [];

async function loginAs(user) {
  const client = new TestHttpClient(app.base);
  sessions.push(client);
  const result = await client.login(user.email, user.password);
  assert.equal(result.status, 200, `login for ${user.role}`);
  return client;
}

before(async () => {
  admin = await openAdminClient();
  await fx.resetTestFixtures(admin);
  app = await startApp();
  owner = await fx.createUser(admin, { superAdmin: true, label: "auth-owner" });
  manager = await fx.createUser(admin, { role: "manager", label: "auth-manager" });
  support = await fx.createUser(admin, { role: "support", label: "auth-support" });
  category = await fx.createCategory(admin, "auth");
  product = await fx.createProduct(admin, { categoryId: category.id, name: "Synthetic auth test product" });
  customer = await fx.createCustomer(admin, { label: "auth customer" });
  orderInfo = await fx.createOrderViaApi(new TestHttpClient(app.base), admin, { product, customer });
  assert.equal(orderInfo.response.status, 201, JSON.stringify(orderInfo.response.body));
});

after(async () => {
  try {
    if (app) await app.stop();
    if (admin) await fx.resetTestFixtures(admin);
  } finally {
    if (admin) await admin.end().catch(() => {});
  }
});

test("login establishes a session and HttpOnly/SameSite cookie flags", async () => {
  const client = await loginAs(owner);
  const me = await client.request("/api/auth/me");
  assert.equal(me.status, 200);
  assert.equal(me.body.authenticated, true);
  assert.equal(me.body.user.is_super_admin, true);

  const sessionCookie = client.jar.lastSetCookies.find((c) => c.startsWith("nissomarket_session="));
  const csrfCookie = client.jar.lastSetCookies.find((c) => c.startsWith("nissomarket_csrf="));
  assert.ok(sessionCookie);
  assert.match(sessionCookie, /HttpOnly/);
  assert.match(sessionCookie, /SameSite=Lax/);
  assert.ok(csrfCookie);
  assert.doesNotMatch(csrfCookie, /HttpOnly/);
  assert.match(csrfCookie, /SameSite=Strict/);
});

test("login rejects wrong password, unknown account and malformed credentials", async () => {
  const client = new TestHttpClient(app.base);
  const wrong = await client.login(owner.email, "wrong-password");
  assert.equal(wrong.status, 401);
  const unknown = await client.login("test-no-such-account@test.invalid", "wrong-password");
  assert.equal(unknown.status, 401);
  const malformed = await client.request("/api/admin/login", { method: "POST", body: { login: 1, password: 2 } });
  assert.equal(malformed.status, 400);
  const badJson = await client.request("/api/admin/login", { method: "POST", body: "{" });
  assert.equal(badJson.status, 400);
});

test("cross-origin login is rejected", async () => {
  const client = new TestHttpClient(app.base);
  const result = await client.request("/api/admin/login", {
    method: "POST",
    headers: { Origin: "https://evil-test.invalid" },
    body: { login: owner.email, password: owner.password }
  });
  assert.equal(result.status, 403);
});

test("unauthenticated admin endpoints are rejected", async () => {
  const client = new TestHttpClient(app.base);
  assert.equal((await client.request("/api/admin/orders")).status, 401);
  assert.equal((await client.request("/api/admin/products")).status, 401);
});

test("logout revokes the session and requires CSRF", async () => {
  const client = await loginAs(owner);
  const noCsrf = await client.request("/api/auth/logout", { method: "POST" });
  assert.equal(noCsrf.status, 403);
  const logout = await client.request("/api/auth/logout", { method: "POST", headers: client.csrfHeaders() });
  assert.equal(logout.status, 200);
  assert.equal((await client.request("/api/auth/me")).status, 401);
});

test("expired session is rejected", async () => {
  const client = await loginAs(owner);
  assert.equal((await client.request("/api/auth/me")).status, 200);
  await admin.query(
    "UPDATE public.sessions SET expires_at=now() - interval '1 second' WHERE user_id=$1 AND revoked_at IS NULL",
    [owner.id]
  );
  assert.equal((await client.request("/api/auth/me")).status, 401);
});

test("RBAC: manager can write products; support cannot", async () => {
  const managerClient = await loginAs(manager);
  const supportClient = await loginAs(support);
  const payload = {
    id: fx.uid("test-api-product"),
    name: "Synthetic API product",
    category: category.code,
    price: 321,
    image: "assets/img/tomatoes.jpg",
    description: "Synthetic API test",
    saleUnit: "piece"
  };
  const forbidden = await supportClient.request("/api/admin/products", {
    method: "POST",
    headers: { ...supportClient.csrfHeaders(), "X-Requested-With": "nissomarket-admin" },
    body: payload
  });
  assert.equal(forbidden.status, 403);
  const created = await managerClient.request("/api/admin/products", {
    method: "POST",
    headers: { ...managerClient.csrfHeaders(), "X-Requested-With": "nissomarket-admin" },
    body: payload
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  await admin.query("DELETE FROM public.product_images WHERE product_id=$1", [created.body.product.internalId]);
  await admin.query("DELETE FROM public.product_variants WHERE product_id=$1", [created.body.product.internalId]);
  await admin.query("DELETE FROM public.product_translations WHERE product_id=$1", [created.body.product.internalId]);
  await admin.query("DELETE FROM public.products WHERE id=$1", [created.body.product.internalId]);
});

test("CSRF: order status without token is rejected; with token succeeds", async () => {
  const client = await loginAs(manager);
  const noCsrf = await client.request(`/api/admin/orders/${orderInfo.order.id}/status`, {
    method: "PATCH",
    body: { status: "confirmed", reason: "synthetic csrf check" }
  });
  assert.equal(noCsrf.status, 403);
  const withCsrf = await client.request(`/api/admin/orders/${orderInfo.order.id}/status`, {
    method: "PATCH",
    headers: client.csrfHeaders(),
    body: { status: "confirmed", reason: "synthetic csrf check" }
  });
  assert.equal(withCsrf.status, 200, JSON.stringify(withCsrf.body));
});

test("signed auth context rejects an invalid signature", async () => {
  const session = await admin.query(
    "SELECT id, user_id, store_id, expires_at FROM public.sessions WHERE user_id=$1 AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1",
    [manager.id]
  );
  const row = session.rows[0];
  assert.ok(row, "manager session must exist");
  const now = Math.floor(Date.now() / 1000);
  const expires = Math.floor(new Date(row.expires_at).getTime() / 1000);
  const context = ["v1", app.keyId, row.user_id, row.store_id, row.id, now, expires, crypto.randomBytes(16).toString("base64url"), crypto.randomUUID()].join("|");
  await assert.rejects(
    () => admin.query(
      "SELECT public.app_signed_transition_order($1,$2,$3,$4,$5,$6) AS result",
      [context, "0".repeat(64), orderInfo.order.id, "preparing", "synthetic tamper", crypto.randomUUID()]
    )
  );
});

test("deactivating the signing key rejects status changes", async () => {
  const client = await loginAs(manager);
  await admin.query("UPDATE public.auth_keys SET is_active=false WHERE key_id=$1", [app.keyId]);
  try {
    const denied = await client.request(`/api/admin/orders/${orderInfo.order.id}/status`, {
      method: "PATCH",
      headers: client.csrfHeaders(),
      body: { status: "preparing", reason: "synthetic key check" }
    });
    assert.ok(denied.status >= 400, JSON.stringify(denied.body));
  } finally {
    await admin.query("UPDATE public.auth_keys SET is_active=true WHERE key_id=$1", [app.keyId]);
  }
  const restored = await client.request(`/api/admin/orders/${orderInfo.order.id}/status`, {
    method: "PATCH",
    headers: client.csrfHeaders(),
    body: { status: "preparing", reason: "synthetic key check" }
  });
  assert.equal(restored.status, 200, JSON.stringify(restored.body));
});

test("superadmin can provision staff; manager cannot", async () => {
  const ownerClient = await loginAs(owner);
  const managerClient = await loginAs(manager);
  const email = `test-provisioned-${crypto.randomUUID()}@test.invalid`;
  const password = crypto.randomBytes(24).toString("base64url");
  const payload = {
    email,
    fullName: "Synthetic provisioned support",
    password,
    storeId: STORE_ID,
    roleCode: "support"
  };
  const denied = await managerClient.request("/api/auth/users", {
    method: "POST",
    headers: managerClient.csrfHeaders(),
    body: payload
  });
  assert.equal(denied.status, 403);
  const created = await ownerClient.request("/api/auth/users", {
    method: "POST",
    headers: ownerClient.csrfHeaders(),
    body: payload
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const id = created.body.id;
  await fx.deleteUser(admin, id);
});

test("login SQL-injection-like identifier is rejected", async () => {
  const client = new TestHttpClient(app.base);
  const result = await client.login("' OR 1=1 --", "synthetic-password");
  assert.equal(result.status, 401);
});

test("login rate limiting engages after repeated failures", async () => {
  const client = new TestHttpClient(app.base);
  const identifier = `test-rate-${crypto.randomUUID()}@test.invalid`;
  let last = null;
  for (let i = 0; i < 6; i += 1) last = await client.login(identifier, "wrong-password");
  assert.equal(last.status, 429);
});

test("secure-cookie mode sets HttpOnly and Secure", async () => {
  const secureApp = await startApp({ secureCookies: true });
  try {
    const client = new TestHttpClient(secureApp.base);
    const result = await client.login(owner.email, owner.password);
    assert.equal(result.status, 200);
    const sessionCookie = result.setCookies.find((c) => c.startsWith("nissomarket_session="));
    assert.match(sessionCookie, /HttpOnly/);
    assert.match(sessionCookie, /Secure/);
    assert.match(sessionCookie, /SameSite=Lax/);
  } finally {
    await secureApp.stop();
  }
});

test("owner can read admin orders", async () => {
  const client = await loginAs(owner);
  const list = await client.request("/api/admin/orders");
  assert.equal(list.status, 200);
  assert.match(list.body.today, /^\d{4}-\d{2}-\d{2}$/);
  const order = list.body.orders.find((o) => o.id === orderInfo.order.id);
  assert.ok(order);
  assert.equal(order.deliveryDate, "2099-01-01");
  assert.equal(order.deliveryWindowStart, "2099-01-01T04:00:00.000Z");
  assert.ok(order.deliveryAddress);
  assert.ok(order.items.length > 0);
});

test("password change requires an authenticated admin session and CSRF", async () => {
  const nextPassword = crypto.randomBytes(24).toString("base64url");
  const anonymous = new TestHttpClient(app.base);
  const unauthenticated = await anonymous.request("/api/auth/password", {
    method: "POST",
    body: { currentPassword: owner.password, newPassword: nextPassword }
  });
  assert.equal(unauthenticated.status, 401);

  const client = await loginAs(owner);
  const missingCsrf = await client.request("/api/auth/password", {
    method: "POST",
    body: { currentPassword: owner.password, newPassword: nextPassword }
  });
  assert.equal(missingCsrf.status, 403);
});

test("password change rejects short new passwords, wrong current passwords and logs no secrets", async () => {
  const user = await fx.createUser(admin, { role: "manager", label: "auth-password" });
  try {
    const currentPassword = user.password;
    const newPassword = crypto.randomBytes(24).toString("base64url");
    const shortPassword = crypto.randomBytes(12).toString("base64url").slice(0, 15);
    const wrongCurrentPassword = crypto.randomBytes(24).toString("base64url");

    const currentSession = await loginAs(user);
    const otherSession = await loginAs(user);

    const shortResult = await currentSession.request("/api/auth/password", {
      method: "POST",
      headers: currentSession.csrfHeaders(),
      body: { currentPassword, newPassword: shortPassword }
    });
    assert.equal(shortResult.status, 400);

    const wrongResult = await currentSession.request("/api/auth/password", {
      method: "POST",
      headers: currentSession.csrfHeaders(),
      body: { currentPassword: wrongCurrentPassword, newPassword }
    });
    assert.equal(wrongResult.status, 401);

    const changed = await currentSession.request("/api/auth/password", {
      method: "POST",
      headers: currentSession.csrfHeaders(),
      body: { currentPassword, newPassword }
    });
    assert.equal(changed.status, 200, JSON.stringify(changed.body));

    assert.equal((await currentSession.request("/api/auth/me")).status, 200);
    assert.equal((await otherSession.request("/api/auth/me")).status, 401);

    const oldLogin = await new TestHttpClient(app.base).login(user.email, currentPassword);
    assert.equal(oldLogin.status, 401);
    const newLogin = await new TestHttpClient(app.base).login(user.email, newPassword);
    assert.equal(newLogin.status, 200);

    const output = app.output();
    assert.ok(!output.includes(currentPassword));
    assert.ok(!output.includes(newPassword));
    assert.ok(!output.includes(shortPassword));
    assert.ok(!output.includes(wrongCurrentPassword));
  } finally {
    await fx.deleteUser(admin, user.id).catch(() => {});
  }
});
