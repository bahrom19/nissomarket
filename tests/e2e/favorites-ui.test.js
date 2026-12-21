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

async function waitForStore(page, ids) {
  await page.waitForFunction((expected) => {
    return Boolean(window.NissoFavorites && window.NissoFavoritesUI && window.NissoStore &&
      expected.every((id) => window.NissoStore.getProducts().some((product) => product.id === id)));
  }, ids);
}

async function waitForFavoriteState(page, id, active) {
  await page.waitForFunction(({ favoriteId, expected }) => {
    const buttons = Array.from(document.querySelectorAll("[data-favorite-toggle]"))
      .filter((button) => button.dataset.favoriteToggle === favoriteId);
    return buttons.length > 0 && buttons.every((button) => {
      return button.getAttribute("aria-pressed") === String(expected) &&
        button.classList.contains("is-active") === expected;
    });
  }, { favoriteId: id, expected: active });
}

function favoriteItem(page, id) {
  return page.evaluate(({ key, favoriteId }) => {
    try {
      const data = JSON.parse(localStorage.getItem(key) || "{}");
      return (Array.isArray(data.items) ? data.items : []).find((item) => item.id === favoriteId) || null;
    } catch {
      return null;
    }
  }, { key: KEY, favoriteId: id });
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
  const category = await fx.createCategory(admin, "favorites-ui");
  const images = ["assets/img/eggs.jpg", "assets/img/juice.jpg", "assets/img/milk.jpg", "assets/img/tomatoes.jpg"];
  for (let index = 0; index < 4; index += 1) {
    products.push(await fx.createProduct(admin, {
      categoryId: category.id,
      name: `Favorites UI product ${index}`,
      priceMinor: 9900 + index * 100,
      image: images[index]
    }));
  }
  for (const product of products) {
    await admin.query(
      "UPDATE public.products SET metadata=$1::jsonb WHERE id=$2",
      [JSON.stringify({ homeSections: ["superprice", "popular", "new", "recommended"], homeOrder: 0 }), product.id]
    );
  }
  await admin.query(
    "UPDATE public.product_translations SET name=$1 WHERE product_id=$2 AND locale='kk'",
    ["Сүйікті өнім", products[0].id]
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

test("homepage hearts work in all rails and hero, synchronize and survive reload in RU/KZ", { timeout: 120000 }, async () => {
  const { context, page, errors } = await newPage();
  const ids = products.map((product) => product.legacyId);
  try {
    await page.goto(app.base + "/index.html");
    await waitForStore(page, ids);
    await page.waitForFunction(() => {
      const button = document.querySelector(".hero-product-card [data-favorite-toggle]");
      return Boolean(button && button.dataset.favoriteToggle);
    });
    const heroId = await page.locator(".hero-product-card [data-favorite-toggle]").getAttribute("data-favorite-toggle");
    const counts = await page.evaluate(() => ({
      hero: document.querySelectorAll(".hero-product-card [data-favorite-toggle]").length,
      promo: document.querySelectorAll("[data-promo-slider] [data-favorite-toggle]").length,
      superprice: document.querySelectorAll("[data-superprice-grid] [data-favorite-toggle]").length,
      popular: document.querySelectorAll("[data-popular-grid] [data-favorite-toggle]").length,
      fresh: document.querySelectorAll("[data-new-grid] [data-favorite-toggle]").length,
      recommended: document.querySelectorAll("[data-recommend-grid] [data-favorite-toggle]").length
    }));
    assert.equal(counts.hero, 1);
    assert.ok(counts.promo > 0, "promo slider should contain favorite hearts");
    for (const section of ["superprice", "popular", "fresh", "recommended"]) {
      assert.ok(counts[section] > 0, `${section} should contain favorite hearts`);
    }
    const heroButtons = page.locator(`[data-favorite-toggle="${heroId}"]`);
    assert.ok(await heroButtons.count() >= 2, "the same product should appear in more than one visible card");
    assert.equal(await page.locator(`[data-favorite-toggle="${heroId}"][aria-pressed="true"]`).count(), 0);
    assert.equal(await page.evaluate(() => Array.from(document.querySelectorAll("[data-favorite-toggle]")).some((button) => {
      const parent = button.parentElement;
      return Boolean((parent && parent.closest("button")) || button.closest("a"));
    })), false, "favorite buttons must not be nested in other buttons or links");

    await page.locator(".hero-product-card [data-favorite-toggle]").click();
    await waitForFavoriteState(page, heroId, true);
    assert.equal(new URL(page.url()).pathname, "/index.html");
    assert.equal(await page.evaluate(() => window.NissoStore.getCart().length), 0);
    assert.equal(await page.locator("[data-product-modal].is-open").count(), 0);
    const stored = await favoriteItem(page, heroId);
    assert.ok(stored);
    assert.equal(stored.id, heroId);
    assert.ok(stored.name);
    assert.ok(stored.nameKz);
    assert.ok(stored.image);
    assert.match(stored.addedAt, /^\d{4}-\d{2}-\d{2}T/);

    await page.reload();
    await waitForStore(page, ids);
    await page.waitForFunction((id) => {
      const buttons = Array.from(document.querySelectorAll("[data-favorite-toggle]"))
        .filter((button) => button.dataset.favoriteToggle === id);
      return buttons.length > 1 && buttons.every((button) => button.getAttribute("aria-pressed") === "true");
    }, heroId);
    assert.equal(await page.locator(`[data-favorite-toggle="${heroId}"]`).count() >= 2, true);

    const heroKzName = await page.evaluate((id) => {
      const product = window.NissoStore.getProducts().find((item) => item.id === id);
      return product && product.nameKz;
    }, heroId);
    await page.locator('[data-lang="kz"]:visible').first().click();
    await page.waitForFunction(() => new URL(location.href).searchParams.get("lang") === "kz");
    await page.waitForFunction(({ id, name }) => {
      const button = document.querySelector(`.hero-product-card [data-favorite-toggle="${id}"]`);
      return Boolean(button && button.getAttribute("aria-label") === "Таңдаулылардан алу: " + name);
    }, { id: heroId, name: heroKzName });
    const inactiveLabel = await page.locator('[data-favorite-toggle][aria-pressed="false"]').first().getAttribute("aria-label");
    assert.match(inactiveLabel, /Таңдаулыларға қосу/);
    assert.equal(await page.locator(`[data-favorite-toggle="${heroId}"][aria-pressed="true"]`).count() >= 2, true);

    for (const width of [360, 390]) {
      await page.setViewportSize({ width, height: 844 });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1), false, `home favorites overflow at ${width}px`);
      const box = await page.locator(".hero-product-card [data-favorite-toggle]").boundingBox();
      assert.ok(box && box.width >= 32 && box.height >= 32, "hero heart needs a usable tap area");
    }
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("catalog hearts add and remove without opening quick view or adding to cart", { timeout: 120000 }, async () => {
  const { context, page, errors } = await newPage();
  const ids = products.map((product) => product.legacyId);
  try {
    await page.goto(app.base + "/catalog.html");
    await waitForStore(page, ids);
    await page.locator("[data-products-grid] [data-favorite-toggle]").first().waitFor({ state: "visible" });
    const id = await page.locator("[data-products-grid] [data-favorite-toggle]").first().getAttribute("data-favorite-toggle");
    const buttons = page.locator(`[data-favorite-toggle="${id}"]`);
    assert.equal(await buttons.count(), 1);
    assert.equal(await page.evaluate(() => Array.from(document.querySelectorAll("[data-favorite-toggle]")).some((button) => {
      const parent = button.parentElement;
      return Boolean((parent && parent.closest("button")) || button.closest("a"));
    })), false);
    assert.match(await buttons.getAttribute("aria-label"), /Добавить в избранное/);

    await buttons.click();
    await waitForFavoriteState(page, id, true);
    assert.equal(new URL(page.url()).pathname, "/catalog.html");
    assert.equal(await page.evaluate(() => window.NissoStore.getCart().length), 0);
    assert.equal(await page.locator("[data-product-modal].is-open").count(), 0);
    assert.ok(await favoriteItem(page, id));

    await page.reload();
    await waitForStore(page, ids);
    await page.waitForFunction((favoriteId) => {
      const button = Array.from(document.querySelectorAll("[data-favorite-toggle]"))
        .find((item) => item.dataset.favoriteToggle === favoriteId);
      return Boolean(button && button.getAttribute("aria-pressed") === "true");
    }, id);
    await page.locator('[data-lang="kz"]:visible').first().click();
    await page.waitForFunction(() => window.NissoI18n && window.NissoI18n.lang === "kz");
    await page.waitForFunction((favoriteId) => {
      const button = Array.from(document.querySelectorAll("[data-favorite-toggle]"))
        .find((item) => item.dataset.favoriteToggle === favoriteId);
      return Boolean(button && /Таңдаулылардан алу/.test(button.getAttribute("aria-label") || ""));
    }, id);
    await page.locator(`[data-favorite-toggle="${id}"]`).click();
    await waitForFavoriteState(page, id, false);
    assert.equal(await favoriteItem(page, id), null);
    assert.match(await page.locator(`[data-favorite-toggle="${id}"]`).getAttribute("aria-label"), /Таңдаулыларға қосу/);

    for (const width of [360, 390]) {
      await page.setViewportSize({ width, height: 844 });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1), false, `catalog favorites overflow at ${width}px`);
      assert.equal(await page.locator("[data-products-grid] [data-favorite-toggle]").first().isVisible(), true);
    }
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("product page main and related hearts synchronize without cart or modal actions", { timeout: 120000 }, async () => {
  const { context, page, errors } = await newPage();
  const ids = products.map((product) => product.legacyId);
  const id = products[0].legacyId;
  try {
    await page.goto(app.base + "/product.html?id=" + encodeURIComponent(id));
    await waitForStore(page, ids);
    await page.waitForFunction((productId) => {
      const root = document.querySelector("[data-pdp]");
      const button = document.querySelector(`[data-pdp-favorite][data-favorite-toggle="${productId}"]`);
      return Boolean(root && root.dataset.state === "product" && button);
    }, id);
    const main = page.locator(`[data-pdp-favorite][data-favorite-toggle="${id}"]`);
    await main.waitFor({ state: "visible" });
    assert.equal(await page.locator("[data-pdp-related-grid] [data-favorite-toggle]").count() > 0, true);
    assert.equal(await page.evaluate(() => Array.from(document.querySelectorAll("[data-favorite-toggle]")).some((button) => {
      const parent = button.parentElement;
      return Boolean((parent && parent.closest("button")) || button.closest("a"));
    })), false);
    assert.equal(await main.getAttribute("aria-pressed"), "false");

    await main.click();
    await waitForFavoriteState(page, id, true);
    assert.equal(new URL(page.url()).pathname, "/product.html");
    assert.equal(await page.evaluate(() => window.NissoStore.getCart().length), 0);
    assert.equal(await page.locator("[data-product-modal].is-open").count(), 0);
    const iconState = await main.evaluate((button) => ({
      outline: getComputedStyle(button.querySelector(".favorite-icon--outline")).display,
      filled: getComputedStyle(button.querySelector(".favorite-icon--filled")).display
    }));
    assert.equal(iconState.outline, "none");
    assert.notEqual(iconState.filled, "none");
    assert.ok(await favoriteItem(page, id));

    const related = page.locator("[data-pdp-related-grid] [data-favorite-toggle]").first();
    const relatedId = await related.getAttribute("data-favorite-toggle");
    await related.click();
    await waitForFavoriteState(page, relatedId, true);
    assert.equal(new URL(page.url()).pathname, "/product.html");
    assert.equal(await page.evaluate(() => window.NissoStore.getCart().length), 0);
    assert.equal(await page.locator("[data-product-modal].is-open").count(), 0);

    await page.reload();
    await waitForStore(page, ids);
    await page.waitForFunction(({ mainId, cardId }) => {
      const mainButton = document.querySelector(`[data-pdp-favorite][data-favorite-toggle="${mainId}"]`);
      const relatedButton = Array.from(document.querySelectorAll("[data-pdp-related-grid] [data-favorite-toggle]"))
        .find((button) => button.dataset.favoriteToggle === cardId);
      return Boolean(mainButton && mainButton.getAttribute("aria-pressed") === "true" &&
        relatedButton && relatedButton.getAttribute("aria-pressed") === "true");
    }, { mainId: id, cardId: relatedId });

    const nameKz = await page.evaluate((productId) => {
      const product = window.NissoStore.getProducts().find((item) => item.id === productId);
      return product && product.nameKz;
    }, id);
    await page.locator('[data-lang="kz"]:visible').first().click();
    await page.waitForFunction(() => new URL(location.href).searchParams.get("lang") === "kz");
    await page.waitForFunction(({ productId, productName }) => {
      const button = document.querySelector(`[data-pdp-favorite][data-favorite-toggle="${productId}"]`);
      return Boolean(button && button.getAttribute("aria-label") === "Таңдаулылардан алу: " + productName);
    }, { productId: id, productName: nameKz });
    assert.equal(await page.locator(`[data-pdp-favorite][data-favorite-toggle="${id}"]`).getAttribute("aria-pressed"), "true");

    for (const width of [360, 390]) {
      await page.setViewportSize({ width, height: 844 });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1), false, `product favorites overflow at ${width}px`);
      const box = await page.locator(`[data-pdp-favorite][data-favorite-toggle="${id}"]`).boundingBox();
      assert.ok(box && box.width >= 40 && box.height >= 40, "product heart needs a usable tap area");
    }
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});
