"use strict";
const { Pool } = require("pg");
const admin = new Pool({ host: "127.0.0.1", port: Number(process.env.ADMIN_DB_PORT || 55439), database: process.env.ADMIN_DB_NAME || "nissomarket_proxy_safe", user: "postgres", password: process.env.ADMIN_DB_PASSWORD, max: 2 });
let pass = 0;
function ok(name, condition, detail = "") { if (condition) { pass++; console.log("PASS", name); } else { console.error("FAIL", name, detail); process.exitCode = 1; } }
async function attempt(base, xff) {
  const login = `proxy-${Date.now()}-${Math.random().toString(16).slice(2)}@example.invalid`;
  const headers = { "Content-Type": "application/json", Origin: base };
  if (xff !== undefined) headers["X-Forwarded-For"] = xff;
  const r = await fetch(base + "/api/auth/login", { method: "POST", headers, body: JSON.stringify({ login, password: "wrong" }) });
  await r.text();
  const row = await admin.query("SELECT host(ip) AS ip, detail->>'ip_mode' AS mode FROM public.auth_events WHERE login=$1 ORDER BY id DESC LIMIT 1", [login]);
  return row.rows[0] || {};
}
(async () => {
  let row = await attempt("http://127.0.0.1:4220", "203.0.113.7");
  ok("untrusted/no-config mode ignores XFF", row.ip === null && row.mode === "unknown", JSON.stringify(row));
  row = await attempt("http://127.0.0.1:4222", "203.0.113.7");
  ok("trusted proxy resolves client", row.ip === "203.0.113.7" && row.mode === "trusted", JSON.stringify(row));
  row = await attempt("http://127.0.0.1:4222");
  ok("trusted proxy without XFF is unknown", row.ip === null && row.mode === "unknown", JSON.stringify(row));
  row = await attempt("http://127.0.0.1:4222", "10.0.0.5, 203.0.113.8");
  ok("rightmost untrusted is client; left spoof ignored", row.ip === "203.0.113.8", JSON.stringify(row));
  row = await attempt("http://127.0.0.1:4222", "2001:0db8:0000:0000:0000:0000:0000:0001");
  ok("IPv6 canonical normalization", row.ip === "2001:db8::1", JSON.stringify(row));
  row = await attempt("http://127.0.0.1:4222", "::ffff:203.0.113.9");
  ok("IPv4-mapped IPv6 normalizes to IPv4", row.ip === "203.0.113.9", JSON.stringify(row));
  row = await attempt("http://127.0.0.1:4222", "not-an-ip");
  ok("malformed XFF is unknown", row.ip === null && row.mode === "unknown", JSON.stringify(row));
  row = await attempt("http://127.0.0.1:4222", "1.2.3.4,".repeat(500));
  ok("oversized XFF is unknown", row.ip === null && row.mode === "unknown", JSON.stringify(row));
  row = await attempt("http://127.0.0.1:4226", "203.0.113.10, 127.0.0.2");
  ok("multi-proxy trusted chain resolves client", row.ip === "203.0.113.10", JSON.stringify(row));
  row = await attempt("http://127.0.0.1:4226", "127.0.0.1, 127.0.0.2");
  ok("all-trusted chain is unknown/shared", row.ip === null && row.mode === "unknown", JSON.stringify(row));
  console.log(`RESULT PASS=${pass} FAIL=${process.exitCode ? 1 : 0}`);
  await admin.end();
})().catch(async (e) => { console.error(e); process.exitCode = 1; await admin.end(); });
