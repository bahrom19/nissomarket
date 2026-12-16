"use strict";

const { before, after, test } = require("node:test");
const assert = require("node:assert/strict");
const { chromium } = require("playwright-core");

const { startApp } = require("../support/app-server");
const { openAdminClient } = require("../support/test-db");
const { TestHttpClient } = require("../support/http");
const fx = require("../support/fixtures");

let app;
let admin;
let browser;
let owner;
let category;
let customer;
const products = [];
const orders = [];
const cartTokens = [];

function chromePath() {
  const value = process.env.CHROME_PATH;
  if (!value) throw new Error("CHROME_PATH is required for test:e2e (headless Chromium executable)");
  return value;
}

function layout(page) {
  return page.evaluate(() => {
    const r = (sel) => {
      const el = document.querySelector(sel);
      if (!el) return null;
      const b = el.getBoundingClientRect();
      return { x: b.x, y: b.y, w: b.width, h: b.height, cy: b.y + b.height / 2, right: b.right };
    };
    return {
      logo: r(".header-inner .logo"),
      search: r(".header-inner [data-toggle-global-search]"),
      lang: r(".header-inner .lang-switch"),
      cart: r(".header-inner .cart-button"),
      menu: r(".header-inner .menu-button"),
      overflow: document.documentElement.scrollWidth > innerWidth + 1
    };
  });
}

async function counts(page) {
  return page.evaluate(() => ({
    slides: document.querySelectorAll("[data-promo-slider] .mk-slide").length,
    categories: document.querySelectorAll("[data-category-grid] .mk-category-tile").length,
    super: document.querySelectorAll("[data-superprice-grid] .product-card").length,
    popular: document.querySelectorAll("[data-popular-grid] .product-card").length,
    fresh: document.querySelectorAll("[data-new-grid] .product-card").length,
    recommend: document.querySelectorAll("[data-recommend-grid] .product-card").length
  }));
}

before(async () => {
  chromePath();
  admin = await openAdminClient();
  await fx.resetTestFixtures(admin);
  app = await startApp();
  owner = await fx.createUser(admin, { superAdmin: true, label: "e2e-owner" });
  category = await fx.createCategory(admin, "e2e");
  for (let i = 0; i < 12; i += 1) {
    const name = i === 0 ? "Тестовое молоко E2E" : `Синтетический товар E2E ${i}`;
    const product = await fx.createProduct(admin, { categoryId: category.id, name, priceMinor: 12345 + i * 100 });
    if (i < 6) {
      await admin.query("UPDATE public.products SET compare_at_price_minor=$1 WHERE id=$2", [product.priceMinor + 1000, product.id]);
    }
    products.push(product);
  }
  customer = await fx.createCustomer(admin, { label: "e2e customer" });
  for (let i = 0; i < 2; i += 1) {
    const info = await fx.createOrderViaApi(new TestHttpClient(app.base), admin, {
      product: products[i],
      customer,
      comment: `Synthetic E2E test order ${i}`
    });
    assert.equal(info.response.status, 201, JSON.stringify(info.response.body));
    cartTokens.push(info.cartToken);
    orders.push(info);
  }
  browser = await chromium.launch({ headless: true, executablePath: chromePath() });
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

test("RU/KZ homepage renders all rails and search reaches catalog", async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  await page.goto(`${app.base}/?lang=ru`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(1200);
  const c = await counts(page);
  assert.equal(errors.length, 0, errors.join("; "));
  assert.ok(c.slides > 0, "banners");
  assert.ok(c.categories > 0, "categories");
  assert.ok(c.super > 0, "superprice");
  assert.ok(c.popular > 0, "popular");
  assert.ok(c.fresh > 0, "new");
  assert.ok(c.recommend > 0, "recommended");
  assert.equal(await page.locator("html").getAttribute("lang"), "ru");

  await page.locator('[data-lang="kz"]:visible').first().click();
  await page.waitForTimeout(250);
  assert.equal(await page.locator("html").getAttribute("lang"), "kk");

  await page.goto(`${app.base}/?lang=ru`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(900);
  await page.fill("[data-home-search]", "молок");
  await page.locator("[data-home-search-form]").evaluate((form) => form.requestSubmit());
  await page.waitForTimeout(700);
  assert.ok(page.url().includes("catalog.html") && page.url().includes("q="), page.url());
  assert.ok((await page.locator("[data-products-grid] .product-card").count()) > 0);
  await context.close();
});

test("mobile header controls are usable at 360/390/430 and language switching works", async () => {
  for (const width of [360, 390, 430]) {
    const context = await browser.newContext({ viewport: { width, height: 700 } });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(String(error)));
    await page.goto(`${app.base}/?lang=ru`, { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(700);
    const g = await layout(page);
    assert.equal(errors.length, 0, `${width}: ${errors.join("; ")}`);
    assert.equal(g.overflow, false, `${width}: ${JSON.stringify(g)}`);
    assert.ok(g.logo && g.search && g.lang && g.cart && g.menu, `${width}: controls visible`);
    assert.ok(g.search.h >= 38 && g.cart.h >= 38 && g.menu.h >= 38, `${width}: touch sizes`);
    await page.locator('[data-lang="kz"]:visible').first().click();
    await page.waitForTimeout(200);
    assert.equal(await page.locator("html").getAttribute("lang"), "kk", `${width}: language switch`);
    await context.close();
  }
});

test("admin login, order details, CSRF rejection and unauthenticated rejection", async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  await page.goto(`${app.base}/admin.html?lang=ru`, { waitUntil: "domcontentloaded" });
  await page.fill("#adminLogin", owner.email);
  await page.fill("#adminPassword", owner.password);
  await page.locator("[data-login-submit]").click();
  await page.waitForSelector("[data-admin-view]:not([hidden])");
  await page.goto(`${app.base}/admin-orders.html?lang=ru`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(900);

  const target = orders[0].order;
  const card = page.locator(`[data-admin-order="${target.id}"]`);
  assert.equal(await card.count(), 1);
  await card.click({ position: { x: 40, y: 20 } });
  await page.waitForTimeout(700);
  assert.equal(await page.locator("[data-order-modal].is-open").count(), 1);
  const detail = await page.locator("[data-order-modal]").innerText();
  assert.ok(detail.includes(target.number), "order number");
  assert.ok(detail.includes(customer.phone), "phone");
  assert.ok(detail.includes(products[0].name), "item name");
  assert.ok(detail.includes("Synthetic E2E test order 0"), "comment");

  const csrfStatus = await page.evaluate(async (id) => {
    const response = await fetch(`/api/admin/orders/${id}/status`, {
      method: "PATCH",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", "X-Requested-With": "nissomarket-admin" },
      body: JSON.stringify({ status: "confirmed", reason: "E2E no-csrf check" })
    });
    return response.status;
  }, target.id);
  assert.equal(csrfStatus, 403);

  const anonymous = await browser.newContext();
  const anonymousPage = await anonymous.newPage();
  await anonymousPage.goto(`${app.base}/`, { waitUntil: "domcontentloaded" });
  const unauthStatus = await anonymousPage.evaluate(async (id) => {
    const response = await fetch(`/api/admin/orders/${id}`, { credentials: "same-origin" });
    return response.status;
  }, target.id);
  assert.equal(unauthStatus, 401);
  assert.equal(errors.length, 0, errors.join("; "));
  await anonymous.close();
  await context.close();
});
