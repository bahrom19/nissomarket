"use strict";

process.env.CUSTOMER_AUTH_MODE = "test";
process.env.NODE_ENV = "test";

const { before, after, beforeEach, test } = require("node:test");
const assert = require("node:assert/strict");
const { Pool } = require("pg");
const crypto = require("node:crypto");

const { openAdminClient, appDatabaseEnv } = require("../support/test-db");
const fx = require("../support/fixtures");
const {
  SESSION_COOKIE,
  CSRF_COOKIE,
  CustomerAuthError,
  CustomerAuthService,
  hashPassword,
  verifyPassword,
  generateOtp,
  parseCustomerCookies,
  customerSessionCookie,
  customerCsrfCookie
} = require("../../customer-auth");
const { TestOtpProvider, DisabledOtpProvider, createOtpProviderFromEnv } = require("../../customer-otp-provider");
const { normalizeKzMobilePhone } = require("../../phone-utils");
const staffAuth = require("../../auth");

const OTP_SECRET = "test-otp-hmac-secret-" + "a".repeat(48);
const RATE_SECRET = "test-rate-hmac-secret-" + "b".repeat(48);
const PASSWORD = "Synthetic buyer password 123";

let admin;
let pool;

function syntheticPhone() {
  return normalizeKzMobilePhone(fx.syntheticPhone());
}

function baseConfig(overrides = {}) {
  return {
    otpCooldownSeconds: 0,
    sendPhoneLimit: 100,
    sendIpLimit: 100,
    verifyIpLimit: 100,
    loginPhoneLimit: 100,
    loginIpLimit: 100,
    ...overrides
  };
}

function service(overrides = {}) {
  return new CustomerAuthService({
    pool,
    provider: overrides.provider || new TestOtpProvider(),
    otpSecret: OTP_SECRET,
    rateLimitSecret: RATE_SECRET,
    registrationEnabled: true,
    recoveryEnabled: true,
    config: baseConfig(overrides.config || {})
  });
}

async function createAccount({ phone = syntheticPhone(), phoneNormalized = phone } = {}) {
  const hash = await hashPassword(PASSWORD);
  const customer = await admin.query(
    `INSERT INTO public.customers(phone, full_name, phone_normalized, phone_normalized_state)
     VALUES ($1,$2,$3,'supported') RETURNING id`,
    [phone, "Synthetic Buyer", phoneNormalized]
  );
  const customerId = customer.rows[0].id;
  await admin.query(
    `INSERT INTO public.customer_accounts(customer_id, password_hash, phone_verified_at, display_name)
     VALUES ($1,$2,now(),$3)`,
    [customerId, hash, "Synthetic Buyer"]
  );
  return { id: customerId, phone, password: PASSWORD };
}

function sessionRequest(token) {
  return { headers: { cookie: `${SESSION_COOKIE}=${encodeURIComponent(token)}` } };
}

function wrongCode(code) {
  return code === "000000" ? "999999" : "000000";
}

function captureConsole() {
  const original = { log: console.log, warn: console.warn, error: console.error };
  const entries = [];
  for (const method of Object.keys(original)) {
    console[method] = (...args) => entries.push({ method, args });
  }
  return {
    entries,
    restore() {
      console.log = original.log;
      console.warn = original.warn;
      console.error = original.error;
    }
  };
}

before(async () => {
  admin = await openAdminClient();
  await fx.resetTestFixtures(admin);
  const env = appDatabaseEnv();
  pool = new Pool({
    host: env.AUTH_DB_HOST,
    port: Number(env.AUTH_DB_PORT),
    database: env.AUTH_DB_NAME,
    user: env.AUTH_DB_USER,
    password: env.AUTH_DB_PASSWORD,
    options: "-c role=" + env.AUTH_DB_ROLE,
    max: 4
  });
});

beforeEach(async () => {
  await admin.query("DELETE FROM public.public_rate_limits");
});

after(async () => {
  try {
    if (admin) await fx.resetTestFixtures(admin);
  } finally {
    if (pool) await pool.end().catch(() => {});
    if (admin) await admin.end().catch(() => {});
  }
});

