"use strict";

const { before, after, test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { chromium } = require("playwright-core");

const { startApp } = require("../support/app-server");
const { openAdminClient } = require("../support/test-db");
const fx = require("../support/fixtures");

const CHROME = process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

let app;
let admin;
let browser;
let category;
let product;
let singleProduct;
let missingProduct;
let defaultVariantId;
let altVariantId;

const normalize = (value) => String(value || "").replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();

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

async function closeCart(page) {
  await page.locator("[data-cart-drawer] [data-close-cart]").click();
  await page.waitForFunction(() => !document.querySelector("[data-cart-drawer]").classList.contains("is-open"));
}

async function waitForLine(page, variantId, qty) {
  await page.waitForFunction(({ id, count }) => {
    const line = window.NissoOrderStore.readCart().find((item) => item.variantId === id);
    return line ? Number(line.qty) === count : count === 0;
  }, { id: variantId, count: qty }, { timeout: 15000 });
}

function cartLine(page, variantId) {
  return page.locator(`[data-cart-drawer] [data-cart-variant="${variantId}"]`);
}

async function readServerCart(page) {
  return page.evaluate(async () => {
    const token = localStorage.getItem("nissomarket_cart_token_v1");
    const response = await fetch("/api/cart", { headers: { "X-Cart-Token": token, "X-Cart-Contract-Version": "2" } });
    const data = await response.json();
    return (data.cart && data.cart.items) || [];
  });
}

async function newPage(options = {}) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, ...options });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  return { context, page, errors };
}

async function resetVariantState() {
  await admin.query("UPDATE public.product_variants SET price_minor=100000, is_active=true WHERE id=$1", [defaultVariantId]);
  await admin.query("UPDATE public.product_variants SET price_minor=150000, is_active=true WHERE id=$1", [altVariantId]);
}

