"use strict";
const assert = require("assert");
const { chromium } = require("playwright-core");
const { Pool } = require("pg");
const BASE = process.env.E2E_BASE || "http://127.0.0.1:4183";
const LOGIN = process.env.E2E_ADMIN_LOGIN || "owner@example.invalid";
const PASSWORD = process.env.E2E_ADMIN_PASSWORD;
const CHROME = process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const STORE = "00000000-0000-0000-0000-000000000001";
const secondEmail = `e2e-admin-${Date.now()}@example.invalid`;
const secondPassword = "E2ESecondAdmin!2345";
const normalEmail = `e2e-normal-${Date.now()}@example.invalid`;
const normalPassword = "E2ENormalAdmin!2345";
if (!PASSWORD) { console.error("E2E_ADMIN_PASSWORD required"); process.exit(2); }
const admin = new Pool({ host: "127.0.0.1", port: Number(process.env.ADMIN_DB_PORT || 55437), database: process.env.ADMIN_DB_NAME || "nissomarket_auth_main", user: "postgres", password: process.env.ADMIN_DB_PASSWORD, max: 2 });
let pass = 0;
let browser = null;
function ok(name, condition, detail = "") { if (condition) { pass++; console.log("PASS", name); } else { console.error("FAIL", name, detail); process.exitCode = 1; } }
async function submitLogin(page, login, password) {
  await page.fill("#adminLogin", login);
  await page.fill("#adminPassword", password);
  await page.click("[data-login-form] button[type=submit]");
}
async function isAdmin(page) { return page.locator("[data-admin-view]").isVisible(); }
(async () => {
  browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ["--no-sandbox"] });
  const contextA = await browser.newContext({ userAgent: "Nissomarket E2E A" });
  const pageA = await contextA.newPage();
  await pageA.goto(BASE + "/admin.html");
  await pageA.waitForSelector("[data-login-view]");
  ok("admin page shows login without session", !(await isAdmin(pageA)));

  await submitLogin(pageA, LOGIN, "wrong-password");
  await pageA.waitForSelector("[data-login-error]:not([hidden])");
  ok("wrong password shows login error", !(await isAdmin(pageA)));

  await submitLogin(pageA, LOGIN, PASSWORD);
  await pageA.waitForSelector("[data-admin-view]:not([hidden])");
  ok("correct login opens admin", await isAdmin(pageA));
  const current = await pageA.textContent("[data-current-user]");
  ok("current employee shown", Boolean((current || "").trim()), current || "");

  await pageA.reload();
  await pageA.waitForSelector("[data-admin-view]:not([hidden])");
  ok("active session survives refresh", await isAdmin(pageA));

  const csrfStatus = await pageA.evaluate(async () => {
    const response = await fetch("/api/admin/products", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "No CSRF" }) });
    return response.status;
  });
  ok("browser state change without CSRF rejected", csrfStatus === 403, String(csrfStatus));

  // CSRF-protected product create through the real UI.
  await pageA.click("[data-add-product]");
  await pageA.fill("#productName", "E2E Test Product");
  await pageA.selectOption("#productCategory", { label: "Овощи, фрукты, зелень" });
  await pageA.fill("#productUnit", "1 шт");
  await pageA.fill("#productPrice", "100");
  await pageA.fill("[data-image-path]", "assets/img/tomatoes.jpg");
  await pageA.click("[data-save-product]");
  await pageA.waitForFunction(() => document.body.innerText.includes("E2E Test Product"));
  ok("product management works after login", true);

  const created = await pageA.evaluate(async ({ email, password, normalEmail, normalPassword, storeId }) => {
    const csrfCookie = document.cookie.split(";").map((v) => v.trim()).find((v) => v.startsWith("nissomarket_csrf="));
    const csrf = csrfCookie ? decodeURIComponent(csrfCookie.split("=")[1]) : "";
    const headers = { "Content-Type": "application/json", "X-CSRF-Token": csrf };
    const second = await fetch("/api/auth/users", { method: "POST", headers, body: JSON.stringify({ email, fullName: "Second Super Admin", password, storeId, roleCode: "owner", isSuperAdmin: true }) });
    const normal = await fetch("/api/auth/users", { method: "POST", headers, body: JSON.stringify({ email: normalEmail, fullName: "Normal Admin", password: normalPassword, storeId, roleCode: "manager" }) });
    return { second: second.status, normal: normal.status };
  }, { email: secondEmail, password: secondPassword, normalEmail, normalPassword, storeId: STORE });
  ok("owner creates a second super admin", created.second === 201, JSON.stringify(created));

  const contextB = await browser.newContext({ userAgent: "Nissomarket E2E B" });
  const pageB = await contextB.newPage();
  await pageB.goto(BASE + "/admin.html");
  await submitLogin(pageB, secondEmail, secondPassword);
  await pageB.waitForSelector("[data-admin-view]:not([hidden])");
  const revoked = await pageB.evaluate(async () => {
    const csrfCookie = document.cookie.split(";").map((v) => v.trim()).find((v) => v.startsWith("nissomarket_csrf="));
    const csrf = csrfCookie ? decodeURIComponent(csrfCookie.split("=")[1]) : "";
    const sessions = await (await fetch("/api/auth/sessions")).json();
    const target = sessions.sessions.find((s) => (s.user_agent || "").includes("E2E A"));
    const self = sessions.sessions.find((s) => (s.user_agent || "").includes("E2E B"));
    if (!target) return { error: "target session not found", sessions: sessions.sessions };
    const response = await fetch(`/api/auth/sessions/${target.id}/revoke`, { method: "POST", headers: { "X-CSRF-Token": csrf } });
    return { status: response.status, selfSession: self ? self.id : null };
  });
  ok("second super admin revokes first admin session", revoked.status === 200, JSON.stringify(revoked));
  await pageA.reload();
  await pageA.waitForSelector("[data-login-view]");
  ok("revoked session rejected in browser", !(await isAdmin(pageA)));

  const normalContext = await browser.newContext({ userAgent: "Nissomarket E2E Normal" });
  const normalPage = await normalContext.newPage();
  await normalPage.goto(BASE + "/admin.html");
  await submitLogin(normalPage, normalEmail, normalPassword);
  await normalPage.waitForSelector("[data-admin-view]:not([hidden])");
  const normalRevoke = await normalPage.evaluate(async ({ targetId }) => {
    const csrfCookie = document.cookie.split(";").map((v) => v.trim()).find((v) => v.startsWith("nissomarket_csrf="));
    const csrf = csrfCookie ? decodeURIComponent(csrfCookie.split("=")[1]) : "";
    if (!targetId) return { error: "target session not available" };
    const response = await fetch(`/api/auth/sessions/${targetId}/revoke`, { method: "POST", headers: { "X-CSRF-Token": csrf } });
    return { status: response.status };
  }, { targetId: revoked.selfSession });
  ok("normal admin cannot revoke another user's session", normalRevoke.status === 404, JSON.stringify(normalRevoke));

  // Expiry for a fresh session.
  await submitLogin(pageA, LOGIN, PASSWORD);
  await pageA.waitForSelector("[data-admin-view]:not([hidden])");
  await admin.query("UPDATE public.sessions SET expires_at=now()-interval '1 hour' WHERE user_id=(SELECT id FROM public.users WHERE email=$1)", [LOGIN]);
  await pageA.reload();
  await pageA.waitForSelector("[data-login-view]");
  ok("expired session rejected in browser", !(await isAdmin(pageA)));

  // Logout and re-entry.
  await submitLogin(pageA, LOGIN, PASSWORD);
  await pageA.waitForSelector("[data-admin-view]:not([hidden])");
  await pageA.click("[data-logout]");
  await pageA.waitForSelector("[data-login-view]");
  await pageA.goto(BASE + "/admin.html");
  await pageA.waitForSelector("[data-login-view]");
  ok("logout returns to login", !(await isAdmin(pageA)));

  console.log(`RESULT PASS=${pass} FAIL=${process.exitCode ? 1 : 0}`);
  await browser.close();
  await admin.end();
})().catch(async (e) => { console.error(e); process.exitCode = 1; await browser?.close().catch(()=>{}); await admin.end().catch(()=>{}); });
