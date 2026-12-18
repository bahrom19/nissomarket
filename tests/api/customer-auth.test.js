"use strict";

const { before, after, test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const http = require("node:http");
const { performance } = require("node:perf_hooks");

const { startApp } = require("../support/app-server");
const { openAdminClient } = require("../support/test-db");
const { TestHttpClient } = require("../support/http");
const fx = require("../support/fixtures");
const { hashPassword } = require("../../customer-auth");
const { normalizeKzMobilePhone } = require("../../phone-utils");

const PASSWORD = "Synthetic customer HTTP password 123";
const NEW_PASSWORD = "Synthetic customer recovery 456";

let app;
let admin;
let owner;

function percentile(values, percentileValue) {
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(percentileValue * sorted.length) - 1));
  return sorted[index];
}

function codeFromHash(secret, challengeId, purpose, hash) {
  const expected = String(hash).trim();
  for (let value = 0; value < 1000000; value += 1) {
    const code = String(value).padStart(6, "0");
    const digest = crypto.createHmac("sha256", secret)
      .update(`${challengeId}:${purpose}:${code}`)
      .digest("hex");
    if (digest === expected) return code;
  }
  throw new Error("Could not derive synthetic OTP code");
}

async function deriveOtp(challengeId, purpose) {
  const result = await admin.query(
    "SELECT code_hash FROM public.customer_verification_challenges WHERE id=$1",
    [challengeId]
  );
  return codeFromHash(app.otpSecret, challengeId, purpose, result.rows[0].code_hash);
}

async function createBuyerAccount() {
  const customer = await fx.createCustomer(admin, { label: "http-buyer" });
  const passwordHash = await hashPassword(PASSWORD);
  await admin.query(
    `INSERT INTO public.customer_accounts(customer_id, password_hash, phone_verified_at, display_name)
     VALUES ($1,$2,now(),'HTTP Buyer')`,
    [customer.id, passwordHash]
  );
  return { ...customer, password: PASSWORD, normalizedPhone: normalizeKzMobilePhone(customer.phone) };
}

async function loginBuyer(client, account, password = PASSWORD) {
  return client.request("/api/customer-auth/login", {
    method: "POST",
    body: { phone: account.phone, password }
  });
}

async function startAndVerify(client, phone, purpose = "registration") {
  const prefix = purpose === "recovery" ? "/recovery" : "/register";
  const start = await client.request(`/api/customer-auth${prefix}/start`, {
    method: "POST",
    body: { phone }
  });
  assert.equal(start.status, 200, JSON.stringify(start.body));
  assert.equal(start.body.ok, true);
  assert.ok(start.body.challengeId);
  const code = await deriveOtp(start.body.challengeId, purpose);
  const verify = await client.request(`/api/customer-auth${prefix}/verify`, {
    method: "POST",
    body: { challengeId: start.body.challengeId, code }
  });
  assert.equal(verify.status, 200, JSON.stringify(verify.body));
  assert.ok(verify.body.ticket);
  return { start, verify, code, ticket: verify.body.ticket };
}

before(async () => {
  admin = await openAdminClient();
  await fx.resetTestFixtures(admin);
  app = await startApp();
  owner = await fx.createUser(admin, { superAdmin: true, label: "buyer-http-owner" });
});

after(async () => {
  try {
    if (app) await app.stop();
    if (admin) await fx.resetTestFixtures(admin);
  } finally {
    if (admin) await admin.end().catch(() => {});
  }
});

test("registration lifecycle creates buyer session cookies without exposing session token or OTP", async () => {
  const client = new TestHttpClient(app.base);
  const phone = normalizeKzMobilePhone(fx.syntheticPhone());
  const flow = await startAndVerify(client, phone, "registration");
  assert.equal(flow.start.body.code, undefined);
  assert.equal(flow.start.body.otp, undefined);
  assert.equal(flow.start.body.provider, undefined);
  assert.equal(app.output().includes(flow.code), false);

  const password = PASSWORD;
  const complete = await client.request("/api/customer-auth/register/complete", {
    method: "POST",
    body: {
      ticket: flow.ticket,
      password,
      name: "HTTP Registered Buyer",
      consents: { personalData: true }
    }
  });
  assert.equal(complete.status, 200, JSON.stringify(complete.body));
  const sessionCookie = complete.setCookies.find((item) => item.startsWith("nissomarket_customer_session="));
  const csrfCookie = complete.setCookies.find((item) => item.startsWith("nissomarket_customer_csrf="));
  assert.ok(sessionCookie);
  assert.match(sessionCookie, /HttpOnly/);
  assert.match(sessionCookie, /SameSite=Lax/);
  assert.ok(csrfCookie);
  assert.doesNotMatch(csrfCookie, /HttpOnly/);
  assert.match(csrfCookie, /SameSite=Strict/);
  const token = client.jar.decoded("nissomarket_customer_session");
  assert.ok(token);
  assert.equal(JSON.stringify(complete.body).includes(token), false);
  assert.equal(app.output().includes(token), false);
  assert.equal(complete.body.authenticated, true);

  const me = await client.request("/api/customer-auth/me");
  assert.equal(me.status, 200);
  assert.equal(me.body.authenticated, true);
  assert.equal(me.body.customer.phone, phone);
  assert.equal(me.body.customer.displayName, "HTTP Registered Buyer");
  assert.equal(me.body.fullName, "HTTP Registered Buyer");

  const reused = await client.request("/api/customer-auth/register/complete", {
    method: "POST",
    body: {
      ticket: flow.ticket,
      password,
      name: "Reused Ticket Buyer",
      consents: { personalData: true }
    }
  });
  assert.equal(reused.status, 400, JSON.stringify(reused.body));
});

