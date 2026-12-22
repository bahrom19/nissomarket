"use strict";

const { before, after, test } = require("node:test");
const assert = require("node:assert/strict");
const { chromium } = require("playwright-core");

const { startApp } = require("../support/app-server");
const { openAdminClient } = require("../support/test-db");
const { TestHttpClient } = require("../support/http");
const fx = require("../support/fixtures");

const CHROME = process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

let app;
let admin;
let browser;
let owner;
let category;
let product;
let customer;

before(async () => {
  admin = await openAdminClient();
  await fx.resetTestFixtures(admin);
  app = await startApp();
  owner = await fx.createUser(admin, { superAdmin: true, label: "payment-ui-owner" });
  category = await fx.createCategory(admin, "payment-ui");
  product = await fx.createProduct(admin, {
    categoryId: category.id,
    name: "Synthetic payment UI product",
    priceMinor: 20000
  });
  customer = await fx.createCustomer(admin, { label: "payment UI customer" });
  browser = await chromium.launch({ headless: true, executablePath: CHROME });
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

test("admin confirms payment in RU/KZ and buyer sees the paid status", async () => {
  const info = await fx.createOrderViaApi(new TestHttpClient(app.base), admin, {
    product,
    customer,
    payment: "QR",
    method: "pickup"
  });
  assert.equal(info.response.status, 201, JSON.stringify(info.response.body));
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  try {
    await page.goto(`${app.base}/admin.html?lang=ru`, { waitUntil: "domcontentloaded" });
    await page.fill("#adminLogin", owner.email);
    await page.fill("#adminPassword", owner.password);
    await page.locator("[data-login-submit]").click();
    await page.waitForSelector("[data-admin-view]:not([hidden])", { timeout: 30000 });

    await page.goto(`${app.base}/admin-orders.html?lang=ru`, { waitUntil: "domcontentloaded" });
    const card = page.locator(`[data-admin-order="${info.order.id}"]`);
    await card.waitFor({ state: "visible", timeout: 30000 });
    assert.match(await card.innerText(), /QR/);
    assert.match(await card.innerText(), /Не оплачен/);
    await card.locator("[data-order-open]").click();
    await page.locator("[data-order-modal].is-open").waitFor({ state: "visible", timeout: 30000 });
    await page.waitForFunction(() => {
      const detail = document.querySelector("[data-order-detail]");
      return Boolean(detail && /Способ оплаты/.test(detail.textContent) && /Не оплачен/.test(detail.textContent) && detail.querySelector("[data-payment-confirm]"));
    }, null, { timeout: 30000 });
    assert.equal(await page.locator("[data-payment-confirm]").innerText(), "Оплата получена");
    await page.locator("[data-order-modal] [data-close-order]").last().click();
    await page.locator("[data-order-modal].is-open").waitFor({ state: "hidden", timeout: 30000 }).catch(() => {});

    await page.locator('[data-lang="kz"]:visible').first().click();
    await page.waitForFunction(() => window.NissoI18n && window.NissoI18n.lang === "kz");
    await card.waitFor({ state: "visible", timeout: 30000 });
    assert.match(await card.innerText(), /Төленбеген/);
    await card.locator("[data-order-open]").click();
    await page.locator("[data-order-modal].is-open").waitFor({ state: "visible", timeout: 30000 });
    await page.waitForFunction(() => {
      const detail = document.querySelector("[data-order-detail]");
      return Boolean(detail && /Төлем тәсілі/.test(detail.textContent) && /Төлем күйі/.test(detail.textContent) && /Төленбеген/.test(detail.textContent) && detail.querySelector("[data-payment-confirm]"));
    }, null, { timeout: 30000 });
    assert.equal(await page.locator("[data-payment-confirm]").innerText(), "Төлем алынды");
    await page.locator("[data-payment-confirm]").click();
    await page.waitForFunction(() => {
      const detail = document.querySelector("[data-order-detail]");
      return Boolean(detail && /Төленді/.test(detail.textContent) && !detail.querySelector("[data-payment-confirm]"));
    }, null, { timeout: 30000 });

    const payment = (await admin.query(
      "SELECT id, status, paid_at FROM public.payments WHERE order_id=$1 ORDER BY created_at DESC LIMIT 1",
      [info.order.id]
    )).rows[0];
    assert.equal(payment.status, "paid");
    assert.ok(payment.paid_at);
    const order = (await admin.query("SELECT payment_status FROM public.orders WHERE id=$1", [info.order.id])).rows[0];
    assert.equal(order.payment_status, "paid");
    const history = (await admin.query(
      "SELECT from_status, to_status FROM public.payment_status_history WHERE payment_id=$1 ORDER BY created_at",
      [payment.id]
    )).rows;
    assert.deepEqual(history, [{ from_status: "pending", to_status: "paid" }]);

    const buyer = await new TestHttpClient(app.base).request(`/api/orders/${info.order.id}`, {
      headers: { "X-Order-Token": info.accessToken }
    });
    assert.equal(buyer.status, 200);
    assert.equal(buyer.body.order.paymentStatus, "paid");
    assert.equal(buyer.body.order.paymentMethod, "qr");
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});