test("OTP generator returns six digits and test provider receives the code without the service returning it", async () => {
  const provider = new TestOtpProvider();
  const svc = service({ provider });
  const phone = syntheticPhone();
  const beforeCustomers = await admin.query("SELECT count(*)::int AS n FROM public.customers");
  const beforeAccounts = await admin.query("SELECT count(*)::int AS n FROM public.customer_accounts");

  const result = await svc.startRegistration({ phone, ip: "127.0.0.1", userAgent: "synthetic-test" });
  const code = provider.peekCode(result.challengeId);

  assert.match(code, /^[0-9]{6}$/);
  assert.equal(Object.hasOwn(result, "code"), false);
  assert.equal(Object.hasOwn(result, "otp"), false);
  assert.equal(JSON.stringify(result).includes(code), false);
  assert.equal(result.provider, "test");
  assert.ok(new Date(result.expiresAt).getTime() > Date.now());
  assert.ok(result.resendAfterSeconds >= 0);

  const afterCustomers = await admin.query("SELECT count(*)::int AS n FROM public.customers");
  const afterAccounts = await admin.query("SELECT count(*)::int AS n FROM public.customer_accounts");
  assert.equal(afterCustomers.rows[0].n, beforeCustomers.rows[0].n, "OTP start must not create a customer");
  assert.equal(afterAccounts.rows[0].n, beforeAccounts.rows[0].n, "OTP start must not create an account");

  const stored = await admin.query(
    "SELECT phone, code_hash, attempts, provider FROM public.customer_verification_challenges WHERE id=$1",
    [result.challengeId]
  );
  assert.equal(stored.rows[0].phone, phone);
  assert.equal(stored.rows[0].attempts, 0);
  assert.equal(stored.rows[0].provider, "test");
  assert.match(stored.rows[0].code_hash.trim(), /^[0-9a-f]{64}$/);
  assert.notEqual(stored.rows[0].code_hash.trim(), code);
});

test("OTP expiry is enforced", async () => {
  const provider = new TestOtpProvider();
  const svc = service({ provider });
  const started = await svc.startRegistration({ phone: syntheticPhone(), ip: "127.0.0.1" });
  const code = provider.peekCode(started.challengeId);
  await admin.query(
    `UPDATE public.customer_verification_challenges
        SET created_at = now() - interval '20 minutes',
            expires_at = now() - interval '10 minutes'
      WHERE id = $1`,
    [started.challengeId]
  );
  await assert.rejects(
    svc.verifyChallenge({ challengeId: started.challengeId, code, ip: "127.0.0.1" }),
    { code: "CUSTOMER_OTP_INVALID", status: 400 }
  );
});

test("wrong OTP increments attempts and returns a generic error", async () => {
  const provider = new TestOtpProvider();
  const svc = service({ provider });
  const started = await svc.startRegistration({ phone: syntheticPhone(), ip: "127.0.0.1" });
  const code = provider.peekCode(started.challengeId);
  await assert.rejects(
    svc.verifyChallenge({ challengeId: started.challengeId, code: wrongCode(code), ip: "127.0.0.1" }),
    { code: "CUSTOMER_OTP_INVALID", status: 400 }
  );
  const row = await admin.query(
    "SELECT attempts, verified_at, consumed_at FROM public.customer_verification_challenges WHERE id=$1",
    [started.challengeId]
  );
  assert.equal(row.rows[0].attempts, 1);
  assert.equal(row.rows[0].verified_at, null);
  assert.equal(row.rows[0].consumed_at, null);
});

test("the fifth wrong OTP closes the challenge", async () => {
  const provider = new TestOtpProvider();
  const svc = service({ provider });
  const started = await svc.startRegistration({ phone: syntheticPhone(), ip: "127.0.0.1" });
  const code = provider.peekCode(started.challengeId);
  for (let i = 0; i < 5; i++) {
    await assert.rejects(
      svc.verifyChallenge({ challengeId: started.challengeId, code: wrongCode(code), ip: "127.0.0.1" }),
      { code: "CUSTOMER_OTP_INVALID" }
    );
  }
  const row = await admin.query(
    "SELECT attempts, consumed_at FROM public.customer_verification_challenges WHERE id=$1",
    [started.challengeId]
  );
  assert.equal(row.rows[0].attempts, 5);
  assert.ok(row.rows[0].consumed_at);
  await assert.rejects(
    svc.verifyChallenge({ challengeId: started.challengeId, code, ip: "127.0.0.1" }),
    { code: "CUSTOMER_OTP_INVALID" }
  );
});