test("expired verification ticket is rejected", async () => {
  const client = new TestHttpClient(app.base);
  const flow = await startAndVerify(client, normalizeKzMobilePhone(fx.syntheticPhone()));
  await admin.query(
    `UPDATE public.customer_verification_challenges
        SET ticket_expires_at=now() - interval '1 minute'
      WHERE id=$1`,
    [flow.start.body.challengeId]
  );
  const result = await client.request("/api/customer-auth/register/complete", {
    method: "POST",
    body: {
      ticket: flow.ticket,
      password: PASSWORD,
      name: "Expired Ticket Buyer",
      consents: { personalData: true }
    }
  });
  assert.equal(result.status, 400, JSON.stringify(result.body));
});

test("login succeeds with buyer cookies; wrong and unknown credentials are generic", async () => {
  const account = await createBuyerAccount();
  const client = new TestHttpClient(app.base);
  const login = await loginBuyer(client, account);
  assert.equal(login.status, 200, JSON.stringify(login.body));
  const token = client.jar.decoded("nissomarket_customer_session");
  assert.ok(token);
  assert.equal(JSON.stringify(login.body).includes(token), false);
  assert.equal(app.output().includes(token), false);
  const me = await client.request("/api/customer-auth/me");
  assert.equal(me.status, 200);
  assert.equal(me.body.customer.phone, account.normalizedPhone);

  const wrong = await loginBuyer(new TestHttpClient(app.base), account, "wrong-password");
  const unknown = await loginBuyer(new TestHttpClient(app.base), { phone: normalizeKzMobilePhone(fx.syntheticPhone()) });
  assert.equal(wrong.status, 401);
  assert.equal(unknown.status, 401);
  assert.equal(wrong.body.error, unknown.body.error);
});

test("buyer me requires a buyer cookie and rejects staff cookies and request-supplied customerId", async () => {
  const account = await createBuyerAccount();
  const anonymous = new TestHttpClient(app.base);
  assert.equal((await anonymous.request("/api/customer-auth/me")).status, 401);
  assert.equal((await anonymous.request(`/api/customer-auth/me?customerId=${account.id}`)).status, 401);
  assert.equal((await anonymous.request("/api/customer-auth/me", {
    headers: { "X-Customer-Id": account.id }
  })).status, 401);
  assert.equal((await anonymous.request("/api/customer-auth/logout", {
    method: "POST",
    body: { customerId: account.id }
  })).status, 401);

  const staff = new TestHttpClient(app.base);
  const staffLogin = await staff.login(owner.email, owner.password);
  assert.equal(staffLogin.status, 200);
  assert.equal((await staff.request("/api/customer-auth/me")).status, 401);
});

test("logout requires CSRF and revokes the buyer session", async () => {
  const account = await createBuyerAccount();
  const client = new TestHttpClient(app.base);
  assert.equal((await loginBuyer(client, account)).status, 200);
  const token = client.jar.decoded("nissomarket_customer_session");

  const missingCsrf = await client.request("/api/customer-auth/logout", { method: "POST" });
  assert.equal(missingCsrf.status, 403);
  assert.equal((await client.request("/api/customer-auth/me")).status, 200);

  const bodyCsrf = await client.request("/api/customer-auth/logout", {
    method: "POST",
    body: { csrfToken: client.jar.decoded("nissomarket_customer_csrf") }
  });
  assert.equal(bodyCsrf.status, 403);

  const logout = await client.request("/api/customer-auth/logout", {
    method: "POST",
    headers: client.customerCsrfHeaders()
  });
  assert.equal(logout.status, 200);
  assert.equal(logout.body.ok, true);
  const clearedCsrf = logout.setCookies.find((item) => item.startsWith("nissomarket_customer_csrf="));
  assert.ok(clearedCsrf);
  assert.match(clearedCsrf, /SameSite=Strict/);
  assert.doesNotMatch(clearedCsrf, /HttpOnly/);

  const stale = new TestHttpClient(app.base);
  stale.jar.cookies.set("nissomarket_customer_session", token);
  assert.equal((await stale.request("/api/customer-auth/me")).status, 401);
});

