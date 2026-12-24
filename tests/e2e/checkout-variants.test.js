"use strict";

const { before, after, test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { chromium } = require("playwright-core");

const { startApp } = require("../support/app-server");
const { openAdminClient } = require("../support/test-db");
const { TestHttpClient } = require("../support/http");
const fx = require("../support/fixtures");
const { hashPassword } = require("../../customer-auth");
const { normalizeKzMobilePhone } = require("../../phone-utils");

const CHROME = process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const BUYER_PASSWORD = "Synthetic variant checkout buyer password 123";

let app;
let admin;
let browser;

const normalize = (value) => String(value || "").replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();

async function waitForStore(page) {
  await page.waitForFunction(() => (
    document.documentElement.dataset.nissoStoreReady === "1" &&
    window.NissoStore && window.NissoStore.isSearchReady()
  ), null, { timeout: 30000 });
}

async function openStore(page, lang = "ru") {
  await page.goto(`${app.base}/?lang=${lang}`, { waitUntil: "domcontentloaded" });
  await waitForStore(page);
  if (lang === "kz") await page.waitForFunction(() => window.NissoI18n && window.NissoI18n.lang === "kz");
}

async function setStock(variantId, onHand) {
  await admin.query(
    `INSERT INTO public.store_inventory(store_id, variant_id, on_hand, reserved, safety_stock, version)
     VALUES ($1,$2,$3,0,0,0)
     ON CONFLICT (store_id, variant_id) DO UPDATE SET
       on_hand=EXCLUDED.on_hand, reserved=0, safety_stock=0,
       version=public.store_inventory.version+1, updated_at=now()`,
    [fx.STORE_ID, variantId, onHand]
  );
}

async function makeProduct({ name, priceMinor = 100000, altPriceMinor = 150000, altSize = "1 л", altUnit = "бутылка" } = {}) {
  const category = await fx.createCategory(admin, "checkout-variant-e2e-" + fx.uid("cat"));
  const product = await fx.createProduct(admin, {
    categoryId: category.id,
    name: name || "Checkout variant product " + fx.uid("name"),
    priceMinor
  });
  const altId = crypto.randomUUID();
  const altSku = "ALT-" + crypto.randomUUID();
  await admin.query(
    `INSERT INTO public.product_variants(
       id, store_id, product_id, variant_key, size_label, sku, price_minor,
       compare_at_price_minor, unit_label, is_default, is_active
     ) VALUES ($1,$2,$3,'alt',$4,$5,$6,NULL,$7,false,true)`,
    [altId, fx.STORE_ID, product.id, altSize, altSku, altPriceMinor, altUnit]
  );
  await setStock(product.defaultVariantId, 50);
  await setStock(altId, 50);
  return {
    product,
    alt: { id: altId, sku: altSku, priceMinor: altPriceMinor, sizeLabel: altSize, unitLabel: altUnit }
  };
}

async function waitForLine(page, variantId, qty) {
  await page.waitForFunction(({ id, count }) => {
    const line = window.NissoOrderStore.readCart().find((item) => item.variantId === id);
    return line ? Number(line.qty) === count : count === 0;
  }, { id: variantId, count: qty }, { timeout: 15000 });
}

async function addVariant(page, product, variantId, quantity = 1) {
  await page.evaluate(async ({ id, variantId, quantity }) => {
    await window.NissoStore.addToCart(id, null, quantity, variantId);
  }, { id: product.legacyId, variantId, quantity });
  await waitForLine(page, variantId, quantity);
}

async function readServerCart(page) {
  return page.evaluate(async () => {
    const token = localStorage.getItem("nissomarket_cart_token_v1");
    if (!token) return [];
    const response = await fetch("/api/cart", { headers: { "X-Cart-Token": token, "X-Cart-Contract-Version": "2" } });
    const data = await response.json();
    return (data.cart && data.cart.items) || [];
  });
}

async function openCart(page) {
  await page.locator("[data-open-cart]:visible").first().click();
  await page.locator("[data-cart-drawer].is-open").waitFor({ state: "visible", timeout: 15000 });
}

async function openCheckout(page, { buyer = false } = {}) {
  await openCart(page);
  await page.locator("[data-checkout]").click();
  await page.locator("[data-checkout-modal].is-open").waitFor({ state: "visible", timeout: 15000 });
  await page.locator('label:has(input[name="method"][value="pickup"])').click();
  if (buyer) {
    await page.waitForFunction(() => {
      const name = document.querySelector("#customerName");
      const phone = document.querySelector("#customerPhone");
      return Boolean(name && phone && name.readOnly && phone.readOnly && name.value && phone.value);
    }, null, { timeout: 15000 });
  } else {
    await page.fill("#customerName", "Гость Вариант");
    await page.fill("#customerPhone", "77000000000");
  }
}

function isOrderPost(request) {
  return new URL(request.url()).pathname === "/api/orders" && request.method() === "POST";
}

async function clickAndCaptureOrder(page, selector) {
  const [request, response] = await Promise.all([
    page.waitForRequest(isOrderPost),
    page.waitForResponse((r) => new URL(r.url()).pathname === "/api/orders" && r.request().method() === "POST"),
    page.locator(selector).click()
  ]);
  return {
    request,
    response,
    requestBody: request.postDataJSON(),
    responseBody: await response.json()
  };
}

async function orderItems(orderId) {
  return (await admin.query(
    `SELECT variant_id, sku, name_ru, name_kk, size_label, package_label, unit_label,
            quantity, unit_price_minor, line_total_minor
       FROM public.order_items WHERE order_id=$1 ORDER BY line_no`,
    [orderId]
  )).rows;
}

async function orderCount() {
  return Number((await admin.query("SELECT count(*)::int AS n FROM public.orders")).rows[0].n);
}

async function closeSuccess(page) {
  const close = page.locator("[data-success-modal] [data-close-success]").first();
  if (await close.count()) await close.click();
}

async function createBuyerAccount() {
  const phone = normalizeKzMobilePhone(fx.syntheticPhone());
  const customer = await admin.query(
    `INSERT INTO public.customers(phone, full_name, email, phone_normalized, phone_normalized_state)
     VALUES ($1,'Legacy Variant Buyer','variant-checkout-buyer@example.invalid',$1,'supported') RETURNING id`,
    [phone]
  );
  await admin.query(
    `INSERT INTO public.customer_accounts(customer_id, password_hash, phone_verified_at, display_name)
     VALUES ($1,$2,now(),'Variant Buyer')`,
    [customer.rows[0].id, await hashPassword(BUYER_PASSWORD)]
  );
  return { id: customer.rows[0].id, phone, password: BUYER_PASSWORD };
}

async function loginUi(page, account) {
  await page.goto(app.base + "/login.html");
  await page.fill("#loginPhone", account.phone);
  await page.fill("#loginPassword", account.password);
  await page.click("[data-login-submit]");
  await page.waitForURL(/account\.html/);
  await page.locator("[data-account-content]").waitFor({ state: "visible", timeout: 15000 });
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

test("selected variant checkout uses its price, expected total, survives reload and is repeatable", async () => {
  const { product, alt } = await makeProduct({ name: "Checkout Alt " + fx.uid("name") });
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  try {
    await openStore(page, "ru");
    await page.evaluate(() => { window.open = () => null; });
    await addVariant(page, product, alt.id, 2);
    await page.reload({ waitUntil: "domcontentloaded" });
    await waitForStore(page);
    await page.evaluate(() => { window.open = () => null; });
    await waitForLine(page, alt.id, 2);
    const reloaded = await readServerCart(page);
    assert.deepEqual(reloaded.map((item) => [item.variantId, item.quantity, item.unitPriceMinor]), [[alt.id, 2, alt.priceMinor]]);

    await openCheckout(page);
    const summaryLine = page.locator(`[data-checkout-items] [data-summary-variant="${alt.id}"]`);
    assert.equal(await summaryLine.count(), 1);
    const summary = normalize(await summaryLine.innerText());
    assert.match(summary, /Фасовка\s+1\s*л/i);
    assert.match(summary, /Единица продажи\s+бутылка/i);
    assert.match(summary, /×\s*2/);
    assert.match(summary, /3\s*000\s*₸/);
    assert.equal((summary.match(/Фасовка/gi) || []).length, 1);
    assert.equal((summary.match(/Единица продажи/gi) || []).length, 1);
    assert.match(normalize(await page.locator("[data-summary-subtotal]").innerText()), /3\s*000\s*₸/);
    assert.match(normalize(await page.locator("[data-summary-total]").innerText()), /3\s*000\s*₸/);

    const created = await clickAndCaptureOrder(page, "[data-submit-order]");
    assert.equal(created.response.status(), 201, JSON.stringify(created.responseBody));
    assert.equal(created.requestBody.expectedTotalMinor, 300000);
    assert.equal(Object.prototype.hasOwnProperty.call(created.requestBody, "variantId"), false);
    await page.locator("[data-success-modal]").waitFor({ state: "visible", timeout: 15000 });
    const order = created.responseBody.order;
    assert.equal(order.totalMinor, 300000);
    const rows = await orderItems(order.id);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].variant_id, alt.id);
    assert.equal(rows[0].sku, alt.sku);
    assert.equal(rows[0].name_kk, product.name + " (KK)");
    assert.equal(rows[0].size_label, alt.sizeLabel);
    assert.equal(rows[0].package_label, alt.sizeLabel);
    assert.equal(rows[0].unit_label, alt.unitLabel);
    assert.equal(Number(rows[0].unit_price_minor), 150000);
    assert.equal(Number(rows[0].line_total_minor), 300000);
    assert.equal(Number(rows[0].quantity), 2);

    // The stored result is the backend response, not a product-price rebuild.
    const stored = await page.evaluate(() => window.NissoOrderStore.readOrders()[0]);
    assert.equal(stored.items[0].variantId, alt.id);
    assert.equal(stored.items[0].sku, alt.sku);
    assert.equal(stored.items[0].sizeLabel, alt.sizeLabel);
    assert.equal(stored.items[0].nameKz, product.name + " (KK)");

    // Repeat-order reads the saved variant identity, not only the product ID.
    await page.goto(`${app.base}/orders.html?lang=ru`, { waitUntil: "domcontentloaded" });
    await page.locator("[data-orders-list]").waitFor({ state: "visible", timeout: 15000 });
    await page.locator("[data-repeat-order]").first().waitFor({ state: "visible", timeout: 15000 });
    await page.locator("[data-repeat-order]").first().click();
    await page.waitForFunction((id) => window.NissoOrderStore.readCart().some((line) => line.variantId === id), alt.id, { timeout: 15000 });
    const repeated = (await readServerCart(page)).find((item) => item.variantId === alt.id);
    assert.ok(repeated);
    assert.equal(repeated.quantity, 2);
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await closeSuccess(page).catch(() => {});
    await context.close();
  }
});