test("a verified OTP cannot be reused and its ticket is one-time", async () => {
  const provider = new TestOtpProvider();
  const svc = service({ provider });
  const started = await svc.startRegistration({ phone: syntheticPhone(), ip: "127.0.0.1" });
  const code = provider.peekCode(started.challengeId);
  const verified = await svc.verifyChallenge({ challengeId: started.challengeId, code, ip: "127.0.0.1" });
  assert.ok(verified.ticket);
  const ticketRow = await admin.query(
    "SELECT ticket_hash FROM public.customer_verification_challenges WHERE id=$1",
    [started.challengeId]
  );
  assert.notEqual(ticketRow.rows[0].ticket_hash.trim(), verified.ticket);
  assert.match(ticketRow.rows[0].ticket_hash.trim(), /^[0-9a-f]{64}$/);
  await assert.rejects(
    svc.verifyChallenge({ challengeId: started.challengeId, code, ip: "127.0.0.1" }),
    { code: "CUSTOMER_OTP_INVALID" }
  );
  const consumed = await svc.consumeVerificationTicket({ ticket: verified.ticket, purpose: "registration" });
  assert.equal(consumed.challengeId, started.challengeId);
  await assert.rejects(
    svc.consumeVerificationTicket({ ticket: verified.ticket, purpose: "registration" }),
    { code: "CUSTOMER_VERIFICATION_TICKET_INVALID" }
  );
});

test("OTP resend cooldown blocks an immediate second send", async () => {
  const provider = new TestOtpProvider();
  const svc = service({ provider, config: { otpCooldownSeconds: 60 } });
  const phone = syntheticPhone();
  await svc.startRegistration({ phone, ip: "127.0.0.1" });
  await assert.rejects(
    svc.startRegistration({ phone, ip: "127.0.0.1" }),
    { code: "CUSTOMER_AUTH_RATE_LIMITED", status: 429 }
  );
});

test("per-phone OTP send rate limit is enforced", async () => {
  const provider = new TestOtpProvider();
  const svc = service({ provider, config: { sendPhoneLimit: 2, sendIpLimit: 100 } });
  const phone = syntheticPhone();
  await svc.startRegistration({ phone, ip: "127.0.0.1" });
  await svc.startRegistration({ phone, ip: "127.0.0.2" });
  await assert.rejects(
    svc.startRegistration({ phone, ip: "127.0.0.3" }),
    { code: "CUSTOMER_AUTH_RATE_LIMITED", status: 429 }
  );
});

test("per-IP OTP send rate limit is enforced", async () => {
  const provider = new TestOtpProvider();
  const svc = service({ provider, config: { sendPhoneLimit: 100, sendIpLimit: 2 } });
  await svc.startRegistration({ phone: syntheticPhone(), ip: "127.0.0.9" });
  await svc.startRegistration({ phone: syntheticPhone(), ip: "127.0.0.9" });
  await assert.rejects(
    svc.startRegistration({ phone: syntheticPhone(), ip: "127.0.0.9" }),
    { code: "CUSTOMER_AUTH_RATE_LIMITED", status: 429 }
  );
});

test("password hashing uses Argon2id and enforces the 12-character minimum", async () => {
  await assert.rejects(hashPassword("short-pass"), { code: "CUSTOMER_AUTH_PASSWORD_POLICY", status: 400 });
  const hash = await hashPassword("correct horse battery staple");
  assert.match(hash, /^\$argon2id\$/);
  assert.equal(await verifyPassword(hash, "correct horse battery staple"), true);
  assert.equal(await verifyPassword(hash, "wrong password"), false);
});

