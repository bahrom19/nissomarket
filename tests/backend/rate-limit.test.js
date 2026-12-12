"use strict";
const { Pool } = require("pg");
const admin = new Pool({ host: "127.0.0.1", port: Number(process.env.ADMIN_DB_PORT || 55439), database: process.env.ADMIN_DB_NAME || "nissomarket_proxy_safe", user: "postgres", password: process.env.ADMIN_DB_PASSWORD, max: 2 });
const OWNER = process.env.TEST_ADMIN_LOGIN || "owner@example.invalid";
const OWNER_PASSWORD = process.env.TEST_ADMIN_PASSWORD;
let pass = 0;
function ok(name, condition, detail = "") { if (condition) { pass++; console.log("PASS", name); } else { console.error("FAIL", name, detail); process.exitCode = 1; } }
async function login(base, login, password = "wrong-password", xff) {
  const headers = { "Content-Type": "application/json", Origin: base };
  if (xff !== undefined) headers["X-Forwarded-For"] = xff;
  const r = await fetch(base + "/api/auth/login", { method: "POST", headers, body: JSON.stringify({ login, password }) });
  let data = {};
  try { data = await r.json(); } catch { /* ignore */ }
  return { status: r.status, data };
}
(async () => {
  if (!OWNER_PASSWORD) { console.error("TEST_ADMIN_PASSWORD required"); process.exit(2); }
  const A = process.env.AUTH_BASE_ACCOUNT || "http://127.0.0.1:4200";
  const IP = process.env.AUTH_BASE_IP || "http://127.0.0.1:4201";
  const UNKNOWN = process.env.AUTH_BASE_UNKNOWN || "http://127.0.0.1:4202";
  const EMERGENCY = process.env.AUTH_BASE_EMERGENCY || "http://127.0.0.1:4203";
  const M1 = process.env.AUTH_BASE_MULTI_A || "http://127.0.0.1:4204";
  const M2 = process.env.AUTH_BASE_MULTI_B || "http://127.0.0.1:4205";

  const account = `account-${Date.now()}@example.invalid`;
  let r;
  for (let i = 1; i <= 5; i++) r = await login(A, account, "wrong", `203.0.113.${i}`);
  ok("five account failures are recorded", r.status === 401, String(r.status));
  r = await login(A, account, "wrong", "203.0.113.6");
  ok("next account attempt locks independent of IP", r.status === 429 && r.data.reason === "account", JSON.stringify(r.data));
  r = await login(A, `other-${Date.now()}@example.invalid`, "wrong", "203.0.113.6");
  ok("account block does not globally block another account", r.status === 401, String(r.status));

  // Successful login clears account failures.
  for (let i = 1; i <= 4; i++) await login(A, OWNER, "wrong", `198.51.100.${i}`);
  r = await login(A, OWNER, OWNER_PASSWORD, "198.51.100.5");
  ok("successful login works after failures", r.status === 200, String(r.status));
  r = await login(A, OWNER, "wrong", "198.51.100.6");
  ok("successful login resets account failure bucket", r.status === 401, String(r.status));

  // Trusted IP limit with independent accounts.
  for (let i = 0; i < 3; i++) {
    r = await login(IP, `ip-${Date.now()}-${i}@example.invalid`, "wrong", "198.51.100.77");
    if (i < 2) ok(`trusted IP failure ${i + 1}`, r.status === 401, String(r.status));
  }
  r = await login(IP, `ip-${Date.now()}-last@example.invalid`, "wrong", "198.51.100.77");
  ok("trusted IP bucket blocks only that IP", r.status === 429 && r.data.reason === "ip", JSON.stringify(r.data));

  // Same IP in IPv4 and IPv4-mapped IPv6 forms shares a bucket.
  for (let i = 0; i < 3; i++) {
    const xff = i === 0 ? "198.51.100.88" : i === 1 ? "::ffff:198.51.100.88" : "198.51.100.88";
    await login(IP, `normalize-${Date.now()}-${i}@example.invalid`, "wrong", xff);
  }
  r = await login(IP, `normalize-${Date.now()}-last@example.invalid`, "wrong", "198.51.100.88");
  ok("IPv4-mapped IPv6 canonicalizes to same IP bucket", r.status === 429 && r.data.reason === "ip", JSON.stringify(r.data));

  // Unknown/shared mode: account lock only, no global IP bucket.
  const unknownAccount = `unknown-${Date.now()}@example.invalid`;
  for (let i = 0; i < 5; i++) r = await login(UNKNOWN, unknownAccount, "wrong", `203.0.113.${100 + i}`);
  r = await login(UNKNOWN, unknownAccount, "wrong", "203.0.113.200");
  ok("unknown mode keeps account lock", r.status === 429 && r.data.reason === "account", JSON.stringify(r.data));
  r = await login(UNKNOWN, `unknown-other-${Date.now()}@example.invalid`, "wrong", "203.0.113.201");
  ok("unknown shared IP does not globally block others", r.status === 401, String(r.status));
  r = await login(UNKNOWN, `malformed-${Date.now()}@example.invalid`, "wrong", "not-an-ip");
  ok("malformed XFF is not trusted", r.status === 401, String(r.status));
  r = await login(UNKNOWN, `oversized-${Date.now()}@example.invalid`, "wrong", "1.2.3.4," .repeat(500));
  ok("oversized XFF is not trusted", r.status !== 200, String(r.status));

  // Emergency limit in unknown mode, separate reason.
  for (let i = 0; i < 2; i++) await login(EMERGENCY, `emergency-${Date.now()}-${i}@example.invalid`, "wrong");
  r = await login(EMERGENCY, `emergency-${Date.now()}-3@example.invalid`, "wrong");
  ok("emergency limit has distinct reason", r.status === 429 && r.data.reason === "emergency", JSON.stringify(r.data));
  await new Promise((resolve) => setTimeout(resolve, 2300));
  r = await login(EMERGENCY, `emergency-${Date.now()}-after@example.invalid`, "wrong");
  ok("emergency lock expires", r.status === 401, String(r.status));

  // Account lock expiry.
  const expiryAccount = `expiry-${Date.now()}@example.invalid`;
  for (let i = 0; i < 5; i++) await login(A, expiryAccount, "wrong", `192.0.2.${i}`);
  r = await login(A, expiryAccount, "wrong", "192.0.2.10");
  ok("account lock activates", r.status === 429 && r.data.reason === "account", JSON.stringify(r.data));
  await new Promise((resolve) => setTimeout(resolve, 2300));
  r = await login(A, expiryAccount, "wrong", "192.0.2.11");
  ok("account lock expires", r.status === 401, String(r.status));

  // 100 parallel attempts, two Node instances, one account.
  const parallelAccount = `parallel-${Date.now()}@example.invalid`;
  const attempts = Array.from({ length: 100 }, (_, i) => login(i % 2 ? M1 : M2, parallelAccount, "wrong"));
  const results = await Promise.all(attempts);
  const limited = results.filter((x) => x.status === 429).length;
  const failed = results.filter((x) => x.status === 401).length;
  ok("100 parallel attempts do not bypass account limit", limited > 0 && failed > 0, `limited=${limited} failed=${failed}`);
  r = await login(M1, `parallel-other-${Date.now()}@example.invalid`, "wrong");
  ok("parallel account block does not block unrelated account", r.status === 401, String(r.status));

  // Persisted identifiers are keyed hashes, not raw login/IP.
  const rows = await admin.query("SELECT scope,identifier FROM public.auth_rate_limits");
  const hashed = rows.rows.every((row) => /^[0-9a-f]{64}$/.test(row.identifier));
  const raw = rows.rows.some((row) => /@|\d+\.\d+\.\d+\.\d+/.test(row.identifier));
  ok("rate-limit identifiers are keyed hashes", hashed && !raw, JSON.stringify(rows.rows.slice(0, 3)));

  // Unknown-mode events do not store the proxy socket as a client IP.
  const event = await admin.query("SELECT ip, detail FROM public.auth_events WHERE login=$1 ORDER BY id DESC LIMIT 1", [unknownAccount]);
  ok("unknown mode does not store shared proxy IP as client", event.rows[0] && event.rows[0].ip === null, JSON.stringify(event.rows[0]));

  // Bounded cleanup.
  await admin.query("INSERT INTO public.auth_rate_limits(scope,identifier,window_start,attempt_count,updated_at) VALUES ('account','cleanup-test',now()-interval '40 days',1,now()-interval '40 days')");
  const cleanup = await admin.query("SELECT public.auth_rate_limit_cleanup(30,1000) AS n");
  const gone = await admin.query("SELECT count(*)::int AS n FROM public.auth_rate_limits WHERE identifier='cleanup-test'");
  ok("bounded rate-limit cleanup removes old bucket", cleanup.rows[0].n >= 1 && gone.rows[0].n === 0, JSON.stringify({ cleanup: cleanup.rows[0], gone: gone.rows[0] }));

  console.log(`RESULT PASS=${pass} FAIL=${process.exitCode ? 1 : 0}`);
  await admin.end();
})().catch(async (e) => { console.error(e); process.exitCode = 1; await admin.end(); });
