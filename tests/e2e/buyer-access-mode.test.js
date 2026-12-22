"use strict";

const { before, after, test } = require("node:test");
const assert = require("node:assert/strict");
const { chromium } = require("playwright-core");

const { startApp } = require("../support/app-server");
const { openAdminClient } = require("../support/test-db");
const fx = require("../support/fixtures");

let app;
let admin;
let browser;
let owner;
let manager;
let category;
let product;

function chromePath() {
  const value = process.env.CHROME_PATH;
  if (!value) throw new Error("CHROME_PATH is required for test:e2e");
  return value;
}

async function loginAdmin(page, user) {
  await page.goto(`${app.base}/admin.html?lang=ru`, { waitUntil: "domcontentloaded" });
  await page.fill("#adminLogin", user.email);
  await page.fill("#adminPassword", user.password);
  await page.click("[data-login-submit]");
  await page.waitForSelector("[data-admin-view]:not([hidden])");
}

async function openSettings(page) {
  await page.goto(`${app.base}/admin-settings.html?lang=ru`, { waitUntil: "domcontentloaded" });
  await page.locator("[data-settings-app]:not([hidden])").waitFor({ state: "visible" });
}

before(async () => {
  chromePath();
  admin = await openAdminClient();
  await fx.resetTestFixtures(admin);
  app = await startApp({
    buyerAccessMode: "guest",
    customerAuthMode: "production",
    customerOtpMode: "disabled"
  });
  owner = await fx.createUser(admin, { role: "owner", label: "access-e2e-owner" });
  manager = await fx.createUser(admin, { role: "manager", label: "access-e2e-manager" });
  category = await fx.createCategory(admin, "access-e2e");
  product = await fx.createProduct(admin, {
    categoryId: category.id,
    name: "Synthetic access mode product",
    priceMinor: 125000
  });
  browser = await chromium.launch({ headless: true, executablePath: chromePath() });
});

after(async () => {
  try {
    if (browser) await browser.close();
    if (app) await app.stop();
    await admin.query("UPDATE public.stores SET buyer_access_mode='guest' WHERE id=$1", [fx.STORE_ID]);
    if (admin) await fx.resetTestFixtures(admin);
  } finally {
    if (admin) await admin.end().catch(() => {});
  }
});

test("guest mode redirects buyer pages, hides buyer nav and keeps admin auth working", async () => {
  await admin.query("UPDATE public.stores SET buyer_access_mode='guest' WHERE id=$1", [fx.STORE_ID]);
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  try {
    await page.goto(`${app.base}/?lang=ru`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => {
      const node = document.querySelector(".buyer-nav-header");
      return Boolean(node && node.hidden);
    });

    for (const path of ["/login.html", "/register.html", "/recovery.html", "/account.html", "/addresses.html"]) {
      await page.goto(`${app.base}${path}?lang=ru`, { waitUntil: "domcontentloaded" });
      await page.waitForFunction(() => window.location.pathname === "/");
    }

    const meStatus = await page.evaluate(async () => {
      const response = await fetch("/api/customer-auth/me", { cache: "no-store" });
      return response.status;
    });
    assert.equal(meStatus, 401);

    await loginAdmin(page, owner);
    await openSettings(page);
    assert.equal((await page.locator("[data-settings-current]").innerText()).trim(), "Гостевой режим");
    assert.match(await page.locator(".admin-settings-warning").innerText(), /сессии/i);
    assert.match(await page.locator(".admin-settings-note").last().innerText(), /OTP/);
  } finally {
    await context.close();
  }
});

test("owner switches to authenticated; registration remains disabled and buyer pages require login", async () => {
  await admin.query("UPDATE public.stores SET buyer_access_mode='guest' WHERE id=$1", [fx.STORE_ID]);
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  try {
    await loginAdmin(page, owner);
    await openSettings(page);
    await page.check('input[name="buyerAccessMode"][value="authenticated"]');
    page.once("dialog", (dialog) => dialog.accept());
    const [response] = await Promise.all([
      page.waitForResponse((r) => new URL(r.url()).pathname === "/api/admin/settings/buyer-access-mode" && r.request().method() === "PUT"),
      page.locator("[data-settings-save]").click()
    ]);
    assert.equal(response.status(), 200);
    await page.waitForFunction(() => document.querySelector("[data-settings-current]").textContent.trim() === "Авторизация покупателей");

    await page.goto(`${app.base}/login.html?lang=ru`, { waitUntil: "domcontentloaded" });
    assert.equal(new URL(page.url()).pathname, "/login.html");

    await page.goto(`${app.base}/register.html?lang=ru`, { waitUntil: "domcontentloaded" });
    assert.equal(new URL(page.url()).pathname, "/login.html");

    await page.goto(`${app.base}/account.html?lang=ru`, { waitUntil: "domcontentloaded" });
    assert.equal(new URL(page.url()).pathname, "/login.html");
    assert.equal(new URL(page.url()).searchParams.get("next"), "/account.html");

    await page.goto(`${app.base}/?lang=ru`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => {
      const node = document.querySelector(".buyer-nav-header");
      return Boolean(node && !node.hidden && node.getAttribute("aria-busy") === "false");
    });
    assert.equal((await page.locator(".buyer-nav-header").innerText()).trim(), "Войти");
  } finally {
    await context.close();
  }
});

test("manager can read buyer access settings but cannot change them", async () => {
  await admin.query("UPDATE public.stores SET buyer_access_mode='guest' WHERE id=$1", [fx.STORE_ID]);
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  try {
    await loginAdmin(page, manager);
    await openSettings(page);
    assert.equal((await page.locator("[data-settings-current]").innerText()).trim(), "Гостевой режим");
    assert.equal(await page.locator("[data-settings-save]").isHidden(), true);
    assert.equal(await page.locator("[data-settings-readonly]").isVisible(), true);
    assert.equal(await page.locator('input[name="buyerAccessMode"][value="guest"]').isDisabled(), true);
  } finally {
    await context.close();
  }
});

test("guest checkout remains available in guest mode", async () => {
  await admin.query("UPDATE public.stores SET buyer_access_mode='guest' WHERE id=$1", [fx.STORE_ID]);
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  try {
    await page.goto(`${app.base}/?lang=ru`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector(".product-card");
    await page.waitForFunction(() => window.NissoStore && window.NissoStore.isSearchReady());
    await page.waitForFunction(() => Array.from(document.querySelectorAll(".mk-product-section")).every((section) => !section.hidden || !section.querySelector(".product-card")));
    await page.evaluate(async (id) => {
      await window.NissoStore.addToCart(id, null, 1);
    }, product.legacyId);
    await page.locator("[data-open-cart]:visible").first().click();
    await page.locator("[data-cart-drawer].is-open").waitFor({ state: "visible" });
    await page.locator("[data-checkout]").click();
    await page.locator("[data-checkout-modal].is-open").waitFor({ state: "visible" });
    assert.equal(await page.locator("#customerName").isVisible(), true);
    assert.equal(await page.locator("#customerName").inputValue(), "");
    assert.equal(await page.locator("#customerComment").isVisible(), true);
  } finally {
    await context.close();
  }
});
