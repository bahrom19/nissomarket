"use strict";

const { before, after, test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { chromium } = require("playwright-core");

const { startApp } = require("../support/app-server");
const { openAdminClient } = require("../support/test-db");
const { TestHttpClient } = require("../support/http");
const fx = require("../support/fixtures");

let app;
let admin;
let browser;
let validationUser;
let rotationUser;

async function loginAdmin(page, user) {
  await page.goto(`${app.base}/admin.html?lang=ru`, { waitUntil: "domcontentloaded" });
  await page.fill("#adminLogin", user.email);
  await page.fill("#adminPassword", user.password);
  await page.click("[data-login-submit]");
  await page.waitForSelector("[data-admin-view]:not([hidden])", { timeout: 30000 });
}

async function openPasswordPage(page, user) {
  await loginAdmin(page, user);
  const link = page.locator('a[href="admin-password.html"]:visible').first();
  await link.waitFor({ state: "visible", timeout: 10000 });
  await link.click();
  await page.waitForURL("**/admin-password.html", { timeout: 10000 });
  await page.waitForSelector("[data-password-app]:not([hidden])", { timeout: 30000 });
}

before(async () => {
  admin = await openAdminClient();
  await fx.resetTestFixtures(admin);
  app = await startApp();
  validationUser = await fx.createUser(admin, { role: "manager", label: "password-validation" });
  rotationUser = await fx.createUser(admin, { role: "manager", label: "password-rotation" });
  browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
  });
});

after(async () => {
  try {
    if (browser) await browser.close();
    if (app) await app.stop();
    if (admin) await fx.resetTestFixtures(admin);
  } finally {
    if (admin) await admin.end().catch(() => {});
  }
});

test("unauthenticated users cannot access the password form", { timeout: 60000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  try {
    await page.goto(`${app.base}/admin-password.html?lang=ru`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector("[data-password-login]:not([hidden])", { timeout: 30000 });
    assert.equal(await page.locator("[data-password-app]").isHidden(), true);
    assert.equal(await page.locator("[data-password-form]").isVisible(), false);
  } finally {
    await context.close();
  }
});

test("admin password page validates length and confirmation without sending a request", { timeout: 60000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  let passwordPosts = 0;
  page.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname === "/api/auth/password") {
      passwordPosts += 1;
    }
  });
  try {
    await openPasswordPage(page, validationUser);
    assert.equal(await page.locator("[data-password-current]").getAttribute("type"), "password");
    assert.equal(await page.locator("[data-password-new]").getAttribute("type"), "password");
    assert.equal(await page.locator("[data-password-confirm]").getAttribute("type"), "password");
    assert.equal(await page.locator("[data-password-new]").getAttribute("minlength"), "16");

    const shortPassword = crypto.randomBytes(12).toString("base64url").slice(0, 15);
    await page.fill("[data-password-current]", validationUser.password);
    await page.fill("[data-password-new]", shortPassword);
    await page.fill("[data-password-confirm]", shortPassword);
    await page.click("[data-password-submit]");
    await page.locator("[data-password-error]:not([hidden])").waitFor({ state: "visible" });
    assert.match(await page.locator("[data-password-error]").innerText(), /минимум 16/);
    assert.equal(passwordPosts, 0);

    const newPassword = crypto.randomBytes(24).toString("base64url");
    await page.fill("[data-password-current]", validationUser.password);
    await page.fill("[data-password-new]", newPassword);
    await page.fill("[data-password-confirm]", newPassword + "different");
    await page.click("[data-password-submit]");
    await page.locator("[data-password-error]:not([hidden])").waitFor({ state: "visible" });
    assert.match(await page.locator("[data-password-error]").innerText(), /не совпадают/i);
    assert.equal(passwordPosts, 0);
  } finally {
    await context.close();
  }
});

test("admin changes own password; current session survives, others are revoked and logs stay clean", { timeout: 120000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const otherSession = new TestHttpClient(app.base);
  let page;
  let newContext;
  try {
    assert.equal((await otherSession.login(rotationUser.email, rotationUser.password)).status, 200);
    page = await context.newPage();
    const consoleMessages = [];
    page.on("console", (message) => consoleMessages.push(message.text()));
    await openPasswordPage(page, rotationUser);

    const newPassword = crypto.randomBytes(24).toString("base64url");
    const wrongCurrent = crypto.randomBytes(24).toString("base64url");

    await page.fill("[data-password-current]", wrongCurrent);
    await page.fill("[data-password-new]", newPassword);
    await page.fill("[data-password-confirm]", newPassword);
    await page.click("[data-password-submit]");
    await page.locator("[data-password-error]:not([hidden])").waitFor({ state: "visible" });
    assert.match(await page.locator("[data-password-error]").innerText(), /Неверный текущий пароль/);
    assert.equal(await page.inputValue("[data-password-current]"), "");
    assert.equal(await page.inputValue("[data-password-new]"), "");
    assert.equal(await page.inputValue("[data-password-confirm]"), "");

    await page.fill("[data-password-current]", rotationUser.password);
    await page.fill("[data-password-new]", newPassword);
    await page.fill("[data-password-confirm]", newPassword);
    await page.click("[data-password-submit]");
    await page.locator("[data-password-success]:not([hidden])").waitFor({ state: "visible" });
    assert.match(await page.locator("[data-password-success]").innerText(), /Пароль изменён/);
    assert.equal(await page.inputValue("[data-password-current]"), "");
    assert.equal(await page.inputValue("[data-password-new]"), "");
    assert.equal(await page.inputValue("[data-password-confirm]"), "");

    const currentSessionStatus = await page.evaluate(async () => {
      const response = await fetch("/api/auth/me", { credentials: "same-origin", cache: "no-store" });
      return response.status;
    });
    assert.equal(currentSessionStatus, 200);
    assert.equal((await otherSession.request("/api/auth/me")).status, 401);

    newContext = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const newPage = await newContext.newPage();
    await loginAdmin(newPage, { email: rotationUser.email, password: newPassword });
    assert.equal(await newPage.locator("[data-admin-view]:not([hidden])").isVisible(), true);

    assert.equal((await new TestHttpClient(app.base).login(rotationUser.email, rotationUser.password)).status, 401);
    assert.equal((await new TestHttpClient(app.base).login(rotationUser.email, newPassword)).status, 200);

    const output = app.output();
    assert.ok(!output.includes(rotationUser.password));
    assert.ok(!output.includes(newPassword));
    assert.ok(!consoleMessages.some((line) => line.includes(rotationUser.password) || line.includes(newPassword)));
  } finally {
    if (newContext) await newContext.close().catch(() => {});
    await context.close().catch(() => {});
  }
});
