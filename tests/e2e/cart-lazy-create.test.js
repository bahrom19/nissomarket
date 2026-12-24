"use strict";

const { before, after, test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { chromium } = require("playwright-core");

const { startApp } = require("../support/app-server");
const { openAdminClient } = require("../support/test-db");
const fx = require("../support/fixtures");

const CHROME = process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const CART_TOKEN_KEY = "nissomarket_cart_token_v1";

let app;
let admin;
let browser;
let category;
let product;
let defaultVariantId;
let altVariantId;

async function waitForStore(page) {
  await page.waitForFunction(() => (
    document.documentElement.dataset.nissoStoreReady === "1" &&
    window.NissoStore && window.NissoStore.isSearchReady()
  ), null, { timeout: 30000 });
}

async function waitForPdp(page, productId) {
  await page.waitForFunction((id) => {
    const root = document.querySelector("[data-pdp]");
    return Boolean(root && root.dataset.state === "product" && new URL(location.href).searchParams.get("id") === id);
  }, productId, { timeout: 30000 });
}

async function openCart(page) {
  await page.locator("[data-open-cart]:visible").first().click();
  await page.locator("[data-cart-drawer].is-open").waitFor({ state: "visible", timeout: 15000 });
}

async function readServerCart(page) {
  return page.evaluate(async (tokenKey) => {
    const token = localStorage.getItem(tokenKey);
    if (!token) return { token: null, status: 0, items: [] };
    const response = await fetch("/api/cart", {
      headers: { "X-Cart-Token": token, "X-Cart-Contract-Version": "2" }
    });
    const data = await response.json().catch(() => ({}));
    return { token, status: response.status, items: (data.cart && data.cart.items) || [] };
  }, CART_TOKEN_KEY);
}

async function waitForServerItems(page, count) {
  await page.waitForFunction(async ({ tokenKey, count }) => {
    const token = localStorage.getItem(tokenKey);
    if (!token) return false;
    const response = await fetch("/api/cart", {
      headers: { "X-Cart-Token": token, "X-Cart-Contract-Version": "2" }
    });
    if (!response.ok) return false;
    const data = await response.json();
    return Boolean(data.cart && Array.isArray(data.cart.items) && data.cart.items.length === count);
  }, { tokenKey: CART_TOKEN_KEY, count }, { timeout: 20000 });
}

async function waitForLocalVariant(page, variantId, qty) {
  await page.waitForFunction(({ id, qty }) => {
    const line = window.NissoOrderStore.readCart().find((item) => item.variantId === id);
    return line ? Number(line.qty) === qty : qty === 0;
  }, { id: variantId, qty }, { timeout: 15000 });
}

async function cartCount() {
  const result = await admin.query("SELECT count(*)::int AS n FROM public.carts");
  return result.rows[0].n;
}

function newPage() {
  return browser.newContext({ viewport: { width: 1280, height: 900 } }).then(async (context) => {
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(String(error)));
    return { context, page, errors };
  });
}

