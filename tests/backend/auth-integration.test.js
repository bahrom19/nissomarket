"use strict";

const assert = require("assert");
const BASE = process.env.AUTH_BASE || "http://127.0.0.1:4174";
const ADMIN_LOGIN = process.env.TEST_ADMIN_LOGIN || "owner@example.invalid";
const ADMIN_PASSWORD = process.env.TEST_ADMIN_PASSWORD;
const STORE_ID = "00000000-0000-0000-0000-000000000001";
const staffEmail = `staff-${Date.now()}@example.invalid`;
const staffPassword = "StaffLocalPass!2345";

if (!ADMIN_PASSWORD) {
  console.error("TEST_ADMIN_PASSWORD is required");
  process.exit(2);
}

function jar() { return { cookies: new Map() }; }
function applyCookies(box, response) {
  const values = typeof response.headers.getSetCookie === "function"
    ? response.headers.getSetCookie()
    : [response.headers.get("set-cookie")].filter(Boolean);
  for (const value of values) {
    const first = value.split(";")[0];
    const index = first.indexOf("=");
    if (index > 0) box.cookies.set(first.slice(0, index), first.slice(index + 1));
  }
}
function cookieHeader(box) {
  return Array.from(box.cookies.entries()).map(([k, v]) => `${k}=${v}`).join("; ");
}
async function request(box, path, { method = "GET", body, csrf = true, origin = BASE } = {}) {
  const headers = { Accept: "application/json", "X-Requested-With": "nissomarket-admin" };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (origin) headers.Origin = origin;
  const cookies = cookieHeader(box);
  if (cookies) headers.Cookie = cookies;
  const csrfToken = box.cookies.get("nissomarket_csrf");
  if (csrf && csrfToken && method !== "GET") headers["X-CSRF-Token"] = csrfToken;
  const response = await fetch(BASE + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  applyCookies(box, response);
  let data = {};
  try { data = await response.json(); } catch { /* ignore */ }
  return { status: response.status, data, headers: response.headers };
}
let passed = 0;
function ok(name, condition, detail = "") {
  if (condition) { passed += 1; console.log("PASS", name); }
  else { console.error("FAIL", name, detail); process.exitCode = 1; }
}

(async () => {
  const anonymous = jar();
  let r = await request(anonymous, "/api/health");
  ok("health", r.status === 200 && r.data.ok === true);
  r = await request(anonymous, "/api/admin/products");
  ok("admin products require auth", r.status === 401, String(r.status));
  r = await request(anonymous, "/api/auth/me");
  ok("me unauthenticated", r.status === 401, String(r.status));

  r = await request(anonymous, "/api/auth/login", { method: "POST", body: { login: ADMIN_LOGIN, password: "wrong-password" } });
  ok("wrong password rejected", r.status === 401, String(r.status));
  r = await request(anonymous, "/api/auth/login", { method: "POST", body: { login: "nobody@example.invalid", password: "wrong-password" } });
  ok("unknown user rejected uniformly", r.status === 401, String(r.status));

  const owner = jar();
  r = await request(owner, "/api/auth/login", { method: "POST", body: { login: ADMIN_LOGIN, password: ADMIN_PASSWORD } });
  ok("owner login", r.status === 200 && r.data.ok === true && r.data.user && r.data.csrfToken, JSON.stringify(r.data));
  const ownerCsrf = r.data.csrfToken;
  ok("owner session cookie", owner.cookies.has("nissomarket_session"));
  ok("csrf cookie present", owner.cookies.has("nissomarket_csrf"));

  r = await request(owner, "/api/auth/me");
  ok("me authenticated", r.status === 200 && r.data.user.id && r.data.csrfToken, JSON.stringify(r.data));
  r = await request(owner, "/api/admin/products");
  ok("admin products with session", r.status === 200 && Array.isArray(r.data.products), String(r.status));

  r = await request(owner, "/api/admin/products", { method: "POST", csrf: false, body: { name: "CSRF test" } });
  ok("state change without CSRF rejected", r.status === 403, String(r.status));
  r = await request(owner, "/api/admin/orders/00000000-0000-0000-0000-00000000d001/status", {
    method: "POST",
    body: { status: "confirmed", reason: "integration test" }
  });
  ok("HMAC signed order transition", r.status === 200 && r.data.status === "confirmed", JSON.stringify(r.data));

  r = await request(owner, "/api/auth/users", {
    method: "POST",
    body: { email: staffEmail, fullName: "Staff Test", password: staffPassword, storeId: STORE_ID, roleCode: "manager" }
  });
  ok("superadmin creates employee", r.status === 201 && r.data.id, JSON.stringify(r.data));

  const staff = jar();
  r = await request(staff, "/api/auth/login", { method: "POST", body: { login: staffEmail, password: staffPassword } });
  ok("employee login", r.status === 200 && r.data.user.is_super_admin === false, JSON.stringify(r.data));
  const staffId = r.data.user && r.data.user.id;
  r = await request(staff, "/api/auth/users", {
    method: "POST",
    body: { email: "nope@example.invalid", fullName: "Nope", password: "NopeLocalPass!2345", storeId: STORE_ID, roleCode: "manager" }
  });
  ok("normal employee cannot create users", r.status === 403, String(r.status));

  r = await request(staff, "/api/auth/sessions");
  ok("employee session list", r.status === 200 && Array.isArray(r.data.sessions) && r.data.sessions.length >= 1);
  const staffSession = r.data.sessions[0] && r.data.sessions[0].id;
  r = await request(staff, `/api/auth/sessions/${staffSession}/revoke`, { method: "POST" });
  ok("employee revokes own session", r.status === 200, String(r.status));
  r = await request(staff, "/api/auth/me");
  ok("revoked session rejected", r.status === 401, String(r.status));

  // New login, admin password reset, then disable the employee.
  await request(staff, "/api/auth/login", { method: "POST", body: { login: staffEmail, password: staffPassword } });
  const resetPassword = "StaffResetPass!2345";
  r = await request(owner, `/api/auth/users/${staffId}/password`, { method: "POST", body: { password: resetPassword } });
  ok("superadmin resets employee password", r.status === 200, String(r.status));
  const oldStaff = jar();
  r = await request(oldStaff, "/api/auth/login", { method: "POST", body: { login: staffEmail, password: staffPassword } });
  ok("old employee password rejected after reset", r.status === 401, String(r.status));
  const resetStaff = jar();
  r = await request(resetStaff, "/api/auth/login", { method: "POST", body: { login: staffEmail, password: resetPassword } });
  ok("new employee password accepted after reset", r.status === 200, String(r.status));
  r = await request(owner, `/api/auth/users/${staffId}/status`, { method: "PATCH", body: { status: "suspended" } });
  ok("superadmin suspends employee", r.status === 200, String(r.status));
  const disabled = jar();
  r = await request(disabled, "/api/auth/login", { method: "POST", body: { login: staffEmail, password: resetPassword } });
  ok("suspended employee cannot login", r.status === 401, String(r.status));

  // Rate limit: unknown identifier with repeated failures.
  const limited = jar();
  const limitedLogin = `limit-${Date.now()}@example.invalid`;
  let lastStatus = 0;
  for (let i = 0; i < 6; i += 1) {
    r = await request(limited, "/api/auth/login", { method: "POST", body: { login: limitedLogin, password: "wrong-password" } });
    lastStatus = r.status;
  }
  ok("login rate limit activates", lastStatus === 429, String(lastStatus));

  r = await request(owner, "/api/auth/logout", { method: "POST" });
  ok("logout", r.status === 200);
  r = await request(owner, "/api/auth/me");
  ok("logout revokes session", r.status === 401, String(r.status));

  console.log(`RESULT PASS=${passed} FAIL=${process.exitCode ? 1 : 0}`);
})().catch((error) => {
  console.error("FAIL test runner", error);
  process.exitCode = 1;
});
