"use strict";

const { before, after, test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { chromium } = require("playwright-core");

const { startApp } = require("../support/app-server");
const { openAdminClient } = require("../support/test-db");
const fx = require("../support/fixtures");
const inventoryService = require("../../inventory-service");

const CHROME = process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const HEADER = inventoryService.INITIAL_STOCK_COLUMNS.join(",");

let app;
let admin;
let browser;
let owner;
let category;

function escapeCsv(value) {
  const raw = String(value === null || value === undefined ? "" : value);
  return /[",\r\n]/.test(raw) ? '"' + raw.replace(/"/g, '""') + '"' : raw;
}

function csv(rows) {
  return [HEADER, ...rows.map((row) => row.map(escapeCsv).join(","))].join("\n") + "\n";
}

before(async () => {
  admin = await openAdminClient();
  await fx.resetTestFixtures(admin);
  app = await startApp();
  owner = await fx.createUser(admin, { superAdmin: true, label: "initial-stock-ui-owner" });
  category = await fx.createCategory(admin, "initial-stock-ui");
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

test("admin exports, previews, confirms and applies initial stock from CSV", async () => {
  const eligible = await fx.createProduct(admin, {
    categoryId: category.id,
    name: "UI initial stock product " + fx.uid("name"),
    priceMinor: 19000
  });
  const problem = await fx.createProduct(admin, {
    categoryId: category.id,
    name: "UI problem product " + fx.uid("name"),
    priceMinor: 19000
  });
  await admin.query("UPDATE public.product_variants SET is_default=false WHERE product_id=$1", [problem.id]);
  const details = (await admin.query(
    `SELECT v.id AS variant_id, v.sku, p.legacy_id,
            pt.name AS product_name, ct.name AS category_name
       FROM public.product_variants v
       JOIN public.products p ON p.id=v.product_id AND p.store_id=v.store_id
       JOIN public.product_translations pt ON pt.product_id=p.id AND pt.store_id=p.store_id AND pt.locale='ru'
       JOIN public.categories c ON c.id=p.category_id AND c.store_id=p.store_id
       JOIN public.category_translations ct ON ct.category_id=c.id AND ct.store_id=c.store_id AND ct.locale='ru'
      WHERE p.id=$1 LIMIT 1`,
    [eligible.id]
  )).rows[0];
  const csvText = csv([[
    details.variant_id, details.sku, details.legacy_id, details.product_name, details.category_name,
    "4", "0", "Начальный остаток"
  ]]);

  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  try {
    await page.goto(`${app.base}/admin.html?lang=ru`, { waitUntil: "domcontentloaded" });
    await page.fill("#adminLogin", owner.email);
    await page.fill("#adminPassword", owner.password);
    await page.locator("[data-login-submit]").click();
    await page.waitForSelector("[data-admin-view]:not([hidden])");
    await page.goto(`${app.base}/admin-inventory-analytics.html?lang=ru`, { waitUntil: "domcontentloaded" });
    await page.locator("[data-analytics-app]:not([hidden])").waitFor({ state: "visible", timeout: 30000 });
    await page.waitForFunction(() => {
      const report = document.querySelector("[data-initial-stock-report]");
      const importBox = document.querySelector("[data-initial-stock-import]");
      return Boolean(report && /Готовы к импорту/.test(report.textContent) && importBox && !importBox.hidden);
    }, null, { timeout: 30000 });
    await page.waitForFunction(() => {
      const problems = document.querySelector("[data-initial-stock-problems]");
      return Boolean(problems && problems.textContent.includes("Нет default variant"));
    }, null, { timeout: 30000 });

    const downloadPromise = page.waitForEvent("download");
    await page.locator("[data-initial-stock-export]").click();
    const download = await downloadPromise;
    assert.equal(download.suggestedFilename(), "nissomarket-initial-stock.csv");
    const exported = fs.readFileSync(await download.path(), "utf8");
    assert.equal(exported.replace(/^\uFEFF/, "").split(/\r?\n/)[0], HEADER);
    assert.ok(exported.includes(details.variant_id));

    await page.locator("[data-initial-stock-file]").setInputFiles({
      name: "initial-stock.csv",
      mimeType: "text/csv",
      buffer: Buffer.from(csvText, "utf8")
    });
    await page.locator("[data-initial-stock-check]").click();
    await page.locator("[data-initial-stock-preview]").waitFor({ state: "visible", timeout: 30000 });
    await page.waitForFunction(() => {
      const rows = document.querySelector("[data-initial-stock-rows]");
      return Boolean(rows && rows.textContent.includes("UI initial stock product") && rows.textContent.includes("4"));
    }, null, { timeout: 30000 });
    assert.equal(await page.locator("[data-initial-stock-apply]").isVisible(), true);
    page.once("dialog", (dialog) => dialog.accept());
    await page.locator("[data-initial-stock-apply]").click();
    await page.locator("[data-initial-stock-result]").waitFor({ state: "visible", timeout: 30000 });
    const resultText = await page.locator("[data-initial-stock-result]").innerText();
    assert.match(resultText, /Batch ID/);
    const stored = (await admin.query(
      "SELECT on_hand, reserved, safety_stock FROM public.store_inventory WHERE variant_id=$1",
      [details.variant_id]
    )).rows[0];
    assert.deepEqual(stored, { on_hand: "4.000", reserved: "0.000", safety_stock: "0.000" });
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});
