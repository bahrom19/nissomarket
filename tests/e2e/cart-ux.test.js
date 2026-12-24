"use strict";

const { before, after, test } = require("node:test");
const assert = require("node:assert/strict");
const { chromium } = require("playwright-core");

const { startApp } = require("../support/app-server");
const { openAdminClient } = require("../support/test-db");
const fx = require("../support/fixtures");

const CHROME = process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

let app;
let admin;
let browser;
let product;
let noPhotoProduct;

const normalize = (value) => String(value || "").replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();

async function waitForStore(page) {
  await page.waitForFunction(() => (
    document.documentElement.dataset.nissoStoreReady === "1" &&
    window.NissoStore && window.NissoStore.isSearchReady()
  ), null, { timeout: 30000 });
}

async function openStore(page) {
  await page.goto(`${app.base}/?lang=ru`, { waitUntil: "domcontentloaded" });
  await waitForStore(page);
}

async function addBothProducts(page) {
  await page.evaluate(async (ids) => {
    for (const id of ids) await window.NissoStore.addToCart(id, null, 1);
  }, [product.legacyId, noPhotoProduct.legacyId]);
}

async function openCart(page) {
  await page.locator("[data-open-cart]:visible").first().click();
  await page.locator("[data-cart-drawer].is-open").waitFor({ state: "visible", timeout: 15000 });
}

async function waitForLine(page, id, qty) {
  await page.waitForFunction(({ id, qty }) => {
    const line = window.NissoOrderStore.readCart().find((item) => item.id === id);
    return line ? line.qty === qty : qty === 0;
  }, { id, qty }, { timeout: 15000 });
}

function cartItem(page, id) {
  return page.locator(`[data-cart-drawer] [data-cart-product="${id}"]`);
}