test("two variants of one product stay as two checkout and order lines", async () => {
  const { product, alt } = await makeProduct({ priceMinor: 100000, altPriceMinor: 150000 });
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  try {
    await openStore(page, "ru");
    await page.evaluate(() => { window.open = () => null; });
    await addVariant(page, product, product.defaultVariantId, 1);
    await addVariant(page, product, alt.id, 2);
    await openCheckout(page);
    assert.equal(await page.locator("[data-checkout-items] [data-summary-variant]").count(), 2);
    assert.match(normalize(await page.locator(`[data-summary-variant="${product.defaultVariantId}"]`).innerText()), /1\s*000\s*₸/);
    assert.match(normalize(await page.locator(`[data-summary-variant="${alt.id}"]`).innerText()), /3\s*000\s*₸/);
    const created = await clickAndCaptureOrder(page, "[data-submit-order]");
    assert.equal(created.response.status(), 201, JSON.stringify(created.responseBody));
    assert.equal(created.requestBody.expectedTotalMinor, 400000);
    assert.equal(created.responseBody.order.items.length, 2);
    assert.deepEqual(created.responseBody.order.items.map((item) => item.variantId).sort(), [product.defaultVariantId, alt.id].sort());
    const rows = await orderItems(created.responseBody.order.id);
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map((row) => row.variant_id).sort(), [product.defaultVariantId, alt.id].sort());
    assert.equal(Number(rows.reduce((sum, row) => sum + Number(row.line_total_minor), 0)), 400000);
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await closeSuccess(page).catch(() => {});
    await context.close();
  }
});

