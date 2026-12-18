"use strict";

process.env.CUSTOMER_AUTH_MODE = "test";
process.env.NODE_ENV = "test";

const { before, after, beforeEach, test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { Pool } = require("pg");

const { openAdminClient, appDatabaseEnv } = require("../support/test-db");
const { beginHold, waitForLockWaiters, releaseHold, warmPool } = require("../support/concurrency");
const fx = require("../support/fixtures");
const {
  SESSION_COOKIE,
  CustomerAuthError,
  CustomerAuthService,
  hashPassword,
  verifyPassword
} = require("../../customer-auth");
const { TestOtpProvider } = require("../../customer-otp-provider");
const { normalizeKzMobilePhone } = require("../../phone-utils");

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
    completionIpLimit: 100,
    ...overrides
  };
}

function makeService({ provider = new TestOtpProvider(), config = {}, registrationEnabled = true, recoveryEnabled = true } = {}) {
  return new CustomerAuthService({
    pool,
    provider,
    otpSecret: OTP_SECRET,
    rateLimitSecret: RATE_SECRET,
    registrationEnabled,
    recoveryEnabled,
    config: baseConfig(config)
  });
}

async function createAccount({ phone = syntheticPhone(), phoneNormalized = phone, fullName = "Synthetic Buyer", email = null } = {}) {
  const hash = await hashPassword(PASSWORD);
  const customer = await admin.query(
    `INSERT INTO public.customers(phone, full_name, email, phone_normalized, phone_normalized_state)
     VALUES ($1,$2,$3,$4,'supported') RETURNING id`,
    [phone, fullName, email, phoneNormalized]
  );
  const customerId = customer.rows[0].id;
  await admin.query(
    `INSERT INTO public.customer_accounts(customer_id, password_hash, phone_verified_at, display_name)
     VALUES ($1,$2,now(),$3)`,
    [customerId, hash, fullName]
  );
  return { id: customerId, phone: phoneNormalized, legacyPhone: phone, password: PASSWORD, name: fullName };
}

async function createLegacyCustomer({ phone, phoneNormalized, fullName = "Legacy Name", email = "legacy@example.invalid" }) {
  const result = await admin.query(
    `INSERT INTO public.customers(phone, full_name, email, phone_normalized, phone_normalized_state)
     VALUES ($1,$2,$3,$4,'supported') RETURNING id`,
    [phone, fullName, email, phoneNormalized]
  );
  return result.rows[0].id;
}

async function addLegacyAddress(customerId) {
  await admin.query(
    "INSERT INTO public.customer_addresses(customer_id, city, street, house) VALUES ($1,$2,$3,$4)",
    [customerId, "Synthetic City", "Synthetic Street", "1"]
  );
}

async function addOldOrder(customerId, phone) {
  const order = await admin.query(
    `INSERT INTO public.orders
       (store_id, order_number, customer_id, fulfillment_type, currency,
        subtotal_minor, total_minor, item_count, customer_name, customer_phone, idempotency_key)
     VALUES ($1,$2,$3,'pickup','KZT',100,100,0,'Legacy Order',$4,$5)
     RETURNING id`,
    [fx.STORE_ID, "OLD-" + crypto.randomUUID(), customerId, phone, "legacy-" + crypto.randomUUID()]
  );
  return order.rows[0].id;
}

function sessionRequest(token) {
  return { headers: { cookie: `${SESSION_COOKIE}=${encodeURIComponent(token)}` } };
}

async function startAndVerify(svc, provider, phone, purpose = "registration") {
  const started = purpose === "recovery"
    ? await svc.startRecovery({ phone, ip: "127.0.0.1", userAgent: "synthetic-test" })
    : await svc.startRegistration({ phone, ip: "127.0.0.1", userAgent: "synthetic-test" });
  const code = provider.peekCode(started.challengeId);
  const verified = await svc.verifyChallenge({ challengeId: started.challengeId, code, ip: "127.0.0.1" });
  return { started, code, ticket: verified.ticket };
}

function faultingPool(base, pattern) {
  return {
    connect: async () => {
      const client = await base.connect();
      return {
        query: async (sql, params) => {
          if (String(sql).includes(pattern)) throw new Error("FAULT_INJECTED");
          return client.query(sql, params);
        },
        release: () => client.release()
      };
    },
    query: (...args) => base.query(...args)
  };
}