test("cross-origin buyer auth requests are rejected", async () => {
  const account = await createBuyerAccount();
  const client = new TestHttpClient(app.base);
  const result = await client.request("/api/customer-auth/login", {
    method: "POST",
    headers: { Origin: "https://evil-test.invalid" },
    body: { phone: account.phone, password: account.password }
  });
  assert.equal(result.status, 403);
  assert.equal(client.jar.get("nissomarket_customer_session"), "");

  const start = await client.request("/api/customer-auth/register/start", {
    method: "POST",
    headers: { Origin: "https://evil-test.invalid" },
    body: { phone: normalizeKzMobilePhone(fx.syntheticPhone()) }
  });
  assert.equal(start.status, 403);
});

test("expired and revoked buyer sessions are rejected", async () => {
  const account = await createBuyerAccount();
  const expiredClient = new TestHttpClient(app.base);
  assert.equal((await loginBuyer(expiredClient, account)).status, 200);
  await admin.query(
    `UPDATE public.customer_sessions
        SET created_at=now() - interval '2 hours',
            expires_at=now() - interval '1 hour'
      WHERE customer_id=$1`,
    [account.id]
  );
  assert.equal((await expiredClient.request("/api/customer-auth/me")).status, 401);

  const revokedClient = new TestHttpClient(app.base);
  assert.equal((await loginBuyer(revokedClient, account)).status, 200);
  assert.equal((await revokedClient.request("/api/customer-auth/logout", {
    method: "POST",
    headers: revokedClient.customerCsrfHeaders()
  })).status, 200);
  assert.equal((await revokedClient.request("/api/customer-auth/me")).status, 401);
});

test("recovery lifecycle changes password and revokes existing buyer sessions", async () => {
  const account = await createBuyerAccount();
  const oldClient = new TestHttpClient(app.base);
  assert.equal((await loginBuyer(oldClient, account)).status, 200);
  const anonymous = new TestHttpClient(app.base);
  const flow = await startAndVerify(anonymous, account.phone, "recovery");
  assert.equal(app.output().includes(flow.code), false);
  const complete = await anonymous.request("/api/customer-auth/recovery/complete", {
    method: "POST",
    body: { ticket: flow.ticket, password: NEW_PASSWORD }
  });
  assert.equal(complete.status, 200, JSON.stringify(complete.body));
  assert.equal(complete.body.ok, true);
  assert.equal((await oldClient.request("/api/customer-auth/me")).status, 401);
  assert.equal((await loginBuyer(new TestHttpClient(app.base), account, account.password)).status, 401);
  assert.equal((await loginBuyer(new TestHttpClient(app.base), account, NEW_PASSWORD)).status, 200);
});

test("production-configured provider cannot start registration", async () => {
  const disabledApp = await startApp({ customerAuthMode: "production", customerOtpMode: "disabled" });
  try {
    const client = new TestHttpClient(disabledApp.base);
    const result = await client.request("/api/customer-auth/register/start", {
      method: "POST",
      body: { phone: normalizeKzMobilePhone(fx.syntheticPhone()) }
    });
    assert.equal(result.status, 503);
    assert.equal(result.body.error, "Сервис временно недоступен");
  } finally {
    await disabledApp.stop();
  }
});


