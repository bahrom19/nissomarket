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
let customer;
let category;
let product;
let ownerClient;
let order;
let orderItem;

function adminMutation(client) {
  return { ...client.csrfHeaders(), "X-Requested-With": "nissomarket-admin" };
}

before(async () => {
  admin = await openAdminClient();
  await fx.resetTestFixtures(admin);
  app = await startApp();
  owner = await fx.createUser(admin, { superAdmin: true, label: "returns-ui-owner" });
  customer = await fx.createCustomer(admin, { label: "returns-ui customer" });
  category = await fx.createCategory(admin, "returns-ui");
  product = await fx.createProduct(admin, {
    categoryId: category.id,
    name: "UI return product " + fx.uid("name"),
    priceMinor: 17000
  });
  await fx.ensureProductInventory(admin, product, { onHand: 6, reserved: 0, safetyStock: 0, overwrite: true });
  ownerClient = new TestHttpClient(app.base);
  assert.equal((await ownerClient.login(owner.email, owner.password)).status, 200);
  const created = await fx.createOrderViaApi(new TestHttpClient(app.base), admin, {
    product,
    customer,
    quantity: 2,
    payment: "QR",
    method: "pickup",
    seedInventory: false,
    comment: "returns UI order"
  });
  assert.equal(created.response.status, 201, JSON.stringify(created.response.body));
  order = created.order;
  for (const status of ["confirmed", "preparing", "ready", "completed"]) {
    const changed = await ownerClient.request(`/api/admin/orders/${order.id}/status`, {
      method: "PATCH",
      headers: adminMutation(ownerClient),
      body: { status, reason: "returns UI completion" }
    });
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
  }
  orderItem = (await admin.query(
    "SELECT id FROM public.order_items WHERE order_id=$1 ORDER BY line_no LIMIT 1",
    [order.id]
  )).rows[0];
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

test("admin order detail records an explicit stock return from the interface", async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 950 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  try {
    await page.goto(`${app.base}/admin.html?lang=ru`, { waitUntil: "domcontentloaded" });
    await page.fill("#adminLogin", owner.email);
    await page.fill("#adminPassword", owner.password);
    await page.locator("[data-login-submit]").click();
    await page.waitForSelector("[data-admin-view]:not([hidden])");
    await page.goto(`${app.base}/admin-orders.html?lang=ru`, { waitUntil: "domcontentloaded" });
    const card = page.locator(`[data-admin-order="${order.id}"]`);
    await card.waitFor({ state: "visible", timeout: 30000 });
    await card.locator("[data-order-open]").click();
    await page.locator("[data-order-modal].is-open [data-order-return]").waitFor({ state: "visible", timeout: 30000 });
    await page.locator("[data-order-return]").click();
    await page.locator("[data-return-modal].is-open").waitFor({ state: "visible", timeout: 30000 });
    await page.locator("[data-return-quantity]").fill("1");
    await page.locator("[data-return-disposition]").selectOption("receipt");
    await page.locator("[data-return-reason]").fill("customer returned one item");
    await page.locator("[data-return-submit]").click();
    await page.waitForFunction(() => !document.querySelector("[data-return-modal]")?.classList.contains("is-open"), null, { timeout: 30000 });
    await page.waitForFunction(() => {
      const detail = document.querySelector("[data-order-detail]");
      return Boolean(detail && /Возвращено:\s*1/.test(detail.textContent) && /Можно вернуть:\s*1/.test(detail.textContent));
    }, null, { timeout: 30000 });
    assert.equal((await admin.query("SELECT count(*)::int AS n FROM public.inventory_returns WHERE order_id=$1", [order.id])).rows[0].n, 1);
    const stored = (await admin.query(
      "SELECT on_hand, reserved FROM public.store_inventory WHERE variant_id=(SELECT id FROM public.product_variants WHERE product_id=$1 AND is_default)",
      [product.id]
    )).rows[0];
    assert.equal(Number(stored.on_hand), 5);
    assert.equal(Number(stored.reserved), 0);
    assert.equal(orderItem.id.length > 0, true);
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});