async function registrationWithFault(pattern) {
  const provider = new TestOtpProvider();
  const svc = makeService({ provider });
  const phone = syntheticPhone();
  const flow = await startAndVerify(svc, provider, phone);
  const broken = new CustomerAuthService({
    pool: faultingPool(pool, pattern),
    provider,
    otpSecret: OTP_SECRET,
    rateLimitSecret: RATE_SECRET,
    registrationEnabled: true,
    recoveryEnabled: true,
    config: baseConfig()
  });
  await assert.rejects(
    broken.completeRegistration({
      ticket: flow.ticket,
      password: PASSWORD,
      name: "Synthetic New Buyer",
      consents: { personalData: true },
      ip: "127.0.0.1"
    })
  );
  const row = await admin.query(
    `SELECT
       (SELECT count(*)::int FROM public.customers WHERE phone_normalized=$1) AS customers,
       (SELECT count(*)::int FROM public.customer_accounts a JOIN public.customers c ON c.id=a.customer_id WHERE c.phone_normalized=$1) AS accounts,
       (SELECT count(*)::int FROM public.customer_consents cc JOIN public.customers c ON c.id=cc.customer_id WHERE c.phone_normalized=$1) AS consents,
       (SELECT count(*)::int FROM public.customer_sessions s JOIN public.customers c ON c.id=s.customer_id WHERE c.phone_normalized=$1) AS sessions,
       (SELECT consumed_at FROM public.customer_verification_challenges WHERE id=$2) AS consumed_at`,
    [phone, flow.started.challengeId]
  );
  assert.equal(row.rows[0].customers, 0, pattern);
  assert.equal(row.rows[0].accounts, 0, pattern);
  assert.equal(row.rows[0].consents, 0, pattern);
  assert.equal(row.rows[0].sessions, 0, pattern);
  assert.equal(row.rows[0].consumed_at, null, pattern);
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
    max: 6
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

test("completeRegistration creates customer, account, consents and a session atomically", async () => {
  const provider = new TestOtpProvider();
  const svc = makeService({ provider });
  const phone = syntheticPhone();
  const flow = await startAndVerify(svc, provider, phone);

  const completed = await svc.completeRegistration({
    ticket: flow.ticket,
    password: PASSWORD,
    name: "Synthetic Registered Buyer",
    consents: { personalData: true, marketing: false, whatsappNotifications: false },
    ip: "127.0.0.1",
    userAgent: "synthetic-test"
  });
  assert.ok(completed.customerId);
  assert.ok(completed.session.token);

  const customer = await admin.query(
    "SELECT phone, phone_normalized, phone_normalized_state, full_name FROM public.customers WHERE id=$1",
    [completed.customerId]
  );
  assert.equal(customer.rows[0].phone, phone);
  assert.equal(customer.rows[0].phone_normalized, phone);
  assert.equal(customer.rows[0].phone_normalized_state, "supported");
  assert.equal(customer.rows[0].full_name, "Synthetic Registered Buyer");

  const account = await admin.query(
    "SELECT display_name, phone_verified_at, status FROM public.customer_accounts WHERE customer_id=$1",
    [completed.customerId]
  );
  assert.equal(account.rows[0].display_name, "Synthetic Registered Buyer");
  assert.ok(account.rows[0].phone_verified_at);
  assert.equal(account.rows[0].status, "active");

  const consents = await admin.query(
    "SELECT consent_type, granted, source, policy_version FROM public.customer_consents WHERE customer_id=$1 ORDER BY consent_type",
    [completed.customerId]
  );
  assert.equal(consents.rows.length, 3);
  assert.ok(consents.rows.every((row) => row.source === "account"));
  assert.ok(consents.rows.every((row) => row.policy_version));
  assert.equal(consents.rows.find((row) => row.consent_type === "personal_data").granted, true);
  assert.equal(consents.rows.find((row) => row.consent_type === "marketing").granted, false);

  const session = await svc.getSession(sessionRequest(completed.session.token));
  assert.equal(session.customerId, completed.customerId);
  assert.equal(session.customer.phone, phone);
  assert.equal(session.customer.displayName, "Synthetic Registered Buyer");
  assert.equal("fullName" in session.customer, false);

  const challenge = await admin.query(
    "SELECT consumed_at FROM public.customer_verification_challenges WHERE id=$1",
    [flow.started.challengeId]
  );
  assert.ok(challenge.rows[0].consumed_at);

  const login = await svc.login({ phone, password: PASSWORD, ip: "127.0.0.1" });
  assert.ok(login.token);
});

test("completeRegistration attaches a unique legacy customer without rewriting legacy profile data", async () => {
  const provider = new TestOtpProvider();
  const svc = makeService({ provider });
  const canonical = syntheticPhone();
  const legacyPhone = "8" + canonical.slice(2);
  const customerId = await createLegacyCustomer({ phone: legacyPhone, phoneNormalized: canonical });
  await addLegacyAddress(customerId);
  const oldOrderId = await addOldOrder(customerId, legacyPhone);
  const beforeCount = await admin.query("SELECT count(*)::int AS n FROM public.customers");
  const flow = await startAndVerify(svc, provider, canonical);
  const completed = await svc.completeRegistration({
    ticket: flow.ticket,
    password: PASSWORD,
    name: "New Buyer Name",
    consents: { personalData: true },
    ip: "127.0.0.1"
  });

  assert.equal(completed.customerId, customerId);
  const customer = await admin.query(
    "SELECT phone, phone_normalized, full_name, email FROM public.customers WHERE id=$1",
    [customerId]
  );
  assert.equal(customer.rows[0].phone, legacyPhone);
  assert.equal(customer.rows[0].phone_normalized, canonical);
  assert.equal(customer.rows[0].full_name, "Legacy Name");
  assert.equal(customer.rows[0].email, "legacy@example.invalid");
  const afterCount = await admin.query("SELECT count(*)::int AS n FROM public.customers");
  assert.equal(afterCount.rows[0].n, beforeCount.rows[0].n);

  const account = await admin.query("SELECT display_name FROM public.customer_accounts WHERE customer_id=$1", [customerId]);
  assert.equal(account.rows[0].display_name, "New Buyer Name");
  const address = await admin.query("SELECT account_id FROM public.customer_addresses WHERE customer_id=$1", [customerId]);
  assert.ok(address.rows.length > 0);
  assert.ok(address.rows.every((row) => row.account_id === null));

  const claims = await admin.query("SELECT count(*)::int AS n FROM public.customer_order_claims WHERE order_id=$1", [oldOrderId]);
  assert.equal(claims.rows[0].n, 0);

  const session = await svc.getSession(sessionRequest(completed.session.token));
  assert.equal(session.customer.displayName, "New Buyer Name");
  assert.equal(session.customer.phone, canonical);
  assert.equal("fullName" in session.customer, false);
});

test("multiple normalized customer matches reject registration without creating an account", async () => {
  const provider = new TestOtpProvider();
  const svc = makeService({ provider });
  const canonical = syntheticPhone();
  const flow = await startAndVerify(svc, provider, canonical);
  await createLegacyCustomer({ phone: "8" + canonical.slice(2), phoneNormalized: canonical });
  await createLegacyCustomer({ phone: canonical.slice(1), phoneNormalized: canonical });
  await assert.rejects(
    svc.completeRegistration({
      ticket: flow.ticket,
      password: PASSWORD,
      name: "Synthetic Buyer",
      consents: { personalData: true },
      ip: "127.0.0.1"
    }),
    { code: "CUSTOMER_REGISTRATION_CONFLICT", status: 409 }
  );
  const accountCount = await admin.query(
    "SELECT count(*)::int AS n FROM public.customer_accounts a JOIN public.customers c ON c.id=a.customer_id WHERE c.phone_normalized=$1",
    [canonical]
  );
  assert.equal(accountCount.rows[0].n, 0);
  const challenge = await admin.query(
    "SELECT consumed_at FROM public.customer_verification_challenges WHERE id=$1",
    [flow.started.challengeId]
  );
  assert.equal(challenge.rows[0].consumed_at, null);
});

test("an existing buyer account rejects a duplicate registration", async () => {
  const provider = new TestOtpProvider();
  const svc = makeService({ provider });
  const account = await createAccount();
  const flow = await startAndVerify(svc, provider, account.phone);
  await assert.rejects(
    svc.completeRegistration({
      ticket: flow.ticket,
      password: PASSWORD,
      name: "Another Name",
      consents: { personalData: true },
      ip: "127.0.0.1"
    }),
    { code: "CUSTOMER_REGISTRATION_CONFLICT", status: 409 }
  );
  const accounts = await admin.query("SELECT count(*)::int AS n FROM public.customer_accounts WHERE customer_id=$1", [account.id]);
  assert.equal(accounts.rows[0].n, 1);
  const sessions = await admin.query("SELECT count(*)::int AS n FROM public.customer_sessions WHERE customer_id=$1", [account.id]);
  assert.equal(sessions.rows[0].n, 0);
});

test("incomplete phone backfill blocks registration at start and at completion", async () => {
  const provider = new TestOtpProvider();
  const svc = makeService({ provider });
  const pendingPhone = syntheticPhone();
  try {
    const inserted = await admin.query(
      `INSERT INTO public.customers(phone, full_name)
       VALUES ($1,'Pending Backfill') RETURNING id`,
      [pendingPhone]
    );
    await assert.rejects(
      svc.startRegistration({ phone: syntheticPhone(), ip: "127.0.0.1" }),
      { code: "CUSTOMER_REGISTRATION_NOT_READY", status: 503 }
    );
    await admin.query("DELETE FROM public.customers WHERE id=$1", [inserted.rows[0].id]);

    const flow = await startAndVerify(svc, provider, syntheticPhone());
    const inserted2 = await admin.query(
      `INSERT INTO public.customers(phone, full_name)
       VALUES ($1,'Pending Backfill 2') RETURNING id`,
      [syntheticPhone()]
    );
    await assert.rejects(
      svc.completeRegistration({
        ticket: flow.ticket,
        password: PASSWORD,
        name: "Synthetic Buyer",
        consents: { personalData: true },
        ip: "127.0.0.1"
      }),
      { code: "CUSTOMER_REGISTRATION_NOT_READY", status: 503 }
    );
    const challenge = await admin.query(
      "SELECT consumed_at FROM public.customer_verification_challenges WHERE id=$1",
      [flow.started.challengeId]
    );
    assert.equal(challenge.rows[0].consumed_at, null);
    await admin.query("DELETE FROM public.customers WHERE id=$1", [inserted2.rows[0].id]);
  } finally {
    await admin.query("DELETE FROM public.customers WHERE full_name LIKE 'Pending Backfill%'");
  }
});

test("a verification ticket cannot be reused", async () => {
  const provider = new TestOtpProvider();
  const svc = makeService({ provider });
  const flow = await startAndVerify(svc, provider, syntheticPhone());
  const first = await svc.completeRegistration({
    ticket: flow.ticket,
    password: PASSWORD,
    name: "Synthetic Buyer",
    consents: { personalData: true },
    ip: "127.0.0.1"
  });
  await assert.rejects(
    svc.completeRegistration({
      ticket: flow.ticket,
      password: PASSWORD,
      name: "Synthetic Buyer",
      consents: { personalData: true },
      ip: "127.0.0.1"
    }),
    { code: "CUSTOMER_VERIFICATION_TICKET_INVALID", status: 400 }
  );
  const sessions = await admin.query("SELECT count(*)::int AS n FROM public.customer_sessions WHERE customer_id=$1", [first.customerId]);
  assert.equal(sessions.rows[0].n, 1);
});

test("parallel completeRegistration requests create exactly one account and session", async () => {
  const provider = new TestOtpProvider();
  const svc = makeService({ provider });
  const phone = syntheticPhone();
  const flow = await startAndVerify(svc, provider, phone);
  const payload = {
    ticket: flow.ticket,
    password: PASSWORD,
    name: "Concurrent Buyer",
    consents: { personalData: true },
    ip: "127.0.0.1"
  };
  await warmPool(pool, 2);
  await beginHold(
    admin,
    "SELECT id FROM public.customer_verification_challenges WHERE id=$1 FOR UPDATE",
    [flow.started.challengeId]
  );
  const resultsPromise = Promise.allSettled([
    svc.completeRegistration(payload),
    svc.completeRegistration(payload)
  ]);
  try {
    await waitForLockWaiters(admin, 2);
  } finally {
    await releaseHold(admin);
  }
  const results = await resultsPromise;
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(results.filter((r) => r.status === "rejected").length, 1);
  const customer = await admin.query("SELECT id FROM public.customers WHERE phone_normalized=$1", [phone]);
  assert.equal(customer.rows.length, 1);
  const accounts = await admin.query("SELECT count(*)::int AS n FROM public.customer_accounts WHERE customer_id=$1", [customer.rows[0].id]);
  assert.equal(accounts.rows[0].n, 1);
  const sessions = await admin.query("SELECT count(*)::int AS n FROM public.customer_sessions WHERE customer_id=$1", [customer.rows[0].id]);
  assert.equal(sessions.rows[0].n, 1);
});

test("transaction failure at each registration step leaves no partial state or consumed ticket", async () => {
  for (const pattern of [
    "INSERT INTO public.customers",
    "INSERT INTO public.customer_accounts",
    "INSERT INTO public.customer_consents",
    "UPDATE public.customer_verification_challenges",
    "INSERT INTO public.customer_sessions"
  ]) {
    await registrationWithFault(pattern);
  }
});

test("a newer OTP invalidates an older verified ticket", async () => {
  const provider = new TestOtpProvider();
  const svc = makeService({ provider });
  const phone = syntheticPhone();
  const first = await startAndVerify(svc, provider, phone);
  await svc.startRegistration({ phone, ip: "127.0.0.1" });
  const active = await admin.query(
    "SELECT count(*)::int AS n FROM public.customer_verification_challenges WHERE phone=$1 AND purpose='registration' AND consumed_at IS NULL",
    [phone]
  );
  assert.equal(active.rows[0].n, 1);
  await assert.rejects(
    svc.completeRegistration({
      ticket: first.ticket,
      password: PASSWORD,
      name: "Synthetic Buyer",
      consents: { personalData: true },
      ip: "127.0.0.1"
    }),
    { code: "CUSTOMER_VERIFICATION_TICKET_INVALID", status: 400 }
  );
});

test("parallel OTP start requests leave exactly one active challenge", async () => {
  const provider = new TestOtpProvider();
  const svc = makeService({ provider });
  const phone = syntheticPhone();
  await warmPool(pool, 2);
  await beginHold(
    admin,
    "SELECT pg_advisory_xact_lock(hashtextextended($1,0))",
    [`customer-otp-start:registration:${phone}`]
  );
  const resultsPromise = Promise.allSettled([
    svc.startRegistration({ phone, ip: "127.0.0.1" }),
    svc.startRegistration({ phone, ip: "127.0.0.1" })
  ]);
  try {
    await waitForLockWaiters(admin, 2);
  } finally {
    await releaseHold(admin);
  }
  const results = await resultsPromise;
  assert.equal(results.every((r) => r.status === "fulfilled"), true);
  const active = await admin.query(
    "SELECT count(*)::int AS n FROM public.customer_verification_challenges WHERE phone=$1 AND purpose='registration' AND consumed_at IS NULL",
    [phone]
  );
  assert.equal(active.rows[0].n, 1);
});

test("duplicate normalized phone blocks OTP start before provider send, including concurrent starts", async () => {
  const phone = syntheticPhone();
  await createLegacyCustomer({ phone: "8" + phone.slice(2), phoneNormalized: phone, fullName: "Start Duplicate A" });
  await createLegacyCustomer({ phone, phoneNormalized: phone, fullName: "Start Duplicate B" });
  const sent = [];
  const provider = {
    name: "spy",
    enabled: true,
    async send(job) {
      sent.push(job);
      return { provider: "spy", messageId: "synthetic-message" };
    }
  };
  const svc = makeService({ provider });
  const customersBefore = await admin.query(
    "SELECT count(*)::int AS n FROM public.customers WHERE phone_normalized=$1",
    [phone]
  );
  const single = await svc.startRegistration({ phone, ip: "127.0.0.1" });
  assert.ok(single.challengeId);
  assert.equal(single.purpose, "registration");
  const results = await Promise.allSettled([
    svc.startRegistration({ phone, ip: "127.0.0.1" }),
    svc.startRegistration({ phone, ip: "127.0.0.1" })
  ]);
  assert.equal(results.every((r) => r.status === "fulfilled"), true);
  assert.equal(sent.length, 0);
  const challenges = await admin.query(
    "SELECT count(*)::int AS n FROM public.customer_verification_challenges WHERE phone=$1",
    [phone]
  );
  assert.equal(challenges.rows[0].n, 0);
  const customersAfter = await admin.query(
    "SELECT count(*)::int AS n FROM public.customers WHERE phone_normalized=$1",
    [phone]
  );
  assert.equal(customersAfter.rows[0].n, customersBefore.rows[0].n);

  const uniquePhone = syntheticPhone();
  const unique = await svc.startRegistration({ phone: uniquePhone, ip: "127.0.0.1" });
  assert.ok(unique.challengeId);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].phone, uniquePhone);

  const limitedPhone = syntheticPhone();
  await createLegacyCustomer({ phone: "8" + limitedPhone.slice(2), phoneNormalized: limitedPhone, fullName: "Rate Duplicate A" });
  await createLegacyCustomer({ phone: limitedPhone, phoneNormalized: limitedPhone, fullName: "Rate Duplicate B" });
  const limitedSent = [];
  const limitedSvc = makeService({
    provider: {
      name: "spy",
      enabled: true,
      async send(job) { limitedSent.push(job); return { provider: "spy", messageId: "synthetic-message" }; }
    },
    config: { sendPhoneLimit: 1, sendIpLimit: 100 }
  });
  const limitedFirst = await limitedSvc.startRegistration({ phone: limitedPhone, ip: "127.0.0.1" });
  assert.ok(limitedFirst.challengeId);
  await assert.rejects(
    limitedSvc.startRegistration({ phone: limitedPhone, ip: "127.0.0.1" }),
    { code: "CUSTOMER_AUTH_RATE_LIMITED", status: 429 }
  );
  assert.equal(limitedSent.length, 0);
});

