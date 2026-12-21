"use strict";

const { before, after, test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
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
let unconfigured;
let configuredVariantId;

function chromePath() {
  const value = process.env.CHROME_PATH;
  if (!value) throw new Error("CHROME_PATH is required for test:e2e");
  return value;
}

before(async () => {
  chromePath();
  admin = await openAdminClient();
  await fx.resetTestFixtures(admin);
  app = await startApp();
  manager = await fx.createUser(admin, { role: "manager", label: "inventory-view-manager" });
  category = await fx.createCategory(admin, "inventory-view");
  configured = await fx.createProduct(admin, {
    categoryId: category.id,
    name: "Synthetic inventory visible product",
    priceMinor: 12000
  });
  unconfigured = await fx.createProduct(admin, {
    categoryId: category.id,
    name: "Synthetic inventory unconfigured product",
    priceMinor: 13000
  });
  configuredVariantId = (await admin.query(
    "SELECT id FROM public.product_variants WHERE product_id=$1 AND variant_key='default'",
    [configured.id]
  )).rows[0].id;
  await admin.query(
    "INSERT INTO public.store_inventory(store_id, variant_id, on_hand, reserved, safety_stock) VALUES ($1,$2,5,2,5)",
    [fx.STORE_ID, configuredVariantId]
  );
  const movements = [
    ["receipt", 7, 0, "Synthetic receipt", "3 minutes"],
    ["adjustment", -2, 0, "Synthetic correction", "2 minutes"],
    ["reservation", 0, 2, "Synthetic reservation", "1 minute"]
  ];
  for (const [type, onHandDelta, reservedDelta, reason, age] of movements) {
    await admin.query(
      `INSERT INTO public.inventory_movements(store_id, variant_id, movement_type, on_hand_delta, reserved_delta,
         reason, actor_user_id, idempotency_key, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,now() - $9::interval)`,
      [fx.STORE_ID, configuredVariantId, type, onHandDelta, reservedDelta, reason, manager.id, "inventory-e2e-" + crypto.randomUUID(), age]
    );
  }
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

test("admin shows read-only inventory, available stock and movement history in RU and KZ", { timeout: 180000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  try {
    await login(page);
    await page.fill("[data-admin-search]", "Synthetic inventory");
    await page.waitForFunction(() => document.querySelectorAll(".admin-product").length === 2);
    const configuredRow = page.locator(`[data-admin-product="${configured.legacyId}"]`);
    const unconfiguredRow = page.locator(`[data-admin-product="${unconfigured.legacyId}"]`);
    assert.match(await configuredRow.locator("[data-inventory-summary]").innerText(), /Доступно: -2/);
    assert.match(await configuredRow.locator("[data-inventory-summary]").innerText(), /На складе: 5/);
    assert.match(await configuredRow.locator("[data-inventory-summary]").innerText(), /Ниже safety stock/);
    assert.match(await configuredRow.locator("[data-inventory-summary]").getAttribute("class"), /is-low/);
    assert.match(await unconfiguredRow.locator("[data-inventory-summary]").innerText(), /Остаток не настроен/);

    await configuredRow.locator("[data-edit]").click();
    await page.locator("[data-form-modal].is-open").waitFor({ state: "visible" });
    const inventory = page.locator("[data-inventory-section]");
    await inventory.waitFor({ state: "visible" });
    assert.equal((await inventory.locator("input, select, textarea").count()), 0);
    assert.equal((await inventory.locator("button").count()), 3);
    assert.equal(await inventory.locator("[data-inventory-receipt]").isVisible(), true);
    assert.equal(await inventory.locator("[data-inventory-waste]").isVisible(), true);
    assert.equal(await inventory.locator("[data-inventory-adjustment]").isVisible(), true);
    assert.match(await inventory.innerText(), /Ниже safety stock/i);
    assert.equal((await inventory.locator("[data-inventory-available]").innerText()).trim(), "-2");
    assert.equal((await inventory.locator("[data-inventory-on-hand]").innerText()).trim(), "5");
    assert.equal((await inventory.locator("[data-inventory-reserved]").innerText()).trim(), "2");
    assert.equal((await inventory.locator("[data-inventory-safety-stock]").innerText()).trim(), "5");
    await page.waitForFunction(() => document.querySelectorAll(".admin-inventory-movement").length === 3);
    const historyText = await inventory.innerText();
    assert.match(historyText, /Резерв/);
    assert.match(historyText, /Корректировка/);
    assert.match(historyText, /Поступление/);
    assert.match(historyText, /Причина: Synthetic reservation/);
    assert.match(historyText, /Причина: Synthetic correction/);
    assert.ok((await page.locator(".admin-inventory-movement").first().innerText()).includes("Резерв"));
    await page.locator("[data-form-modal] .admin-form-head [data-close-form]").click();
    await page.locator("[data-form-modal].is-open").waitFor({ state: "hidden" });

    await unconfiguredRow.locator("[data-edit]").click();
    await page.locator("[data-form-modal].is-open").waitFor({ state: "visible" });
    assert.equal((await inventory.locator("[data-inventory-state]").textContent()).trim(), "Не настроен");
    assert.equal((await inventory.locator("[data-inventory-available]").innerText()).trim(), "—");
    await page.locator("[data-form-modal] .admin-form-head [data-close-form]").click();
    await page.locator("[data-form-modal].is-open").waitFor({ state: "hidden" });

    await page.locator('[data-lang="kz"]:visible').first().click();
    await page.waitForFunction(() => window.NissoI18n && window.NissoI18n.lang === "kz");
    await configuredRow.locator("[data-edit]").click();
    await page.locator("[data-form-modal].is-open").waitFor({ state: "visible" });
    await inventory.waitFor({ state: "visible" });
    assert.match(await inventory.innerText(), /Қорлар/i);
    assert.match(await inventory.innerText(), /Қолжетімді/i);
    assert.match(await inventory.innerText(), /Қауіпсіз қордан төмен/i);
    assert.match(await inventory.innerText(), /Қозғалыстар тарихы/i);
    await page.setViewportSize({ width: 390, height: 844 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    assert.equal(await page.locator("[data-form-modal] .admin-form-panel").evaluate((el) => el.scrollWidth > el.clientWidth + 1), false);
    await page.setViewportSize({ width: 360, height: 800 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    assert.equal(await page.locator("[data-form-modal] .admin-form-panel").evaluate((el) => el.scrollWidth > el.clientWidth + 1), false);
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});
