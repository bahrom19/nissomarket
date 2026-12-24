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

async function openStore(page, lang) {
  await page.goto(`${app.base}/?lang=${lang}`, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => (
    document.documentElement.dataset.nissoStoreReady === "1" &&
    window.NissoStore && window.NissoStore.isSearchReady()
  ), null, { timeout: 30000 });
  if (lang === "kz") await page.waitForFunction(() => window.NissoI18n && window.NissoI18n.lang === "kz");
}

async function openCheckoutWith(page, product, quantity = 1) {
  await page.evaluate(async ({ id, qty }) => {
    await window.NissoStore.addToCart(id, null, qty);
  }, { id: product.legacyId, qty: quantity });
  await page.locator("[data-open-cart]:visible").first().click();
  await page.locator("[data-cart-drawer].is-open").waitFor({ state: "visible", timeout: 15000 });
  await page.locator("[data-checkout]").click();
  await page.locator("[data-checkout-modal].is-open").waitFor({ state: "visible", timeout: 15000 });
  await page.locator('label:has(input[name="method"][value="pickup"])').click();
  await page.fill("#customerName", "Гость Проверка");
  await page.fill("#customerPhone", "77000000000");
}

async function counts() {
  const order = await admin.query("SELECT count(*)::int AS n FROM public.orders");
  const payment = await admin.query("SELECT count(*)::int AS n FROM public.payments");
  return { orders: order.rows[0].n, payments: payment.rows[0].n };
}

async function submitAndExpectUnavailable(page, expectedCode = "CART_ITEMS_UNAVAILABLE") {
  const [response] = await Promise.all([
    page.waitForResponse((r) => new URL(r.url()).pathname === "/api/orders" && r.request().method() === "POST"),
    page.locator("[data-submit-order]").click()
  ]);
  assert.equal(response.status(), 409);
  const body = await response.json();
  assert.equal(body.code, expectedCode);
  await page.locator("[data-checkout-unavailable]").waitFor({ state: "visible", timeout: 15000 });
  return body;
}

async function removeUnavailableAndVerify(page) {
  const [removeResponse] = await Promise.all([
    page.waitForResponse((r) => {
      const path = new URL(r.url()).pathname;
      return (path === "/api/cart" && r.request().method() === "PUT") ||
        (path.startsWith("/api/cart/items/") && r.request().method() === "DELETE");
    }),
    page.locator("[data-remove-unavailable]").click()
  ]);
  assert.equal(removeResponse.status(), 200);
  await page.waitForFunction(() => window.NissoStore.getCart().length === 0, null, { timeout: 15000 });
  const token = await page.evaluate(() => localStorage.getItem("nissomarket_cart_token_v1"));
  assert.ok(token);
  const serverCart = await new TestHttpClient(app.base).request("/api/cart", { headers: { "X-Cart-Token": token } });
  assert.equal(serverCart.status, 200);
  assert.equal(serverCart.body.cart.items.length, 0);
}

before(async () => {
  admin = await openAdminClient();
  await fx.resetTestFixtures(admin);
  app = await startApp();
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

test("RU checkout lists a deactivated product and removes it from the cart", async () => {
  const category = await fx.createCategory(admin, "revalidation-e2e-ru-" + fx.uid("cat"));
  const product = await fx.createProduct(admin, {
    categoryId: category.id,
    name: "Товар для удаления " + fx.uid("name"),
    priceMinor: 21000
  });
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  try {
    await openStore(page, "ru");
    await openCheckoutWith(page, product);
    await admin.query("UPDATE public.products SET status='archived' WHERE id=$1", [product.id]);
    const before = await counts();
    await submitAndExpectUnavailable(page);
    assert.match(await page.locator("[data-checkout-error]").innerText(), /Некоторые товары из корзины больше недоступны/);
    const unavailable = await page.locator("[data-checkout-unavailable]").innerText();
    assert.match(unavailable, new RegExp(product.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.match(unavailable, /Товар снят с продажи/);
    assert.match(unavailable, /Удалить недоступные товары/);
    assert.deepEqual(await counts(), before);
    await removeUnavailableAndVerify(page);
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("RU checkout reports stock shortage with available quantity and removes the item", async () => {
  const category = await fx.createCategory(admin, "inventory-checkout-e2e-" + fx.uid("cat"));
  const product = await fx.createProduct(admin, {
    categoryId: category.id,
    name: "Stock shortage product " + fx.uid("name"),
    priceMinor: 23000
  });
  await fx.ensureProductInventory(admin, product, { onHand: 1, overwrite: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  try {
    await openStore(page, "ru");
    await openCheckoutWith(page, product, 2);
    const before = await counts();
    await submitAndExpectUnavailable(page, "INSUFFICIENT_STOCK");
    assert.match(await page.locator("[data-checkout-error]").innerText(), /Недостаточно товара на складе/);
    const unavailable = await page.locator("[data-checkout-unavailable]").innerText();
    assert.match(unavailable, /Недостаточно на складе/);
    assert.match(unavailable, /Доступно: 1/);
    assert.match(unavailable, /Запрошено: 2/);
    assert.deepEqual(await counts(), before);
    await removeUnavailableAndVerify(page);
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("KZ checkout shows unavailable category copy and removes the item", async () => {
  const category = await fx.createCategory(admin, "revalidation-e2e-kz-" + fx.uid("cat"));
  const product = await fx.createProduct(admin, {
    categoryId: category.id,
    name: "KZ category product " + fx.uid("name"),
    priceMinor: 22000
  });
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  try {
    await openStore(page, "kz");
    await openCheckoutWith(page, product);
    await admin.query("UPDATE public.categories SET is_active=false WHERE id=$1", [category.id]);
    const before = await counts();
    await submitAndExpectUnavailable(page);
    assert.match(await page.locator("[data-checkout-error]").innerText(), /Себеттегі кейбір тауарлар енді қолжетімсіз/);
    const unavailable = await page.locator("[data-checkout-unavailable]").innerText();
    assert.match(unavailable, /Тауар санаты қолжетімсіз/);
    assert.match(unavailable, /Қолжетімсіз тауарларды жою/);
    assert.deepEqual(await counts(), before);
    await removeUnavailableAndVerify(page);
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});
