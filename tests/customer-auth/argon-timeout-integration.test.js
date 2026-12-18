"use strict";

process.env.CUSTOMER_AUTH_MODE = "test";
process.env.NODE_ENV = "test";
process.env.CUSTOMER_ARGON_TIMEOUT_MS = "1";

const { before, after, beforeEach, test } = require("node:test");
const assert = require("node:assert/strict");
const { Pool } = require("pg");

const { openAdminClient, appDatabaseEnv } = require("../support/test-db");
const fx = require("../support/fixtures");
const { CustomerAuthService } = require("../../customer-auth");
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

function makeService(provider) {
  return new CustomerAuthService({
    pool,
    provider,
    otpSecret: OTP_SECRET,
    rateLimitSecret: RATE_SECRET,
    registrationEnabled: true,
    recoveryEnabled: true,
    config: {
      otpCooldownSeconds: 0,
      sendPhoneLimit: 100,
      sendIpLimit: 100,
      verifyIpLimit: 100,
      completionIpLimit: 100
    }
  });
}

async function startAndVerify(svc, provider, phone, purpose) {
  const started = purpose === "recovery"
    ? await svc.startRecovery({ phone, ip: "127.0.0.1" })
    : await svc.startRegistration({ phone, ip: "127.0.0.1" });
  const code = provider.peekCode(started.challengeId);
  const verified = await svc.verifyChallenge({ challengeId: started.challengeId, code, ip: "127.0.0.1" });
  return { started, ticket: verified.ticket };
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
    options: "-c role=" + env.AUTH_DB_ROLE
  });
});

beforeEach(async () => {
  await fx.resetTestFixtures(admin);
});

after(async () => {
  try {
    if (pool) await pool.end().catch(() => {});
    if (admin) await admin.end().catch(() => {});
  } catch { /* cleanup must not mask test results */ }
});

test("completeRegistration returns generic hash failure on worker timeout", async () => {
  const provider = new TestOtpProvider();
  const svc = makeService(provider);
  const phone = syntheticPhone();
  const flow = await startAndVerify(svc, provider, phone, "registration");
  await assert.rejects(
    svc.completeRegistration({
      ticket: flow.ticket,
      password: PASSWORD,
      name: "Timeout Registration",
      consents: { personalData: true },
      ip: "127.0.0.1"
    }),
    { code: "CUSTOMER_AUTH_HASH_FAILED", status: 503 }
  );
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

test("completeRecovery returns generic hash failure on worker timeout", async () => {
  const provider = new TestOtpProvider();
  const svc = makeService(provider);
  const phone = syntheticPhone();
  const flow = await startAndVerify(svc, provider, phone, "recovery");
  await assert.rejects(
    svc.completeRecovery({
      ticket: flow.ticket,
      password: PASSWORD,
      ip: "127.0.0.1"
    }),
    { code: "CUSTOMER_AUTH_HASH_FAILED", status: 503 }
  );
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