test("completion rate limit is shared across independent service instances", async () => {
  const env = appDatabaseEnv();
  const makePool = () => new Pool({
    host: env.AUTH_DB_HOST,
    port: Number(env.AUTH_DB_PORT),
    database: env.AUTH_DB_NAME,
    user: env.AUTH_DB_USER,
    password: env.AUTH_DB_PASSWORD,
    options: "-c role=" + env.AUTH_DB_ROLE
  });
  const pools = [makePool(), makePool()];
  const services = pools.map((authPool) => new CustomerAuthService({
    pool: authPool,
    provider: new TestOtpProvider(),
    otpSecret: OTP_SECRET,
    rateLimitSecret: RATE_SECRET,
    registrationEnabled: true,
    recoveryEnabled: true,
    config: baseConfig({ completionIpLimit: 2 })
  }));
  const payload = {
    ticket: "m".repeat(43),
    password: PASSWORD,
    name: "Multi Instance Buyer",
    consents: { personalData: true },
    ip: "127.0.0.4"
  };
  try {
    await assert.rejects(services[0].completeRegistration(payload), { code: "CUSTOMER_VERIFICATION_TICKET_INVALID", status: 400 });
    await assert.rejects(services[1].completeRegistration(payload), { code: "CUSTOMER_VERIFICATION_TICKET_INVALID", status: 400 });
    await assert.rejects(services[0].completeRegistration(payload), { code: "CUSTOMER_AUTH_RATE_LIMITED", status: 429 });
  } finally {
    await Promise.all(services.map((service) => service.close()));
  }
});

