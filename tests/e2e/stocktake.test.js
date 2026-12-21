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
let manager2;
let category;
let productA;
let productB;
let productC;
let productD;
let productE;
let productF;

function chromePath() {
  const value = process.env.CHROME_PATH;
  if (!value) throw new Error("CHROME_PATH is required for test:e2e");
  return value;
}

async function createProduct(name, onHand = 10, reserved = 2, safetyStock = 1) {
  const product = await fx.createProduct(admin, { categoryId: category.id, name, priceMinor: 14500 });
  const variantId = (await admin.query(
    "SELECT id FROM public.product_variants WHERE store_id=$1 AND product_id=$2 AND variant_key='default'",
    [fx.STORE_ID, product.id]
  )).rows[0].id;
  if (onHand !== null) {
    await admin.query(
      "INSERT INTO public.store_inventory(store_id,variant_id,on_hand,reserved,safety_stock) VALUES ($1,$2,$3,$4,$5)",
      [fx.STORE_ID, variantId, onHand, reserved, safetyStock]
    );
  }
  return { product, variantId };
}

before(async () => {
  chromePath();
  admin = await openAdminClient();
  await fx.resetTestFixtures(admin);
  app = await startApp();
  manager = await fx.createUser(admin, { role: "manager", label: "ui-stocktake-manager" });
  manager2 = await fx.createUser(admin, { role: "manager", label: "ui-stocktake-manager-two" });
  category = await fx.createCategory(admin, "ui-stocktake");
  productA = (await createProduct("Stocktake UI A", 10, 2, 1)).product;
  productB = (await createProduct("Stocktake UI B", 5, 2, 0)).product;
  productC = (await createProduct("Stocktake UI C", 7, 2, 1)).product;
  productD = await fx.createProduct(admin, { categoryId: category.id, name: "Stocktake UI Unconfigured", priceMinor: 14500 });
  productE = (await createProduct("Stocktake UI Conflict", 10, 2, 1)).product;
  productF = (await createProduct("Stocktake UI Reserved", 10, 4, 1)).product;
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

async function gotoStocktakes(page, lang = "ru") {
  await page.goto(`${app.base}/admin-stocktakes.html?lang=${lang}`, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => {
    const loading = document.querySelector("[data-stocktakes-loading]");
    return loading && loading.hidden;
  });
}

async function waitDetail(page) {
  await page.waitForFunction(() => {
    const loading = document.querySelector("[data-stocktake-loading]");
    return loading && loading.hidden;
  });
}

async function openCreateModal(page) {
  await page.locator("[data-stocktake-create]").click();
  await page.locator("[data-stocktake-create-modal].is-open").waitFor({ state: "visible" });
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function selectProduct(page, name) {
  await page.fill("[data-stocktake-product-search]", name);
  const option = page.locator(".admin-stocktake-product-option").filter({
    has: page.locator("strong").filter({ hasText: new RegExp("^" + escapeRegExp(name) + "$") })
  });
  await option.locator('input[type="checkbox"]').check();
}

async function createSelected(page, products, note = "") {
  await openCreateModal(page);
  await page.check('input[name="scope"][value="selected"]');
  for (const product of products) await selectProduct(page, product.name);
  if (note) await page.fill("#stocktakeNote", note);
  await page.locator("[data-submit-stocktake-create]").click();
  await page.waitForURL(/admin-stocktake\.html\?id=/);
  await waitDetail(page);
  return new URL(page.url()).searchParams.get("id");
}

function itemRow(page, name) {
  return page.locator(".admin-stocktake-item").filter({ hasText: name });
}

async function saveActual(page, name, value, progressText) {
  const row = itemRow(page, name);
  await row.locator("[data-stocktake-actual]").fill(String(value));
  await row.locator("[data-stocktake-save]").click();
  await page.waitForFunction((text) => {
    const summary = document.querySelector("[data-stocktake-summary]");
    return summary && summary.innerText.includes(text);
  }, progressText);
}

function shortId(id) {
  return String(id || "").slice(0, 8).toUpperCase();
}

async function apiLogin(user) {
  const client = new fx.TestHttpClient(app.base);
  const result = await client.login(user.email, user.password);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  return client;
}

function writeHeaders(client, idempotencyKey) {
  return {
    ...client.csrfHeaders(),
    "X-Requested-With": "nissomarket-admin",
    ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {})
  };
}

async function manualOperation(client, product, body, key) {
  const result = await client.request(
    "/api/admin/products/" + encodeURIComponent(product.legacyId) + "/inventory/operations",
    { method: "POST", headers: writeHeaders(client, key), body }
  );
  assert.equal(result.status, 200, JSON.stringify(result.body));
  return result.body;
}

async function updateActualApi(client, stocktakeId, itemId, actualOnHand, version) {
  const expectedVersion = version === undefined
    ? (await admin.query("SELECT version FROM public.stocktake_items WHERE id=$1", [itemId])).rows[0].version
    : version;
  const result = await client.request(
    "/api/admin/stocktakes/" + encodeURIComponent(stocktakeId) + "/items/" + encodeURIComponent(itemId),
    { method: "PATCH", headers: writeHeaders(client), body: { actualOnHand: String(actualOnHand), version: expectedVersion } }
  );
  assert.equal(result.status, 200, JSON.stringify(result.body));
  return result.body;
}

async function cancelStocktakeApi(client, id) {
  const result = await client.request(
    "/api/admin/stocktakes/" + encodeURIComponent(id) + "/cancel",
    { method: "POST", headers: writeHeaders(client) }
  );
  assert.equal(result.status, 200, JSON.stringify(result.body));
  return result.body;
}

async function stocktakeItemId(stocktakeId, variantId) {
  return (await admin.query(
    "SELECT id FROM public.stocktake_items WHERE stocktake_id=$1 AND variant_id=$2",
    [stocktakeId, variantId]
  )).rows[0].id;
}

async function rowVersion(page, name) {
  const row = itemRow(page, name);
  const text = await row.innerText();
  const match = text.match(/ТЕКУЩАЯ ВЕРСИЯ\s+(\d+)\s+\((\d+)\)/);
  return {
    current: match ? Number(match[1]) : null,
    baseline: match ? Number(match[2]) : null,
    conflict: await row.locator(".admin-stocktake-conflict-badge").count() > 0,
    text
  };
}

async function waitForRowVersion(page, name, current, baseline) {
  await page.waitForFunction(({ name, current, baseline }) => {
    const row = Array.from(document.querySelectorAll(".admin-stocktake-item"))
      .find((entry) => entry.innerText.includes(name));
    if (!row) return false;
    const match = row.innerText.match(/ТЕКУЩАЯ ВЕРСИЯ\s+(\d+)\s+\((\d+)\)/);
    return match && Number(match[1]) === current && Number(match[2]) === baseline;
  }, { name, current, baseline });
}

async function triggerFocus(page) {
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
}

test("manager creates a selected stocktake, counts items, completes and sees results", { timeout: 240000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  try {
    await login(page);
    const navLink = page.locator('.admin-header-actions a.admin-link[href="admin-stocktakes.html"]');
    await navLink.waitFor({ state: "visible" });
    await gotoStocktakes(page);
    await page.locator("[data-stocktakes-empty]:not([hidden])").waitFor({ state: "visible" });

    await openCreateModal(page);
    await page.check('input[name="scope"][value="selected"]');
    await page.locator("[data-stocktake-selection]").waitFor({ state: "visible" });
    for (const name of [productA.name, productB.name, productC.name]) await selectProduct(page, name);
    assert.match(await page.locator("[data-stocktake-selected-count]").innerText(), /3/);
    await page.fill("#stocktakeNote", "E2E UI stocktake");
    await page.locator("[data-submit-stocktake-create]").click();
    await page.waitForURL(/admin-stocktake\.html\?id=/);
    await waitDetail(page);
    const id = new URL(page.url()).searchParams.get("id");
    assert.ok(id);
    await page.waitForFunction(() => document.querySelectorAll(".admin-stocktake-item").length === 3);
    assert.match(await page.locator("[data-stocktake-summary]").innerText(), /0 \/ 3/);
    assert.equal(await page.locator("[data-stocktake-complete]").isDisabled(), true);

    await page.locator('[data-stocktake-filter="uncounted"]').click();
    await page.waitForFunction(() => document.querySelectorAll(".admin-stocktake-item").length === 3);
    await page.locator('[data-stocktake-filter="all"]').click();
    await page.locator(".admin-stocktake-item").first().waitFor({ state: "visible" });

    await saveActual(page, productA.name, 12, "1 / 3");
    assert.match(await itemRow(page, productA.name).innerText(), /ТЕКУЩАЯ ВЕРСИЯ/);
    await saveActual(page, productB.name, 3, "2 / 3");
    await saveActual(page, productC.name, 7, "3 / 3");
    assert.equal(await page.locator("[data-stocktake-complete]").isDisabled(), false);

    await page.locator('[data-stocktake-filter="difference"]').click();
    await page.waitForFunction(() => document.querySelectorAll(".admin-stocktake-item").length === 2);
    await page.locator('[data-stocktake-filter="same"]').click();
    await page.waitForFunction(() => document.querySelectorAll(".admin-stocktake-item").length === 1);
    await page.locator('[data-stocktake-filter="uncounted"]').click();
    await page.locator("[data-stocktake-empty]:not([hidden])").waitFor({ state: "visible" });
    await page.locator('[data-stocktake-filter="all"]').click();
    await page.fill("[data-stocktake-search]", productC.name);
    await page.waitForFunction(() => document.querySelectorAll(".admin-stocktake-item").length === 1);
    await page.fill("[data-stocktake-search]", "");
    await page.waitForFunction(() => document.querySelectorAll(".admin-stocktake-item").length === 3);

    await page.locator("[data-stocktake-complete]").click();
    await page.locator("[data-stocktake-complete-modal].is-open").waitFor({ state: "visible" });
    const summary = await page.locator("[data-stocktake-complete-summary]").innerText();
    assert.match(summary, /ПОЛОЖИТЕЛЬНЫЕ РАСХОЖДЕНИЯ/);
    assert.match(summary, /ОТРИЦАТЕЛЬНЫЕ РАСХОЖДЕНИЯ/);
    assert.match(summary, /НУЛЕВЫЕ РАСХОЖДЕНИЯ/);
    await page.locator("[data-confirm-stocktake-complete]").click();
    await page.locator("[data-stocktake-complete-modal].is-open").waitFor({ state: "hidden" });
    await page.locator("[data-stocktake-result]:not([hidden])").waitFor({ state: "visible" });
    assert.match(await page.locator("[data-stocktake-result]").innerText(), /Инвентаризация завершена/);
    assert.equal(await page.locator(".admin-stocktake-movement").count(), 2);
    assert.equal(await page.locator(".admin-stocktake-item input").count(), 0);
    assert.equal(await page.locator("[data-stocktake-complete]").isVisible(), false);
    assert.equal(await page.locator("[data-stocktake-cancel]").isVisible(), false);

    for (const [product, expected, version] of [[productA, "12.000", 1], [productB, "3.000", 1], [productC, "7.000", 0]]) {
      const state = (await admin.query(
        "SELECT on_hand, version FROM public.store_inventory WHERE store_id=$1 AND variant_id IN (SELECT id FROM public.product_variants WHERE product_id=$2) LIMIT 1",
        [fx.STORE_ID, product.id]
      )).rows[0];
      assert.equal(state.on_hand, expected);
      assert.equal(state.version, version);
    }
    const movements = await admin.query(
      "SELECT movement_type FROM public.inventory_movements WHERE store_id=$1 AND idempotency_key LIKE $2",
      [fx.STORE_ID, "stocktake:" + id + ":%"]
    );
    assert.equal(movements.rowCount, 2);
    assert.ok(movements.rows.every((row) => row.movement_type === "adjustment"));

    await page.locator('.admin-heading-actions a[href="admin-stocktakes.html"]').click();
    await page.waitForFunction(() => document.querySelector("[data-stocktakes-loading]")?.hidden);
    const card = page.locator(".admin-stocktake-card").filter({ hasText: shortId(id) });
    await card.waitFor({ state: "visible" });
    assert.match(await card.innerText(), /ЗАВЕРШЁН/);
    assert.match(await card.innerText(), /3/);
    assert.match(await card.innerText(), /СУММАРНОЕ РАСХОЖДЕНИЕ[\s\S]*0/);
    assert.match(await card.innerText(), /Synthetic ui-stocktake-manager/);
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("creating the whole warehouse shows skipped products and cancellation leaves a read-only document", { timeout: 240000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  try {
    await login(page);
    await gotoStocktakes(page);
    await openCreateModal(page);
    await page.fill("#stocktakeNote", "All warehouse E2E");
    await page.locator("[data-submit-stocktake-create]").click();
    const result = page.locator("[data-stocktake-create-result]:not([hidden])");
    await result.waitFor({ state: "visible" });
    assert.match(await result.innerText(), /Товары без настроенного остатка не включены/);
    assert.equal((await result.innerText()).includes(productD.name), true);
    await page.locator("[data-open-created-stocktake]").click();
    await page.waitForURL(/admin-stocktake\.html\?id=/);
    await waitDetail(page);
    const items = page.locator(".admin-stocktake-item");
    await page.waitForFunction(() => document.querySelectorAll(".admin-stocktake-item").length === 5);
    assert.equal(await items.filter({ hasText: productD.name }).count(), 0);
    assert.equal((await page.locator("[data-stocktake-summary]").innerText()).includes("0 / 5"), true);

    page.once("dialog", (dialog) => dialog.accept());
    await page.locator("[data-stocktake-cancel]").click();
    await page.waitForFunction(() => document.querySelector("[data-stocktake-status]")?.textContent.includes("Инвентаризация отменена"));
    assert.equal(await page.locator(".admin-stocktake-item input").count(), 0);
    assert.equal(await page.locator("[data-stocktake-complete]").isVisible(), false);
    assert.equal(await page.locator("[data-stocktake-cancel]").isVisible(), false);
    assert.match(await page.locator("[data-stocktake-summary]").innerText(), /ОТМЕНЁН/);
    await page.locator('.admin-heading-actions a[href="admin-stocktakes.html"]').click();
    await page.waitForFunction(() => document.querySelector("[data-stocktakes-loading]")?.hidden);
    const cards = page.locator(".admin-stocktake-card");
    await cards.first().waitFor({ state: "visible" });
    assert.ok((await cards.allInnerTexts()).some((text) => text.includes("ОТМЕНЁН")));
  } finally {
    await context.close();
  }
});

test("version conflict and below-reserved errors are shown in the completion UI", { timeout: 240000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  try {
    await login(page);
    await gotoStocktakes(page);
    await createSelected(page, [productE], "Conflict scenario");
    await saveActual(page, productE.name, 8, "1 / 1");
    const conflictId = new URL(page.url()).searchParams.get("id");
    await admin.query(
      "UPDATE public.store_inventory SET version=version+1 WHERE store_id=$1 AND variant_id IN (SELECT id FROM public.product_variants WHERE product_id=$2)",
      [fx.STORE_ID, productE.id]
    );
    await page.reload({ waitUntil: "domcontentloaded" });
    await waitDetail(page);
    assert.match(await itemRow(page, productE.name).innerText(), /КОНФЛИКТ ВЕРСИИ/);
    assert.match(await itemRow(page, productE.name).innerText(), /1 \(0\)/);
    await page.locator("[data-stocktake-complete]").click();
    await page.locator("[data-stocktake-complete-modal].is-open").waitFor({ state: "visible" });
    await page.locator("[data-confirm-stocktake-complete]").click();
    await page.locator("[data-stocktake-complete-error]:not([hidden])").waitFor({ state: "visible" });
    const conflictDetails = await page.locator("[data-stocktake-complete-details]").innerText();
    assert.match(conflictDetails, new RegExp(productE.name));
    assert.match(conflictDetails, /Версия: 0 → 1/);
    assert.equal(await page.locator("[data-confirm-stocktake-complete]").isDisabled(), true);
    assert.equal(await page.locator("[data-stocktake-complete]").isDisabled(), true);
    assert.equal((await admin.query(
      "SELECT count(*)::int AS n FROM public.inventory_movements WHERE store_id=$1 AND idempotency_key LIKE $2",
      [fx.STORE_ID, "stocktake:" + conflictId + ":%"]
    )).rows[0].n, 0);
    assert.equal((await admin.query(
      "SELECT baseline_version FROM public.stocktake_items WHERE stocktake_id=$1",
      [conflictId]
    )).rows[0].baseline_version, 0);
    await page.locator("[data-stocktake-complete-modal] .admin-form-head [data-close-stocktake-complete]").click();
    page.once("dialog", (dialog) => dialog.accept());
    await page.locator("[data-stocktake-cancel]").click();
    await page.waitForFunction(() => document.querySelector("[data-stocktake-status]")?.textContent.includes("Инвентаризация отменена"));
    await page.locator('.admin-heading-actions a[href="admin-stocktakes.html"]').click();
    await page.waitForFunction(() => document.querySelector("[data-stocktakes-loading]")?.hidden);

    await createSelected(page, [productF], "Below reserved scenario");
    await saveActual(page, productF.name, 3, "1 / 1");
    const reservedId = new URL(page.url()).searchParams.get("id");
    await page.locator("[data-stocktake-complete]").click();
    await page.locator("[data-stocktake-complete-modal].is-open").waitFor({ state: "visible" });
    await page.locator("[data-confirm-stocktake-complete]").click();
    await page.locator("[data-stocktake-complete-error]:not([hidden])").waitFor({ state: "visible" });
    const reservedDetails = await page.locator("[data-stocktake-complete-details]").innerText();
    assert.match(reservedDetails, new RegExp(productF.name));
    assert.match(reservedDetails, /Фактический остаток: 3/);
    assert.match(reservedDetails, /Резерв: 4/);
    assert.equal(await page.locator("[data-confirm-stocktake-complete]").isDisabled(), true);
    assert.equal((await admin.query(
      "SELECT count(*)::int AS n FROM public.inventory_movements WHERE store_id=$1 AND idempotency_key LIKE $2",
      [fx.STORE_ID, "stocktake:" + reservedId + ":%"]
    )).rows[0].n, 0);
    await page.locator("[data-stocktake-complete-modal] .admin-form-head [data-close-stocktake-complete]").click();
    page.once("dialog", (dialog) => dialog.accept());
    await page.locator("[data-stocktake-cancel]").click();
    await page.waitForFunction(() => document.querySelector("[data-stocktake-status]")?.textContent.includes("Инвентаризация отменена"));
  } finally {
    await context.close();
  }
});

test("stocktake pages work in KZ and at 390/360 widths", { timeout: 180000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  try {
    await login(page);
    await gotoStocktakes(page);
    await createSelected(page, [productB], "KZ stocktake");
    await page.locator('[data-lang="kz"]:visible').first().click();
    await page.waitForFunction(() => window.NissoI18n && window.NissoI18n.lang === "kz");
    assert.match(await page.locator("[data-stocktake-title]").innerText(), /Түгендеу/);
    assert.match(await page.locator("[data-stocktake-summary]").innerText(), /ҚАЙТА САНАЛДЫ/);
    assert.match(await page.locator("[data-stocktake-filter='difference']").innerText(), /Айырмашылығы бар/);
    await page.setViewportSize({ width: 390, height: 844 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    await page.setViewportSize({ width: 360, height: 800 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);

    page.once("dialog", (dialog) => dialog.accept());
    await page.locator("[data-stocktake-cancel]").click();
    await page.waitForFunction(() => document.querySelector("[data-stocktake-status]")?.textContent.includes("Түгендеуден бас тартылды"));
    await page.locator('.admin-heading-actions a[href="admin-stocktakes.html"]').click();
    await page.waitForFunction(() => document.querySelector("[data-stocktakes-loading]")?.hidden);
    assert.match(await page.locator("h1").innerText(), /Түгендеулер/);
    assert.match(await page.locator("[data-stocktake-create]").innerText(), /Жаңа түгендеу/);
    await page.setViewportSize({ width: 390, height: 844 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    await page.setViewportSize({ width: 360, height: 800 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
  } finally {
    await context.close();
  }
});


test("parallel receipt, waste and adjustment refresh versions and conflicts without reload", { timeout: 240000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  try {
    const freshA = (await createProduct("Freshness Receipt", 10, 2, 1)).product;
    const freshB = (await createProduct("Freshness Waste", 10, 2, 1)).product;
    const freshC = (await createProduct("Freshness Adjustment", 10, 2, 1)).product;
    const api = await apiLogin(manager);
    await login(page);
    await gotoStocktakes(page);
    const id = await createSelected(page, [freshA, freshB, freshC], "Freshness inventory operations");
    await page.evaluate(() => { window.__phase356Marker = "alive"; });

    await manualOperation(api, freshA, { operation: "receipt", quantity: 1, reason: "Freshness parallel receipt", expectedVersion: 0 }, "fresh-receipt-" + id);
    await manualOperation(api, freshB, { operation: "waste", quantity: 1, reason: "Freshness parallel waste", expectedVersion: 0 }, "fresh-waste-" + id);
    await manualOperation(api, freshC, { operation: "adjustment", actualOnHand: 9, reason: "Freshness parallel adjustment", expectedVersion: 0 }, "fresh-adjustment-" + id);
    await triggerFocus(page);
    await waitForRowVersion(page, freshA.name, 1, 0);
    await waitForRowVersion(page, freshB.name, 1, 0);
    await waitForRowVersion(page, freshC.name, 1, 0);
    for (const product of [freshA, freshB, freshC]) {
      const version = await rowVersion(page, product.name);
      assert.equal(version.conflict, true, product.name + " conflict badge");
    }
    assert.match(await page.locator("[data-stocktake-status]").innerText(), /Текущие остатки изменились/);
    assert.equal(await page.evaluate(() => window.__phase356Marker), "alive");

    await manualOperation(api, freshA, { operation: "receipt", quantity: 1, reason: "Freshness second receipt", expectedVersion: 1 }, "fresh-receipt-two-" + id);
    await saveActual(page, freshA.name, 8, "1 / 3");
    await waitForRowVersion(page, freshA.name, 2, 0);
    assert.equal((await rowVersion(page, freshB.name)).current, 1);
    assert.equal((await rowVersion(page, freshC.name)).current, 1);
    assert.equal(await itemRow(page, freshA.name).locator("[data-stocktake-actual]").inputValue(), "8");
    assert.equal(await page.evaluate(() => window.__phase356Marker), "alive");
    assert.equal(errors.length, 0, errors.join("; "));
    await cancelStocktakeApi(api, id);
  } finally {
    await context.close();
  }
});

test("focus syncs another user's saved actuals and completion uses server state", { timeout: 240000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  try {
    const syncA = await createProduct("Sync Another A", 10, 2, 1);
    const syncB = await createProduct("Sync Another B", 10, 2, 1);
    const api = await apiLogin(manager2);
    await login(page);
    await gotoStocktakes(page);
    const id = await createSelected(page, [syncA.product, syncB.product], "Cross-user sync");
    const itemA = await stocktakeItemId(id, syncA.variantId);
    await page.evaluate(() => { window.__phase356Marker = "alive"; });

    await itemRow(page, syncB.product.name).locator("[data-stocktake-actual]").fill("4");
    await updateActualApi(api, id, itemA, 8);
    await triggerFocus(page);
    await page.waitForFunction(() => document.querySelector("[data-stocktake-summary]")?.innerText.includes("1 / 2"));
    assert.equal(await itemRow(page, syncA.product.name).locator("[data-stocktake-actual]").inputValue(), "8");
    assert.equal(await itemRow(page, syncB.product.name).locator("[data-stocktake-actual]").inputValue(), "4");
    assert.match(await page.locator("[data-stocktake-status]").innerText(), /Документ изменён другим пользователем/);

    await saveActual(page, syncB.product.name, 5, "2 / 2");
    await updateActualApi(api, id, itemA, 9);
    await page.locator("[data-stocktake-complete]").click();
    await page.locator("[data-stocktake-complete-modal].is-open").waitFor({ state: "visible" });
    let summary = await page.locator("[data-stocktake-complete-summary]").innerText();
    assert.match(summary, /ОТРИЦАТЕЛЬНЫЕ РАСХОЖДЕНИЯ[\s\S]*2 · −6/);

    await updateActualApi(api, id, itemA, 6);
    await page.locator("[data-confirm-stocktake-complete]").click();
    const errorBox = page.locator("[data-stocktake-complete-error]:not([hidden])");
    await errorBox.waitFor({ state: "visible" });
    assert.match(await errorBox.innerText(), /Данные изменены другим пользователем. Сводка обновлена; проверьте и подтвердите ещё раз/);
    assert.equal(await page.locator("[data-stocktake-complete-modal].is-open").isVisible(), true);
    summary = await page.locator("[data-stocktake-complete-summary]").innerText();
    assert.match(summary, /ОТРИЦАТЕЛЬНЫЕ РАСХОЖДЕНИЯ[\s\S]*2 · −9/);
    assert.equal((await admin.query("SELECT status FROM public.stocktakes WHERE id=$1", [id])).rows[0].status, "open");
    assert.equal((await admin.query(
      "SELECT count(*)::int AS n FROM public.inventory_movements WHERE store_id=$1 AND idempotency_key LIKE $2",
      [fx.STORE_ID, "stocktake:" + id + ":%"]
    )).rows[0].n, 0);
    assert.equal(await page.locator("[data-confirm-stocktake-complete]").isDisabled(), false);

    await page.locator("[data-confirm-stocktake-complete]").click();
    await page.locator("[data-stocktake-complete-modal].is-open").waitFor({ state: "hidden" });
    await page.locator("[data-stocktake-result]:not([hidden])").waitFor({ state: "visible" });
    assert.match(await page.locator("[data-stocktake-result]").innerText(), /−9/);
    assert.equal(await page.locator(".admin-stocktake-movement").count(), 2);
    assert.equal(await page.evaluate(() => window.__phase356Marker), "alive");
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("saving a stale actual value does not overwrite another user's newer value", { timeout: 240000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  try {
    const preA = await createProduct("Preflight Save A", 10, 2, 1);
    const api = await apiLogin(manager2);
    await login(page);
    await gotoStocktakes(page);
    const id = await createSelected(page, [preA.product], "Preflight save");
    const itemA = await stocktakeItemId(id, preA.variantId);

    await updateActualApi(api, id, itemA, 8);
    await triggerFocus(page);
    await page.waitForFunction(() => document.querySelector("[data-stocktake-summary]")?.innerText.includes("1 / 1"));
    assert.equal(await itemRow(page, preA.product.name).locator("[data-stocktake-actual]").inputValue(), "8");

    await updateActualApi(api, id, itemA, 9);
    const row = itemRow(page, preA.product.name);
    await row.locator("[data-stocktake-actual]").fill("7");
    await row.locator("[data-stocktake-save]").click();
    await row.locator(".admin-form-error").waitFor({ state: "visible" });
    assert.match(await row.locator(".admin-form-error").innerText(), /Позиция уже изменена другим пользователем/);
    assert.equal((await admin.query(
      "SELECT actual_on_hand FROM public.stocktake_items WHERE stocktake_id=$1 AND variant_id=$2",
      [id, preA.variantId]
    )).rows[0].actual_on_hand, "9.000");
    assert.equal(await itemRow(page, preA.product.name).locator("[data-stocktake-actual]").inputValue(), "7");
    assert.match(await page.locator("[data-stocktake-status]").innerText(), /Документ изменён другим пользователем/);
    assert.equal((await admin.query(
      "SELECT count(*)::int AS n FROM public.inventory_movements WHERE store_id=$1 AND idempotency_key LIKE $2",
      [fx.STORE_ID, "stocktake:" + id + ":%"]
    )).rows[0].n, 0);
    await cancelStocktakeApi(api, id);
  } finally {
    await context.close();
  }
});

test("item version conflict preserves the local draft and does not overwrite the winner", { timeout: 240000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  try {
    const conflictProduct = await createProduct("Version Conflict UI", 10, 2, 1);
    const api = await apiLogin(manager2);
    await login(page);
    await gotoStocktakes(page);
    const id = await createSelected(page, [conflictProduct.product], "Version conflict UI");
    const itemId = await stocktakeItemId(id, conflictProduct.variantId);
    await updateActualApi(api, id, itemId, 8, 0);
    await page.reload({ waitUntil: "domcontentloaded" });
    await waitDetail(page);
    await page.waitForFunction(() => document.querySelector("[data-stocktake-summary]")?.innerText.includes("1 / 1"));

    let releasePatch;
    const patchRelease = new Promise((resolve) => { releasePatch = resolve; });
    let markPatchStarted;
    const patchStarted = new Promise((resolve) => { markPatchStarted = resolve; });
    const patchPattern = "**/api/admin/stocktakes/*/items/*";
    await page.route(patchPattern, async (route) => {
      if (route.request().method() !== "PATCH") return route.continue();
      markPatchStarted();
      await patchRelease;
      await route.continue();
    });

    const row = itemRow(page, conflictProduct.product.name);
    await row.locator("[data-stocktake-actual]").fill("7");
    await row.locator("[data-stocktake-save]").click();
    await patchStarted;
    await updateActualApi(api, id, itemId, 6, 1);
    releasePatch();
    await row.locator(".admin-form-error").waitFor({ state: "visible" });
    assert.match(await row.locator(".admin-form-error").innerText(), /Позиция уже изменена другим пользователем/);
    assert.equal((await admin.query(
      "SELECT actual_on_hand, version FROM public.stocktake_items WHERE id=$1",
      [itemId]
    )).rows[0].actual_on_hand, "6.000");
    assert.equal((await admin.query("SELECT version FROM public.stocktake_items WHERE id=$1", [itemId])).rows[0].version, 2);
    assert.equal(await itemRow(page, conflictProduct.product.name).locator("[data-stocktake-actual]").inputValue(), "7");
    assert.match(await page.locator("[data-stocktake-status]").innerText(), /Позиция уже изменена другим пользователем/);
    await page.waitForTimeout(350);
    assert.equal((await admin.query(
      "SELECT actual_on_hand FROM public.stocktake_items WHERE id=$1",
      [itemId]
    )).rows[0].actual_on_hand, "6.000");

    await page.unroute(patchPattern);
    await itemRow(page, conflictProduct.product.name).locator("[data-stocktake-save]").click();
    await page.waitForFunction(() => document.querySelector("[data-stocktake-status]")?.textContent.includes("Сохранено"));
    const saved = (await admin.query(
      "SELECT actual_on_hand, version FROM public.stocktake_items WHERE id=$1",
      [itemId]
    )).rows[0];
    assert.equal(saved.actual_on_hand, "7.000");
    assert.equal(saved.version, 3);
    await cancelStocktakeApi(api, id);
  } finally {
    await context.close();
  }
});
