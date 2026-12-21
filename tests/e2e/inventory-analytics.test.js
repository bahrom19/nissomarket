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
let kztActive;
let kztLow;
let usdActive;
let usdArchived;
let unconfigured;

function chromePath() {
  const value = process.env.CHROME_PATH;
  if (!value) throw new Error("CHROME_PATH is required for test:e2e");
  return value;
}

async function createInventoryProduct(name, { onHand, reserved, safetyStock, priceMinor, currency, status, compareAt = null }) {
  const product = await fx.createProduct(admin, { categoryId: category.id, name, priceMinor });
  const variantId = (await admin.query(
    "SELECT id FROM public.product_variants WHERE store_id=$1 AND product_id=$2 AND variant_key='default'",
    [fx.STORE_ID, product.id]
  )).rows[0].id;
  await admin.query(
    "INSERT INTO public.store_inventory(store_id,variant_id,on_hand,reserved,safety_stock) VALUES ($1,$2,$3,$4,$5)",
    [fx.STORE_ID, variantId, onHand, reserved, safetyStock]
  );
  await admin.query(
    "UPDATE public.products SET status=$3, currency=$4, base_price_minor=$5, compare_at_price_minor=$6 WHERE id=$1 AND store_id=$2",
    [product.id, fx.STORE_ID, status, currency, priceMinor, compareAt]
  );
  return { ...product, variantId, onHand, reserved, safetyStock, priceMinor, currency, status };
}

