"use strict";
const { Pool } = require("pg");
const BASE = process.env.AUTH_BASE || "http://127.0.0.1:4174";
const LOGIN = process.env.TEST_ADMIN_LOGIN || "owner@example.invalid";
const PASSWORD = process.env.TEST_ADMIN_PASSWORD;
if (!PASSWORD) { console.error("TEST_ADMIN_PASSWORD required"); process.exit(2); }
const pool = new Pool({
  host: process.env.AUTH_DB_HOST, port: Number(process.env.AUTH_DB_PORT || 5432),
  database: process.env.AUTH_DB_NAME, user: process.env.AUTH_DB_USER,
  password: process.env.AUTH_DB_PASSWORD, max: 2,
  options: `-c role=${process.env.AUTH_DB_ROLE || "nissomarket_auth"}`
});
let pass = 0;
function ok(name, condition, detail = "") { if (condition) { pass++; console.log("PASS", name); } else { console.error("FAIL", name, detail); process.exitCode = 1; } }
function makeJar() { return new Map(); }
function applyCookies(jar, response) {
  const values = typeof response.headers.getSetCookie === "function" ? response.headers.getSetCookie() : [response.headers.get("set-cookie")].filter(Boolean);
  for (const value of values) { const first = value.split(";")[0]; const i = first.indexOf("="); if (i > 0) jar.set(first.slice(0, i), first.slice(i + 1)); }
}
async function request(jar, path, { method = "GET", body, csrf = true, origin = BASE } = {}) {
  const headers = { "Content-Type": "application/json", "X-Requested-With": "nissomarket-admin", Origin: origin };
  const cookie = Array.from(jar.entries()).map(([k, v]) => `${k}=${v}`).join("; ");
  if (cookie) headers.Cookie = cookie;
  const csrfToken = jar.get("nissomarket_csrf");
  if (csrf && csrfToken && method !== "GET") headers["X-CSRF-Token"] = csrfToken;
  const response = await fetch(BASE + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  applyCookies(jar, response);
  let data = {};
  try { data = await response.json(); } catch { /* ignore */ }
  return { response, status: response.status, data };
}
async function login(jar, password = PASSWORD) {
  return request(jar, "/api/auth/login", { method: "POST", body: { login: LOGIN, password }, origin: BASE });
}
(async () => {
  const evil = makeJar();
  let r = await request(evil, "/api/auth/login", { method: "POST", body: { login: LOGIN, password: PASSWORD }, origin: "https://evil.example" });
  ok("cross-origin login rejected", r.status === 403, String(r.status));

  const fixation = makeJar();
  fixation.set("nissomarket_session", "attacker-fixed-token");
  r = await request(fixation, "/api/auth/login", { method: "POST", body: { login: LOGIN, password: PASSWORD } });
  ok("login replaces attacker-provided session token", r.status === 200 && fixation.get("nissomarket_session") !== "attacker-fixed-token", String(r.status));

  const jar = makeJar();
  r = await login(jar);
  ok("login", r.status === 200, String(r.status));
  const setCookie = r.response.headers.getSetCookie ? r.response.headers.getSetCookie().join(";") : r.response.headers.get("set-cookie");
  ok("session cookie HttpOnly", /HttpOnly/.test(setCookie) && /nissomarket_session=/.test(setCookie));
  ok("session cookie SameSite", /SameSite=Lax/.test(setCookie));
  ok("session token not returned in JSON", !("token" in r.data) && !("session" in r.data), JSON.stringify(r.data));
  const me = await request(jar, "/api/auth/me");
  ok("me", me.status === 200 && me.data.user.id, String(me.status));
  const userId = me.data.user.id;

  await pool.query("UPDATE public.sessions SET expires_at=now()-interval '1 hour' WHERE user_id=$1 AND revoked_at IS NULL", [userId]);
  r = await request(jar, "/api/auth/me");
  ok("expired DB session rejected", r.status === 401, String(r.status));

  const p1 = makeJar();
  r = await login(p1);
  ok("relogin", r.status === 200, String(r.status));
  const newPassword = "LocalAdminPass!6789";
  r = await request(p1, "/api/auth/password", { method: "POST", body: { currentPassword: PASSWORD, newPassword } });
  ok("password change", r.status === 200, JSON.stringify(r.data));
  const oldLogin = makeJar();
  r = await login(oldLogin, PASSWORD);
  ok("old password rejected", r.status === 401, String(r.status));
  const newLogin = makeJar();
  r = await login(newLogin, newPassword);
  ok("new password accepted", r.status === 200, String(r.status));
  // Restore local test password for repeatable runs.
  r = await request(newLogin, "/api/auth/password", { method: "POST", body: { currentPassword: newPassword, newPassword: PASSWORD } });
  ok("password restore", r.status === 200, String(r.status));

  const badEmail = `badhash-${Date.now()}@example.invalid`;
  await pool.query("INSERT INTO public.users(id,email,full_name,password_hash,status,is_super_admin) VALUES (gen_random_uuid(),$1,'Bad Hash','$argon2id$broken$0000000000000000000000000000000000000000','active',false)", [badEmail]);
  const bad = makeJar();
  r = await request(bad, "/api/auth/login", { method: "POST", body: { login: badEmail, password: "anything" } });
  ok("corrupt Argon2 hash rejected safely", r.status === 401, String(r.status));
  console.log(`RESULT PASS=${pass} FAIL=${process.exitCode ? 1 : 0}`);
  await pool.end();
})().catch(async (error) => { console.error(error); process.exitCode = 1; await pool.end(); });