before(async () => {
  admin = await openAdminClient();
  await fx.resetTestFixtures(admin);
  app = await startApp();
  await admin.query("UPDATE public.stores SET buyer_access_mode='guest' WHERE id=$1", [fx.STORE_ID]);
  category = await fx.createCategory(admin, "lazy-cart");
  product = await fx.createProduct(admin, {
    categoryId: category.id,
    name: "Lazy Cart Product",
    priceMinor: 100000
  });
  defaultVariantId = product.defaultVariantId;
  altVariantId = crypto.randomUUID();
  await admin.query(
    `INSERT INTO public.product_variants(
       id, store_id, product_id, variant_key, size_label, sku, price_minor,
       compare_at_price_minor, unit_label, is_default, is_active
     ) VALUES ($1,$2,$3,'alt','1 л',$4,150000,NULL,'бутылка',false,true)`,
    [altVariantId, fx.STORE_ID, product.id, `LAZY-ALT-${crypto.randomUUID()}`]
  );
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

test("home, catalog, product page and empty cart open do not create a server cart", async () => {
  const { context, page, errors } = await newPage();
  const cartCreates = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname === "/api/cart") {
      cartCreates.push(request.url());
    }
  });
  try {
    const beforeCount = await cartCount();
    await page.goto(`${app.base}/?lang=ru`, { waitUntil: "domcontentloaded" });
    await waitForStore(page);
    await page.waitForTimeout(300);
    assert.equal(cartCreates.length, 0, "home must not POST /api/cart");

    await page.goto(`${app.base}/catalog.html?lang=ru`, { waitUntil: "domcontentloaded" });
    await waitForStore(page);
    await page.locator("[data-products-grid] .product-card").first().waitFor({ state: "visible", timeout: 30000 });
    await page.waitForTimeout(300);
    assert.equal(cartCreates.length, 0, "catalog must not POST /api/cart");

    await page.goto(`${app.base}/product.html?id=${encodeURIComponent(product.legacyId)}&lang=ru`, { waitUntil: "domcontentloaded" });
    await waitForStore(page);
    await waitForPdp(page, product.legacyId);
    await page.waitForTimeout(300);
    assert.equal(cartCreates.length, 0, "product page must not POST /api/cart");

    await openCart(page);
    assert.equal(await page.locator("[data-cart-drawer] [data-cart-item]").count(), 0);
    assert.equal(await page.evaluate(() => window.NissoOrderStore.readCart().length), 0);
    assert.equal(await page.evaluate((tokenKey) => localStorage.getItem(tokenKey), CART_TOKEN_KEY), null);
    assert.equal(cartCreates.length, 0, "opening empty cart must not POST /api/cart");
    assert.equal(await cartCount(), beforeCount, "no server cart record should be created");
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test("first add creates the server cart, reload preserves items and removing the last item leaves a valid empty cart", async () => {
  const { context, page, errors } = await newPage();
  const cartCreates = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname === "/api/cart") {
      cartCreates.push(request.url());
    }
  });
  try {
    const beforeCount = await cartCount();
    await page.goto(`${app.base}/?lang=ru`, { waitUntil: "domcontentloaded" });
    await waitForStore(page);
    await page.waitForTimeout(300);
    assert.equal(cartCreates.length, 0);

    await page.evaluate(async ({ id, variantId }) => {
      await window.NissoStore.addToCart(id, null, 1, variantId);
    }, { id: product.legacyId, variantId: defaultVariantId });
    await waitForLocalVariant(page, defaultVariantId, 1);
    await waitForServerItems(page, 1);
    assert.equal(cartCreates.length, 1, "first add should create exactly one server cart");
    const token = await page.evaluate((tokenKey) => localStorage.getItem(tokenKey), CART_TOKEN_KEY);
    assert.ok(token, "first add should persist a cart token");
    assert.equal(await cartCount(), beforeCount + 1);

    const firstServer = await readServerCart(page);
    assert.equal(firstServer.status, 200);
    assert.equal(firstServer.items.length, 1);
    assert.equal(firstServer.items[0].variantId, defaultVariantId);
    assert.equal(Number(firstServer.items[0].quantity), 1);

    cartCreates.length = 0;
    await page.reload({ waitUntil: "domcontentloaded" });
    await waitForStore(page);
    await waitForLocalVariant(page, defaultVariantId, 1);
    await waitForServerItems(page, 1);
    await page.waitForTimeout(300);
    assert.equal(cartCreates.length, 0, "reload must not create another cart");
    assert.equal(await page.evaluate((tokenKey) => localStorage.getItem(tokenKey), CART_TOKEN_KEY), token);
    assert.equal(await cartCount(), beforeCount + 1);

    await openCart(page);
    await page.locator("[data-cart-drawer] [data-cart-remove]").first().click();
    await waitForLocalVariant(page, defaultVariantId, 0);
    await waitForServerItems(page, 0);
    assert.equal(await page.evaluate((tokenKey) => localStorage.getItem(tokenKey), CART_TOKEN_KEY), token);
    assert.equal(await cartCount(), beforeCount + 1);
    assert.equal(cartCreates.length, 0, "removing the last item must not create another cart");

    cartCreates.length = 0;
    await page.reload({ waitUntil: "domcontentloaded" });
    await waitForStore(page);
    await waitForServerItems(page, 0);
    await page.waitForTimeout(300);
    assert.equal(cartCreates.length, 0, "empty-cart reload must not create another cart");
    assert.equal(await page.evaluate(() => window.NissoOrderStore.readCart().length), 0);
    assert.equal(await page.evaluate((tokenKey) => localStorage.getItem(tokenKey), CART_TOKEN_KEY), token);
    assert.equal(await cartCount(), beforeCount + 1);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test("variant-aware first add preserves variant and snapshot price while remaining in guest mode", async () => {
  const { context, page, errors } = await newPage();
  const cartCreates = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname === "/api/cart") {
      cartCreates.push(request.url());
    }
  });
  try {
    await page.goto(`${app.base}/?lang=ru`, { waitUntil: "domcontentloaded" });
    await waitForStore(page);
    const access = await page.evaluate(async () => (await (await fetch("/api/buyer-access-mode")).json()));
    assert.equal(access.mode, "guest");
    assert.equal(access.effectiveMode, "guest");

    await page.evaluate(async ({ id, variants }) => {
      for (const variantId of variants) await window.NissoStore.addToCart(id, null, 1, variantId);
    }, { id: product.legacyId, variants: [defaultVariantId, altVariantId] });
    await waitForLocalVariant(page, defaultVariantId, 1);
    await waitForLocalVariant(page, altVariantId, 1);
    await waitForServerItems(page, 2);
    const beforeReload = await readServerCart(page);
    assert.equal(beforeReload.items.length, 2);
    const beforeByVariant = new Map(beforeReload.items.map((item) => [item.variantId, item]));
    assert.equal(Number(beforeByVariant.get(defaultVariantId).unitPriceMinor), 100000);
    assert.equal(Number(beforeByVariant.get(altVariantId).unitPriceMinor), 150000);
    assert.equal(cartCreates.length, 1);

    await admin.query("UPDATE public.product_variants SET price_minor=170000 WHERE id=$1", [altVariantId]);
    cartCreates.length = 0;
    await page.reload({ waitUntil: "domcontentloaded" });
    await waitForStore(page);
    await waitForLocalVariant(page, defaultVariantId, 1);
    await waitForLocalVariant(page, altVariantId, 1);
    await waitForServerItems(page, 2);
    await page.waitForTimeout(300);
    const afterReload = await readServerCart(page);
    const afterByVariant = new Map(afterReload.items.map((item) => [item.variantId, item]));
    assert.equal(afterReload.items.length, 2);
    assert.equal(Number(afterByVariant.get(defaultVariantId).unitPriceMinor), 100000);
    assert.equal(Number(afterByVariant.get(altVariantId).unitPriceMinor), 150000, "snapshot price must survive reload");
    assert.equal(cartCreates.length, 0, "reload must not create another cart");
    assert.equal(await page.evaluate((id) => window.NissoOrderStore.readCart().some((line) => line.variantId === id), altVariantId), true);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});