before(async () => {
  chromePath();
  admin = await openAdminClient();
  await fx.resetTestFixtures(admin);
  app = await startApp();
  manager = await fx.createUser(admin, { role: "manager", label: "analytics-ui-manager" });
  category = await fx.createCategory(admin, "analytics-ui");
  kztActive = await createInventoryProduct("Analytics UI KZT active", {
    onHand: 10, reserved: 2, safetyStock: 3, priceMinor: 10000, currency: "KZT", status: "active", compareAt: 999900
  });
  kztLow = await createInventoryProduct("Analytics UI KZT low", {
    onHand: 2, reserved: 1, safetyStock: 2, priceMinor: 0, currency: "KZT", status: "draft"
  });
  usdActive = await createInventoryProduct("Analytics UI USD active", {
    onHand: 5, reserved: 0, safetyStock: 0, priceMinor: 2000, currency: "USD", status: "active"
  });
  usdArchived = await createInventoryProduct("Analytics UI USD archived", {
    onHand: 0, reserved: 0, safetyStock: 0, priceMinor: 5000, currency: "USD", status: "archived"
  });
  unconfigured = await fx.createProduct(admin, {
    categoryId: category.id, name: "Analytics UI unconfigured", priceMinor: 1000
  });
  await admin.query("UPDATE public.products SET status='draft' WHERE id=$1", [unconfigured.id]);

  const movementTypes = [
    ["receipt", 1, 0, null],
    ["allocation", 0, 1, null],
    ["reservation", 0, 1, null],
    ["reservation_release", 0, -1, null],
    ["sale", -1, 0, null],
    ["return", 1, 0, null],
    ["adjustment", 1, 0, "ui adjustment"],
    ["transfer_in", 1, 0, null],
    ["transfer_out", -1, 0, null],
    ["waste", -1, 0, "ui waste"],
    ["stocktake", 1, 0, null]
  ];
  for (let index = 0; index < movementTypes.length; index += 1) {
    const [type, onHand, reserved, reason] = movementTypes[index];
    await admin.query(
      `INSERT INTO public.inventory_movements(store_id, variant_id, movement_type, on_hand_delta, reserved_delta, reason, created_at)
       VALUES ($1,$2,$3,$4,$5,$6, now() - (($7)::int * interval '1 second'))`,
      [fx.STORE_ID, kztActive.variantId, type, onHand, reserved, reason, index + 1]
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

async function openAnalytics(page, lang = "ru") {
  await page.goto(`${app.base}/admin-inventory-analytics.html?lang=${lang}`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("[data-analytics-app]:not([hidden])");
}

test("analytics page renders summary, low stock, valuation, movements and unconfigured products in RU/KZ and at target widths", { timeout: 240000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  try {
    await login(page);
    await openAnalytics(page);
    const app = page.locator("[data-analytics-app]");
    await app.waitFor({ state: "visible" });
    await page.locator("[data-analytics-generated]:not([hidden])").waitFor({ state: "visible" });

    const summary = await page.locator("[data-analytics-summary]").innerText();
    for (const expected of ["ТОВАРОВ С УЧЁТОМ", "4", "ОБЩЕЕ КОЛИЧЕСТВО ЕДИНИЦ", "17", "ДОСТУПНЫЙ ОСТАТОК", "9", "ЗАРЕЗЕРВИРОВАНО", "3", "СТРАХОВОЙ ЗАПАС", "5", "ТОВАРОВ С НИЗКИМ ЗАПАСОМ", "2", "БЕЗ СКЛАДСКОГО УЧЁТА", "1"]) {
      assert.ok(summary.includes(expected), expected);
    }
    assert.match(await page.locator("[data-analytics-low-stock]").innerText(), /Analytics UI KZT low/);
    assert.match(await page.locator("[data-analytics-low-stock]").innerText(), /−1/);
    assert.match(await page.locator("[data-analytics-valuation]").innerText(), /KZT/);
    assert.match(await page.locator("[data-analytics-valuation]").innerText(), /USD/);
    assert.equal((await page.locator("[data-analytics-valuation]").innerText()).includes("Товаров с нулевой ценой"), true);
    assert.equal((await page.locator(".admin-analytics-warning").innerText()).includes("Не является закупочной себестоимостью"), true);
    assert.equal(await page.locator(".admin-analytics-movement").count(), 11);
    const movements = await page.locator("[data-analytics-movements]").innerText();
    for (const label of ["Поступление", "Распределение", "Резерв", "Снятие резерва", "Продажа", "Возврат", "Корректировка", "Перемещение (вход)", "Перемещение (выход)", "Списание", "Инвентаризация"]) {
      assert.ok(movements.includes(label), label);
    }
    assert.match(movements, /Причина: —/);
    assert.match(await page.locator("[data-analytics-unconfigured]").innerText(), /Analytics UI unconfigured/);

    let refreshRequests = 0;
    page.on("request", (request) => {
      if (request.url().includes("/api/admin/inventory/analytics")) refreshRequests += 1;
    });
    const refreshed = page.waitForResponse((response) => response.url().includes("/api/admin/inventory/analytics") && response.request().method() === "GET");
    await page.locator("[data-analytics-refresh]").click();
    await refreshed;
    await page.locator("[data-analytics-app]:not([hidden])").waitFor({ state: "visible" });
    assert.ok(refreshRequests >= 1);

    await page.locator('[data-lang="kz"]:visible').first().click();
    await page.waitForFunction(() => window.NissoI18n && window.NissoI18n.lang === "kz");
    assert.match(await page.locator("h1").innerText(), /Қойма аналитикасы/);
    assert.match(await page.locator("[data-analytics-summary]").innerText(), /ЕСЕПТЕГІ ТАУАРЛАР|ТАУАРЛАР/i);
    assert.equal((await page.locator(".admin-analytics-warning").innerText()).includes("Сатып алу өзіндік құны емес"), true);
    assert.match(await page.locator("[data-analytics-unconfigured]").innerText(), /Analytics UI unconfigured/);

    await page.locator('[data-lang="ru"]:visible').first().click();
    for (const width of [1440, 1024, 768, 390, 360]) {
      await page.setViewportSize({ width, height: 900 });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, `${width}px overflow`);
    }
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("analytics page shows loading, recovers from error and renders empty states", { timeout: 180000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  try {
    await login(page);
    let mode = "hold";
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    await page.route("**/api/admin/inventory/analytics*", async (route) => {
      if (mode === "hold") {
        mode = "fail";
        await held;
        return route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "Synthetic analytics error" }) });
      }
      if (mode === "empty") {
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            generatedAt: new Date().toISOString(),
            summary: { configuredProducts: 0, totalOnHand: 0, available: 0, reserved: 0, safetyStock: 0, lowStockCount: 0, unconfiguredCount: 0 },
            lowStock: [],
            retailValuation: { kind: "retail_estimate", notCost: true, zeroPriceProducts: 0, currencies: [] },
            recentMovements: [],
            unconfiguredProducts: []
          })
        });
      }
      return route.continue();
    });
    await page.goto(`${app.base}/admin-inventory-analytics.html?lang=ru`, { waitUntil: "domcontentloaded" });
    await page.locator("[data-analytics-loading]:not([hidden])").waitFor({ state: "visible" });
    release();
    await page.locator("[data-analytics-error]:not([hidden])").waitFor({ state: "visible" });
    assert.match(await page.locator("[data-analytics-error]").innerText(), /Synthetic analytics error/);
    mode = "continue";
    await page.locator("[data-analytics-retry]").click();
    await page.locator("[data-analytics-app]:not([hidden])").waitFor({ state: "visible" });
    mode = "empty";
    await page.locator("[data-analytics-refresh]").click();
    await page.waitForFunction(() => document.querySelector("[data-analytics-low-stock]")?.innerText.includes("Низких остатков нет"));
    assert.match(await page.locator("[data-analytics-valuation]").innerText(), /Нет данных для оценки/);
    assert.match(await page.locator("[data-analytics-movements]").innerText(), /Движений пока нет/);
    assert.match(await page.locator("[data-analytics-unconfigured]").innerText(), /Все товары имеют настроенный складской учёт/);
  } finally {
    await context.close();
  }
});