test("price change requires explicit variant-specific confirmation and repeats without auto confirmation", async () => {
  const { product, alt } = await makeProduct({ name: "Price change " + fx.uid("name") });
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  try {
    await openStore(page, "ru");
    await page.evaluate(() => { window.open = () => null; });
    await addVariant(page, product, alt.id, 1);
    await openCheckout(page);
    await admin.query("UPDATE public.product_variants SET price_minor=170000 WHERE id=$1", [alt.id]);
    const first = await clickAndCaptureOrder(page, "[data-submit-order]");
    assert.equal(first.response.status(), 409);
    assert.equal(first.responseBody.code, "PRICE_CHANGED");
    assert.equal(first.requestBody.expectedTotalMinor, 150000);
    await page.locator("[data-checkout-price-change]").waitFor({ state: "visible", timeout: 15000 });
    const panel = normalize(await page.locator("[data-checkout-price-change]").innerText());
    assert.match(panel, /Фасовка:?\s+1\s*л/i);
    assert.match(panel, /Единица продажи:?\s+бутылка/i);
    assert.match(panel, /1\s*500\s*₸/);
    assert.match(panel, /1\s*700\s*₸/);
    assert.equal(await page.locator(`[data-checkout-price-change] [data-price-change-variant="${alt.id}"]`).count(), 1);
    assert.equal(await page.locator("[data-success-modal].is-open").count(), 0);
    const beforeOrders = await orderCount();

    // A second price change while the first quote is awaiting confirmation must
    // produce a fresh quote and must not be confirmed automatically.
    await admin.query("UPDATE public.product_variants SET price_minor=180000 WHERE id=$1", [alt.id]);
    const second = await clickAndCaptureOrder(page, "[data-confirm-price]");
    assert.equal(second.response.status(), 409);
    assert.equal(second.responseBody.code, "PRICE_CHANGED");
    assert.equal(second.requestBody.confirmPrice, true);
    assert.equal(second.requestBody.expectedTotalMinor, 170000);
    await page.locator("[data-checkout-price-change]").waitFor({ state: "visible", timeout: 15000 });
    const secondPanel = normalize(await page.locator("[data-checkout-price-change]").innerText());
    assert.match(secondPanel, /1\s*500\s*₸/);
    assert.match(secondPanel, /1\s*800\s*₸/);
    assert.equal(await orderCount(), beforeOrders);

    const accepted = await clickAndCaptureOrder(page, "[data-confirm-price]");
    assert.equal(accepted.response.status(), 201, JSON.stringify(accepted.responseBody));
    assert.equal(accepted.requestBody.confirmPrice, true);
    assert.equal(accepted.requestBody.expectedTotalMinor, 180000);
    assert.equal(accepted.responseBody.order.totalMinor, 180000);
    const rows = await orderItems(accepted.responseBody.order.id);
    assert.equal(Number(rows[0].unit_price_minor), 180000);
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await closeSuccess(page).catch(() => {});
    await context.close();
  }
});

