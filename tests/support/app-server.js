"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { openAdminClient, assertTestEnvironment, appDatabaseEnv } = require("./test-db");

const ROOT = path.resolve(__dirname, "..", "..");
const STORE_ID = "00000000-0000-0000-0000-000000000001";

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

async function waitForExit(child, timeoutMs = 5000) {
  if (child.exitCode !== null) return;
  await Promise.race([
    new Promise((resolve) => child.once("exit", resolve)),
    wait(timeoutMs)
  ]);
}

async function startApp({
  secureCookies = false,
  customerAuthMode = "test",
  customerOtpMode = "test",
  nodeEnv = "test",
  publicOrigin,
  buyerAccessMode = "authenticated",
  customerRateLimitSecret,
  orderExpiryIntervalMs = 0,
  orderExpiryRolloutCutoff = ""
} = {}) {
  assertTestEnvironment();
  const dbEnv = appDatabaseEnv();
  const admin = await openAdminClient();
  const keyId = "test-key-" + crypto.randomBytes(8).toString("hex");
  const hmacSecret = crypto.randomBytes(32).toString("base64url");
  const customerOtpSecret = crypto.randomBytes(32).toString("base64url");
  const customerRateSecret = customerRateLimitSecret === undefined
    ? crypto.randomBytes(32).toString("base64url")
    : customerRateLimitSecret;
  let tempDir;
  let child;
  let originalBuyerAccessMode = null;
  let buyerAccessModeChanged = false;
  let buyerAccessModeRestored = false;
  let stopPromise = null;

  async function restoreBuyerAccessMode(client) {
    if (buyerAccessModeRestored || !buyerAccessModeChanged) return;
    await client.query(
      "UPDATE public.stores SET buyer_access_mode=$1 WHERE id=$2",
      [originalBuyerAccessMode, STORE_ID]
    );
    buyerAccessModeRestored = true;
  }

  try {
    const modeRow = await admin.query(
      "SELECT buyer_access_mode FROM public.stores WHERE id=$1",
      [STORE_ID]
    );
    if (!modeRow.rowCount) throw new Error("TEST_STORE_NOT_FOUND");
    originalBuyerAccessMode = modeRow.rows[0].buyer_access_mode;
    await admin.query(
      "INSERT INTO public.auth_keys(key_id, secret, valid_from, valid_until, is_active) VALUES ($1,$2,now(),NULL,true)",
      [keyId, hmacSecret]
    );
    if (originalBuyerAccessMode !== buyerAccessMode) {
      await admin.query(
        "UPDATE public.stores SET buyer_access_mode=$1 WHERE id=$2",
        [buyerAccessMode, STORE_ID]
      );
      buyerAccessModeChanged = true;
    }

    const port = await freePort();
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "nissomarket-22b3-test-"));
    const storageDir = path.join(tempDir, "storage");
    const dataDir = path.join(tempDir, "data");
    fs.mkdirSync(storageDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });

    const env = {
      PATH: process.env.PATH || "/usr/local/bin:/usr/bin:/bin",
      HOME: process.env.HOME || tempDir,
      TMPDIR: process.env.TMPDIR || os.tmpdir(),
      LANG: process.env.LANG || "en_US.UTF-8",
      LC_ALL: process.env.LC_ALL || process.env.LANG || "en_US.UTF-8",
      NODE_ENV: nodeEnv,
      CUSTOMER_AUTH_MODE: customerAuthMode,
      CUSTOMER_AUTH_OTP_MODE: customerOtpMode,
      CUSTOMER_OTP_HMAC_SECRET: customerOtpSecret,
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
      COOKIE_SECURE: secureCookies ? "1" : "0",
      AUTH_DB_HOST: dbEnv.AUTH_DB_HOST,
      AUTH_DB_PORT: dbEnv.AUTH_DB_PORT,
      AUTH_DB_NAME: dbEnv.AUTH_DB_NAME,
      AUTH_DB_USER: dbEnv.AUTH_DB_USER,
      AUTH_DB_PASSWORD: dbEnv.AUTH_DB_PASSWORD,
      AUTH_DB_ROLE: dbEnv.AUTH_DB_ROLE,
      AUTH_DB_SSL_MODE: "disable",
      CATALOG_DB_HOST: dbEnv.CATALOG_DB_HOST,
      CATALOG_DB_PORT: dbEnv.CATALOG_DB_PORT,
      CATALOG_DB_NAME: dbEnv.CATALOG_DB_NAME,
      CATALOG_DB_USER: dbEnv.CATALOG_DB_USER,
      CATALOG_DB_PASSWORD: dbEnv.CATALOG_DB_PASSWORD,
      CATALOG_DB_ROLE: dbEnv.CATALOG_DB_ROLE,
      CATALOG_DB_SSL_MODE: "disable",
      AUTH_HMAC_KEY_ID: keyId,
      AUTH_HMAC_SECRET: hmacSecret,
      AUTH_RATE_LIMIT_KEY_ID: "test-rate-limit-v1",
      AUTH_RATE_LIMIT_HMAC_SECRET: crypto.randomBytes(32).toString("base64url"),
      ORDER_EXPIRY_INTERVAL_MS: String(orderExpiryIntervalMs),
      ORDER_EXPIRY_ROLLOUT_CUTOFF: orderExpiryRolloutCutoff,
      ORDER_TOKEN_SECRET: crypto.randomBytes(32).toString("base64url"),
      PUBLIC_RATE_LIMIT_SECRET: crypto.randomBytes(32).toString("base64url"),
      AUTH_ACCOUNT_LIMIT: "5",
      AUTH_IP_LIMIT: "30",
      STORAGE_DIR: storageDir,
      DATA_DIR: dataDir,
      LOG_LEVEL: "error"
    };
    if (customerRateSecret) env.CUSTOMER_RATE_LIMIT_HMAC_SECRET = customerRateSecret;
    const testPublicOrigin = publicOrigin === undefined ? `http://127.0.0.1:${port}` : publicOrigin;
    if (testPublicOrigin !== null) env.PUBLIC_ORIGIN = testPublicOrigin;

    child = spawn(process.execPath, ["server.js"], {
      cwd: ROOT,
      env,
      stdio: ["ignore", "pipe", "pipe"]
    });

    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk.toString(); });
    child.stderr.on("data", (chunk) => { output += chunk.toString(); });
    let exited = null;
    child.on("exit", (code, signal) => { exited = { code, signal }; });

    let ready = false;
    for (let attempt = 0; attempt < 120; attempt += 1) {
      if (exited) throw new Error(`test app exited early (${JSON.stringify(exited)}): ${output.slice(-1000)}`);
      try {
        const response = await fetch(`http://127.0.0.1:${port}/api/health/ready`);
        if (response.ok) { ready = true; break; }
      } catch { /* server still starting */ }
      await wait(250);
    }
    if (!ready) throw new Error(`test app did not become ready: ${output.slice(-1000)}`);

    const stop = async () => {
      if (stopPromise) return stopPromise;
      stopPromise = (async () => {
        try { child.kill("SIGTERM"); } catch { /* ignore */ }
        await waitForExit(child, 5000);
        if (child.exitCode === null) {
          try { child.kill("SIGKILL"); } catch { /* ignore */ }
          await waitForExit(child, 2000);
        }
        try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ }
        let cleanupError = null;
        let cleanup = null;
        try {
          cleanup = await openAdminClient();
          await restoreBuyerAccessMode(cleanup);
        } catch (error) {
          cleanupError = error;
        } finally {
          if (cleanup) {
            try { await cleanup.query("DELETE FROM public.auth_keys WHERE key_id=$1", [keyId]); } catch { /* ignore */ }
            await cleanup.end().catch(() => {});
          }
        }
        if (cleanupError) throw cleanupError;
      })();
      return stopPromise;
    };

    return {
      base: `http://127.0.0.1:${port}`,
      port,
      keyId,
      otpSecret: customerOtpSecret,
      tempDir,
      stop,
      output: () => output
    };
  } catch (error) {
    if (child && child.exitCode === null) {
      try { child.kill("SIGTERM"); } catch { /* ignore */ }
      await waitForExit(child, 3000);
    }
    if (tempDir) {
      try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
    let restoreError = null;
    try { await restoreBuyerAccessMode(admin); } catch (modeError) { restoreError = modeError; }
    try { await admin.query("DELETE FROM public.auth_keys WHERE key_id=$1", [keyId]); } catch { /* ignore */ }
    if (restoreError) {
      throw new Error(
        "test app startup failed" +
        (error && error.message ? ` (${error.message})` : "") +
        "; buyer_access_mode restore failed" +
        (restoreError.message ? ` (${restoreError.message})` : "")
      );
    }
    throw error;
  } finally {
    try { await admin.end(); } catch { /* ignore */ }
  }
}

module.exports = { startApp, STORE_ID };
