"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

const { openAdminClient, appDatabaseEnv } = require("../support/test-db");

const STORE_ID = "00000000-0000-0000-0000-000000000001";
const UNKNOWN_VERSION = "99999999999999";

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

function wait(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

async function waitForExit(child, timeoutMs = 15000) {
  if (child.exitCode !== null) return { code: child.exitCode, signal: child.signalCode };
  return Promise.race([
    new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal }))),
    wait(timeoutMs).then(() => null)
  ]);
}

async function spawnStartupFailure({ catalogPort } = {}) {
  const dbEnv = appDatabaseEnv();
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "p42718-schema-startup-"));
  const storageDir = path.join(tempDir, "storage");
  const dataDir = path.join(tempDir, "data");
  fs.mkdirSync(storageDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  const port = await freePort();
  const env = {
    PATH: process.env.PATH || "/usr/local/bin:/usr/bin:/bin",
    HOME: process.env.HOME || tempDir,
    TMPDIR: os.tmpdir(),
    LANG: process.env.LANG || "en_US.UTF-8",
    LC_ALL: process.env.LC_ALL || process.env.LANG || "en_US.UTF-8",
    NODE_ENV: "test",
    CUSTOMER_AUTH_MODE: "test",
    CUSTOMER_AUTH_OTP_MODE: "test",
    CUSTOMER_OTP_HMAC_SECRET: crypto.randomBytes(32).toString("base64url"),
    CUSTOMER_OTP_COOLDOWN_SECONDS: "0",
    CUSTOMER_OTP_PHONE_LIMIT: "1000",
    CUSTOMER_OTP_IP_LIMIT: "1000",
    PUBLIC_CART_CREATE_LIMIT: "1000",
    CUSTOMER_AUTH_VERIFY_IP_LIMIT: "1000",
    CUSTOMER_AUTH_LOGIN_PHONE_LIMIT: "1000",
    CUSTOMER_AUTH_LOGIN_IP_LIMIT: "1000",
    CUSTOMER_AUTH_COMPLETION_IP_LIMIT: "1000",
    HOST: "127.0.0.1",
    PORT: String(port),
    STORE_ID,
    COOKIE_SECURE: "0",
    AUTH_DB_HOST: dbEnv.AUTH_DB_HOST,
    AUTH_DB_PORT: dbEnv.AUTH_DB_PORT,
    AUTH_DB_NAME: dbEnv.AUTH_DB_NAME,
    AUTH_DB_USER: dbEnv.AUTH_DB_USER,
    AUTH_DB_PASSWORD: dbEnv.AUTH_DB_PASSWORD,
    AUTH_DB_ROLE: dbEnv.AUTH_DB_ROLE,
    AUTH_DB_SSL_MODE: "disable",
    CATALOG_DB_HOST: dbEnv.CATALOG_DB_HOST,
    CATALOG_DB_PORT: catalogPort || dbEnv.CATALOG_DB_PORT,
    CATALOG_DB_NAME: dbEnv.CATALOG_DB_NAME,
    CATALOG_DB_USER: dbEnv.CATALOG_DB_USER,
    CATALOG_DB_PASSWORD: dbEnv.CATALOG_DB_PASSWORD,
    CATALOG_DB_ROLE: dbEnv.CATALOG_DB_ROLE,
    CATALOG_DB_SSL_MODE: "disable",
    CATALOG_DB_CONNECT_TIMEOUT_MS: "200",
    DB_HEALTH_TIMEOUT_MS: "500",
    AUTH_HMAC_KEY_ID: "p42718-schema-startup",
    AUTH_HMAC_SECRET: crypto.randomBytes(32).toString("base64url"),
    AUTH_RATE_LIMIT_KEY_ID: "p42718-schema-startup-rate",
    AUTH_RATE_LIMIT_HMAC_SECRET: crypto.randomBytes(32).toString("base64url"),
    ORDER_TOKEN_SECRET: crypto.randomBytes(32).toString("base64url"),
    PUBLIC_RATE_LIMIT_SECRET: crypto.randomBytes(32).toString("base64url"),
    AUTH_ACCOUNT_LIMIT: "5",
    AUTH_IP_LIMIT: "30",
    STORAGE_DIR: storageDir,
    DATA_DIR: dataDir,
    LOG_LEVEL: "error",
    PUBLIC_ORIGIN: `http://127.0.0.1:${port}`
  };
  const child = spawn(process.execPath, ["server.js"], {
    cwd: path.resolve(__dirname, "../.."),
    env,
    stdio: ["ignore", "pipe", "pipe"]
  });
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk.toString(); });
  child.stderr.on("data", (chunk) => { output += chunk.toString(); });
  const result = await waitForExit(child);
  if (result === null) {
    try { child.kill("SIGKILL"); } catch { /* ignore */ }
    throw new Error(`server did not exit during startup guard test: ${output.slice(-2000)}`);
  }
  try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ }
  return { ...result, output, port };
}

test("startup exits before listening when the catalog database is unavailable", async () => {
  const result = await spawnStartupFailure({ catalogPort: "1" });
  assert.equal(result.code, 1);
  assert.match(result.output, /startup_schema_guard_failed/);
  assert.doesNotMatch(result.output, /"event":"listening"/);
});

test("startup exits before listening when the schema version is unknown", async () => {
  const admin = await openAdminClient();
  try {
    await admin.query(
      `INSERT INTO public.schema_migrations(version, name, checksum_sha256, success)
       VALUES ($1, 'phase-42-7-18-startup-unknown', $2, true)`,
      [UNKNOWN_VERSION, "f".repeat(64)]
    );
    const result = await spawnStartupFailure();
    assert.equal(result.code, 1);
    assert.match(result.output, /startup_schema_guard_failed/);
    assert.match(result.output, /SCHEMA_VERSION_MISMATCH/);
    assert.doesNotMatch(result.output, /"event":"listening"/);
  } finally {
    await admin.query("DELETE FROM public.schema_migrations WHERE version=$1", [UNKNOWN_VERSION]).catch(() => {});
    await admin.end().catch(() => {});
  }
});

test("startup exits before listening when schema_migrations cannot be read", async () => {
  const admin = await openAdminClient();
  try {
    await admin.query("REVOKE SELECT ON TABLE public.schema_migrations FROM nissomarket_catalog");
    const result = await spawnStartupFailure();
    assert.equal(result.code, 1);
    assert.match(result.output, /startup_schema_guard_failed/);
    assert.match(result.output, /SCHEMA_CHECK_FAILED/);
    assert.doesNotMatch(result.output, /"event":"listening"/);
  } finally {
    await admin.query("GRANT SELECT ON TABLE public.schema_migrations TO nissomarket_catalog").catch(() => {});
    await admin.end().catch(() => {});
  }
});