test("login creates a hashed session token and CSRF token, then logout revokes it", async () => {
  const account = await createAccount();
  const svc = service();
  const session = await svc.login({
    phone: account.phone,
    password: account.password,
    ip: "127.0.0.1",
    userAgent: "synthetic-test"
  });
  assert.ok(session.token);
  assert.ok(session.csrf);

  const stored = await admin.query(
    "SELECT token_hash, csrf_hash FROM public.customer_sessions WHERE id=$1",
    [session.id]
  );
  assert.equal(stored.rows[0].token_hash.trim(), crypto.createHash("sha256").update(session.token).digest("hex"));
  assert.equal(stored.rows[0].csrf_hash.trim(), crypto.createHash("sha256").update(session.csrf).digest("hex"));

  const loaded = await svc.getSession(sessionRequest(session.token));
  assert.equal(loaded.id, session.id);
  assert.equal(loaded.customerId, account.id);
  assert.equal(svc.verifyCsrf(loaded, { headers: { "x-customer-csrf-token": session.csrf } }), true);
  assert.equal(svc.verifyCsrf(loaded, { headers: { "x-customer-csrf-token": "wrong" } }), false);

  assert.equal(await svc.logout(loaded), true);
  assert.equal(await svc.getSession(sessionRequest(session.token)), null);
});

test("invalid password and unknown phone produce generic login failures", async () => {
  const account = await createAccount();
  const svc = service();
  await assert.rejects(
    svc.login({ phone: account.phone, password: "wrong password", ip: "127.0.0.1" }),
    { code: "CUSTOMER_AUTH_INVALID_CREDENTIALS", status: 401 }
  );
  await assert.rejects(
    svc.login({ phone: syntheticPhone(), password: PASSWORD, ip: "127.0.0.1" }),
    { code: "CUSTOMER_AUTH_INVALID_CREDENTIALS", status: 401 }
  );
});

test("login finds a legacy raw phone format through the normalized key", async () => {
  const canonical = syntheticPhone();
  const legacy = "8" + canonical.slice(2);
  const account = await createAccount({ phone: legacy, phoneNormalized: canonical });
  const svc = service();
  const session = await svc.login({ phone: canonical, password: account.password, ip: "127.0.0.1" });
  assert.ok(session.token);
  assert.equal(session.customerId, account.id);
});

test("session expiry is enforced", async () => {
  const account = await createAccount();
  const svc = service();
  const session = await svc.login({ phone: account.phone, password: account.password, ip: "127.0.0.1" });
  await admin.query(
    `UPDATE public.customer_sessions
        SET created_at = now() - interval '2 hours',
            expires_at = now() - interval '1 hour'
      WHERE id = $1`,
    [session.id]
  );
  assert.equal(await svc.getSession(sessionRequest(session.token)), null);
});

test("buyer cookies are separate from staff cookies and carry required flags", async () => {
  assert.notEqual(SESSION_COOKIE, staffAuth.SESSION_COOKIE);
  assert.notEqual(CSRF_COOKIE, staffAuth.CSRF_COOKIE);

  const sessionCookie = customerSessionCookie("buyer-token", 3600, { secure: true });
  assert.match(sessionCookie, /^nissomarket_customer_session=/);
  assert.match(sessionCookie, /HttpOnly/);
  assert.match(sessionCookie, /Secure/);
  assert.match(sessionCookie, /SameSite=Lax/);
  assert.equal(/Domain=/i.test(sessionCookie), false);

  const csrfCookie = customerCsrfCookie("buyer-csrf", 3600, { secure: true });
  assert.match(csrfCookie, /^nissomarket_customer_csrf=/);
  assert.equal(/HttpOnly/.test(csrfCookie), false);
  assert.match(csrfCookie, /Secure/);
  assert.match(csrfCookie, /SameSite=Strict/);

  const parsed = parseCustomerCookies({
    headers: { cookie: `nissomarket_session=staff; nissomarket_csrf=staff; ${SESSION_COOKIE}=buyer-token` }
  });
  assert.deepEqual(parsed, { [SESSION_COOKIE]: "buyer-token" });
});

test("staff cookies do not authorize a buyer session", async () => {
  const svc = service();
  const result = await svc.getSession({
    headers: { cookie: "nissomarket_session=staff-token; nissomarket_csrf=staff-csrf" }
  });
  assert.equal(result, null);
});

test("test OTP provider fails closed outside test mode", () => {
  const originalAuthMode = process.env.CUSTOMER_AUTH_MODE;
  const originalNodeEnv = process.env.NODE_ENV;
  try {
    process.env.CUSTOMER_AUTH_MODE = "production";
    process.env.NODE_ENV = "production";
    assert.throws(() => new TestOtpProvider(), {
      name: "CustomerOtpProviderError",
      code: "CUSTOMER_OTP_TEST_MODE_FORBIDDEN"
    });
  } finally {
    if (originalAuthMode === undefined) delete process.env.CUSTOMER_AUTH_MODE;
    else process.env.CUSTOMER_AUTH_MODE = originalAuthMode;
    if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalNodeEnv;
  }
});

