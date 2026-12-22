"use strict";

const { before, after, test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { chromium } = require("playwright-core");

const { startApp } = require("../support/app-server");
const { openAdminClient } = require("../support/test-db");
const { TestHttpClient } = require("../support/http");
const fx = require("../support/fixtures");

const ROOT = path.resolve(__dirname, "..", "..");

let app;
let admin;
let browser;
let owner;
let category;

async function loginAdmin(page, user) {
  await page.goto(`${app.base}/admin.html?lang=ru`, { waitUntil: "domcontentloaded" });
  await page.fill("#adminLogin", user.email);
  await page.fill("#adminPassword", user.password);
  await page.click("[data-login-submit]");
  await page.waitForSelector("[data-admin-view]:not([hidden])");
}

before(async () => {
  admin = await openAdminClient();
  await fx.resetTestFixtures(admin);
  app = await startApp();
  owner = await fx.createUser(admin, { role: "owner", label: "gallery-admin-owner" });
  category = await fx.createCategory(admin, "gallery-admin");
  browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
  });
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

test("owner uploads multiple photos, sets primary, reorders and deletes them from the product form", { timeout: 120000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  const productName = `Галерея админ ${fx.uid("gallery")}`;
  let row = null;
  try {
    await loginAdmin(page, owner);
    await page.locator("[data-add-product]").first().click();
    await page.locator("[data-form-modal].is-open").waitFor({ state: "visible" });
    await page.fill("#productName", productName);
    await page.selectOption("#productCategory", category.code);
    await page.fill("#productUnit", "500 г");
    await page.selectOption("#productSaleUnit", "package");
    await page.fill("#productPrice", "990");

    await page.locator("[data-gallery-file]").setInputFiles([
      path.join(ROOT, "assets/img/avocado.jpg"),
      path.join(ROOT, "assets/img/bananas.jpg"),
      path.join(ROOT, "assets/img/bread.jpg")
    ]);
    await page.waitForFunction(() => document.querySelectorAll("[data-gallery-item]").length === 3, null, { timeout: 30000 });
    await page.waitForFunction(() => /Фото загружено/.test(document.querySelector("[data-gallery-status]")?.textContent || ""), null, { timeout: 30000 });
    assert.match(await page.inputValue("[data-image-path]"), /^uploads\//);
    await page.click("[data-save-product]");
    await page.waitForFunction(() => {
      const modal = document.querySelector("[data-form-modal]");
      const error = document.querySelector("[data-form-error]");
      return !modal.classList.contains("is-open") || (error && !error.hidden);
    }, null, { timeout: 30000 });
    assert.equal(await page.locator("[data-form-modal]").evaluate((element) => element.classList.contains("is-open")), false, await page.locator("[data-form-error]").innerText());

    row = (await admin.query(
      `SELECT p.id, p.legacy_id
         FROM public.products p
         JOIN public.product_translations pt
           ON pt.product_id=p.id AND pt.store_id=p.store_id AND pt.locale='ru'
        WHERE p.store_id=$1 AND pt.name=$2`,
      [fx.STORE_ID, productName]
    )).rows[0];
    assert.ok(row, "gallery product was created");
    const databaseImages = (await admin.query(
      "SELECT id, storage_key, is_primary, sort_order FROM public.product_images WHERE product_id=$1 ORDER BY is_primary DESC, sort_order ASC",
      [row.id]
    )).rows;
    assert.equal(databaseImages.length, 3);
    assert.equal(databaseImages[0].is_primary, true);
    assert.match(databaseImages[0].storage_key, /^uploads\//);
    const publicItem = (await new TestHttpClient(app.base).request("/api/products")).body.products.find((item) => item.id === row.legacy_id);
    assert.ok(publicItem);
    assert.equal(publicItem.images.length, 3);
    assert.equal(publicItem.image, databaseImages[0].storage_key);

    await page.goto(`${app.base}/admin.html?lang=ru`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector(`[data-admin-product="${row.legacy_id}"]`);
    await page.locator(`[data-admin-product="${row.legacy_id}"] [data-edit]`).click();
    await page.locator("[data-form-modal].is-open").waitFor({ state: "visible" });
    await page.waitForFunction(() => document.querySelectorAll("[data-gallery-item]").length === 3);
    const originalOrder = await page.locator("[data-gallery-item] img").evaluateAll((images) => images.map((image) => image.getAttribute("src")));
    const primaryCandidate = originalOrder[1];
    await page.locator("[data-gallery-item]").nth(1).locator('[data-gallery-action="primary"]').click();
    await page.waitForFunction((src) => {
      const first = document.querySelector("[data-gallery-item]");
      return Boolean(first && first.classList.contains("is-primary") && first.querySelector("img")?.getAttribute("src") === src);
    }, primaryCandidate, { timeout: 30000 });
    assert.equal(await page.inputValue("[data-image-path]"), primaryCandidate);

    const beforeReorder = await page.locator("[data-gallery-item] img").evaluateAll((images) => images.map((image) => image.getAttribute("src")));
    await page.locator("[data-gallery-item]").nth(2).locator('[data-gallery-action="up"]').click();
    await page.waitForFunction((expected) => {
      const current = Array.from(document.querySelectorAll("[data-gallery-item] img")).map((image) => image.getAttribute("src"));
      return current[0] === expected[0] && current[1] === expected[2] && current[2] === expected[1];
    }, beforeReorder, { timeout: 30000 });

    await page.locator("[data-gallery-item]").first().locator('[data-gallery-action="remove"]').click();
    await page.waitForFunction(() => document.querySelectorAll("[data-gallery-item]").length === 2, null, { timeout: 30000 });
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    if (row) {
      await admin.query("DELETE FROM public.product_images WHERE product_id=$1", [row.id]);
      await admin.query("DELETE FROM public.product_variants WHERE product_id=$1", [row.id]);
      await admin.query("DELETE FROM public.product_translations WHERE product_id=$1", [row.id]);
      await admin.query("DELETE FROM public.products WHERE id=$1", [row.id]);
    } else {
      const rows = await admin.query(
        `SELECT p.id FROM public.products p
           JOIN public.product_translations pt
             ON pt.product_id=p.id AND pt.store_id=p.store_id AND pt.locale='ru'
          WHERE p.store_id=$1 AND pt.name=$2`,
        [fx.STORE_ID, productName]
      );
      for (const entry of rows.rows) {
        await admin.query("DELETE FROM public.product_images WHERE product_id=$1", [entry.id]);
        await admin.query("DELETE FROM public.product_variants WHERE product_id=$1", [entry.id]);
        await admin.query("DELETE FROM public.product_translations WHERE product_id=$1", [entry.id]);
        await admin.query("DELETE FROM public.products WHERE id=$1", [entry.id]);
      }
    }
    await context.close();
  }
});

test("editing a product without changing units preserves the stored unitLabel, while changing saleUnit recalculates it", { timeout: 120000 }, async () => {
  const product = await fx.createProduct(admin, {
    categoryId: category.id,
    name: `Unit edit ${fx.uid("unit")}`,
    priceMinor: 10000
  });
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  const read = async () => (await admin.query(
    `SELECT p.sale_unit, p.base_price_minor, p.package_label, v.unit_label, v.size_label
       FROM public.products p
       JOIN public.product_variants v ON v.product_id=p.id AND v.is_default
      WHERE p.id=$1`,
    [product.id]
  )).rows[0];
  try {
    await loginAdmin(page, owner);
    const editButton = page.locator(`[data-edit="${product.legacyId}"]`);
    await editButton.waitFor({ state: "visible" });
    await editButton.click();
    await page.locator("[data-form-modal].is-open").waitFor({ state: "visible" });
    assert.equal(await page.inputValue("#productSaleUnit"), "piece");
    assert.equal(await page.inputValue("#productUnitLabel"), "1 кг");

    await page.fill("#productName", "Edited without unit change");
    await page.fill("#productPrice", "123");
    await page.click("[data-save-product]");
    await page.waitForFunction(() => {
      const modal = document.querySelector("[data-form-modal]");
      const error = document.querySelector("[data-form-error]");
      return !modal.classList.contains("is-open") || (error && !error.hidden);
    }, null, { timeout: 15000 });
    assert.equal(await page.locator("[data-form-modal]").evaluate((el) => el.classList.contains("is-open")), false);

    let row = await read();
    assert.equal(row.sale_unit, "piece");
    assert.equal(row.unit_label, "1 кг");
    assert.equal(row.package_label, "1 кг");
    assert.equal(row.size_label, "1 кг");
    assert.equal(row.base_price_minor, "12300");

    await page.locator(`[data-edit="${product.legacyId}"]`).click();
    await page.locator("[data-form-modal].is-open").waitFor({ state: "visible" });
    await page.selectOption("#productSaleUnit", "package");
    assert.equal(await page.inputValue("#productUnitLabel"), "упаковка");
    await page.click("[data-save-product]");
    await page.waitForFunction(() => {
      const modal = document.querySelector("[data-form-modal]");
      const error = document.querySelector("[data-form-error]");
      return !modal.classList.contains("is-open") || (error && !error.hidden);
    }, null, { timeout: 15000 });
    assert.equal(await page.locator("[data-form-modal]").evaluate((el) => el.classList.contains("is-open")), false);

    row = await read();
    assert.equal(row.sale_unit, "package");
    assert.equal(row.unit_label, "упаковка");
    assert.equal(row.package_label, "1 кг");
    assert.equal(row.size_label, "1 кг");
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await fx.deleteProduct(admin, product.id);
    await context.close();
  }
});
