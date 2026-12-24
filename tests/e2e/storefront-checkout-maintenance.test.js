"use strict";

const { before, after, test } = require("node:test");
const assert = require("node:assert/strict");
const { chromium } = require("playwright-core");

const { startApp } = require("../support/app-server");
const { openAdminClient } = require("../support/test-db");
const fx = require("../support/fixtures");

const CHROME = process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PAUSED_MESSAGE = "Приём заказов временно приостановлен. Оформление заказа недоступно — попробуйте позже.";
const PAUSED_MESSAGE_KZ = "Тапсырыс қабылдау уақытша тоқтатылды. Тапсырыс рәсімдеу қолжетімсіз — кейінірек қайталап көріңіз.";

let app;
let admin;
let browser;
let product;
let originalSettings;

const normalize = (value) => String(value || "").replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();

async function setCheckoutRaw(value) {
  if (value === null) {
    await admin.query(
      "UPDATE public.stores SET settings = settings - 'checkout_enabled' WHERE id=$1",
      [fx.STORE_ID]
    );
    return;
  }
  await admin.query(
    `UPDATE public.stores
        SET settings = jsonb_set(COALESCE(settings, '{}'::jsonb), '{checkout_enabled}', to_jsonb($2::boolean), true)
      WHERE id=$1`,
    [fx.STORE_ID, value]
  );
}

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

async function addProductToCart(page) {
  await page.evaluate(async (id) => {
    await window.NissoStore.addToCart(id, null, 1);
  }, product.legacyId);
  await page.waitForFunction(() => document.querySelector("[data-cart-count]")?.textContent.trim() !== "0", null, { timeout: 15000 });
}

async function openCart(page) {
  await page.locator("[data-open-cart]:visible").first().click();
  await page.waitForFunction(() => document.querySelector("[data-cart-drawer]")?.classList.contains("is-open"), null, { timeout: 10000 });
}

async function closeCart(page) {
  await page.locator("[data-close-cart]:visible").first().click();
  await page.waitForFunction(() => !document.querySelector("[data-cart-drawer]")?.classList.contains("is-open"), null, { timeout: 10000 });
}

async function orderCount() {
  const result = await admin.query("SELECT count(*)::int AS n FROM public.orders");
  return Number(result.rows[0].n);
}

async function newPage() {
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  await context.addInitScript(() => {
    window.__checkoutWindowOpens = [];
    window.open = (...args) => {
      window.__checkoutWindowOpens.push(args.map((value) => String(value)));
      return null;
    };
  });
  const page = await context.newPage();
  const orderPosts = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/orders" && request.method() === "POST") {
      orderPosts.push(request.postData());
    }
  });
  return { context, page, orderPosts };
}

before(async () => {
  admin = await openAdminClient();
  await fx.resetTestFixtures(admin);
  const stored = await admin.query("SELECT settings FROM public.stores WHERE id=$1", [fx.STORE_ID]);
  originalSettings = stored.rows[0].settings;
  await setCheckoutRaw(true);
  app = await startApp({ buyerAccessMode: "guest" });
  const category = await fx.createCategory(admin, "checkout-maintenance-storefront");
  product = await fx.createProduct(admin, {
    categoryId: category.id,
    name: "Storefront maintenance product",
    priceMinor: 125000,
    image: "assets/img/eggs.jpg"
  });
  await fx.ensureProductInventory(admin, product, { onHand: 1000 });
  browser = await chromium.launch({ headless: true, executablePath: CHROME });
});

after(async () => {
  try {
    if (browser) await browser.close();
    if (app) await app.stop();
    if (admin) {
      await admin.query("UPDATE public.stores SET settings=$2 WHERE id=$1", [fx.STORE_ID, originalSettings]);
      await fx.resetTestFixtures(admin);
    }
  } finally {
    if (admin) await admin.end().catch(() => {});
  }
});