test("ORDER_TOTAL_MISMATCH refreshes the server cart and never records local success", async () => {
  const { product, alt } = await makeProduct({ name: "Total mismatch " + fx.uid("name"), altPriceMinor: 150000 });
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  let orderRequests = 0;
  let injected = false;
  try {
    await openStore(page, "ru");
    await addVariant(page, product, alt.id, 1);
    await openCheckout(page);
    const token = await page.evaluate(() => localStorage.getItem("nissomarket_cart_token_v1"));
    assert.ok(token);
    await page.route("**/api/orders", async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      orderRequests += 1;
      if (!injected) {
        injected = true;
        const added = await new TestHttpClient(app.base).request("/api/cart/items", {
          method: "POST",
          headers: { "X-Cart-Token": token },
          body: { productId: product.legacyId, variantId: product.defaultVariantId, quantity: 1 }
        });
        assert.equal(added.status, 200, JSON.stringify(added.body));
      }
      return route.continue();
    });
    const before = await orderCount();
    const response = await clickAndCaptureOrder(page, "[data-submit-order]");
    assert.equal(response.response.status(), 409);
    assert.equal(response.responseBody.code, "ORDER_TOTAL_MISMATCH");
    assert.equal(response.requestBody.expectedTotalMinor, 150000);
    await page.locator("[data-checkout-error]").waitFor({ state: "visible", timeout: 15000 });
    assert.match(await page.locator("[data-checkout-error]").innerText(), /Корзина обновлена/);
    await page.waitForFunction(({ productId, defaultVariantId, altVariantId }) => {
      const cart = window.NissoOrderStore.readCart();
      return cart.length === 2 &&
        cart.some((line) => line.id === productId && line.variantId === defaultVariantId) &&
        cart.some((line) => line.id === productId && line.variantId === altVariantId);
    }, { productId: product.legacyId, defaultVariantId: product.defaultVariantId, altVariantId: alt.id }, { timeout: 15000 });
    await page.waitForTimeout(500);
    assert.equal(orderRequests, 1, "ORDER_TOTAL_MISMATCH must not be retried automatically");
    assert.equal(await orderCount(), before);
    assert.equal(await page.locator("[data-success-modal].is-open").count(), 0);
    assert.equal((await readServerCart(page)).length, 2);
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await page.unroute("**/api/orders").catch(() => {});
    await context.close();
  }
});