test("completeRecovery changes the password, revokes sessions and consumes the ticket", async () => {
  const provider = new TestOtpProvider();
  const svc = makeService({ provider });
  const account = await createAccount();
  const oldSession = await svc.login({ phone: account.phone, password: account.password, ip: "127.0.0.1" });
  const flow = await startAndVerify(svc, provider, account.phone, "recovery");
  const newPassword = "Synthetic recovery password 456";
  const completed = await svc.completeRecovery({ ticket: flow.ticket, password: newPassword });
  assert.deepEqual(completed, { ok: true });

  assert.equal(await svc.getSession(sessionRequest(oldSession.token)), null);
  await assert.rejects(
    svc.login({ phone: account.phone, password: account.password, ip: "127.0.0.1" }),
    { code: "CUSTOMER_AUTH_INVALID_CREDENTIALS", status: 401 }
  );
  const fresh = await svc.login({ phone: account.phone, password: newPassword, ip: "127.0.0.1" });
  assert.ok(fresh.token);
  const challenge = await admin.query(
    "SELECT consumed_at FROM public.customer_verification_challenges WHERE id=$1",
    [flow.started.challengeId]
  );
  assert.ok(challenge.rows[0].consumed_at);
});

test("completeRecovery returns the same generic success when no account exists", async () => {
  const provider = new TestOtpProvider();
  const svc = makeService({ provider });
  const phone = syntheticPhone();
  const flow = await startAndVerify(svc, provider, phone, "recovery");
  const completed = await svc.completeRecovery({ ticket: flow.ticket, password: "Synthetic recovery password 789" });
  assert.deepEqual(completed, { ok: true });
  const accounts = await admin.query("SELECT count(*)::int AS n FROM public.customer_accounts a JOIN public.customers c ON c.id=a.customer_id WHERE c.phone_normalized=$1", [phone]);
  assert.equal(accounts.rows[0].n, 0);
  const challenge = await admin.query(
    "SELECT consumed_at FROM public.customer_verification_challenges WHERE id=$1",
    [flow.started.challengeId]
  );
  assert.ok(challenge.rows[0].consumed_at);
});