test("paused checkout blocks checkout controls, modal and WhatsApp and remains blocked in KZ", async () => {
  await setCheckoutRaw(false);
  const { context, page, orderPosts } = await newPage();
  const ordersBefore = await orderCount();
  try {
    await openStore(page);
    await addProductToCart(page);
    await openCart(page);

    const checkout = page.locator("[data-checkout]");
    await page.waitForFunction(() => document.querySelector("[data-checkout]")?.disabled === true, null, { timeout: 10000 });
    assert.equal(await checkout.isDisabled(), true);
    assert.equal(await checkout.getAttribute("aria-disabled"), "true");
    assert.equal(await checkout.getAttribute("aria-describedby"), "checkoutPausedNotice");

    const notice = page.locator("[data-checkout-paused]");
    assert.equal(await notice.isVisible(), true);
    assert.equal(normalize(await notice.innerText()), PAUSED_MESSAGE);
    assert.equal(await page.locator("#checkoutPausedNotice").count(), 1);

    const submit = page.locator("[data-submit-order]");
    assert.equal(await submit.isDisabled(), true);
    assert.equal(await submit.getAttribute("aria-disabled"), "true");
    assert.equal(await submit.getAttribute("aria-describedby"), "checkoutPausedNotice");

    const disabledStyle = await checkout.evaluate((el) => ({
      opacity: Number(getComputedStyle(el).opacity),
      cursor: getComputedStyle(el).cursor
    }));
    assert.ok(disabledStyle.opacity < 1);
    assert.equal(disabledStyle.cursor, "not-allowed");

    await page.evaluate(() => {
      const button = document.querySelector("[data-checkout]");
      button.disabled = false;
      button.removeAttribute("aria-disabled");
      button.click();
    });
    await page.waitForTimeout(500);
    assert.equal(await page.locator("[data-checkout-modal]").evaluate((el) => el.classList.contains("is-open")), false);

    await closeCart(page);
    await page.locator('[data-lang="kz"]:visible').first().click();
    await page.waitForFunction(() => window.NissoI18n && window.NissoI18n.lang === "kz");
    await openCart(page);
    assert.equal(normalize(await notice.innerText()), PAUSED_MESSAGE_KZ);
    assert.equal(await checkout.isDisabled(), true);

    assert.equal(orderPosts.length, 0);
    assert.equal(await page.evaluate(() => window.__checkoutWindowOpens.length), 0);
    assert.equal(await orderCount(), ordersBefore);
    assert.equal(await page.locator("[data-checkout-modal]").evaluate((el) => el.classList.contains("is-open")), false);
  } finally {
    await context.close();
  }
});

test("enabled checkout keeps the existing controls, modal and submit available", async () => {
  await setCheckoutRaw(true);
  const { context, page, orderPosts } = await newPage();
  try {
    await openStore(page);
    await addProductToCart(page);
    await openCart(page);

    const checkout = page.locator("[data-checkout]");
    await page.waitForFunction(() => document.querySelector("[data-checkout]")?.disabled === false, null, { timeout: 10000 });
    assert.equal(await checkout.isDisabled(), false);
    assert.equal(await checkout.getAttribute("aria-disabled"), null);
    assert.equal(await checkout.getAttribute("aria-describedby"), null);
    assert.equal(await page.locator("[data-checkout-paused]").isVisible(), false);
    assert.equal(await page.locator("[data-submit-order]").isDisabled(), false);

    await checkout.click();
    await page.locator("[data-checkout-modal].is-open").waitFor({ state: "visible", timeout: 15000 });
    assert.equal(await page.locator("[data-submit-order]").isDisabled(), false);
    assert.equal(await page.locator("[data-submit-order]").getAttribute("aria-disabled"), null);
    assert.equal(orderPosts.length, 0);
    assert.equal(await page.evaluate(() => window.__checkoutWindowOpens.length), 0);
  } finally {
    await context.close();
  }
});

test("a page loaded as enabled becomes blocked after checkout is paused and the cart is reopened", async () => {
  await setCheckoutRaw(true);
  const { context, page, orderPosts } = await newPage();
  try {
    await openStore(page);
    await addProductToCart(page);
    await openCart(page);
    await page.waitForFunction(() => document.querySelector("[data-checkout]")?.disabled === false, null, { timeout: 10000 });
    await closeCart(page);

    await setCheckoutRaw(false);
    await openCart(page);
    await page.waitForFunction(() => document.querySelector("[data-checkout]")?.disabled === true, null, { timeout: 10000 });
    assert.equal(await page.locator("[data-checkout]").getAttribute("aria-disabled"), "true");
    assert.equal(await page.locator("[data-checkout-paused]").isVisible(), true);
    assert.equal(await page.locator("[data-checkout-modal]").evaluate((el) => el.classList.contains("is-open")), false);
    assert.equal(orderPosts.length, 0);
    assert.equal(await page.evaluate(() => window.__checkoutWindowOpens.length), 0);
  } finally {
    await context.close();
  }
});

test("checkout stays fail-closed while the state lookup is still pending", async () => {
  await setCheckoutRaw(true);
  const { context, page } = await newPage();
  let releaseState;
  const stateGate = new Promise((resolve) => { releaseState = resolve; });
  let resolveStateRequest;
  const stateRequestSeen = new Promise((resolve) => { resolveStateRequest = resolve; });
  try {
    await page.route("**/api/checkout-state", async (route) => {
      resolveStateRequest();
      await stateGate;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        headers: { "Cache-Control": "no-store" },
        body: JSON.stringify({ checkoutEnabled: true })
      });
    });
    await page.goto(`${app.base}/?lang=ru`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => document.querySelector("[data-checkout]")?.disabled === true, null, { timeout: 10000 });
    await stateRequestSeen;
    assert.equal(await page.locator("[data-checkout]").getAttribute("aria-disabled"), "true");
    releaseState();
    await waitForStore(page);
    await page.waitForFunction(() => document.querySelector("[data-checkout]")?.disabled === false, null, { timeout: 10000 });
    assert.equal(await page.locator("[data-checkout]").isDisabled(), false);
  } finally {
    releaseState();
    await context.close();
  }
});