test("test OTP provider cannot be enabled in production even if mode is test", () => {
  const originalAuthMode = process.env.CUSTOMER_AUTH_MODE;
  const originalOtpMode = process.env.CUSTOMER_AUTH_OTP_MODE;
  const originalNodeEnv = process.env.NODE_ENV;
  try {
    process.env.CUSTOMER_AUTH_MODE = "test";
process.env.NODE_ENV = "test";
    process.env.CUSTOMER_AUTH_OTP_MODE = "test";
    process.env.NODE_ENV = "production";
    assert.throws(() => new TestOtpProvider(), {
      name: "CustomerOtpProviderError",
      code: "CUSTOMER_OTP_TEST_MODE_FORBIDDEN"
    });
    const provider = createOtpProviderFromEnv();
    assert.equal(provider.enabled, false);
    assert.equal(provider.name, "disabled");
  } finally {
    if (originalAuthMode === undefined) delete process.env.CUSTOMER_AUTH_MODE;
    else process.env.CUSTOMER_AUTH_MODE = originalAuthMode;
    if (originalOtpMode === undefined) delete process.env.CUSTOMER_AUTH_OTP_MODE;
    else process.env.CUSTOMER_AUTH_OTP_MODE = originalOtpMode;
    if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalNodeEnv;
  }
});

test("disabled provider keeps registration and recovery off", async () => {
  const svc = service({ provider: new DisabledOtpProvider() });
  await assert.rejects(
    svc.startRegistration({ phone: syntheticPhone(), ip: "127.0.0.1" }),
    { code: "CUSTOMER_AUTH_DISABLED", status: 503 }
  );
  await assert.rejects(
    svc.startRecovery({ phone: syntheticPhone(), ip: "127.0.0.1" }),
    { code: "CUSTOMER_AUTH_DISABLED", status: 503 }
  );
});

test("password login remains available while the OTP provider is disabled", async () => {
  const account = await createAccount();
  const svc = new CustomerAuthService({
    pool,
    provider: new DisabledOtpProvider(),
    otpSecret: "",
    rateLimitSecret: RATE_SECRET,
    config: baseConfig()
  });
  const session = await svc.login({
    phone: account.phone,
    password: account.password,
    ip: "127.0.0.1",
    userAgent: "synthetic-test"
  });
  assert.ok(session.token);
  assert.ok(session.csrf);
});

test("registration and recovery flags are fail-closed by default", async () => {
  const svc = new CustomerAuthService({
    pool,
    provider: new TestOtpProvider(),
    otpSecret: OTP_SECRET,
    rateLimitSecret: RATE_SECRET,
    config: baseConfig()
  });
  await assert.rejects(
    svc.startRegistration({ phone: syntheticPhone(), ip: "127.0.0.1" }),
    { code: "CUSTOMER_AUTH_DISABLED", status: 503 }
  );
  await assert.rejects(
    svc.startRecovery({ phone: syntheticPhone(), ip: "127.0.0.1" }),
    { code: "CUSTOMER_AUTH_DISABLED", status: 503 }
  );
});

test("test provider factory is disabled by default", () => {
  const original = process.env.CUSTOMER_AUTH_OTP_MODE;
  try {
    delete process.env.CUSTOMER_AUTH_OTP_MODE;
    const provider = createOtpProviderFromEnv();
    assert.equal(provider.enabled, false);
    assert.equal(provider.name, "disabled");
  } finally {
    if (original === undefined) delete process.env.CUSTOMER_AUTH_OTP_MODE;
    else process.env.CUSTOMER_AUTH_OTP_MODE = original;
  }
});

