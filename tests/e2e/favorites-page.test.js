"use strict";

const { before, after, test } = require("node:test");
const assert = require("node:assert/strict");
const { chromium } = require("playwright-core");

const { startApp } = require("../support/app-server");
const { openAdminClient } = require("../support/test-db");
const fx = require("../support/fixtures");

const CHROME = process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const KEY = "nissomarket_favorites_v1";

let app;
let admin;
let browser;
let products = [];

function waitForStore(page, ids) {
  return page.waitForFunction((expected) => {
    return Boolean(window.NissoStore && window.NissoFavorites && window.NissoFavoritesUI &&
      expected.every((id) => window.NissoStore.getProducts().some((product) => product.id === id)));
  }, ids);
}

function waitForStoreReady(page) {
  return page.waitForFunction(() => {
    return Boolean(window.NissoStore && window.NissoFavorites && window.NissoFavoritesUI &&
      document.documentElement.dataset.nissoStoreReady === "1");
  });
}

function waitForFavoritesContent(page) {
  return page.waitForFunction(() => {
    const content = document.querySelector("[data-favorites-content]");
    return Boolean(content && !content.hidden);
  });
}

function waitForFavoriteState(page, id, active) {
  return page.waitForFunction(({ favoriteId, expected }) => {
    const buttons = Array.from(document.querySelectorAll("[data-favorite-toggle]"))
      .filter((button) => button.dataset.favoriteToggle === favoriteId);
    return buttons.length > 0 && buttons.every((button) => {
      return button.getAttribute("aria-pressed") === String(expected) &&
        button.classList.contains("is-active") === expected;
    });
  }, { favoriteId: id, expected: active });
}

async function addFavoriteFromCatalog(page, id) {
  await page.goto(app.base + "/catalog.html");
  await waitForStore(page, products.map((product) => product.legacyId));
  await page.locator(`[data-products-grid] [data-favorite-toggle="${id}"]`).click();
  await waitForFavoriteState(page, id, true);
}

async function newPage(viewport = { width: 1280, height: 900 }) {
  const context = await browser.newContext({ viewport });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  return { context, page, errors };
}

