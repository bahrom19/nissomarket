"use strict";
const { Pool } = require("pg");
const admin = new Pool({ host: process.env.ADMIN_DB_HOST || "127.0.0.1", port: Number(process.env.ADMIN_DB_PORT || 55437), database: "nissomarket_auth_main", user: "postgres", password: process.env.ADMIN_DB_PASSWORD, max: 2 });
let pass = 0;
function ok(name, condition, detail = "") { if (condition) { pass++; console.log("PASS", name); } else { console.error("FAIL", name, detail); process.exitCode = 1; } }
async function attempt(base, xff) {
  const login = `proxy-${Date.now()}-${Math.random().toString(16).slice(2)}@example.invalid`;
  const headers = { "Content-Type": "application/json", Origin: base };
  if (xff !== undefined) headers["X-Forwarded-For"] = xff;
  const r = await fetch(base + "/api/auth/login", { method: "POST", headers, body: JSON.stringify({ login, password: "wrong" }) });
  await r.text();
  const row = await admin.query("SELECT host(ip) AS ip FROM public.auth_events WHERE login=$1 ORDER BY id DESC LIMIT 1", [login]);
  return row.rows[0] && row.rows[0].ip;
}
(async () => {
  const spoofed = await attempt("http://127.0.0.1:4180", "203.0.113.7");
  ok("untrusted proxy ignores X-Forwarded-For", spoofed === "127.0.0.1", spoofed);
  const trusted = await attempt("http://127.0.0.1:4181", "203.0.113.7");
  ok("trusted proxy uses X-Forwarded-For", trusted === "203.0.113.7", trusted);
  const direct = await attempt("http://127.0.0.1:4181");
  ok("trusted proxy direct request uses socket address", direct === "127.0.0.1", direct);
  const prepended = await attempt("http://127.0.0.1:4181", "10.0.0.5, 203.0.113.8");
  ok("leftmost spoof not trusted", prepended === "203.0.113.8", prepended);
  const chain = await attempt("http://127.0.0.1:4182", "203.0.113.10, 127.0.0.2");
  ok("multi-proxy chain resolves client", chain === "203.0.113.10", chain);
  console.log(`RESULT PASS=${pass} FAIL=${process.exitCode ? 1 : 0}`);
  await admin.end();
})().catch(async (e) => { console.error(e); process.exitCode = 1; await admin.end(); });
