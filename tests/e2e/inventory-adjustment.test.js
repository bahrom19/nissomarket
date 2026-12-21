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
let manager;
let category;
let increase;
let increaseVariantId;
let decrease;
let decreaseVariantId;
let zeroProduct;
let zeroVariantId;
let kzProduct;
let unconfigured;

function chromePath() {
  const value = process.env.CHROME_PATH;
  if (!value) throw new Error("CHROME_PATH is required for test:e2e");
  return value;
}

async function createInventoryProduct(name, onHand, reserved, safetyStock) {
  const product = await fx.createProduct(admin, { categoryId: category.id, name, priceMinor: 14500 });
  const variantId = (await admin.query(
    "SELECT id FROM public.product_variants WHERE product_id=$1 AND variant_key='default'",
    [product.id]
  )).rows[0].id;
  await admin.query(
    "INSERT INTO public.store_inventory(store_id, variant_id, on_hand, reserved, safety_stock) VALUES ($1,$2,$3,$4,$5)",
    [fx.STORE_ID, variantId, onHand, reserved, safetyStock]
  );
  return { product, variantId };
}

before(async () => {
  chromePath();
  admin = await openAdminClient();
  await fx.resetTestFixtures(admin);
  app = await startApp();
  manager = await fx.createUser(admin, { role: "manager", label: "adjustment-e2e-manager" });
  category = await fx.createCategory(admin, "adjustment-e2e");
  const increaseFixture = await createInventoryProduct("Synthetic adjustment increase", 5, 2, 1);
  increase = increaseFixture.product;
  increaseVariantId = increaseFixture.variantId;
  const decreaseFixture = await createInventoryProduct("Synthetic adjustment decrease", 10, 4, 2);
  decrease = decreaseFixture.product;
  decreaseVariantId = decreaseFixture.variantId;
  const zeroFixture = await createInventoryProduct("Synthetic adjustment zero", 2, 0, 0);
  zeroProduct = zeroFixture.product;
  zeroVariantId = zeroFixture.variantId;
  kzProduct = (await createInventoryProduct("Synthetic adjustment KZ", 6, 1, 2)).product;
  unconfigured = await fx.createProduct(admin, { categoryId: category.id, name: "Synthetic adjustment unconfigured", priceMinor: 15000 });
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

async function login(page) {
  await page.goto(`${app.base}/admin.html?lang=ru`, { waitUntil: "domcontentloaded" });
  await page.fill("#adminLogin", manager.email);
  await page.fill("#adminPassword", manager.password);
  await page.click("[data-login-submit]");
  await page.waitForSelector("[data-admin-view]:not([hidden])");
  await page.waitForFunction(() => document.querySelectorAll(".admin-product").length > 0);
}

async function openProduct(page, name, legacyId) {
  await page.fill("[data-admin-search]", name);
  const row = page.locator(`[data-admin-product="${legacyId}"]`);
  await row.waitFor({ state: "visible" });
  await row.locator("[data-edit]").click();
  await page.locator("[data-form-modal].is-open").waitFor({ state: "visible" });
  return row;
}

test("manager adjusts stock upward and sees preview, list, card and history refresh", { timeout: 180000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  try {
    await login(page);
    const row = await openProduct(page, "Synthetic adjustment increase", increase.legacyId);
    const section = page.locator("[data-inventory-section]");
    await section.waitFor({ state: "visible" });
    assert.equal(await section.locator("[data-inventory-adjustment]").isVisible(), true);
    await section.locator("[data-inventory-adjustment]").click();
    await page.locator("[data-inventory-adjustment-modal].is-open").waitFor({ state: "visible" });
    const modal = page.locator("[data-inventory-adjustment-modal]");
    assert.match(await modal.innerText(), /Корректировка остатка/);
    assert.equal((await modal.locator("[data-adjustment-current-on-hand]").innerText()).trim(), "5");
    assert.equal((await modal.locator("[data-adjustment-difference]").innerText()).trim(), "—");
    assert.equal((await modal.locator("[data-adjustment-new-on-hand]").innerText()).trim(), "—");
    assert.equal((await modal.locator("[data-adjustment-reserved]").innerText()).trim(), "2");
    assert.equal((await modal.locator("[data-adjustment-safety-stock]").innerText()).trim(), "1");
    assert.equal((await modal.locator("[data-adjustment-new-available]").innerText()).trim(), "—");
    assert.equal(await modal.locator("[data-submit-inventory-adjustment]").isDisabled(), true);
    await page.fill("#inventoryAdjustmentActual", "8");
    assert.equal((await modal.locator("[data-adjustment-difference]").innerText()).trim(), "+3");
    assert.equal((await modal.locator("[data-adjustment-new-on-hand]").innerText()).trim(), "8");
    assert.equal((await modal.locator("[data-adjustment-new-available]").innerText()).trim(), "5");
    assert.equal(await modal.locator("[data-submit-inventory-adjustment]").isDisabled(), true);
    await page.fill("#inventoryAdjustmentReason", "E2E stocktake increase");
    assert.equal(await modal.locator("[data-submit-inventory-adjustment]").isDisabled(), false);
    await modal.locator("[data-submit-inventory-adjustment]").click();
    await page.locator("[data-inventory-adjustment-modal].is-open").waitFor({ state: "hidden" });
    await page.locator("[data-toast].is-visible").waitFor({ state: "visible" });
    assert.match(await page.locator("[data-toast-text]").innerText(), /Корректировка оформлена: \+3/);
    assert.equal((await section.locator("[data-inventory-on-hand]").innerText()).trim(), "8");
    assert.equal((await section.locator("[data-inventory-available]").innerText()).trim(), "5");
    assert.equal((await section.locator("[data-inventory-reserved]").innerText()).trim(), "2");
    assert.equal((await section.locator("[data-inventory-safety-stock]").innerText()).trim(), "1");
    await page.waitForFunction(() => document.querySelectorAll(".admin-inventory-movement").length === 1);
    const historyText = await section.innerText();
    assert.match(historyText, /Корректировка/);
    assert.match(historyText, /Причина: E2E stocktake increase/);
    await page.locator("[data-form-modal] .admin-form-head [data-close-form]").click();
    await page.locator("[data-form-modal].is-open").waitFor({ state: "hidden" });
    const summary = await row.locator("[data-inventory-summary]").innerText();
    assert.match(summary, /Доступно: 5/);
    assert.match(summary, /На складе: 8/);
    const state = await admin.query(
      "SELECT on_hand, reserved, safety_stock, version FROM public.store_inventory WHERE store_id=$1 AND variant_id=$2",
      [fx.STORE_ID, increaseVariantId]
    );
    assert.equal(state.rows[0].on_hand, "8.000");
    assert.equal(state.rows[0].reserved, "2.000");
    assert.equal(state.rows[0].safety_stock, "1.000");
    assert.equal(state.rows[0].version, 1);
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("adjustment confirmation is blocked below reserved and on a no-op", { timeout: 180000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  try {
    await login(page);
    await openProduct(page, "Synthetic adjustment decrease", decrease.legacyId);
    const section = page.locator("[data-inventory-section]");
    await section.waitFor({ state: "visible" });
    await section.locator("[data-inventory-adjustment]").click();
    await page.locator("[data-inventory-adjustment-modal].is-open").waitFor({ state: "visible" });
    const modal = page.locator("[data-inventory-adjustment-modal]");
    await page.fill("#inventoryAdjustmentReason", "E2E stocktake decrease");
    await page.fill("#inventoryAdjustmentActual", "3");
    assert.equal(await modal.locator("[data-submit-inventory-adjustment]").isDisabled(), true);
    assert.match(await modal.locator("[data-inventory-adjustment-hint]").innerText(), /Фактический остаток не может быть меньше резерва: 4/);
    await page.fill("#inventoryAdjustmentActual", "10");
    assert.equal(await modal.locator("[data-submit-inventory-adjustment]").isDisabled(), true);
    assert.match(await modal.locator("[data-inventory-adjustment-hint]").innerText(), /Фактический остаток совпадает с текущим/);
    await page.fill("#inventoryAdjustmentActual", "7");
    assert.equal((await modal.locator("[data-adjustment-difference]").innerText()).trim(), "−3");
    assert.equal((await modal.locator("[data-adjustment-new-on-hand]").innerText()).trim(), "7");
    assert.equal((await modal.locator("[data-adjustment-new-available]").innerText()).trim(), "1");
    assert.equal(await modal.locator("[data-submit-inventory-adjustment]").isDisabled(), false);
    await modal.locator("[data-submit-inventory-adjustment]").click();
    await page.locator("[data-inventory-adjustment-modal].is-open").waitFor({ state: "hidden" });
    assert.equal((await section.locator("[data-inventory-on-hand]").innerText()).trim(), "7");
    assert.equal((await section.locator("[data-inventory-available]").innerText()).trim(), "1");
    assert.equal((await section.locator("[data-inventory-reserved]").innerText()).trim(), "4");
    assert.equal((await section.locator("[data-inventory-safety-stock]").innerText()).trim(), "2");
    const state = await admin.query(
      "SELECT on_hand, reserved, safety_stock, version FROM public.store_inventory WHERE store_id=$1 AND variant_id=$2",
      [fx.STORE_ID, decreaseVariantId]
    );
    assert.equal(state.rows[0].on_hand, "7.000");
    assert.equal(state.rows[0].reserved, "4.000");
    assert.equal(state.rows[0].safety_stock, "2.000");
    assert.equal(state.rows[0].version, 1);
  } finally {
    await context.close();
  }
});

test("adjustment to zero is allowed when reserved is zero", { timeout: 180000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  try {
    await login(page);
    await openProduct(page, "Synthetic adjustment zero", zeroProduct.legacyId);
    const section = page.locator("[data-inventory-section]");
    await section.waitFor({ state: "visible" });
    await section.locator("[data-inventory-adjustment]").click();
    await page.locator("[data-inventory-adjustment-modal].is-open").waitFor({ state: "visible" });
    const modal = page.locator("[data-inventory-adjustment-modal]");
    await page.fill("#inventoryAdjustmentActual", "0");
    await page.fill("#inventoryAdjustmentReason", "E2E zero stock");
    assert.equal((await modal.locator("[data-adjustment-difference]").innerText()).trim(), "−2");
    assert.equal((await modal.locator("[data-adjustment-new-on-hand]").innerText()).trim(), "0");
    assert.equal((await modal.locator("[data-adjustment-new-available]").innerText()).trim(), "0");
    assert.equal(await modal.locator("[data-submit-inventory-adjustment]").isDisabled(), false);
    await modal.locator("[data-submit-inventory-adjustment]").click();
    await page.locator("[data-inventory-adjustment-modal].is-open").waitFor({ state: "hidden" });
    await page.locator("[data-toast].is-visible").waitFor({ state: "visible" });
    assert.match(await page.locator("[data-toast-text]").innerText(), /Корректировка оформлена: −2/);
    assert.equal((await section.locator("[data-inventory-on-hand]").innerText()).trim(), "0");
    const state = await admin.query(
      "SELECT on_hand, reserved, safety_stock, version FROM public.store_inventory WHERE store_id=$1 AND variant_id=$2",
      [fx.STORE_ID, zeroVariantId]
    );
    assert.equal(state.rows[0].on_hand, "0.000");
    assert.equal(state.rows[0].reserved, "0.000");
    assert.equal(state.rows[0].safety_stock, "0.000");
    assert.equal(state.rows[0].version, 1);
  } finally {
    await context.close();
  }
});

test("adjustment modal works in KZ and at 390/360 widths", { timeout: 180000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  try {
    await login(page);
    await page.locator('[data-lang="kz"]:visible').first().click();
    await page.waitForFunction(() => window.NissoI18n && window.NissoI18n.lang === "kz");
    await openProduct(page, "Synthetic adjustment KZ", kzProduct.legacyId);
    await page.locator("[data-inventory-adjustment]").click();
    await page.locator("[data-inventory-adjustment-modal].is-open").waitFor({ state: "visible" });
    const modal = page.locator("[data-inventory-adjustment-modal]");
    assert.match(await modal.innerText(), /Қалдықты түзету/i);
    assert.match(await modal.innerText(), /Нақты қалдық/i);
    assert.match(await modal.innerText(), /Айырмашылық/i);
    assert.match(await modal.innerText(), /Түзетуді растау/i);
    assert.match(await modal.innerText(), /— міндетті/i);
    await page.setViewportSize({ width: 390, height: 844 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    assert.equal(await modal.locator(".admin-form-panel").evaluate((el) => el.scrollWidth > el.clientWidth + 1), false);
    await page.setViewportSize({ width: 360, height: 800 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    assert.equal(await modal.locator(".admin-form-panel").evaluate((el) => el.scrollWidth > el.clientWidth + 1), false);
    await page.fill("#inventoryAdjustmentActual", "8");
    await page.fill("#inventoryAdjustmentReason", "KZ adjustment");
    await modal.locator("[data-submit-inventory-adjustment]").click();
    await page.locator("[data-inventory-adjustment-modal].is-open").waitFor({ state: "hidden" });
    await page.locator("[data-toast].is-visible").waitFor({ state: "visible" });
    assert.match(await page.locator("[data-toast-text]").innerText(), /Түзету рәсімделді: \+2/);
  } finally {
    await context.close();
  }
});

test("adjustment is blocked when an inventory row is missing", { timeout: 180000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  try {
    await login(page);
    await openProduct(page, "Synthetic adjustment unconfigured", unconfigured.legacyId);
    const section = page.locator("[data-inventory-section]");
    await section.waitFor({ state: "visible" });
    assert.equal(await section.locator("[data-inventory-adjustment]").isVisible(), true);
    await section.locator("[data-inventory-adjustment]").click();
    await page.locator("[data-inventory-adjustment-modal].is-open").waitFor({ state: "visible" });
    const modal = page.locator("[data-inventory-adjustment-modal]");
    assert.match(await modal.locator("[data-inventory-adjustment-hint]").innerText(), /Остаток не настроен\. Сначала оформите поступление\./);
    await page.fill("#inventoryAdjustmentActual", "1");
    await page.fill("#inventoryAdjustmentReason", "No inventory");
    assert.equal(await modal.locator("[data-submit-inventory-adjustment]").isDisabled(), true);
    await modal.locator(".admin-form-head [data-close-inventory-adjustment]").click();
    await page.locator("[data-inventory-adjustment-modal].is-open").waitFor({ state: "hidden" });
    const rowCount = await admin.query(
      "SELECT count(*)::int AS n FROM public.store_inventory WHERE store_id=$1 AND variant_id IN (SELECT id FROM public.product_variants WHERE product_id=$2)",
      [fx.STORE_ID, unconfigured.id]
    );
    assert.equal(rowCount.rows[0].n, 0);
  } finally {
    await context.close();
  }
});

test("adjustment modal initially focuses the actual on-hand field", async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  try {
    await login(page);
    await openProduct(page, "Synthetic adjustment increase", increase.legacyId);
    await page.waitForFunction(() => document.activeElement && document.activeElement.id === "productName", null, { timeout: 5000 });
    const section = page.locator("[data-inventory-section]");
    await section.waitFor({ state: "visible" });
    await section.locator("[data-inventory-adjustment]").click();
    await page.locator("[data-inventory-adjustment-modal].is-open").waitFor({ state: "visible" });
    await page.waitForFunction(() => document.activeElement && document.activeElement.id === "inventoryAdjustmentActual", null, { timeout: 5000 });
    assert.equal(await page.evaluate(() => document.activeElement.id), "inventoryAdjustmentActual");
  } finally {
    await context.close();
  }
});

test("adjustment delayed modal focus does not steal focus from the reason field", async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  try {
    await login(page);
    await openProduct(page, "Synthetic adjustment increase", increase.legacyId);
    await page.waitForFunction(() => document.activeElement && document.activeElement.id === "productName", null, { timeout: 5000 });
    const section = page.locator("[data-inventory-section]");
    await section.waitFor({ state: "visible" });
    await page.evaluate(() => {
      const original = window.setTimeout;
      window.__phase375OriginalSetTimeout = original;
      window.__phase375FocusTimers = [];
      window.setTimeout = function(callback, delay, ...args) {
        if (delay === 80) {
          window.__phase375FocusTimers.push(callback);
          return 0;
        }
        return original.call(window, callback, delay, ...args);
      };
    });
    await section.locator("[data-inventory-adjustment]").click();
    await page.locator("[data-inventory-adjustment-modal].is-open").waitFor({ state: "visible" });
    assert.equal(await page.evaluate(() => window.__phase375FocusTimers.length > 0), true);
    await page.locator("#inventoryAdjustmentReason").focus();
    await page.fill("#inventoryAdjustmentReason", "Keep focus");
    await page.evaluate(() => {
      const callbacks = window.__phase375FocusTimers.splice(0);
      window.setTimeout = window.__phase375OriginalSetTimeout;
      for (const callback of callbacks) callback();
    });
    assert.equal(await page.evaluate(() => document.activeElement && document.activeElement.id), "inventoryAdjustmentReason");
    assert.equal(await page.inputValue("#inventoryAdjustmentReason"), "Keep focus");
    assert.equal(await page.inputValue("#inventoryAdjustmentActual"), "");
  } finally {
    await context.close();
  }
});