test("OTP and session tokens are not written to logs", async () => {
  const provider = new TestOtpProvider();
  const svc = service({ provider });
  const capture = captureConsole();
  let code;
  let ticket;
  let session;
  try {
    const started = await svc.startRegistration({ phone: syntheticPhone(), ip: "127.0.0.1" });
    code = provider.peekCode(started.challengeId);
    const verified = await svc.verifyChallenge({ challengeId: started.challengeId, code, ip: "127.0.0.1" });
    ticket = verified.ticket;
    const account = await createAccount();
    session = await svc.login({ phone: account.phone, password: account.password, ip: "127.0.0.1" });
  } finally {
    capture.restore();
  }
  const serialized = JSON.stringify(capture.entries);
  assert.equal(serialized.includes(code), false, "OTP must not appear in logs");
  assert.equal(serialized.includes(ticket), false, "ticket must not appear in logs");
  assert.equal(serialized.includes(session.token), false, "session token must not appear in logs");
  assert.equal(serialized.includes(session.csrf), false, "CSRF token must not appear in logs");
});

test("new buyer credential tables are isolated from the catalog role", async () => {
  const env = appDatabaseEnv();
  const catalog = new Pool({
    host: env.CATALOG_DB_HOST,
    port: Number(env.CATALOG_DB_PORT),
    database: env.CATALOG_DB_NAME,
    user: env.CATALOG_DB_USER,
    password: env.CATALOG_DB_PASSWORD,
    options: "-c role=" + env.CATALOG_DB_ROLE,
    max: 1
  });
  try {
    await assert.rejects(
      catalog.query("SELECT 1 FROM public.customer_accounts"),
      /permission denied/
    );
    await assert.rejects(
      catalog.query("SELECT 1 FROM public.customer_sessions"),
      /permission denied/
    );
  } finally {
    await catalog.end();
  }
});

test("customer_order_claims is compatibility-only and customer_auth_events is absent", async () => {
  const claims = await admin.query("SELECT to_regclass('public.customer_order_claims') AS t");
  assert.equal(claims.rows[0].t, "customer_order_claims");
  const events = await admin.query("SELECT to_regclass('public.customer_auth_events') AS t");
  assert.equal(events.rows[0].t, null);
});

test("generateOtp returns random-looking six-digit values", () => {
  const values = new Set();
  for (let i = 0; i < 100; i++) {
    const value = generateOtp();
    assert.match(value, /^[0-9]{6}$/);
    values.add(value);
  }
  assert.ok(values.size > 1);
});

test("CustomerAuthError carries API-compatible status", () => {
  const error = new CustomerAuthError("CUSTOMER_AUTH_DISABLED", "disabled", 503);
  assert.equal(error.status, 503);
  assert.equal(error.code, "CUSTOMER_AUTH_DISABLED");
  assert.equal(error.name, "CustomerAuthError");
});

test("buyer profile reads and updates only the account display name", async () => {
  const account = await createAccount();
  await admin.query(
    "UPDATE public.customers SET full_name='Legacy Profile Name', email='legacy@example.invalid' WHERE id=$1",
    [account.id]
  );
  const svc = service();
  const before = await svc.getBuyerProfile(account.id);
  assert.equal(before.displayName, "Synthetic Buyer");
  assert.equal(before.phone, account.phone);
  assert.equal(before.phoneVerified, true);
  assert.ok(before.createdAt);
  assert.equal(Object.prototype.hasOwnProperty.call(before, "customerId"), false);

  const updated = await svc.updateBuyerDisplayName(account.id, "Updated Account Name");
  assert.equal(updated.displayName, "Updated Account Name");
  const legacy = await admin.query(
    "SELECT c.full_name, c.email, c.phone, c.phone_normalized FROM public.customers c WHERE c.id=$1",
    [account.id]
  );
  assert.deepEqual(legacy.rows[0], {
    full_name: "Legacy Profile Name",
    email: "legacy@example.invalid",
    phone: account.phone,
    phone_normalized: account.phone
  });
  await assert.rejects(
    svc.updateBuyerDisplayName(account.id, "x"),
    { status: 400, code: "CUSTOMER_AUTH_NAME_POLICY" }
  );
  for (const invalid of ["", "   ", null, {}, { nested: "name" }, [], 123, true]) {
    await assert.rejects(
      svc.updateBuyerDisplayName(account.id, invalid),
      { status: 400, code: "CUSTOMER_AUTH_NAME_POLICY" }
    );
  }
  const unchanged = await admin.query(
    "SELECT display_name FROM public.customer_accounts WHERE customer_id=$1",
    [account.id]
  );
  assert.equal(unchanged.rows[0].display_name, "Updated Account Name");
});