before(async () => {
  admin = await openAdminClient();
  await fx.resetTestFixtures(admin);
  app = await startApp();
  const category = await fx.createCategory(admin, "cart-261");
  await admin.query(
    "UPDATE public.category_translations SET name=$1 WHERE category_id=$2 AND locale='ru'",
    ["Корзина 26.1", category.id]
  );
  await admin.query(
    "UPDATE public.category_translations SET name=$1 WHERE category_id=$2 AND locale='kk'",
    ["Себет 26.1", category.id]
  );

  product = await fx.createProduct(admin, {
    categoryId: category.id,
    name: "Корзина Товар Со Фото",
    priceMinor: 1000000,
    image: "assets/img/eggs.jpg"
  });
  await admin.query(
    "UPDATE public.products SET package_label=$1 WHERE id=$2",
    ["500 г", product.id]
  );
  await admin.query(
    "UPDATE public.product_variants SET size_label=$1 WHERE product_id=$2 AND is_default",
    ["500 г", product.id]
  );
  await admin.query(
    "UPDATE public.product_translations SET name=$1 WHERE product_id=$2 AND locale='kk'",
    ["Себет Тауары Фото", product.id]
  );

  noPhotoProduct = await fx.createProduct(admin, {
    categoryId: category.id,
    name: "Корзина Товар Без Фото",
    priceMinor: 500000
  });
  await admin.query(
    "UPDATE public.products SET package_label=$1 WHERE id=$2",
    ["1 л", noPhotoProduct.id]
  );
  await admin.query(
    "UPDATE public.product_variants SET size_label=$1 WHERE product_id=$2 AND is_default",
    ["1 л", noPhotoProduct.id]
  );
  await admin.query(
    "UPDATE public.product_translations SET name=$1 WHERE product_id=$2 AND locale='kk'",
    ["Себет Тауары Фотосыз", noPhotoProduct.id]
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

test("cart shows item cards, unit prices, totals, quantity changes, reload and checkout", async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  try {
    await openStore(page);
    await addBothProducts(page);
    await openCart(page);

    const drawer = page.locator("[data-cart-drawer]");
    assert.equal(await drawer.locator("[data-cart-item]").count(), 2);
    assert.equal(await drawer.locator("[data-cart-count]").first().innerText(), "2");
    assert.equal(await drawer.locator("[data-cart-items-count]").innerText(), "2");

    const first = cartItem(page, product.legacyId);
    const second = cartItem(page, noPhotoProduct.legacyId);
    assert.equal(await first.locator(".cart-item-name").innerText(), "Корзина Товар Со Фото");
    assert.equal(await first.locator(".cart-item-media.is-image-missing").count(), 0);
    assert.match(await first.locator(".cart-item-media img").getAttribute("src"), /assets\/img\/eggs\.jpg$/);
    const firstMeta = normalize(await first.locator(".cart-item-meta").innerText());
    assert.match(firstMeta, /Фасовка\s*500\s*г/i);
    assert.match(firstMeta, /Единица продажи\s*1\s*кг/i);
    assert.match(normalize(await first.locator(".cart-item-unit-price").innerText()), /Цена за единицу\s*10 000 ₸/i);
    assert.equal(await first.locator("[data-cart-qty]").innerText(), "1");
    assert.equal(normalize(await first.locator("[data-cart-line-total]").innerText()), "10 000 ₸");
    assert.equal(await first.locator("[data-cart-remove]").count(), 1);

    assert.equal(await second.locator(".cart-item-media.is-image-missing").count(), 1);
    assert.equal(await second.locator(".cart-item-media .card-photo-fallback").isVisible(), true);
    assert.match(normalize(await second.locator(".cart-item-media .card-photo-fallback").innerText()), /Нет фото/i);
    const secondMeta = normalize(await second.locator(".cart-item-meta").innerText());
    assert.match(secondMeta, /Фасовка\s*1\s*л/i);
    assert.match(secondMeta, /Единица продажи\s*1\s*кг/i);
    assert.match(normalize(await second.locator(".cart-item-unit-price").innerText()), /Цена за единицу\s*5 000 ₸/i);
    assert.equal(normalize(await second.locator("[data-cart-line-total]").innerText()), "5 000 ₸");

    assert.equal(normalize(await drawer.locator("[data-cart-subtotal]").innerText()), "15 000 ₸");
    assert.equal(normalize(await drawer.locator("[data-cart-delivery]").innerText()), "990 ₸");
    assert.equal(normalize(await drawer.locator("[data-cart-total]").innerText()), "15 990 ₸");
    assert.match(await drawer.locator("[data-checkout]").innerText(), /Перейти к оформлению/);

    await first.locator("[data-cart-plus]").click();
    await waitForLine(page, product.legacyId, 2);
    await page.waitForFunction((id) => {
      const item = document.querySelector(`[data-cart-drawer] [data-cart-product="${id}"]`);
      return Boolean(item && item.querySelector("[data-cart-qty]")?.textContent === "2");
    }, product.legacyId, { timeout: 15000 });
    assert.equal(normalize(await first.locator("[data-cart-line-total]").innerText()), "20 000 ₸");
    assert.equal(normalize(await drawer.locator("[data-cart-subtotal]").innerText()), "25 000 ₸");
    assert.equal(normalize(await drawer.locator("[data-cart-delivery]").innerText()), "Бесплатно");
    assert.equal(normalize(await drawer.locator("[data-cart-total]").innerText()), "25 000 ₸");
    assert.equal(await drawer.locator("[data-cart-items-count]").innerText(), "3");

    await first.locator("[data-cart-minus]").click();
    await waitForLine(page, product.legacyId, 1);
    assert.equal(normalize(await first.locator("[data-cart-line-total]").innerText()), "10 000 ₸");
    assert.equal(normalize(await drawer.locator("[data-cart-subtotal]").innerText()), "15 000 ₸");
    assert.equal(normalize(await drawer.locator("[data-cart-delivery]").innerText()), "990 ₸");
    assert.equal(normalize(await drawer.locator("[data-cart-total]").innerText()), "15 990 ₸");
    assert.equal(await drawer.locator("[data-cart-items-count]").innerText(), "2");

    await page.reload({ waitUntil: "domcontentloaded" });
    await waitForStore(page);
    await openCart(page);
    assert.equal(await drawer.locator("[data-cart-item]").count(), 2);
    assert.equal(await cartItem(page, product.legacyId).locator("[data-cart-qty]").innerText(), "1");
    assert.equal(normalize(await drawer.locator("[data-cart-total]").innerText()), "15 990 ₸");

    await drawer.locator("[data-checkout]").click();
    await page.locator("[data-checkout-modal].is-open").waitFor({ state: "visible", timeout: 15000 });
    assert.equal(await page.locator("[data-checkout-items] .summary-item").count(), 2);
    await page.keyboard.press("Escape");
    await page.locator("[data-checkout-modal]").waitFor({ state: "hidden", timeout: 5000 });
    await page.locator("[data-cart-drawer].is-open").waitFor({ state: "visible", timeout: 5000 });

    await cartItem(page, noPhotoProduct.legacyId).locator("[data-cart-remove]").click();
    await waitForLine(page, noPhotoProduct.legacyId, 0);
    assert.equal(await drawer.locator("[data-cart-item]").count(), 1);
    assert.equal(await drawer.locator("[data-cart-items-count]").innerText(), "1");
    assert.equal(normalize(await drawer.locator("[data-cart-subtotal]").innerText()), "10 000 ₸");
    assert.equal(normalize(await drawer.locator("[data-cart-delivery]").innerText()), "990 ₸");
    assert.equal(normalize(await drawer.locator("[data-cart-total]").innerText()), "10 990 ₸");

    await cartItem(page, product.legacyId).locator("[data-cart-remove]").click();
    await waitForLine(page, product.legacyId, 0);
    assert.equal(await drawer.locator("[data-cart-item]").count(), 0);
    assert.equal(await drawer.locator("[data-cart-empty]").isVisible(), true);
    assert.equal(await drawer.locator("[data-cart-foot]").isHidden(), true);
    assert.equal(await drawer.locator("[data-cart-empty] [data-empty-catalog]").getAttribute("href"), "catalog.html");
    await drawer.locator("[data-cart-empty] [data-empty-catalog]").click();
    await page.waitForURL((url) => url.pathname.endsWith("/catalog.html"), { timeout: 15000 });
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("cart labels and item names switch to KZ", async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  try {
    await openStore(page);
    await page.locator('[data-lang="kz"]:visible').first().click();
    await page.waitForFunction(() => new URL(location.href).searchParams.get("lang") === "kz");
    await addBothProducts(page);
    await openCart(page);

    const drawer = page.locator("[data-cart-drawer]");
    const text = normalize(await drawer.innerText()).toLowerCase();
    assert.match(text, /себет/);
    assert.match(text, /саны/);
    assert.match(text, /тауарлар/);
    assert.match(text, /жеткізу/);
    assert.match(text, /барлығы/);
    assert.match(text, /рәсімдеуге өту/);
    assert.match(text, /бірлік бағасы/);
    assert.match(text, /қаптама/);
    assert.match(text, /құны/);
    assert.match(text, /себет тауары фото/);
    assert.match(text, /себет тауары фотосыз/);
    assert.equal(await drawer.locator("[data-cart-items-count]").innerText(), "2");
    assert.equal(normalize(await drawer.locator("[data-cart-total]").innerText()), "15 990 ₸");
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("cart remains usable on 360 and 390 px without horizontal overflow", async () => {
  for (const width of [360, 390]) {
    const context = await browser.newContext({ viewport: { width, height: 844 } });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(String(error)));
    try {
      await openStore(page);
      await addBothProducts(page);
      await openCart(page);

      const drawer = page.locator("[data-cart-drawer]");
      assert.equal(await drawer.locator("[data-cart-item]").count(), 2, `items at ${width}px`);
      const metrics = await page.evaluate(() => {
        const drawerEl = document.querySelector("[data-cart-drawer]");
        const plus = drawerEl.querySelector("[data-cart-plus]");
        const checkout = drawerEl.querySelector("[data-checkout]");
        const plusRect = plus.getBoundingClientRect();
        const checkoutRect = checkout.getBoundingClientRect();
        return {
          documentOverflow: document.documentElement.scrollWidth > window.innerWidth + 1,
          drawerOverflow: drawerEl.scrollWidth > drawerEl.clientWidth + 1,
          plusHeight: plusRect.height,
          plusWidth: plusRect.width,
          checkoutHeight: checkoutRect.height,
          checkoutWidth: checkoutRect.width
        };
      });
      assert.equal(metrics.documentOverflow, false, `document overflow at ${width}px`);
      assert.equal(metrics.drawerOverflow, false, `drawer overflow at ${width}px`);
      assert.ok(metrics.plusHeight >= 32 && metrics.plusWidth >= 32, JSON.stringify(metrics));
      assert.ok(metrics.checkoutHeight >= 48 && metrics.checkoutWidth >= width - 80, JSON.stringify(metrics));

      await cartItem(page, product.legacyId).locator("[data-cart-plus]").click();
      await waitForLine(page, product.legacyId, 2);
      assert.equal(await drawer.locator("[data-cart-items-count]").innerText(), "3");
      assert.equal(errors.length, 0, errors.join("; "));
    } finally {
      await context.close();
    }
  }
});
