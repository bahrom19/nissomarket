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
let catalogUser;
let category;
let configured;
let unconfigured;
let configuredVariantId;
let kzConfigured;

function chromePath() {
  const value = process.env.CHROME_PATH;
  if (!value) throw new Error("CHROME_PATH is required for test:e2e");
  return value;
}

async function createInventoryProduct(name, onHand, reserved, safetyStock) {
  const product = await fx.createProduct(admin, { categoryId: category.id, name, priceMinor: 14000 });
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
  manager = await fx.createUser(admin, { role: "manager", label: "receipt-e2e-manager" });
  catalogUser = await fx.createUser(admin, { role: "catalog", label: "receipt-e2e-catalog" });
  category = await fx.createCategory(admin, "receipt-e2e");
  const configuredFixture = await createInventoryProduct("Synthetic receipt configured", 5, 2, 5);
  configured = configuredFixture.product;
  configuredVariantId = configuredFixture.variantId;
  unconfigured = await fx.createProduct(admin, { categoryId: category.id, name: "Synthetic receipt unconfigured", priceMinor: 14500 });
  kzConfigured = (await createInventoryProduct("Synthetic receipt KZ", 9, 1, 2)).product;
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

async function login(page, user) {
  await page.goto(`${app.base}/admin.html?lang=ru`, { waitUntil: "domcontentloaded" });
  await page.fill("#adminLogin", user.email);
  await page.fill("#adminPassword", user.password);
  await page.click("[data-login-submit]");
  await page.waitForSelector("[data-admin-view]:not([hidden])");
  await page.waitForFunction(() => document.querySelectorAll(".admin-product").length > 0);
}

function inventorySection(page) {
  return page.locator("[data-inventory-section]");
}

async function submitReceipt(page, { quantity, reason }) {
  await page.locator("[data-inventory-receipt]").click();
  await page.locator("[data-inventory-receipt-modal].is-open").waitFor({ state: "visible" });
  await page.fill("#inventoryReceiptQuantity", String(quantity));
  if (reason) await page.fill("#inventoryReceiptReason", reason);
  await page.locator("[data-submit-inventory-receipt]").click();
  await page.locator("[data-inventory-receipt-modal].is-open").waitFor({ state: "hidden" });
}

test("manager receives a configured product and sees list, card and history refresh", { timeout: 180000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  try {
    await login(page, manager);
    await page.fill("[data-admin-search]", "Synthetic receipt configured");
    const row = page.locator(`[data-admin-product="${configured.legacyId}"]`);
    await row.waitFor({ state: "visible" });
    await row.locator("[data-edit]").click();
    await page.locator("[data-form-modal].is-open").waitFor({ state: "visible" });
    const section = inventorySection(page);
    await section.waitFor({ state: "visible" });
    assert.equal(await section.locator("[data-inventory-receipt]").isVisible(), true);
    await page.locator("[data-inventory-receipt]").click();
    await page.locator("[data-inventory-receipt-modal].is-open").waitFor({ state: "visible" });
    const receipt = page.locator("[data-inventory-receipt-modal]");
    assert.equal((await receipt.locator("[data-receipt-current-on-hand]").innerText()).trim(), "5");
    assert.equal((await receipt.locator("[data-receipt-current-available]").innerText()).trim(), "-2");
    await page.fill("#inventoryReceiptQuantity", "3");
    await page.fill("#inventoryReceiptReason", "E2E supplier delivery");
    assert.equal((await receipt.locator("[data-receipt-new-on-hand]").innerText()).trim(), "8");
    assert.equal((await receipt.locator("[data-receipt-new-available]").innerText()).trim(), "1");
    await page.locator("[data-submit-inventory-receipt]").click();
    await page.locator("[data-inventory-receipt-modal].is-open").waitFor({ state: "hidden" });
    await page.locator("[data-toast].is-visible").waitFor({ state: "visible" });
    assert.match(await page.locator("[data-toast-text]").innerText(), /Поступление оформлено: \+3/);
    assert.equal((await section.locator("[data-inventory-on-hand]").innerText()).trim(), "8");
    assert.equal((await section.locator("[data-inventory-available]").innerText()).trim(), "1");
    assert.equal((await section.locator("[data-inventory-reserved]").innerText()).trim(), "2");
    assert.equal((await section.locator("[data-inventory-safety-stock]").innerText()).trim(), "5");
    await page.waitForFunction(() => document.querySelectorAll(".admin-inventory-movement").length === 1);
    const historyText = await section.innerText();
    assert.match(historyText, /Поступление/);
    assert.match(historyText, /Причина: E2E supplier delivery/);

    await page.locator("[data-form-modal] .admin-form-head [data-close-form]").click();
    await page.locator("[data-form-modal].is-open").waitFor({ state: "hidden" });
    const summary = await row.locator("[data-inventory-summary]").innerText();
    assert.match(summary, /Доступно: 1/);
    assert.match(summary, /На складе: 8/);
    const state = await admin.query(
      "SELECT on_hand, reserved, safety_stock, version FROM public.store_inventory WHERE store_id=$1 AND variant_id=$2",
      [fx.STORE_ID, configuredVariantId]
    );
    assert.equal(state.rows[0].on_hand, "8.000");
    assert.equal(state.rows[0].reserved, "2.000");
    assert.equal(state.rows[0].safety_stock, "5.000");
    assert.equal(state.rows[0].version, 1);
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("first receipt creates an unconfigured product's inventory and updates its list row", { timeout: 180000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  try {
    await login(page, manager);
    await page.fill("[data-admin-search]", "Synthetic receipt unconfigured");
    const row = page.locator(`[data-admin-product="${unconfigured.legacyId}"]`);
    await row.waitFor({ state: "visible" });
    assert.match(await row.locator("[data-inventory-summary]").innerText(), /Остаток не настроен/);
    await row.locator("[data-edit]").click();
    await page.locator("[data-form-modal].is-open").waitFor({ state: "visible" });
    const section = inventorySection(page);
    await section.waitFor({ state: "visible" });
    assert.equal((await section.locator("[data-inventory-state]").textContent()).trim(), "Не настроен");
    await page.locator("[data-inventory-receipt]").click();
    await page.locator("[data-inventory-receipt-modal].is-open").waitFor({ state: "visible" });
    const receipt = page.locator("[data-inventory-receipt-modal]");
    assert.equal(await receipt.locator("[data-inventory-receipt-hint]").isVisible(), true);
    assert.equal((await receipt.locator("[data-receipt-current-on-hand]").innerText()).trim(), "0");
    assert.equal((await receipt.locator("[data-receipt-current-available]").innerText()).trim(), "0");
    await page.fill("#inventoryReceiptQuantity", "7");
    assert.equal((await receipt.locator("[data-receipt-new-on-hand]").innerText()).trim(), "7");
    assert.equal((await receipt.locator("[data-receipt-new-available]").innerText()).trim(), "7");
    await page.locator("[data-submit-inventory-receipt]").click();
    await page.locator("[data-inventory-receipt-modal].is-open").waitFor({ state: "hidden" });
    assert.equal((await section.locator("[data-inventory-on-hand]").innerText()).trim(), "7");
    assert.equal((await section.locator("[data-inventory-available]").innerText()).trim(), "7");
    assert.match(await section.locator("[data-inventory-state]").textContent(), /Настроен/);
    await page.waitForFunction(() => document.querySelectorAll(".admin-inventory-movement").length === 1);
    assert.match(await section.innerText(), /Поступление/);
    await page.locator("[data-form-modal] .admin-form-head [data-close-form]").click();
    await page.locator("[data-form-modal].is-open").waitFor({ state: "hidden" });
    assert.match(await row.locator("[data-inventory-summary]").innerText(), /Доступно: 7/);
    assert.equal(await row.locator("[data-inventory-summary]").getAttribute("class"), "admin-product-inventory");
    const rowCount = await admin.query(
      "SELECT count(*)::int AS n FROM public.store_inventory WHERE store_id=$1 AND variant_id IN (SELECT id FROM public.product_variants WHERE product_id=$2)",
      [fx.STORE_ID, unconfigured.id]
    );
    assert.equal(rowCount.rows[0].n, 1);
  } finally {
    await context.close();
  }
});

test("receipt modal works in KZ and at 390/360 widths", { timeout: 180000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  try {
    await login(page, manager);
    await page.locator('[data-lang="kz"]:visible').first().click();
    await page.waitForFunction(() => window.NissoI18n && window.NissoI18n.lang === "kz");
    await page.fill("[data-admin-search]", "Synthetic receipt KZ");
    const row = page.locator(`[data-admin-product="${kzConfigured.legacyId}"]`);
    await row.waitFor({ state: "visible" });
    await row.locator("[data-edit]").click();
    await page.locator("[data-form-modal].is-open").waitFor({ state: "visible" });
    await page.locator("[data-inventory-receipt]").click();
    await page.locator("[data-inventory-receipt-modal].is-open").waitFor({ state: "visible" });
    const receipt = page.locator("[data-inventory-receipt-modal]");
    assert.match(await receipt.innerText(), /Тауардың кірісі/);
    assert.match(await receipt.innerText(), /Ағымдағы қалдық/i);
    assert.match(await receipt.innerText(), /Жаңа қалдық/i);
    assert.match(await receipt.innerText(), /Ағымдағы қолжетімді/i);
    assert.match(await receipt.innerText(), /Жаңа қолжетімді/i);
    assert.match(await receipt.innerText(), /Кірісті растау/i);
    await page.setViewportSize({ width: 390, height: 844 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    assert.equal(await receipt.locator(".admin-form-panel").evaluate((el) => el.scrollWidth > el.clientWidth + 1), false);
    await page.setViewportSize({ width: 360, height: 800 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    assert.equal(await receipt.locator(".admin-form-panel").evaluate((el) => el.scrollWidth > el.clientWidth + 1), false);
    await page.fill("#inventoryReceiptQuantity", "2");
    assert.equal((await receipt.locator("[data-receipt-new-on-hand]").innerText()).trim(), "11");
    assert.equal((await receipt.locator("[data-receipt-new-available]").innerText()).trim(), "8");
    await page.locator("[data-submit-inventory-receipt]").click();
    await page.locator("[data-inventory-receipt-modal].is-open").waitFor({ state: "hidden" });
    await page.locator("[data-toast].is-visible").waitFor({ state: "visible" });
    assert.match(await page.locator("[data-toast-text]").innerText(), /Кіріс рәсімделді: \+2/);
  } finally {
    await context.close();
  }
});

test("catalog reader sees inventory but not the receipt action", { timeout: 180000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  try {
    await login(page, catalogUser);
    await page.fill("[data-admin-search]", "Synthetic receipt configured");
    const row = page.locator(`[data-admin-product="${configured.legacyId}"]`);
    await row.waitFor({ state: "visible" });
    await row.locator("[data-edit]").click();
    await page.locator("[data-form-modal].is-open").waitFor({ state: "visible" });
    const section = inventorySection(page);
    await section.waitFor({ state: "visible" });
    assert.equal(await section.locator("[data-inventory-receipt]").isVisible(), false);
    assert.equal(await section.locator("[data-inventory-waste]").isVisible(), false);
    assert.equal(await section.locator("[data-inventory-adjustment]").isVisible(), false);
    assert.equal(await section.locator("[data-inventory-on-hand]").isVisible(), true);
    await page.locator("[data-form-modal] .admin-form-head [data-close-form]").click();
    await page.locator("[data-form-modal].is-open").waitFor({ state: "hidden" });
  } finally {
    await context.close();
  }
});
