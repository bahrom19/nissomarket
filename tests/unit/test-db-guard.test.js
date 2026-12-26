"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { SYNTHETIC_STORE_ID, assertTestEnvironment, openAdminClient } = require("../support/test-db");

const GUARD_KEYS = [
  "TEST_ENV", "NODE_ENV", "TEST_DATABASE_URL", "TEST_AUTH_DATABASE_URL",
  "TEST_CATALOG_DATABASE_URL", "TEST_DB_PORT", "TEST_DATABASE_NAME", "DATABASE_URL"
];

function snapshotEnv() {
  return Object.fromEntries(GUARD_KEYS.map((key) => [key, process.env[key]]));
}

function restoreEnv(snapshot) {
  for (const key of GUARD_KEYS) {
    if (snapshot[key] === undefined) delete process.env[key];
    else process.env[key] = snapshot[key];
  }
}

async function withEnv(changes, fn) {
  const snapshot = snapshotEnv();
  try {
    for (const [key, value] of Object.entries(changes)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    return await fn();
  } finally {
    restoreEnv(snapshot);
  }
}

test("guard requires the test-scoped database URL even if DATABASE_URL exists", async () => {
  await withEnv({ TEST_DATABASE_URL: undefined, DATABASE_URL: "postgresql://anonymous@127.0.0.1:55470/railway" }, () => {
    assert.throws(() => assertTestEnvironment(), /TEST_DATABASE_URL is required/);
  });
});

test("guard rejects non-local or production-looking hosts before connecting", async () => {
  const base = process.env.TEST_DATABASE_URL;
  const candidates = [
    (() => { const x = new URL(base); x.hostname = "db.up.railway.app"; return x.toString(); })(),
    (() => { const x = new URL(base); x.hostname = "staging.example.invalid"; return x.toString(); })(),
    (() => { const x = new URL(base); x.port = "55471"; return x.toString(); })()
  ];
  for (const candidate of candidates) {
    await withEnv({ TEST_DATABASE_URL: candidate }, () => {
      assert.throws(() => assertTestEnvironment(), /TEST_DB_GUARD/);
    });
  }
});

test("guard rejects wrong database, user, port, missing password and wrong TEST_ENV", async () => {
  const base = process.env.TEST_DATABASE_URL;
  const u = new URL(base);
  const variants = [
    [(() => { const x = new URL(base); x.pathname = "/production"; return x.toString(); })(), /database must equal TEST_DATABASE_NAME/],
    [(() => { const x = new URL(base); x.username = "postgres"; return x.toString(); })(), /user must be nissomarket_test_admin/],
    [(() => { const x = new URL(base); x.port = "55471"; return x.toString(); })(), /port must equal TEST_DB_PORT/],
    [(() => { const x = new URL(base); x.password = ""; return x.toString(); })(), /must include a test database credential/],
    [base, /TEST_ENV must be set to local-test/, { TEST_ENV: "production" }]
  ];
  for (const [url, pattern, extra] of variants) {
    await withEnv({ TEST_DATABASE_URL: url, ...(extra || {}) }, () => {
      assert.throws(() => assertTestEnvironment(), pattern);
    });
  }
  await withEnv({ NODE_ENV: "production" }, () => {
    assert.throws(() => assertTestEnvironment(), /NODE_ENV=production is forbidden/);
  });
});

test("guard accepts only the marked isolated test database and verifies current_user", async () => {
  const client = await openAdminClient();
  try {
    const row = await client.query("SELECT current_database() AS db, current_user AS usr");
    assert.equal(row.rows[0].db, process.env.TEST_DATABASE_NAME);
    assert.equal(row.rows[0].usr, "nissomarket_test_admin");
    const marker = await client.query("SELECT kind FROM public.test_environment_marker WHERE id=1");
    assert.equal(marker.rows[0].kind, "nissomarket_test");
    const store = await client.query(
      "SELECT settings->>'checkout_enabled' AS enabled FROM public.stores WHERE id=$1",
      [SYNTHETIC_STORE_ID]
    );
    assert.equal(store.rows[0].enabled, "true");
  } finally {
    await client.end();
  }
});
