"use strict";

/*
 * Fail-closed test database guard.
 *
 * Tests must use TEST_* URLs only. Generic DATABASE_URL / Railway credentials are
 * never read or passed to the test application server. Any uncertainty aborts before
 * a query is executed against a database.
 */
const { Client, Pool } = require("pg");

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);
const TEST_DB_NAME_RE = /^nissomarket_test_[a-z0-9_]+$/;
const EXPECTED_USERS = {
  TEST_DATABASE_URL: "nissomarket_test_admin",
  TEST_AUTH_DATABASE_URL: "nissomarket_auth_login",
  TEST_CATALOG_DATABASE_URL: "nissomarket_catalog_login"
};

function fail(message) {
  throw new Error("TEST_DB_GUARD: " + message);
}

function parseTestUrl(envName) {
  const raw = process.env[envName];
  if (!raw || typeof raw !== "string") fail(`${envName} is required`);
  let url;
  try { url = new URL(raw); } catch { fail(`${envName} is not a valid URL`); }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    fail(`${envName} must use postgres:// or postgresql://`);
  }
  const host = url.hostname.toLowerCase();
  if (!LOCAL_HOSTS.has(host)) {
    fail(`${envName} host must be a loopback test host (got ${host})`);
  }
  if (/railway|staging|production|prod|up\.railway\.app/i.test(host)) {
    fail(`${envName} host looks like Production/Staging; refusing`);
  }
  const expectedPort = String(process.env.TEST_DB_PORT || "");
  if (!expectedPort || url.port !== expectedPort) {
    fail(`${envName} port must equal TEST_DB_PORT (${expectedPort || "unset"})`);
  }
  const expectedName = process.env.TEST_DATABASE_NAME || "";
  if (!expectedName || !TEST_DB_NAME_RE.test(expectedName)) {
    fail("TEST_DATABASE_NAME must match nissomarket_test_[a-z0-9_]+");
  }
  const database = decodeURIComponent(url.pathname.replace(/^\//, ""));
  if (database !== expectedName) fail(`${envName} database must equal TEST_DATABASE_NAME`);
  if (!TEST_DB_NAME_RE.test(database)) {
    fail(`${envName} database name is not an isolated test database`);
  }
  const expectedUser = EXPECTED_USERS[envName];
  if (url.username !== expectedUser) {
    fail(`${envName} user must be ${expectedUser} (got ${url.username || "empty"})`);
  }
  if (!url.password) fail(`${envName} must include a test database credential`);
  return {
    url: raw,
    protocol: url.protocol,
    host,
    port: Number(url.port),
    database,
    user: url.username,
    password: decodeURIComponent(url.password)
  };
}

function assertTestEnvironment() {
  if (process.env.TEST_ENV !== "local-test") {
    fail("TEST_ENV must be set to local-test");
  }
  if (process.env.NODE_ENV === "production") {
    fail("NODE_ENV=production is forbidden for tests");
  }
  const admin = parseTestUrl("TEST_DATABASE_URL");
  const auth = parseTestUrl("TEST_AUTH_DATABASE_URL");
  const catalog = parseTestUrl("TEST_CATALOG_DATABASE_URL");
  if (admin.host !== auth.host || admin.host !== catalog.host ||
      admin.port !== auth.port || admin.port !== catalog.port ||
      admin.database !== auth.database || admin.database !== catalog.database) {
    fail("all TEST_* database URLs must point at the same isolated test database");
  }
  return { admin, auth, catalog };
}

function connectionConfig(parsed) {
  return {
    host: parsed.host,
    port: parsed.port,
    database: parsed.database,
    user: parsed.user,
    password: parsed.password,
    ssl: false,
    max: 2,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000
  };
}

async function assertDatabaseIdentity(client, expectedDatabase) {
  // This is the first SQL executed by tests. URL/local/environment checks happen first.
  const result = await client.query(
    `SELECT current_database() AS database,
            current_user AS username,
            (SELECT kind FROM public.test_environment_marker WHERE id = 1) AS marker
       FROM (SELECT 1) AS one`
  );
  const row = result.rows[0] || {};
  if (!expectedDatabase || row.database !== expectedDatabase) {
    fail(`connected database ${row.database || "unknown"} does not equal ${expectedDatabase}`);
  }
  if (!TEST_DB_NAME_RE.test(row.database || "")) {
    fail("connected database is not a test database");
  }
  if (row.marker !== "nissomarket_test") {
    fail("test_environment_marker is missing or unexpected; refusing to continue");
  }
  if (row.username !== "nissomarket_test_admin") {
    fail(`fixture connection user must be nissomarket_test_admin (got ${row.username})`);
  }
  return row;
}

async function openAdminClient() {
  const config = assertTestEnvironment();
  const client = new Client(connectionConfig(config.admin));
  try {
    await client.connect();
    await assertDatabaseIdentity(client, config.admin.database);
    return client;
  } catch (error) {
    try { await client.end(); } catch { /* ignore */ }
    throw error;
  }
}

async function openAdminPool() {
  const config = assertTestEnvironment();
  const pool = new Pool(connectionConfig(config.admin));
  const client = await pool.connect();
  try {
    await assertDatabaseIdentity(client, config.admin.database);
  } finally {
    client.release();
  }
  return pool;
}

function appDatabaseEnv() {
  const config = assertTestEnvironment();
  return {
    AUTH_DB_HOST: config.auth.host,
    AUTH_DB_PORT: String(config.auth.port),
    AUTH_DB_NAME: config.auth.database,
    AUTH_DB_USER: config.auth.user,
    AUTH_DB_PASSWORD: config.auth.password,
    AUTH_DB_ROLE: "nissomarket_auth",
    AUTH_DB_SSL_MODE: "disable",
    CATALOG_DB_HOST: config.catalog.host,
    CATALOG_DB_PORT: String(config.catalog.port),
    CATALOG_DB_NAME: config.catalog.database,
    CATALOG_DB_USER: config.catalog.user,
    CATALOG_DB_PASSWORD: config.catalog.password,
    CATALOG_DB_ROLE: "nissomarket_catalog",
    CATALOG_DB_SSL_MODE: "disable",
    TEST_DB_NAME: config.admin.database
  };
}

module.exports = {
  assertTestEnvironment,
  assertDatabaseIdentity,
  openAdminClient,
  openAdminPool,
  appDatabaseEnv,
  TEST_DB_NAME_RE
};