test("recovery transaction failure does not change the password, sessions or ticket", async () => {
  const provider = new TestOtpProvider();
  const svc = makeService({ provider });
  const account = await createAccount();
  const oldSession = await svc.login({ phone: account.phone, password: account.password, ip: "127.0.0.1" });
  const flow = await startAndVerify(svc, provider, account.phone, "recovery");
  const broken = new CustomerAuthService({
    pool: faultingPool(pool, "UPDATE public.customer_accounts"),
    provider,
    otpSecret: OTP_SECRET,
    rateLimitSecret: RATE_SECRET,
    registrationEnabled: true,
    recoveryEnabled: true,
    config: baseConfig()
  });
  await assert.rejects(
    broken.completeRecovery({ ticket: flow.ticket, password: "Synthetic recovery password 999" })
  );
  const stillOld = await svc.login({ phone: account.phone, password: account.password, ip: "127.0.0.1" });
  assert.ok(stillOld.token);
  assert.ok(await svc.getSession(sessionRequest(oldSession.token)));
  const challenge = await admin.query(
    "SELECT consumed_at FROM public.customer_verification_challenges WHERE id=$1",
    [flow.started.challengeId]
  );
  assert.equal(challenge.rows[0].consumed_at, null);
});

test("recovery ticket is one-time and invalid tickets are rejected", async () => {
  const provider = new TestOtpProvider();
  const svc = makeService({ provider });
  const account = await createAccount();
  const flow = await startAndVerify(svc, provider, account.phone, "recovery");
  await svc.completeRecovery({ ticket: flow.ticket, password: "Synthetic recovery password 000" });
  await assert.rejects(
    svc.completeRecovery({ ticket: flow.ticket, password: "Synthetic recovery password 111" }),
    { code: "CUSTOMER_VERIFICATION_TICKET_INVALID", status: 400 }
  );
  await assert.rejects(
    svc.completeRecovery({ ticket: "not-a-valid-ticket", password: "Synthetic recovery password 222" }),
    { code: "CUSTOMER_VERIFICATION_TICKET_INVALID", status: 400 }
  );
});