before(async () => {
  admin = await openAdminClient();
  await fx.resetTestFixtures(admin);
  app = await startApp();
  category = await fx.createCategory(admin, "cart-variants-ui");
  product = await fx.createProduct(admin, {
    categoryId: category.id,
    name: "Карточка Вариантов",
    priceMinor: 100000,
    image: "assets/img/eggs.jpg"
  });
  defaultVariantId = product.defaultVariantId;
  altVariantId = crypto.randomUUID();
  await admin.query(
    `INSERT INTO public.product_variants(
       id, store_id, product_id, variant_key, size_label, sku, price_minor,
       compare_at_price_minor, unit_label, is_default, is_active
     ) VALUES ($1,$2,$3,'alt','1 л',$4,150000,NULL,'бутылка',false,true)`,
    [altVariantId, fx.STORE_ID, product.id, `UI-ALT-${crypto.randomUUID()}`]
  );
  singleProduct = await fx.createProduct(admin, {
    categoryId: category.id,
    name: "Один Вариант",
    priceMinor: 70000
  });
  missingProduct = await fx.createProduct(admin, {
    categoryId: category.id,
    name: "Без Варианта",
    priceMinor: 30000
  });
  await admin.query("DELETE FROM public.product_variants WHERE product_id=$1", [missingProduct.id]);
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

test("product page adds both variants, preserves server price snapshot and syncs local/server carts", async () => {
  await resetVariantState();
  const { context, page, errors } = await newPage();
  try {
    await page.goto(`${app.base}/product.html?id=${encodeURIComponent(product.legacyId)}&lang=ru`, { waitUntil: "domcontentloaded" });
    await waitForPdp(page, product.legacyId);
    await page.waitForFunction(() => {
      const add = document.querySelector("[data-pdp-add]");
      return Boolean(add && !add.disabled);
    }, null, { timeout: 30000 });

    await page.locator(`[data-pdp-variant="${altVariantId}"]`).click();
    assert.match(normalize(await page.locator("[data-pdp-price]").innerText()), /1\s*500\s*₸/);
    await page.locator("[data-pdp-add]").click();
    await waitForLine(page, altVariantId, 1);

    await openCart(page);
    assert.equal(await cartLine(page, altVariantId).count(), 1);
    const altMeta = normalize(await cartLine(page, altVariantId).locator(".cart-item-meta").innerText());
    assert.match(altMeta, /Фасовка\s*1\s*л/i);
    assert.match(altMeta, /Единица продажи\s*бутылка/i);
    assert.equal((altMeta.match(/Фасовка/gi) || []).length, 1);
    assert.equal((altMeta.match(/Единица продажи/gi) || []).length, 1);
    assert.match(normalize(await cartLine(page, altVariantId).locator("[data-cart-unit-price]").innerText()), /1\s*500\s*₸/);
    await closeCart(page);

    await page.locator(`[data-pdp-variant="${defaultVariantId}"]`).click();
    assert.match(normalize(await page.locator("[data-pdp-price]").innerText()), /1\s*000\s*₸/);
    await page.locator("[data-pdp-add]").click();
    await waitForLine(page, defaultVariantId, 1);

    await openCart(page);
    assert.equal(await page.locator(`[data-cart-drawer] [data-cart-product="${product.legacyId}"]`).count(), 2);
    assert.match(normalize(await cartLine(page, defaultVariantId).locator(".cart-item-meta").innerText()), /Фасовка\s*1\s*кг/i);
    assert.match(normalize(await cartLine(page, altVariantId).locator(".cart-item-meta").innerText()), /Единица продажи\s*бутылка/i);
    assert.match(normalize(await page.locator("[data-cart-subtotal]").innerText()), /2\s*500\s*₸/);

    const stored = await page.evaluate(() => JSON.parse(localStorage.getItem("nissomarket_cart_v1") || "[]"));
    assert.deepEqual(new Set(stored.map((line) => line.variantId)), new Set([defaultVariantId, altVariantId]));
    const server = await readServerCart(page);
    assert.deepEqual(new Set(server.map((item) => item.variantId)), new Set([defaultVariantId, altVariantId]));

    await admin.query("UPDATE public.product_variants SET price_minor=170000 WHERE id=$1", [altVariantId]);
    await page.reload({ waitUntil: "domcontentloaded" });
    await waitForPdp(page, product.legacyId);
    await page.waitForFunction(() => window.NissoOrderStore.readCart().length === 2);
    await openCart(page);
    assert.match(normalize(await cartLine(page, altVariantId).locator("[data-cart-unit-price]").innerText()), /1\s*500\s*₸/);
    const snapshotServer = await readServerCart(page);
    const altServer = snapshotServer.find((item) => item.variantId === altVariantId);
    assert.ok(altServer);
    assert.equal(altServer.unitPriceMinor, 150000);
    assert.equal(altServer.priceChanged, true);

    await cartLine(page, altVariantId).locator("[data-cart-plus]").click();
    await waitForLine(page, altVariantId, 2);
    const afterQuantity = await readServerCart(page);
    const altAfterQuantity = afterQuantity.find((item) => item.variantId === altVariantId);
    assert.equal(altAfterQuantity.quantity, 2);
    assert.equal(altAfterQuantity.unitPriceMinor, 150000);

    await cartLine(page, altVariantId).locator("[data-cart-remove]").click();
    await waitForLine(page, altVariantId, 0);
    const remaining = await readServerCart(page);
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0].variantId, defaultVariantId);
    assert.equal(remaining[0].quantity, 1);
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("Quick View selects a variant, adds it, and resets to the default on reopen", async () => {
  await resetVariantState();
  const { context, page, errors } = await newPage();
  try {
    await page.goto(`${app.base}/?lang=ru`, { waitUntil: "domcontentloaded" });
    await waitForStore(page);
    await page.evaluate((id) => window.NissoStore.openProduct(id), product.legacyId);
    await page.locator("[data-product-modal].is-open").waitFor({ state: "visible", timeout: 15000 });
    assert.equal(await page.locator("[data-product-modal]").getAttribute("data-selected-variant-id"), defaultVariantId);

    await page.locator(`[data-quick-variant="${altVariantId}"]`).click();
    assert.equal(await page.locator("[data-product-modal]").getAttribute("data-selected-variant-id"), altVariantId);
    assert.match(normalize(await page.locator("[data-product-price]").innerText()), /1\s*500\s*₸/);
    await page.locator("[data-add-to-cart]").click();
    await waitForLine(page, altVariantId, 1);
    const server = await readServerCart(page);
    assert.equal(server.length, 1);
    assert.equal(server[0].variantId, altVariantId);
    assert.equal(server[0].unitPriceMinor, 150000);

    await page.locator("[data-cart-drawer].is-open").waitFor({ state: "visible", timeout: 15000 });
    await closeCart(page);
    await page.evaluate((id) => window.NissoStore.openProduct(id), product.legacyId);
    await page.locator("[data-product-modal].is-open").waitFor({ state: "visible", timeout: 15000 });
    assert.equal(await page.locator("[data-product-modal]").getAttribute("data-selected-variant-id"), defaultVariantId);
    assert.equal(await page.locator(`[data-quick-variant="${altVariantId}"]`).getAttribute("aria-pressed"), "false");
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("catalog quick-add uses a single variant, repeats quantity, and routes multi-variant cards", async () => {
  await resetVariantState();
  const { context, page, errors } = await newPage();
  try {
    await page.goto(`${app.base}/catalog.html?lang=ru`, { waitUntil: "domcontentloaded" });
    await waitForStore(page);
    const singleVariantId = singleProduct.defaultVariantId;
    await page.locator(`[data-quick-add="${singleProduct.legacyId}"]`).click();
    await waitForLine(page, singleVariantId, 1);

    await page.locator(`[data-card-plus="${singleProduct.legacyId}"]`).click();
    await waitForLine(page, singleVariantId, 2);

    await page.locator(`[data-quick-add="${product.legacyId}"]`).click();
    await page.waitForURL((url) => url.pathname.endsWith("/product.html") && url.searchParams.get("id") === product.legacyId, { timeout: 15000 });
    await waitForPdp(page, product.legacyId);
    await page.locator("[data-pdp-variants]").waitFor({ state: "visible", timeout: 15000 });
    assert.equal(await page.locator("[data-pdp-variant]").count(), 2);
    assert.equal(await page.evaluate((id) => window.NissoOrderStore.readCart().some((line) => line.id === id), product.legacyId), false);
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("missing variant never sends an add request and disables product-page add", async () => {
  await resetVariantState();
  const { context, page, errors } = await newPage();
  let addRequests = 0;
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/cart/items" && request.method() === "POST") addRequests += 1;
  });
  try {
    await page.goto(`${app.base}/catalog.html?lang=ru`, { waitUntil: "domcontentloaded" });
    await waitForStore(page);
    await page.locator(`[data-quick-add="${missingProduct.legacyId}"]`).click();
    await page.waitForTimeout(500);
    assert.equal(addRequests, 0);
    assert.equal(await page.evaluate((id) => window.NissoOrderStore.readCart().some((line) => line.id === id), missingProduct.legacyId), false);

    await page.locator(`[data-quick-add="${product.legacyId}"]`).click();
    await page.waitForURL((url) => url.pathname.endsWith("/product.html") && url.searchParams.get("id") === product.legacyId, { timeout: 15000 });
    await waitForPdp(page, product.legacyId);
    const beforeDirect = addRequests;
    await page.evaluate((id) => window.NissoStore.addToCart(id, null, 1), product.legacyId);
    await page.waitForTimeout(400);
    assert.equal(addRequests, beforeDirect, "multiple variants without a selected variant must not fall back to default");
    assert.equal(await page.evaluate((id) => window.NissoOrderStore.readCart().some((line) => line.id === id), product.legacyId), false);

    await page.goto(`${app.base}/product.html?id=${encodeURIComponent(missingProduct.legacyId)}&lang=ru`, { waitUntil: "domcontentloaded" });
    await waitForPdp(page, missingProduct.legacyId);
    await page.waitForFunction(() => {
      const add = document.querySelector("[data-pdp-add]");
      return Boolean(add && add.disabled);
    }, null, { timeout: 15000 });
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("variant API errors surface without changing the cart", async () => {
  await resetVariantState();
  const { context, page, errors } = await newPage();
  try {
    await page.goto(`${app.base}/product.html?id=${encodeURIComponent(product.legacyId)}&lang=ru`, { waitUntil: "domcontentloaded" });
    await waitForPdp(page, product.legacyId);
    await page.waitForFunction(() => {
      const add = document.querySelector("[data-pdp-add]");
      return Boolean(add && !add.disabled);
    }, null, { timeout: 30000 });
    await page.locator(`[data-pdp-variant="${altVariantId}"]`).click();
    await admin.query("UPDATE public.product_variants SET is_active=false WHERE id=$1", [altVariantId]);
    await page.locator("[data-pdp-add]").click();
    await page.waitForFunction(() => document.querySelector("[data-toast]")?.classList.contains("is-visible"));
    assert.match(normalize(await page.locator("[data-toast]").innerText()), /Вариант товара недоступен/i);
    assert.equal(await page.evaluate((id) => window.NissoOrderStore.readCart().some((line) => line.variantId === id), altVariantId), false);
    assert.equal((await readServerCart(page)).length, 0);
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await resetVariantState();
    await context.close();
  }
});

test("CART_STALE is retried for a replace operation and eventually clears the cart", async () => {
  await resetVariantState();
  const { context, page, errors } = await newPage();
  let putAttempts = 0;
  try {
    await page.goto(`${app.base}/?lang=ru`, { waitUntil: "domcontentloaded" });
    await waitForStore(page);
    await page.evaluate(async ({ id, first, second }) => {
      await window.NissoStore.addToCart(id, null, 1, first);
      await window.NissoStore.addToCart(id, null, 1, second);
    }, { id: product.legacyId, first: defaultVariantId, second: altVariantId });
    await waitForLine(page, defaultVariantId, 1);
    await waitForLine(page, altVariantId, 1);

    await page.route("**/api/cart", async (route) => {
      const request = route.request();
      if (request.method() === "PUT") {
        putAttempts += 1;
        if (putAttempts === 1) {
          return route.fulfill({
            status: 409,
            contentType: "application/json",
            body: JSON.stringify({ error: "Версия корзины устарела", code: "CART_STALE" })
          });
        }
      }
      return route.continue();
    });
    page.on("dialog", (dialog) => dialog.accept());
    await openCart(page);
    await page.locator("[data-clear-cart]").click();
    await page.waitForFunction(() => window.NissoOrderStore.readCart().length === 0, null, { timeout: 15000 });
    assert.ok(putAttempts >= 2, "CART_STALE must be retried after refreshing the cart");
    assert.equal((await readServerCart(page)).length, 0);
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("variant cart uses KZ labels and fits a 390px viewport", async () => {
  await resetVariantState();
  const { context, page, errors } = await newPage({ viewport: { width: 390, height: 844 } });
  try {
    await page.goto(`${app.base}/?lang=kz`, { waitUntil: "domcontentloaded" });
    await waitForStore(page);
    await page.evaluate(async ({ id, first, second }) => {
      await window.NissoStore.addToCart(id, null, 1, first);
      await window.NissoStore.addToCart(id, null, 1, second);
    }, { id: product.legacyId, first: defaultVariantId, second: altVariantId });
    await waitForLine(page, defaultVariantId, 1);
    await waitForLine(page, altVariantId, 1);
    await openCart(page);

    const drawer = page.locator("[data-cart-drawer]");
    assert.equal(await drawer.locator("[data-cart-item]").count(), 2);
    const text = normalize(await drawer.innerText()).toLowerCase();
    assert.match(text, /қаптама/);
    assert.match(text, /сату бірлігі/);
    assert.match(text, /1\s*л/);
    assert.match(text, /бутылка/);
    const overflow = await page.evaluate(() => ({
      document: document.documentElement.scrollWidth - window.innerWidth,
      drawer: (() => {
        const el = document.querySelector("[data-cart-drawer]");
        return el ? el.scrollWidth - el.clientWidth : 0;
      })()
    }));
    assert.ok(overflow.document <= 1, JSON.stringify(overflow));
    assert.ok(overflow.drawer <= 1, JSON.stringify(overflow));
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});
