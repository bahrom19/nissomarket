"use strict";
const assert = require("assert");
const { chromium } = require("playwright-core");
const { Pool } = require("pg");
const BASE = process.env.E2E_BASE || "http://127.0.0.1:4183";
const LOGIN = process.env.E2E_ADMIN_LOGIN || "owner@example.invalid";
const PASSWORD = process.env.E2E_ADMIN_PASSWORD;
const CHROME = process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
if (!PASSWORD) { console.error("E2E_ADMIN_PASSWORD required"); process.exit(2); }
const admin = new Pool({ host: "127.0.0.1", port: Number(process.env.ADMIN_DB_PORT || 55437), database: "nissomarket_auth_main", user: "postgres", password: process.env.ADMIN_DB_PASSWORD, max: 2 });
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
  ok("current employee shown", /Hardening Owner/.test(current || ""), current || "");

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

  const contextB = await browser.newContext({ userAgent: "Nissomarket E2E B" });
  const pageB = await contextB.newPage();
  await pageB.goto(BASE + "/admin.html");
  await submitLogin(pageB, LOGIN, PASSWORD);
  await pageB.waitForSelector("[data-admin-view]:not([hidden])");
  const revoked = await pageB.evaluate(async () => {
    const csrfCookie = document.cookie.split(";").map((v) => v.trim()).find((v) => v.startsWith("nissomarket_csrf="));
    const csrf = csrfCookie ? decodeURIComponent(csrfCookie.split("=")[1]) : "";
    const sessions = await (await fetch("/api/auth/sessions")).json();
    const target = sessions.sessions.find((s) => (s.user_agent || "").includes("E2E A"));
    if (!target) return { error: "target session not found" };
    const response = await fetch(`/api/auth/sessions/${target.id}/revoke`, { method: "POST", headers: { "X-CSRF-Token": csrf } });
    return { status: response.status };
  });
  ok("another admin revokes session", revoked.status === 200, JSON.stringify(revoked));
  await pageA.reload();
  await pageA.waitForSelector("[data-login-view]");
  ok("revoked session rejected in browser", !(await isAdmin(pageA)));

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