test("readiness policy blocks pending globally but does not treat unsupported/invalid or unrelated duplicates as identities", async () => {
  const provider = new TestOtpProvider();
  const svc = makeService({ provider });
  await admin.query(
    "INSERT INTO public.customers(phone, full_name, phone_normalized_state) VALUES ($1,$2,'unsupported')",
    ["+7 727 000 0000", "Unsupported Legacy"]
  );
  await admin.query(
    "INSERT INTO public.customers(phone, full_name, phone_normalized_state) VALUES ($1,$2,'invalid')",
    ["123", "Invalid Legacy"]
  );
  const duplicate = syntheticPhone();
  await createLegacyCustomer({ phone: "8" + duplicate.slice(2), phoneNormalized: duplicate });
  await createLegacyCustomer({ phone: duplicate, phoneNormalized: duplicate });

  const phone = syntheticPhone();
  const flow = await startAndVerify(svc, provider, phone);
  const completed = await svc.completeRegistration({
    ticket: flow.ticket,
    password: PASSWORD,
    name: "Unaffected Buyer",
    consents: { personalData: true },
    ip: "127.0.0.1"
  });
  const count = await admin.query(
    "SELECT count(*)::int AS n FROM public.customer_accounts a JOIN public.customers c ON c.id=a.customer_id WHERE c.phone_normalized=$1",
    [phone]
  );
  const loaded = await svc.getSession(sessionRequest(completed.session.token));
  assert.equal(loaded.customer.phone, phone);
  assert.equal(count.rows[0].n, 1);
  const unsupported = await admin.query(
    "SELECT phone_normalized, phone_normalized_state FROM public.customers WHERE phone=$1",
    ["+7 727 000 0000"]
  );
  assert.deepEqual(unsupported.rows[0], { phone_normalized: null, phone_normalized_state: "unsupported" });
  const invalid = await admin.query(
    "SELECT phone_normalized, phone_normalized_state FROM public.customers WHERE phone=$1",
    ["123"]
  );
  assert.deepEqual(invalid.rows[0], { phone_normalized: null, phone_normalized_state: "invalid" });
});

