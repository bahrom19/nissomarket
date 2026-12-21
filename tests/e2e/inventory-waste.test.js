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
let configured;
let configuredVariantId;
let limited;
let limitedVariantId;
let kzConfigured;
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
  manager = await fx.createUser(admin, { role: "manager", label: "waste-e2e-manager" });
  category = await fx.createCategory(admin, "waste-e2e");
  const configuredFixture = await createInventoryProduct("Synthetic waste configured", 10, 3, 2);
  configured = configuredFixture.product;
  configuredVariantId = configuredFixture.variantId;
  const limitedFixture = await createInventoryProduct("Synthetic waste limited", 5, 3, 2);
  limited = limitedFixture.product;
  limitedVariantId = limitedFixture.variantId;
  kzConfigured = (await createInventoryProduct("Synthetic waste KZ", 6, 1, 2)).product;
  unconfigured = await fx.createProduct(admin, { categoryId: category.id, name: "Synthetic waste unconfigured", priceMinor: 15000 });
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

test("manager writes off stock and sees preview, list, card and history refresh", { timeout: 180000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  try {
    await login(page);
    const row = await openProduct(page, "Synthetic waste configured", configured.legacyId);
    const section = page.locator("[data-inventory-section]");
    await section.waitFor({ state: "visible" });
    assert.equal(await section.locator("[data-inventory-waste]").isVisible(), true);
    await section.locator("[data-inventory-waste]").click();
    await page.locator("[data-inventory-waste-modal].is-open").waitFor({ state: "visible" });
    const waste = page.locator("[data-inventory-waste-modal]");
    assert.match(await waste.innerText(), /Списание товара/);
    assert.equal((await waste.locator("[data-waste-current-on-hand]").innerText()).trim(), "10");
    assert.equal((await waste.locator("[data-waste-reserved]").innerText()).trim(), "3");
    assert.equal((await waste.locator("[data-waste-current-available]").innerText()).trim(), "5");
    assert.equal((await waste.locator("[data-waste-quantity]").innerText()).trim(), "—");
    assert.equal((await waste.locator("[data-waste-new-on-hand]").innerText()).trim(), "—");
    assert.equal(await waste.locator("[data-submit-inventory-waste]").isDisabled(), true);
    assert.match(await waste.locator("[data-inventory-waste-hint]").innerText(), /Максимум к списанию: 7/);

    await page.fill("#inventoryWasteQuantity", "2");
    assert.equal((await waste.locator("[data-waste-quantity]").innerText()).trim(), "2");
    assert.equal((await waste.locator("[data-waste-new-on-hand]").innerText()).trim(), "8");
    assert.equal((await waste.locator("[data-waste-new-available]").innerText()).trim(), "3");
    assert.equal(await waste.locator("[data-submit-inventory-waste]").isDisabled(), true);
    await page.fill("#inventoryWasteReason", "E2E damaged goods");
    assert.equal(await waste.locator("[data-submit-inventory-waste]").isDisabled(), false);
    await waste.locator("[data-submit-inventory-waste]").click();
    await page.locator("[data-inventory-waste-modal].is-open").waitFor({ state: "hidden" });
    await page.locator("[data-toast].is-visible").waitFor({ state: "visible" });
    assert.match(await page.locator("[data-toast-text]").innerText(), /Списание оформлено: −2/);
    assert.equal((await section.locator("[data-inventory-on-hand]").innerText()).trim(), "8");
    assert.equal((await section.locator("[data-inventory-available]").innerText()).trim(), "3");
    assert.equal((await section.locator("[data-inventory-reserved]").innerText()).trim(), "3");
    assert.equal((await section.locator("[data-inventory-safety-stock]").innerText()).trim(), "2");
    await page.waitForFunction(() => document.querySelectorAll(".admin-inventory-movement").length === 1);
    const historyText = await section.innerText();
    assert.match(historyText, /Списание/);
    assert.match(historyText, /Причина: E2E damaged goods/);

    await page.locator("[data-form-modal] .admin-form-head [data-close-form]").click();
    await page.locator("[data-form-modal].is-open").waitFor({ state: "hidden" });
    const summary = await row.locator("[data-inventory-summary]").innerText();
    assert.match(summary, /Доступно: 3/);
    assert.match(summary, /На складе: 8/);
    const state = await admin.query(
      "SELECT on_hand, reserved, safety_stock, version FROM public.store_inventory WHERE store_id=$1 AND variant_id=$2",
      [fx.STORE_ID, configuredVariantId]
    );
    assert.equal(state.rows[0].on_hand, "8.000");
    assert.equal(state.rows[0].reserved, "3.000");
    assert.equal(state.rows[0].safety_stock, "2.000");
    assert.equal(state.rows[0].version, 1);
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("waste confirmation is blocked by insufficient stock and limited to reserved", { timeout: 180000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  try {
    await login(page);
    await openProduct(page, "Synthetic waste limited", limited.legacyId);
    const section = page.locator("[data-inventory-section]");
    await section.waitFor({ state: "visible" });
    await section.locator("[data-inventory-waste]").click();
    await page.locator("[data-inventory-waste-modal].is-open").waitFor({ state: "visible" });
    const waste = page.locator("[data-inventory-waste-modal]");
    await page.fill("#inventoryWasteQuantity", "3");
    await page.fill("#inventoryWasteReason", "Too much");
    assert.equal(await waste.locator("[data-submit-inventory-waste]").isDisabled(), true);
    assert.match(await waste.locator("[data-inventory-waste-hint]").innerText(), /Недостаточно остатка\. Максимум к списанию: 2/);
    assert.equal((await waste.locator("[data-waste-new-on-hand]").innerText()).trim(), "2");
    await page.fill("#inventoryWasteQuantity", "2");
    assert.equal(await waste.locator("[data-submit-inventory-waste]").isDisabled(), false);
    assert.equal((await waste.locator("[data-waste-new-on-hand]").innerText()).trim(), "3");
    assert.equal((await waste.locator("[data-waste-new-available]").innerText()).trim(), "-2");
    await waste.locator("[data-submit-inventory-waste]").click();
    await page.locator("[data-inventory-waste-modal].is-open").waitFor({ state: "hidden" });
    assert.equal((await section.locator("[data-inventory-on-hand]").innerText()).trim(), "3");
    assert.equal((await section.locator("[data-inventory-reserved]").innerText()).trim(), "3");
    assert.equal((await section.locator("[data-inventory-safety-stock]").innerText()).trim(), "2");
    assert.equal((await section.locator("[data-inventory-available]").innerText()).trim(), "-2");
    const state = await admin.query(
      "SELECT on_hand, reserved, safety_stock, version FROM public.store_inventory WHERE store_id=$1 AND variant_id=$2",
      [fx.STORE_ID, limitedVariantId]
    );
    assert.equal(state.rows[0].on_hand, "3.000");
    assert.equal(state.rows[0].reserved, "3.000");
    assert.equal(state.rows[0].safety_stock, "2.000");
    assert.equal(state.rows[0].version, 1);
  } finally {
    await context.close();
  }
});

test("waste modal works in KZ and at 390/360 widths", { timeout: 180000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  try {
    await login(page);
    await page.locator('[data-lang="kz"]:visible').first().click();
    await page.waitForFunction(() => window.NissoI18n && window.NissoI18n.lang === "kz");
    await openProduct(page, "Synthetic waste KZ", kzConfigured.legacyId);
    await page.locator("[data-inventory-waste]").click();
    await page.locator("[data-inventory-waste-modal].is-open").waitFor({ state: "visible" });
    const waste = page.locator("[data-inventory-waste-modal]");
    assert.match(await waste.innerText(), /Тауарды есептен шығару/i);
    assert.match(await waste.innerText(), /Есептен шығару саны/i);
    assert.match(await waste.innerText(), /Ең көп есептен шығару/i);
    assert.match(await waste.innerText(), /Есептен шығаруды растау/i);
    assert.match(await waste.innerText(), /— міндетті/i);
    await page.setViewportSize({ width: 390, height: 844 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    assert.equal(await waste.locator(".admin-form-panel").evaluate((el) => el.scrollWidth > el.clientWidth + 1), false);
    await page.setViewportSize({ width: 360, height: 800 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    assert.equal(await waste.locator(".admin-form-panel").evaluate((el) => el.scrollWidth > el.clientWidth + 1), false);
    await page.fill("#inventoryWasteQuantity", "1");
    await page.fill("#inventoryWasteReason", "KZ waste");
    assert.equal((await waste.locator("[data-waste-new-on-hand]").innerText()).trim(), "5");
    await waste.locator("[data-submit-inventory-waste]").click();
    await page.locator("[data-inventory-waste-modal].is-open").waitFor({ state: "hidden" });
    await page.locator("[data-toast].is-visible").waitFor({ state: "visible" });
    assert.match(await page.locator("[data-toast-text]").innerText(), /Есептен шығару рәсімделді: −1/);
  } finally {
    await context.close();
  }
});

test("waste is blocked when an inventory row is missing", { timeout: 180000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  try {
    await login(page);
    await openProduct(page, "Synthetic waste unconfigured", unconfigured.legacyId);
    const section = page.locator("[data-inventory-section]");
    await section.waitFor({ state: "visible" });
    assert.equal(await section.locator("[data-inventory-waste]").isVisible(), true);
    await section.locator("[data-inventory-waste]").click();
    await page.locator("[data-inventory-waste-modal].is-open").waitFor({ state: "visible" });
    const waste = page.locator("[data-inventory-waste-modal]");
    assert.match(await waste.locator("[data-inventory-waste-hint]").innerText(), /Остаток не настроен\. Сначала оформите поступление\./);
    await page.fill("#inventoryWasteQuantity", "1");
    await page.fill("#inventoryWasteReason", "No inventory");
    assert.equal(await waste.locator("[data-submit-inventory-waste]").isDisabled(), true);
    await waste.locator(".admin-form-head [data-close-inventory-waste]").click();
    await page.locator("[data-inventory-waste-modal].is-open").waitFor({ state: "hidden" });
    const rowCount = await admin.query(
      "SELECT count(*)::int AS n FROM public.store_inventory WHERE store_id=$1 AND variant_id IN (SELECT id FROM public.product_variants WHERE product_id=$2)",
      [fx.STORE_ID, unconfigured.id]
    );
    assert.equal(rowCount.rows[0].n, 0);
  } finally {
    await context.close();
  }
});

test("waste modal initially focuses the quantity field", async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  try {
    await login(page);
    await openProduct(page, "Synthetic waste configured", configured.legacyId);
    await page.waitForFunction(() => document.activeElement && document.activeElement.id === "productName", null, { timeout: 5000 });
    const section = page.locator("[data-inventory-section]");
    await section.waitFor({ state: "visible" });
    await section.locator("[data-inventory-waste]").click();
    await page.locator("[data-inventory-waste-modal].is-open").waitFor({ state: "visible" });
    await page.waitForFunction(() => document.activeElement && document.activeElement.id === "inventoryWasteQuantity", null, { timeout: 5000 });
    assert.equal(await page.evaluate(() => document.activeElement.id), "inventoryWasteQuantity");
  } finally {
    await context.close();
  }
});

test("waste delayed modal focus does not steal focus from the reason field", async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  try {
    await login(page);
    await openProduct(page, "Synthetic waste configured", configured.legacyId);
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
    await section.locator("[data-inventory-waste]").click();
    await page.locator("[data-inventory-waste-modal].is-open").waitFor({ state: "visible" });
    assert.equal(await page.evaluate(() => window.__phase375FocusTimers.length > 0), true);
    await page.locator("#inventoryWasteReason").focus();
    await page.fill("#inventoryWasteReason", "Keep focus");
    await page.evaluate(() => {
      const callbacks = window.__phase375FocusTimers.splice(0);
      window.setTimeout = window.__phase375OriginalSetTimeout;
      for (const callback of callbacks) callback();
    });
    assert.equal(await page.evaluate(() => document.activeElement && document.activeElement.id), "inventoryWasteReason");
    assert.equal(await page.inputValue("#inventoryWasteReason"), "Keep focus");
    assert.equal(await page.inputValue("#inventoryWasteQuantity"), "");
  } finally {
    await context.close();
  }
});