test("removing an unavailable variant keeps its sibling variant", async () => {
  const { product, alt } = await makeProduct({ name: "Unavailable sibling " + fx.uid("name") });
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  try {
    await openStore(page, "ru");
    await addVariant(page, product, product.defaultVariantId, 1);
    await addVariant(page, product, alt.id, 1);
    await openCheckout(page);
    await admin.query("UPDATE public.product_variants SET is_active=false WHERE id=$1", [alt.id]);
    const response = await clickAndCaptureOrder(page, "[data-submit-order]");
    assert.equal(response.response.status(), 409);
    assert.equal(response.responseBody.code, "CART_ITEMS_UNAVAILABLE");
    await page.locator("[data-checkout-unavailable]").waitFor({ state: "visible", timeout: 15000 });
    const unavailable = normalize(await page.locator("[data-checkout-unavailable]").innerText());
    assert.match(unavailable, /Фасовка:\s*1\s*л/i);
    assert.match(unavailable, /Единица продажи:\s*бутылка/i);
    assert.match(unavailable, new RegExp(alt.sku));
    assert.equal(await page.locator(`[data-checkout-unavailable] [data-unavailable-variant="${alt.id}"]`).count(), 1);
    assert.equal(await page.locator(`[data-checkout-unavailable] [data-unavailable-variant="${product.defaultVariantId}"]`).count(), 0);

    const removeResponse = page.waitForResponse((r) => {
      const path = new URL(r.url()).pathname;
      return path === `/api/cart/items/${alt.id}` && r.request().method() === "DELETE";
    });
    await page.locator("[data-remove-unavailable]").click();
    assert.equal((await removeResponse).status(), 200);
    await page.waitForFunction((altVariantId) => {
      const cart = window.NissoOrderStore.readCart();
      return cart.length === 1 && cart[0].variantId !== altVariantId;
    }, alt.id, { timeout: 15000 });
    const server = await readServerCart(page);
    assert.equal(server.length, 1);
    assert.equal(server[0].variantId, product.defaultVariantId);
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("INSUFFICIENT_STOCK identifies the exact variant and keeps the sibling", async () => {
  const { product, alt } = await makeProduct({ name: "Stock variant " + fx.uid("name"), altPriceMinor: 150000 });
  await setStock(alt.id, 1);
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  try {
    await openStore(page, "ru");
    await addVariant(page, product, product.defaultVariantId, 1);
    await addVariant(page, product, alt.id, 2);
    await openCheckout(page);
    const response = await clickAndCaptureOrder(page, "[data-submit-order]");
    assert.equal(response.response.status(), 409);
    assert.equal(response.responseBody.code, "INSUFFICIENT_STOCK");
    assert.equal(response.responseBody.unavailableItems[0].variantId, alt.id);
    await page.locator("[data-checkout-unavailable]").waitFor({ state: "visible", timeout: 15000 });
    const unavailable = normalize(await page.locator("[data-checkout-unavailable]").innerText());
    assert.match(unavailable, /Фасовка:\s*1\s*л/i);
    assert.match(unavailable, /Доступно:\s*1/);
    assert.match(unavailable, /Запрошено:\s*2/);
    assert.equal(await page.locator(`[data-checkout-unavailable] [data-unavailable-variant="${alt.id}"]`).count(), 1);
    assert.equal(await page.locator(`[data-checkout-unavailable] [data-unavailable-variant="${product.defaultVariantId}"]`).count(), 0);
    assert.equal(await page.evaluate((id) => window.NissoOrderStore.readCart().some((line) => line.variantId === id), product.defaultVariantId), true);
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("checkout sync preserves the selected variant snapshot and does not replace the cart", async () => {
  const { product, alt } = await makeProduct({ name: "Sync snapshot " + fx.uid("name"), altPriceMinor: 150000 });
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  try {
    await openStore(page, "ru");
    await addVariant(page, product, product.defaultVariantId, 1);
    await addVariant(page, product, alt.id, 1);
    await openCheckout(page);
    await admin.query("UPDATE public.product_variants SET price_minor=170000 WHERE id=$1", [alt.id]);
    const cartKey = await page.evaluate(() => window.STORE_CONFIG.storage.cart);
    await page.evaluate(({ key, altVariantId }) => {
      const cart = JSON.parse(localStorage.getItem(key) || "[]").filter((line) => line.variantId === altVariantId);
      localStorage.setItem(key, JSON.stringify(cart));
    }, { key: cartKey, altVariantId: alt.id });

    const cartRequests = [];
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (url.pathname.startsWith("/api/cart")) cartRequests.push({ method: request.method(), path: url.pathname });
    });
    const response = await clickAndCaptureOrder(page, "[data-submit-order]");
    assert.equal(response.response.status(), 409);
    assert.equal(response.responseBody.code, "PRICE_CHANGED");
    assert.equal(response.requestBody.expectedTotalMinor, 150000);
    assert.equal(cartRequests.some((request) => request.method === "PUT" && request.path === "/api/cart"), false, "checkout sync must not replace the whole cart");
    assert.equal(cartRequests.some((request) => request.method === "DELETE" && request.path === `/api/cart/items/${product.defaultVariantId}`), true);
    await page.locator("[data-checkout-price-change]").waitFor({ state: "visible", timeout: 15000 });
    const panel = normalize(await page.locator("[data-checkout-price-change]").innerText());
    assert.match(panel, /1\s*500\s*₸/);
    assert.match(panel, /1\s*700\s*₸/);
    const server = await readServerCart(page);
    assert.equal(server.length, 1);
    assert.equal(server[0].variantId, alt.id);
    assert.equal(server[0].unitPriceMinor, 150000);
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("variant fingerprints and reconciliation use variantId", async () => {
  const { product, alt } = await makeProduct({ name: "Fingerprint " + fx.uid("name") });
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  try {
    await openStore(page, "ru");
    const result = await page.evaluate(({ productId, defaultVariantId, altVariantId }) => {
      const store = window.NissoOrderStore;
      const defaultLine = { id: productId, variantId: defaultVariantId, size: null, qty: 1, unitPriceMinor: 100000 };
      const altLine = { id: productId, variantId: altVariantId, size: null, qty: 2, unitPriceMinor: 150000 };
      const defaultFp = store.compositionFingerprint([defaultLine]);
      const altFp = store.compositionFingerprint([altLine]);
      const order = { items: [{ id: productId, variantId: altVariantId, size: null, qty: 1 }] };
      const partial = store.reconcileCart(order, [defaultLine, altLine]);
      const full = store.reconcileCart({ items: [
        { id: productId, variantId: defaultVariantId, size: null, qty: 1 },
        { id: productId, variantId: altVariantId, size: null, qty: 2 }
      ] }, [defaultLine, altLine]);
      return {
        defaultFp,
        altFp,
        sameOrder: store.cartFingerprint([defaultLine, altLine]) === store.cartFingerprint([altLine, defaultLine]),
        partial,
        full
      };
    }, { productId: product.legacyId, defaultVariantId: product.defaultVariantId, altVariantId: alt.id });
    assert.notEqual(result.defaultFp, result.altFp);
    assert.equal(result.sameOrder, true);
    assert.equal(result.partial.length, 2);
    assert.equal(result.partial.find((line) => line.variantId === product.defaultVariantId).qty, 1);
    assert.equal(result.partial.find((line) => line.variantId === alt.id).qty, 1);
    assert.equal(result.full.length, 0);
  } finally {
    await context.close();
  }
});

test("KZ checkout summary and price-change panel fit 390px and preserve variant labels", async () => {
  const { product, alt } = await makeProduct({ name: "KZ checkout " + fx.uid("name"), altPriceMinor: 150000 });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  try {
    await openStore(page, "kz");
    await addVariant(page, product, alt.id, 1);
    await openCheckout(page);
    assert.equal(await page.locator(`[data-checkout-items] [data-summary-variant="${alt.id}"]`).count(), 1);
    const summary = normalize(await page.locator(`[data-checkout-items] [data-summary-variant="${alt.id}"]`).innerText());
    assert.match(summary, /Қаптама/);
    assert.match(summary, /Сату бірлігі/);
    assert.match(summary, /1\s*500\s*₸/);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1), false, "checkout summary overflow at 390px");

    await admin.query("UPDATE public.product_variants SET price_minor=170000 WHERE id=$1", [alt.id]);
    const response = await clickAndCaptureOrder(page, "[data-submit-order]");
    assert.equal(response.response.status(), 409);
    assert.equal(response.responseBody.code, "PRICE_CHANGED");
    await page.locator("[data-checkout-price-change]").waitFor({ state: "visible", timeout: 15000 });
    const panel = normalize(await page.locator("[data-checkout-price-change]").innerText());
    assert.match(panel, /Баға өзгерді/);
    assert.match(panel, /Бұрынғы баға/);
    assert.match(panel, /Жаңа баға/);
    assert.match(panel, /Қаптама/);
    assert.match(panel, /Сату бірлігі/);
    assert.match(panel, /1\s*500\s*₸/);
    assert.match(panel, /1\s*700\s*₸/);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1), false, "price-change panel overflow at 390px");
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("authenticated buyer checkout saves the selected variant", async () => {
  const { product, alt } = await makeProduct({ name: "Buyer variant " + fx.uid("name"), altPriceMinor: 150000 });
  const account = await createBuyerAccount();
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  try {
    await loginUi(page, account);
    await page.goto(app.base + "/?lang=ru", { waitUntil: "domcontentloaded" });
    await waitForStore(page);
    await page.evaluate(() => { window.open = () => null; });
    await addVariant(page, product, alt.id, 1);
    await openCheckout(page, { buyer: true });
    const response = await clickAndCaptureOrder(page, "[data-submit-order]");
    assert.equal(response.response.status(), 201, JSON.stringify(response.responseBody));
    assert.equal(response.requestBody.expectedTotalMinor, 150000);
    const orderId = response.responseBody.order.id;
    const rows = await orderItems(orderId);
    assert.equal(rows[0].variant_id, alt.id);
    const claim = await admin.query("SELECT customer_id FROM public.customer_order_claims WHERE order_id=$1", [orderId]);
    assert.equal(claim.rows[0].customer_id, account.id);
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await closeSuccess(page).catch(() => {});
    await context.close();
  }
});