test("all pre-auth POST routes reject missing, null, spoofed, cross-site and same-site origins", async () => {
  const paths = [
    "/api/customer-auth/register/start",
    "/api/customer-auth/register/verify",
    "/api/customer-auth/register/complete",
    "/api/customer-auth/login",
    "/api/customer-auth/recovery/start",
    "/api/customer-auth/recovery/verify",
    "/api/customer-auth/recovery/complete"
  ];
  const client = new TestHttpClient(app.base);
  const rejected = [
    {},
    { Origin: "" },
    { Origin: "null" },
    { Origin: "not-a-url" },
    { Origin: app.base + "/" },
    { Origin: app.base + "/path" },
    { Origin: "https://evil-test.invalid" },
    { Origin: "https://evil-test.invalid", "X-Forwarded-Host": "evil-test.invalid", "X-Forwarded-Proto": "https" },
    { Origin: app.base.replace("http://", "https://") },
    { Origin: app.base.replace(/:(\d+)$/, ":1") },
    { Origin: app.base, "Sec-Fetch-Site": "cross-site" },
    { Origin: app.base, "Sec-Fetch-Site": "same-site" },
    { Origin: app.base, "Sec-Fetch-Site": "none" },
    { "Sec-Fetch-Site": "same-origin" }
  ];
  for (const pathname of paths) {
    for (const headers of rejected) {
      const result = await client.request(pathname, {
        method: "POST",
        headers,
        body: {},
        includeOrigin: false
      });
      assert.equal(result.status, 403, `${pathname} ${JSON.stringify(headers)}`);
    }
    const accepted = await client.request(pathname, {
      method: "POST",
      headers: { Origin: app.base, "Sec-Fetch-Site": "same-origin" },
      body: {},
      includeOrigin: false
    });
    assert.notEqual(accepted.status, 403, `${pathname} exact same-origin`);
    const noFetchMetadata = await client.request(pathname, {
      method: "POST",
      headers: { Origin: app.base },
      body: {},
      includeOrigin: false
    });
    assert.notEqual(noFetchMetadata.status, 403, `${pathname} no Fetch Metadata`);
  }
});

test("production-like startup fails without a valid PUBLIC_ORIGIN", async () => {
  await assert.rejects(startApp({ nodeEnv: "production", publicOrigin: null }));
  await assert.rejects(startApp({ nodeEnv: "production", publicOrigin: "https://example.com/path" }));
  await assert.rejects(startApp({ nodeEnv: "production", publicOrigin: "https://example.com?x=1" }));
  await assert.rejects(startApp({ nodeEnv: "production", publicOrigin: "https://example.com#fragment" }));
  await assert.rejects(startApp({ nodeEnv: "staging", publicOrigin: null }));
  await assert.rejects(startApp({ nodeEnv: "staging", publicOrigin: "https://user:pass@example.com" }));
});

test("unknown or unset NODE_ENV fails closed even with a valid PUBLIC_ORIGIN", async () => {
  await assert.rejects(startApp({ nodeEnv: "", publicOrigin: null }));
  await assert.rejects(startApp({ nodeEnv: "", publicOrigin: "https://example.com" }));
  await assert.rejects(startApp({ nodeEnv: "qa", publicOrigin: "https://example.com" }));
});

test("test and development environments may start without PUBLIC_ORIGIN and fail auth closed", async () => {
  for (const nodeEnv of ["test", "development"]) {
    const localApp = await startApp({ nodeEnv, publicOrigin: null });
    try {
      assert.equal((await fetch(localApp.base + "/api/health/live")).status, 200);
      const auth = await new TestHttpClient(localApp.base).request("/api/customer-auth/login", {
        method: "POST",
        headers: { Origin: localApp.base },
        body: {}
      });
      assert.equal(auth.status, 403);
    } finally {
      await localApp.stop();
    }
  }
});

test("duplicate legacy phone start is indistinguishable and sends no OTP", async () => {
  const normalPhone = normalizeKzMobilePhone(fx.syntheticPhone());
  const normal = await new TestHttpClient(app.base).request("/api/customer-auth/register/start", {
    method: "POST",
    body: { phone: normalPhone }
  });
  assert.equal(normal.status, 200);
  const normalChallenge = await admin.query(
    "SELECT count(*)::int AS n FROM public.customer_verification_challenges WHERE phone=$1",
    [normalPhone]
  );
  assert.equal(normalChallenge.rows[0].n, 1);

  const duplicate = normalizeKzMobilePhone(fx.syntheticPhone());
  await admin.query(
    "INSERT INTO public.customers(phone,full_name,phone_normalized,phone_normalized_state) VALUES ($1,'Duplicate A',$2,'supported'),($3,'Duplicate B',$2,'supported')",
    ["8" + duplicate.slice(2), duplicate, duplicate]
  );
  const before = await admin.query("SELECT count(*)::int AS n FROM public.customers WHERE phone_normalized=$1", [duplicate]);
  const dup = await new TestHttpClient(app.base).request("/api/customer-auth/register/start", {
    method: "POST",
    body: { phone: duplicate }
  });
  assert.equal(dup.status, 200);
  assert.deepEqual(Object.keys(dup.body).sort(), Object.keys(normal.body).sort());
  assert.equal(dup.body.purpose, "registration");
  const dupChallenge = await admin.query(
    "SELECT count(*)::int AS n FROM public.customer_verification_challenges WHERE phone=$1",
    [duplicate]
  );
  assert.equal(dupChallenge.rows[0].n, 0);
  const after = await admin.query("SELECT count(*)::int AS n FROM public.customers WHERE phone_normalized=$1", [duplicate]);
  assert.equal(after.rows[0].n, before.rows[0].n);

  const existingAccount = await createBuyerAccount();
  const existing = await new TestHttpClient(app.base).request("/api/customer-auth/register/start", {
    method: "POST",
    body: { phone: existingAccount.phone }
  });
  assert.equal(existing.status, 200);
  const existingChallenge = await admin.query(
    "SELECT count(*)::int AS n FROM public.customer_verification_challenges WHERE phone=$1",
    [existingAccount.normalizedPhone]
  );
  assert.equal(existingChallenge.rows[0].n, 1);
});