test("completion does not invoke Argon for invalid or missing tickets", async () => {
  const svc = makeService();
  const original = svc.hashCompletionPassword;
  svc.hashCompletionPassword = async () => {
    throw new Error("Argon must not be called");
  };
  try {
    await assert.rejects(
      svc.completeRegistration({
        ticket: "z".repeat(43),
        password: PASSWORD,
        name: "Invalid Ticket Buyer",
        consents: { personalData: true },
        ip: "127.0.0.1"
      }),
      { code: "CUSTOMER_VERIFICATION_TICKET_INVALID", status: 400 }
    );
    await assert.rejects(
      svc.completeRegistration({
        ticket: "",
        password: PASSWORD,
        name: "Missing Ticket Buyer",
        consents: { personalData: true },
        ip: "127.0.0.1"
      }),
      { code: "CUSTOMER_VERIFICATION_TICKET_INVALID", status: 400 }
    );
    await assert.rejects(
      svc.completeRecovery({ ticket: "w".repeat(43), password: PASSWORD, ip: "127.0.0.1" }),
      { code: "CUSTOMER_VERIFICATION_TICKET_INVALID", status: 400 }
    );
  } finally {
    svc.hashCompletionPassword = original;
  }
});

test("completion hash failure is generic and leaves the account and ticket untouched", async () => {
  const provider = new TestOtpProvider();
  const svc = makeService({ provider });
  const phone = syntheticPhone();
  const flow = await startAndVerify(svc, provider, phone);
  const original = svc.hashCompletionPassword;
  svc.hashCompletionPassword = async () => {
    throw new CustomerAuthError("CUSTOMER_AUTH_HASH_FAILED", "Сервис временно недоступен", 503);
  };
  try {
    await assert.rejects(
      svc.completeRegistration({
        ticket: flow.ticket,
        password: PASSWORD,
        name: "Hash Failure Buyer",
        consents: { personalData: true },
        ip: "127.0.0.1"
      }),
      { code: "CUSTOMER_AUTH_HASH_FAILED", status: 503 }
    );
  } finally {
    svc.hashCompletionPassword = original;
  }
  const account = await admin.query(
    "SELECT count(*)::int AS n FROM public.customer_accounts a JOIN public.customers c ON c.id=a.customer_id WHERE c.phone_normalized=$1",
    [phone]
  );
  assert.equal(account.rows[0].n, 0);
  const challenge = await admin.query(
    "SELECT consumed_at FROM public.customer_verification_challenges WHERE id=$1",
    [flow.started.challengeId]
  );
  assert.equal(challenge.rows[0].consumed_at, null);
});

test("completion rate limit rejects repeated completion attempts", async () => {
  const svc = makeService({ config: { completionIpLimit: 2 } });
  const payload = {
    ticket: "x".repeat(43),
    password: PASSWORD,
    name: "Synthetic Buyer",
    consents: { personalData: true },
    ip: "127.0.0.2"
  };
  await assert.rejects(svc.completeRegistration(payload), { code: "CUSTOMER_VERIFICATION_TICKET_INVALID", status: 400 });
  await assert.rejects(svc.completeRegistration(payload), { code: "CUSTOMER_VERIFICATION_TICKET_INVALID", status: 400 });
  await assert.rejects(svc.completeRegistration(payload), { code: "CUSTOMER_AUTH_RATE_LIMITED", status: 429 });
});