before(async () => {
  admin = await openAdminClient();
  await fx.resetTestFixtures(admin);
  app = await startApp();
  const category = await fx.createCategory(admin, "favorites-page");
  const images = ["assets/img/eggs.jpg", "assets/img/juice.jpg", "assets/img/milk.jpg"];
  for (let index = 0; index < 3; index += 1) {
    products.push(await fx.createProduct(admin, {
      categoryId: category.id,
      name: `Favorites Page product ${index}`,
      priceMinor: 7700 + index * 100,
      image: images[index]
    }));
  }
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

test("favorites page renders available cards, adds to cart, navigates and removes down to empty", { timeout: 150000 }, async () => {
  const { context, page, errors } = await newPage();
  const ids = products.map((product) => product.legacyId);
  try {
    await page.goto(app.base + "/catalog.html");
    await waitForStore(page, ids);
    for (const id of [products[0].legacyId, products[1].legacyId]) {
      await page.locator(`[data-products-grid] [data-favorite-toggle="${id}"]`).click();
      await waitForFavoriteState(page, id, true);
    }
    await page.locator('.main-nav a[href="favorites.html"]').click();
    await page.waitForURL(/favorites\.html/);
    await waitForStore(page, ids);
    await waitForFavoritesContent(page);
    await page.locator("[data-favorites-grid] .product-card").first().waitFor({ state: "visible" });

    assert.equal((await page.locator("[data-favorites-count]").innerText()).trim(), "2 товара");
    assert.equal(await page.locator("[data-favorites-grid] .product-card").count(), 2);
    assert.equal(await page.locator("[data-favorites-available]").isVisible(), true);
    assert.equal(await page.locator("[data-favorites-unavailable]").isHidden(), true);
    assert.equal(await page.locator("[data-favorites-empty]").isHidden(), true);
    const gridIds = await page.locator("[data-favorites-grid] [data-favorite-toggle]")
      .evaluateAll((buttons) => buttons.map((button) => button.dataset.favoriteToggle));
    assert.deepEqual(gridIds, [products[1].legacyId, products[0].legacyId]);

    await page.reload();
    await waitForStore(page, ids);
    await waitForFavoritesContent(page);
    await page.locator("[data-favorites-grid] .product-card").first().waitFor({ state: "visible" });
    assert.equal(await page.locator("[data-favorites-grid] .product-card").count(), 2);

    const firstCard = page.locator("[data-favorites-grid] .product-card").first();
    await firstCard.locator("[data-quick-add]").click();
    await page.waitForFunction((id) => {
      return window.NissoStore.getCart().some((line) => line.id === id && line.qty === 1);
    }, products[1].legacyId);
    assert.equal(new URL(page.url()).pathname, "/favorites.html");

    await page.locator("[data-favorites-grid] [data-quick-view]").first().click();
    await page.waitForURL(/product\.html\?id=/);
    await page.waitForFunction(() => {
      const root = document.querySelector("[data-pdp]");
      return Boolean(root && root.dataset.state === "product");
    });
    await page.goBack();
    await page.waitForURL(/favorites\.html/);
    await waitForStore(page, ids);
    await waitForFavoritesContent(page);

    await page.locator(`[data-favorites-grid] [data-favorite-toggle="${products[1].legacyId}"]`).click();
    await page.waitForFunction(() => document.querySelectorAll("[data-favorites-grid] .product-card").length === 1);
    assert.equal((await page.locator("[data-favorites-count]").innerText()).trim(), "1 товар");
    assert.equal(await page.locator("[data-favorites-grid] .product-card").count(), 1);

    await page.locator(`[data-favorites-grid] [data-favorite-toggle="${products[0].legacyId}"]`).click();
    await page.locator("[data-favorites-empty]").waitFor({ state: "visible" });
    assert.equal((await page.locator("[data-favorites-count]").innerText()).trim(), "0 товаров");
    assert.equal(await page.locator("[data-favorites-grid] .product-card").count(), 0);
    assert.equal(await page.locator("[data-favorites-available]").isHidden(), true);
    assert.equal(await page.locator("[data-favorites-empty] a[href=\"catalog.html\"]").isVisible(), true);
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("favorites page separates unavailable products with snapshots and no add-to-cart", { timeout: 150000 }, async () => {
  const { context, page, errors } = await newPage();
  const ids = products.map((product) => product.legacyId);
  const unavailable = products[2];
  try {
    await addFavoriteFromCatalog(page, products[0].legacyId);
    await addFavoriteFromCatalog(page, unavailable.legacyId);
    await admin.query("UPDATE public.products SET status='archived' WHERE id=$1", [unavailable.id]);

    await page.goto(app.base + "/favorites.html");
    await waitForStoreReady(page);
    await waitForFavoritesContent(page);
    await page.locator(`[data-favorites-grid] [data-favorite-toggle="${products[0].legacyId}"]`).waitFor({ state: "visible" });
    assert.equal((await page.locator("[data-favorites-count]").innerText()).trim(), "2 товара");
    assert.equal(await page.locator("[data-favorites-available] .product-card").count(), 1);
    assert.equal(await page.locator("[data-favorites-unavailable]").isVisible(), true);
    const unavailableCard = page.locator(`[data-favorite-unavailable-card="${unavailable.legacyId}"]`);
    await unavailableCard.waitFor({ state: "visible" });
    assert.match(await unavailableCard.innerText(), /Favorites Page product 2/);
    assert.equal(await unavailableCard.locator("img").count(), 1);
    assert.equal(await unavailableCard.locator("[data-quick-add], .quick-add, [data-quick-view]").count(), 0);
    assert.equal(await unavailableCard.locator("[data-favorite-toggle]").getAttribute("aria-pressed"), "true");

    for (const width of [360, 390]) {
      await page.setViewportSize({ width, height: 844 });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1), false, `favorites overflow at ${width}px`);
    }
    await page.setViewportSize({ width: 1280, height: 900 });

    await page.locator('[data-lang="kz"]:visible').first().click();
    await page.waitForFunction(() => window.NissoI18n && window.NissoI18n.lang === "kz");
    await page.waitForFunction(() => {
      const title = document.querySelector("[data-favorites-unavailable] h2");
      const available = document.querySelector("[data-favorites-available] h2");
      return title && available && title.textContent.includes("Қолжетімсіз тауарлар") && available.textContent.includes("Қолжетімді тауарлар");
    });
    assert.equal((await page.locator("[data-favorites-count]").innerText()).trim(), "2 тауар");
    assert.match(await page.locator(`[data-favorite-unavailable-card="${unavailable.legacyId}"]`).innerText(), /\(KK\)/);

    await page.locator('[data-lang="ru"]:visible').first().click();
    await page.waitForFunction(() => window.NissoI18n && window.NissoI18n.lang === "ru");
    await page.locator(`[data-favorite-unavailable-card="${unavailable.legacyId}"] [data-favorite-toggle]`).click();
    await page.waitForFunction(() => document.querySelectorAll("[data-favorite-unavailable-card]").length === 0);
    assert.equal(await page.locator("[data-favorites-unavailable]").isHidden(), true);
    assert.equal(await page.locator("[data-favorites-grid] .product-card").count(), 1);
    assert.equal((await page.locator("[data-favorites-count]").innerText()).trim(), "1 товар");
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await admin.query("UPDATE public.products SET status='active' WHERE id=$1", [unavailable.id]);
    await context.close();
  }
});

test("favorites page and catalog hearts stay synchronized across tabs", { timeout: 150000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const first = await context.newPage();
  const second = await context.newPage();
  const errors = [];
  first.on("pageerror", (error) => errors.push(String(error)));
  second.on("pageerror", (error) => errors.push(String(error)));
  const ids = products.map((product) => product.legacyId);
  try {
    await first.goto(app.base + "/favorites.html");
    await waitForStore(first, ids);
    await first.locator("[data-favorites-empty]").waitFor({ state: "visible" });

    await second.goto(app.base + "/catalog.html");
    await waitForStore(second, ids);
    await second.locator(`[data-products-grid] [data-favorite-toggle="${products[0].legacyId}"]`).click();
    await waitForFavoriteState(second, products[0].legacyId, true);
    await first.waitForFunction(() => document.querySelectorAll("[data-favorites-grid] .product-card").length === 1);
    assert.equal((await first.locator("[data-favorites-count]").innerText()).trim(), "1 товар");

    await first.locator(`[data-favorites-grid] [data-favorite-toggle="${products[0].legacyId}"]`).click();
    await first.locator("[data-favorites-empty]").waitFor({ state: "visible" });
    await waitForFavoriteState(second, products[0].legacyId, false);
    assert.equal(await second.locator(`[data-products-grid] [data-favorite-toggle="${products[0].legacyId}"]`).getAttribute("aria-pressed"), "false");
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("mobile menu opens favorites and the empty state switches to KZ", { timeout: 120000 }, async () => {
  const { context, page, errors } = await newPage({ width: 390, height: 844 });
  const ids = products.map((product) => product.legacyId);
  try {
    await page.goto(app.base + "/index.html");
    await waitForStore(page, ids);
    await page.click("[data-open-menu]");
    await page.locator(".mobile-menu.is-open").waitFor({ state: "visible" });
    await page.locator('.mobile-menu a[href="favorites.html"]').click();
    await page.waitForURL(/favorites\.html/);
    await waitForStore(page, ids);
    await page.locator("[data-favorites-empty]").waitFor({ state: "visible" });
    assert.equal((await page.locator("#favoritesTitle").innerText()).trim(), "Избранное");
    assert.equal((await page.locator("[data-favorites-count]").innerText()).trim(), "0 товаров");
    assert.equal(await page.locator("[data-favorites-available]").isHidden(), true);
    assert.equal(await page.locator("[data-favorites-unavailable]").isHidden(), true);

    await page.locator('[data-lang="kz"]:visible').first().click();
    await page.waitForFunction(() => window.NissoI18n && window.NissoI18n.lang === "kz");
    assert.equal((await page.locator("#favoritesTitle").innerText()).trim(), "Таңдаулылар");
    assert.equal((await page.locator("[data-favorites-count]").innerText()).trim(), "0 тауар");
    assert.match(await page.locator("[data-favorites-empty]").innerText(), /Таңдаулылар әзірге бос/);
    assert.match(await page.locator("[data-favorites-empty]").innerText(), /жүрекше/);
    for (const width of [360, 390]) {
      await page.setViewportSize({ width, height: 844 });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1), false, `favorites empty overflow at ${width}px`);
    }
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("favorites page shows loading, catalog error and retry recovery", { timeout: 120000 }, async () => {
  const { context, page, errors } = await newPage();
  const ids = products.map((product) => product.legacyId);
  let delayed = false;
  try {
    await page.route("**/api/products", async (route) => {
      if (!delayed) {
        delayed = true;
        await new Promise((resolve) => setTimeout(resolve, 450));
      }
      await route.continue();
    });
    await page.goto(app.base + "/favorites.html");
    await page.locator("[data-favorites-loading]").waitFor({ state: "visible" });
    assert.match(await page.locator("[data-favorites-loading]").innerText(), /Загрузка избранного/);
    await waitForStore(page, ids);
    await page.locator("[data-favorites-empty]").waitFor({ state: "visible" });
    await page.unroute("**/api/products");

    await page.route("**/api/products", (route) => route.fulfill({
      status: 503,
      contentType: "application/json",
      body: JSON.stringify({ error: "Сервис временно недоступен" })
    }));
    await page.reload();
    await page.locator("[data-favorites-error]").waitFor({ state: "visible" });
    assert.match(await page.locator("[data-favorites-error]").innerText(), /Не удалось загрузить каталог/);
    assert.equal(await page.locator("[data-favorites-content]").isHidden(), true);
    await page.unroute("**/api/products");
    await page.locator("[data-favorites-retry]").click();
    await waitForStore(page, ids);
    await page.locator("[data-favorites-empty]").waitFor({ state: "visible" });
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});