test("duplicate session or CSRF cookies are rejected", async () => {
  const account = await createBuyerAccount();
  const client = new TestHttpClient(app.base);
  assert.equal((await loginBuyer(client, account)).status, 200);
  const token = client.jar.decoded("nissomarket_customer_session");

  const cases = [
    `nissomarket_customer_session=${token}; nissomarket_customer_session=${token}`,
    `nissomarket_customer_session=invalid; nissomarket_customer_session=${token}`,
    `nissomarket_customer_session=${token}; nissomarket_customer_session=invalid`,
    `nissomarket_customer_session=${token}; nissomarket_customer_csrf=a; nissomarket_customer_csrf=b`
  ];
  for (const cookie of cases) {
    const result = await client.request("/api/customer-auth/me", {
      withCookies: false,
      headers: { Cookie: cookie }
    });
    assert.equal(result.status, 401, cookie);
  }
});


test("multiple Origin headers are rejected", async () => {
  const port = Number(new URL(app.base).port);
  const status = await new Promise((resolve, reject) => {
    const req = http.request({
      hostname: "127.0.0.1",
      port,
      path: "/api/customer-auth/login",
      method: "POST",
      headers: {
        Origin: [app.base, "https://evil-test.invalid"],
        "Content-Type": "application/json"
      }
    }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode));
    });
    req.on("error", reject);
    req.end("{}");
  });
  assert.equal(status, 403);
});

test("missing PUBLIC_ORIGIN does not fall back to Host", async () => {
  const noOriginApp = await startApp({ publicOrigin: null });
  try {
    const result = await new TestHttpClient(noOriginApp.base).request("/api/customer-auth/login", {
      method: "POST",
      headers: { Origin: noOriginApp.base },
      body: {}
    });
    assert.equal(result.status, 403);
  } finally {
    await noOriginApp.stop();
  }
});


test("duplicate phone registration start stays within the normal timing distribution", async () => {
  const normalPhone = normalizeKzMobilePhone(fx.syntheticPhone());
  const duplicatePhone = normalizeKzMobilePhone(fx.syntheticPhone());
  await admin.query(
    "INSERT INTO public.customers(phone,full_name,phone_normalized,phone_normalized_state) VALUES ($1,'Timing Dup A',$2,'supported'),($3,'Timing Dup B',$2,'supported')",
    ["8" + duplicatePhone.slice(2), duplicatePhone, duplicatePhone]
  );
  const client = new TestHttpClient(app.base);
  const start = (phone) => client.request("/api/customer-auth/register/start", {
    method: "POST",
    body: { phone }
  });
  for (let index = 0; index < 5; index += 1) {
    assert.equal((await start(normalPhone)).status, 200);
    assert.equal((await start(duplicatePhone)).status, 200);
  }
  const normalTimes = [];
  const duplicateTimes = [];
  for (let index = 0; index < 30; index += 1) {
    const order = index % 2 === 0 ? ["normal", "duplicate"] : ["duplicate", "normal"];
    for (const kind of order) {
      const startedAt = performance.now();
      const result = await start(kind === "normal" ? normalPhone : duplicatePhone);
      const elapsedMs = performance.now() - startedAt;
      assert.equal(result.status, 200);
      (kind === "normal" ? normalTimes : duplicateTimes).push(elapsedMs);
    }
  }
  const normalP50 = percentile(normalTimes, 0.5);
  const duplicateP50 = percentile(duplicateTimes, 0.5);
  const normalP90 = percentile(normalTimes, 0.9);
  const duplicateP90 = percentile(duplicateTimes, 0.9);
  assert.ok(duplicateP50 >= normalP50 * 0.75, `duplicate p50 ${duplicateP50} vs normal ${normalP50}`);
  assert.ok(duplicateP90 <= normalP90 * 2.5 + 10, `duplicate p90 ${duplicateP90} vs normal ${normalP90}`);
});