test("recovery completion rate limit rejects repeated attempts", async () => {
  const svc = makeService({ config: { completionIpLimit: 2 } });
  const payload = {
    ticket: "y".repeat(43),
    password: PASSWORD,
    ip: "127.0.0.3"
  };
  await assert.rejects(svc.completeRecovery(payload), { code: "CUSTOMER_VERIFICATION_TICKET_INVALID", status: 400 });
  await assert.rejects(svc.completeRecovery(payload), { code: "CUSTOMER_VERIFICATION_TICKET_INVALID", status: 400 });
  await assert.rejects(svc.completeRecovery(payload), { code: "CUSTOMER_AUTH_RATE_LIMITED", status: 429 });
});

test("provider failure consumes the challenge and returns a generic failure", async () => {
  const phone = syntheticPhone();
  const svc = new CustomerAuthService({
    pool,
    provider: { name: "test", enabled: true, async send() { throw new Error("provider down"); } },
    otpSecret: OTP_SECRET,
    rateLimitSecret: RATE_SECRET,
    registrationEnabled: true,
    recoveryEnabled: true,
    config: baseConfig()
  });
  await assert.rejects(
    svc.startRegistration({ phone, ip: "127.0.0.1" }),
    { code: "CUSTOMER_OTP_SEND_FAILED", status: 503 }
  );
  const row = await admin.query(
    "SELECT consumed_at FROM public.customer_verification_challenges WHERE phone=$1 ORDER BY created_at DESC LIMIT 1",
    [phone]
  );
  assert.ok(row.rows[0].consumed_at);
});

test("DB failure during a resend rolls back the replacement and preserves the prior challenge", async () => {
  const provider = new TestOtpProvider();
  const normal = makeService({ provider });
  const phone = syntheticPhone();
  const first = await normal.startRegistration({ phone, ip: "127.0.0.1" });
  const broken = new CustomerAuthService({
    pool: faultingPool(pool, "INSERT INTO public.customer_verification_challenges"),
    provider,
    otpSecret: OTP_SECRET,
    rateLimitSecret: RATE_SECRET,
    registrationEnabled: true,
    recoveryEnabled: true,
    config: baseConfig()
  });
  await assert.rejects(
    broken.startRegistration({ phone, ip: "127.0.0.1" })
  );
  const old = await admin.query(
    "SELECT consumed_at FROM public.customer_verification_challenges WHERE id=$1",
    [first.challengeId]
  );
  assert.equal(old.rows[0].consumed_at, null);
  const active = await admin.query(
    "SELECT count(*)::int AS n FROM public.customer_verification_challenges WHERE phone=$1 AND purpose='registration' AND consumed_at IS NULL",
    [phone]
  );
  assert.equal(active.rows[0].n, 1);
});

test("parallel OTP verification accepts only one request", async () => {
  const provider = new TestOtpProvider();
  const svc = makeService({ provider });
  const phone = syntheticPhone();
  const started = await svc.startRegistration({ phone, ip: "127.0.0.1" });
  const code = provider.peekCode(started.challengeId);
  await warmPool(pool, 2);
  await beginHold(
    admin,
    "SELECT id FROM public.customer_verification_challenges WHERE id=$1 FOR UPDATE",
    [started.challengeId]
  );
  const resultsPromise = Promise.allSettled([
    svc.verifyChallenge({ challengeId: started.challengeId, code, ip: "127.0.0.1" }),
    svc.verifyChallenge({ challengeId: started.challengeId, code, ip: "127.0.0.1" })
  ]);
  try {
    await waitForLockWaiters(admin, 2);
  } finally {
    await releaseHold(admin);
  }
  const results = await resultsPromise;
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(results.filter((r) => r.status === "rejected").length, 1);
});


test("challenge preflight rejects duplicate active challenges before the unique index", async () => {
  const preflight = fs.readFileSync(
    path.join(__dirname, "../../scripts/preflight-customer-challenges.sql"),
    "utf8"
  );
  const phone = syntheticPhone();
  await admin.query("BEGIN");
  try {
    await admin.query("DROP INDEX public.customer_challenges_one_active");
    await admin.query(
      `INSERT INTO public.customer_verification_challenges(id, phone, purpose, code_hash, expires_at)
       VALUES (gen_random_uuid(),$1,'registration',$2,now()+interval '10 minutes'),
              (gen_random_uuid(),$1,'registration',$3,now()+interval '10 minutes')`,
      [phone, "a".repeat(64), "b".repeat(64)]
    );
    await assert.rejects(admin.query(preflight), /CUSTOMER_CHALLENGE_ACTIVE_DUPLICATES/);
  } finally {
    await admin.query("ROLLBACK");
  }
});
