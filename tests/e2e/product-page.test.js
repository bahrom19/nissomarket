"use strict";

const { before, after, test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { chromium } = require("playwright-core");

const { startApp } = require("../support/app-server");
const { openAdminClient } = require("../support/test-db");
const fx = require("../support/fixtures");

const CHROME = process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const CATEGORY_NAME = "Овощи, фрукты, зелень";
const CATEGORY_NAME_KZ = "Көкөністер, жемістер, шөптер";
const GALLERY_CATEGORY_NAME = "PDP Галерея";
const GALLERY_CATEGORY_NAME_KZ = "PDP Галереясы";

let app;
let admin;
let browser;
let product;
let similarProduct;
let emptyProduct;
let archivedProduct;
let otherProduct;
let galleryProduct;
let brokenGalleryProduct;

async function setHomePlacement(item, sections, order) {
  await admin.query(
    "UPDATE public.products SET metadata=$1::jsonb WHERE id=$2",
    [JSON.stringify({ homeSections: sections, homeOrder: order }), item.id]
  );
}

async function waitForPdp(page, expectedId) {
  await page.waitForFunction((id) => {
    const root = document.querySelector("[data-pdp]");
    return Boolean(root && root.dataset.state === "product" && new URL(location.href).searchParams.get("id") === id);
  }, expectedId, { timeout: 30000 });
}

before(async () => {
  admin = await openAdminClient();
  await fx.resetTestFixtures(admin);
  app = await startApp();
  const category = await fx.createCategory(admin, "pdp-251");
  await admin.query(
    "UPDATE public.category_translations SET name=$1 WHERE category_id=$2 AND locale='ru'",
    [CATEGORY_NAME, category.id]
  );
  await admin.query(
    "UPDATE public.category_translations SET name=$1 WHERE category_id=$2 AND locale='kk'",
    [CATEGORY_NAME_KZ, category.id]
  );

  const galleryCategory = await fx.createCategory(admin, "pdp-gallery");
  await admin.query(
    "UPDATE public.category_translations SET name=$1 WHERE category_id=$2 AND locale='ru'",
    [GALLERY_CATEGORY_NAME, galleryCategory.id]
  );
  await admin.query(
    "UPDATE public.category_translations SET name=$1 WHERE category_id=$2 AND locale='kk'",
    [GALLERY_CATEGORY_NAME_KZ, galleryCategory.id]
  );

  product = await fx.createProduct(admin, {
    categoryId: category.id,
    name: "PDP Товар Со Скидкой",
    priceMinor: 10000,
    image: "assets/img/eggs.jpg"
  });
  await admin.query(
    "UPDATE public.products SET compare_at_price_minor=$1, package_label=$2, badge_code=$3 WHERE id=$4",
    [12000, "500 г", "Сезон", product.id]
  );
  await admin.query(
    "UPDATE public.product_translations SET description=$1, details=$2::jsonb WHERE product_id=$3 AND locale='ru'",
    ["Свежий продукт для страницы товара.", JSON.stringify(["Характеристика один", "Характеристика два"]), product.id]
  );
  await admin.query(
    "UPDATE public.product_translations SET name=$1, description=$2, details=$3::jsonb WHERE product_id=$4 AND locale='kk'",
    ["PDP Жеңілдік Тауары", "Тауар бетіне арналған жаңа өнім.", JSON.stringify(["Бірінші сипаттама", "Екінші сипаттама"]), product.id]
  );
  await setHomePlacement(product, ["superprice"], 0);

  similarProduct = await fx.createProduct(admin, {
    categoryId: category.id,
    name: "PDP Похожий Товар",
    priceMinor: 8000,
    image: "assets/img/juice.jpg"
  });
  await admin.query(
    "UPDATE public.products SET compare_at_price_minor=$1, package_label=$2 WHERE id=$3",
    [10000, "1 л", similarProduct.id]
  );
  await admin.query(
    "UPDATE public.product_translations SET description=$1, details=$2::jsonb WHERE product_id=$3 AND locale='ru'",
    ["Похожий товар из той же категории.", JSON.stringify(["Похожая характеристика"]), similarProduct.id]
  );
  await admin.query(
    "UPDATE public.product_translations SET name=$1, description=$2, details=$3::jsonb WHERE product_id=$4 AND locale='kk'",
    ["PDP Ұқсас Тауары", "Сол санаттағы ұқсас тауар.", JSON.stringify(["Ұқсас сипаттама"]), similarProduct.id]
  );

  emptyProduct = await fx.createProduct(admin, {
    categoryId: category.id,
    name: "PDP Товар Без Описания",
    priceMinor: 5000
  });
  await admin.query(
    "UPDATE public.product_translations SET description='', details='[]'::jsonb WHERE product_id=$1",
    [emptyProduct.id]
  );
  await admin.query(
    "UPDATE public.products SET compare_at_price_minor = base_price_minor WHERE id=$1",
    [emptyProduct.id]
  );

  archivedProduct = await fx.createProduct(admin, {
    categoryId: category.id,
    name: "PDP Архивный Товар",
    priceMinor: 7000
  });
  await admin.query("UPDATE public.products SET status='archived' WHERE id=$1", [archivedProduct.id]);

  const otherCategory = await fx.createCategory(admin, "pdp-other-251");
  await admin.query(
    "UPDATE public.category_translations SET name=$1 WHERE category_id=$2 AND locale='ru'",
    ["PDP Другая категория", otherCategory.id]
  );
  await admin.query(
    "UPDATE public.category_translations SET name=$1 WHERE category_id=$2 AND locale='kk'",
    ["PDP Басқа санаты", otherCategory.id]
  );
  otherProduct = await fx.createProduct(admin, {
    categoryId: otherCategory.id,
    name: "PDP Товар Другой Категории",
    priceMinor: 6000,
    image: "assets/img/tea.jpg"
  });

  galleryProduct = await fx.createProduct(admin, {
    categoryId: galleryCategory.id,
    name: "PDP Товар С Галереей",
    priceMinor: 11000,
    image: "assets/img/avocado.jpg"
  });
  for (const image of [
    { key: "assets/img/bananas.jpg", sort: 1, alt: "Bananas" },
    { key: "assets/img/bread.jpg", sort: 2, alt: "Bread" }
  ]) {
    await admin.query(
      `INSERT INTO public.product_images(product_id, storage_key, alt_text, mime_type, byte_size, checksum_sha256, sort_order, is_primary)
       VALUES ($1,$2,$3,'image/jpeg',1,$4,$5,false)`,
      [galleryProduct.id, image.key, image.alt, crypto.createHash("sha256").update(image.key).digest("hex"), image.sort]
    );
  }

  brokenGalleryProduct = await fx.createProduct(admin, {
    categoryId: galleryCategory.id,
    name: "PDP Товар С Битым Фото",
    priceMinor: 12000
  });
  await admin.query(
    `INSERT INTO public.product_images(product_id, storage_key, alt_text, mime_type, byte_size, checksum_sha256, sort_order, is_primary)
     VALUES ($1,$2,$3,'image/jpeg',1,$4,0,true)`,
    [
      brokenGalleryProduct.id,
      "assets/img/gallery-missing.jpg",
      "Broken",
      crypto.createHash("sha256").update("assets/img/gallery-missing.jpg").digest("hex")
    ]
  );
  await admin.query(
    `INSERT INTO public.product_images(product_id, storage_key, alt_text, mime_type, byte_size, checksum_sha256, sort_order, is_primary)
     VALUES ($1,$2,$3,'image/jpeg',1,$4,1,false)`,
    [
      brokenGalleryProduct.id,
      "assets/img/milk.jpg",
      "Milk",
      crypto.createHash("sha256").update("assets/img/milk.jpg").digest("hex")
    ]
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

test("product page renders product data and reuses the shared cart", async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  try {
    await page.goto(`${app.base}/?lang=ru`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => Boolean(window.NissoStore && window.NissoStore.isSearchReady()), null, { timeout: 30000 });
    const homeCard = page.locator(`[data-superprice-grid] [data-mk-product="${product.legacyId}"]`).first();
    await homeCard.waitFor({ state: "visible", timeout: 20000 });
    await homeCard.locator(".card-open").click();
    await page.waitForURL((url) => url.pathname.endsWith("/product.html") && url.searchParams.get("id") === product.legacyId);
    await waitForPdp(page, product.legacyId);
    await page.waitForFunction(() => {
      const add = document.querySelector("[data-pdp-add]");
      return Boolean(add && !add.disabled);
    }, null, { timeout: 30000 });

    assert.match(await page.title(), /PDP Товар Со Скидкой — Nissomarket/);
    const crumbs = await page.locator("[data-pdp-breadcrumbs]").innerText();
    assert.match(crumbs, /Главная/);
    assert.match(crumbs, /Каталог/);
    assert.match(crumbs, /Овощи, фрукты, зелень/);
    assert.match(crumbs, /PDP Товар Со Скидкой/);
    assert.match(await page.locator("[data-pdp-category]").innerText(), /Овощи, фрукты, зелень/i);

    const text = (await page.locator("[data-pdp]").innerText()).replace(/\u00a0/g, " ");
    assert.match(text, /100\s*₸/);
    assert.match(text, /120\s*₸/);
    assert.match(text, /−17%/);
    assert.match(text, /500\s*г/);
    assert.match(text, /Свежий продукт для страницы товара\./);
    assert.equal(await page.locator("[data-pdp-unit]").isVisible(), true);
    assert.match(await page.locator("[data-pdp-unit-label]").innerText(), /Фасовка/i);
    assert.equal(await page.locator("[data-pdp-unit-value]").innerText(), "500 г");
    assert.equal(await page.locator("[data-pdp-old-price]").isVisible(), true);
    assert.equal(await page.locator("[data-pdp-discount]").isVisible(), true);
    assert.equal(await page.locator("[data-pdp-details] li").count(), 2);
    assert.equal(await page.locator("[data-pdp-characteristics]").isVisible(), true);
    assert.match(await page.locator("[data-pdp-badge]").innerText(), /Сезон/i);
    const media = await page.locator("[data-pdp-media]").evaluate((el) => {
      const image = el.querySelector("img");
      const rect = el.getBoundingClientRect();
      return {
        ratio: rect.height ? rect.width / rect.height : 0,
        fit: image ? getComputedStyle(image).objectFit : "",
        src: image ? image.getAttribute("src") : ""
      };
    });
    assert.ok(Math.abs(media.ratio - 0.8) < 0.04, JSON.stringify(media));
    assert.equal(media.fit, "contain");
    assert.match(media.src, /assets\/img\/eggs\.jpg$/);

    const related = page.locator("[data-pdp-related]");
    await related.waitFor({ state: "visible", timeout: 15000 });
    assert.equal(await related.locator(".product-card").count(), 2);
    const relatedText = (await related.innerText()).replace(/\u00a0/g, " ");
    assert.match(relatedText, /PDP Похожий Товар/);
    assert.match(relatedText, /PDP Товар Без Описания/);
    assert.doesNotMatch(relatedText, /PDP Товар Со Скидкой/);
    assert.doesNotMatch(relatedText, /PDP Товар Другой Категории/);
    assert.match(relatedText, /80\s*₸/);
    assert.match(relatedText, /100\s*₸/);
    assert.match(await related.locator("[data-pdp-related-link]").getAttribute("href"), /catalog\.html\?category=/);

    const relatedQuickAdd = related.locator(`[data-quick-add="${similarProduct.legacyId}"]`);
    await relatedQuickAdd.evaluate((button) => {
      button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await page.waitForFunction((id) => {
      const line = window.NissoOrderStore.readCart().find((item) => item.id === id);
      return Boolean(line && line.qty === 1);
    }, similarProduct.legacyId);
    await page.waitForTimeout(400);
    assert.equal(await page.evaluate((id) => {
      const line = window.NissoOrderStore.readCart().find((item) => item.id === id);
      return line ? line.qty : 0;
    }, similarProduct.legacyId), 1, "related quick-add must ignore a repeated click");

    await page.locator("[data-pdp-plus]").click();
    assert.equal(await page.locator("[data-pdp-qty]").innerText(), "2");
    await page.locator("[data-pdp-add]").evaluate((button) => {
      button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await page.waitForFunction((id) => {
      const line = window.NissoOrderStore.readCart().find((item) => item.id === id);
      return Boolean(line && line.qty === 2);
    }, product.legacyId);
    await page.waitForTimeout(400);
    assert.equal(await page.evaluate((id) => {
      const line = window.NissoOrderStore.readCart().find((item) => item.id === id);
      return line ? line.qty : 0;
    }, product.legacyId), 2, "main add must ignore a repeated click");
    assert.match(await page.locator("[data-pdp-add-label]").innerText(), /В корзине:\s*2/);
    assert.match(await page.locator("[data-toast]").innerText(), /PDP Товар Со Скидкой/);
    assert.equal(await page.locator("[data-pdp-add]").isDisabled(), true);
    await page.locator("[data-pdp-plus]").click();
    await page.waitForFunction((id) => {
      const line = window.NissoOrderStore.readCart().find((item) => item.id === id);
      return Boolean(line && line.qty === 3);
    }, product.legacyId);
    await page.locator("[data-pdp-minus]").click();
    await page.waitForFunction((id) => {
      const line = window.NissoOrderStore.readCart().find((item) => item.id === id);
      return Boolean(line && line.qty === 2);
    }, product.legacyId);

    await page.reload({ waitUntil: "domcontentloaded" });
    await waitForPdp(page, product.legacyId);
    await page.waitForFunction((id) => {
      const line = window.NissoOrderStore.readCart().find((item) => item.id === id);
      return Boolean(line && line.qty === 2);
    }, product.legacyId);
    assert.equal(await page.locator("[data-pdp-qty]").innerText(), "2");
    assert.match(await page.locator("[data-pdp-add-label]").innerText(), /В корзине:\s*2/);
    assert.equal(await page.locator("[data-pdp-add-icon] use").getAttribute("href"), "#i-check");

    await page.locator("[data-open-cart]").first().click();
    await page.locator("[data-cart-drawer].is-open").waitFor({ state: "visible" });
    await page.locator("[data-checkout]").click();
    await page.locator("[data-checkout-modal].is-open").waitFor({ state: "visible", timeout: 15000 });
    assert.equal(await page.locator("#customerName").isVisible(), true);
    await page.keyboard.press("Escape");

    await page.goto(`${app.base}/catalog.html?lang=ru&category=${encodeURIComponent(CATEGORY_NAME)}`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => Boolean(window.NissoStore && window.NissoStore.isSearchReady()), null, { timeout: 30000 });
    const catalogCard = page.locator("[data-products-grid] .product-card").filter({ hasText: "PDP Товар Со Скидкой" }).first();
    await catalogCard.waitFor({ state: "visible", timeout: 20000 });
    await page.waitForFunction((id) => {
      const card = document.querySelector(`[data-products-grid] [data-quick-add="${id}"]`)?.closest(".product-card");
      return Boolean(card && card.querySelector("[data-card-qty-value]")?.textContent === "2");
    }, product.legacyId);
    await catalogCard.locator(".card-open").click();
    await page.waitForURL((url) => url.pathname.endsWith("/product.html") && url.searchParams.get("id") === product.legacyId);
    await waitForPdp(page, product.legacyId);
    assert.equal(await page.locator("[data-pdp-qty]").innerText(), "2");

    await page.evaluate((id) => window.NissoStore.setLineQty(id, null, 0), product.legacyId);
    await page.waitForFunction(() => {
      const add = document.querySelector("[data-pdp-add]");
      const label = document.querySelector("[data-pdp-add-label]");
      return Boolean(add && !add.disabled && label && label.textContent.includes("В корзину"));
    }, null, { timeout: 10000 });
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("product page supports KZ, unavailable products and optional sections", async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  try {
    await page.goto(`${app.base}/product.html?id=${encodeURIComponent(product.legacyId)}&lang=ru`, { waitUntil: "domcontentloaded" });
    await waitForPdp(page, product.legacyId);
    await page.locator('[data-lang="kz"]:visible').first().click();
    await page.waitForFunction(() => document.documentElement.lang === "kk");
    await page.waitForFunction(() => document.querySelector("[data-pdp-name]")?.textContent === "PDP Жеңілдік Тауары");
    assert.match(await page.title(), /PDP Жеңілдік Тауары — Nissomarket/);
    assert.match(await page.locator("[data-pdp-category]").innerText(), new RegExp(CATEGORY_NAME_KZ, "i"));
    assert.match(await page.locator("[data-pdp-description]").innerText(), /Тауар бетіне арналған жаңа өнім\./);
    assert.match(await page.locator("[data-pdp-details]").innerText(), /Бірінші сипаттама/);
    assert.match(await page.locator("[data-pdp-details]").innerText(), /Екінші сипаттама/);
    assert.match((await page.locator("[data-pdp-breadcrumbs]").innerText()), /PDP Жеңілдік Тауары/);
    assert.match(await page.locator("[data-pdp-add-label]").innerText(), /Себетке қосу/);
    assert.match(await page.locator("[data-pdp-unit-label]").innerText(), /Қаптама/i);
    assert.match(await page.locator("[data-pdp-related] h2").innerText(), /Ұқсас тауарлар/);
    assert.match(await page.locator("[data-pdp-price]").innerText(), /100\s*₸/);
    assert.match(await page.locator("[data-pdp-old-price]").innerText(), /120\s*₸/);
    assert.match(await page.locator("[data-pdp-discount]").innerText(), /−17%/);

    await page.goto(`${app.base}/product.html?id=definitely-missing-product&lang=ru`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => document.querySelector("[data-pdp]")?.dataset.state === "not-found", null, { timeout: 30000 });
    assert.equal(await page.locator("[data-pdp-not-found]").isVisible(), true);
    assert.match(await page.locator("[data-pdp-not-found]").innerText(), /Товар не найден/);
    assert.equal(await page.locator('[data-pdp-not-found] a[href="catalog.html"]').count(), 1);

    await page.goto(`${app.base}/product.html?id=${encodeURIComponent(archivedProduct.legacyId)}&lang=ru`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => document.querySelector("[data-pdp]")?.dataset.state === "not-found", null, { timeout: 30000 });
    assert.match(await page.locator("[data-pdp-not-found]").innerText(), /Товар не найден/);

    await page.goto(`${app.base}/product.html?id=${encodeURIComponent(emptyProduct.legacyId)}&lang=ru`, { waitUntil: "domcontentloaded" });
    await waitForPdp(page, emptyProduct.legacyId);
    assert.equal(await page.locator("[data-pdp-description]").isHidden(), true);
    assert.equal(await page.locator("[data-pdp-characteristics]").isHidden(), true);
    assert.equal(await page.locator("[data-pdp-old-price]").isHidden(), true);
    assert.equal(await page.locator("[data-pdp-discount]").isHidden(), true);
    assert.equal(await page.locator("[data-pdp-media]").evaluate((el) => el.classList.contains("is-image-missing")), true);
    assert.equal(await page.locator("[data-pdp-media] .card-photo-fallback").isVisible(), true);
    assert.match(await page.locator("[data-pdp-media] .card-photo-fallback").innerText(), /Нет фото/i);

    await page.goto(`${app.base}/product.html?id=${encodeURIComponent(otherProduct.legacyId)}&lang=ru`, { waitUntil: "domcontentloaded" });
    await waitForPdp(page, otherProduct.legacyId);
    assert.equal(await page.locator("[data-pdp-related]").isHidden(), true);
    assert.equal(await page.locator("[data-pdp-related-grid] .product-card").count(), 0);
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("product gallery switches images with thumbnails, arrows, swipe, KZ category and back link", async () => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  try {
    await page.goto(`${app.base}/product.html?id=${encodeURIComponent(galleryProduct.legacyId)}&lang=ru`, { waitUntil: "domcontentloaded" });
    await waitForPdp(page, galleryProduct.legacyId);
    await page.waitForFunction(() => document.querySelectorAll("[data-pdp-gallery-thumb]").length === 3);
    assert.equal(await page.locator("[data-pdp-gallery-counter]").innerText(), "1 / 3");
    assert.equal(await page.locator("[data-pdp-gallery-prev]").isVisible(), true);
    assert.equal(await page.locator("[data-pdp-gallery-next]").isVisible(), true);
    assert.match(await page.locator("[data-pdp-image]").getAttribute("src"), /assets\/img\/avocado\.jpg$/);
    assert.equal(await page.locator("[data-pdp-gallery-thumb]").count(), 3);
    assert.equal(await page.locator("[data-pdp-gallery-thumb].is-active").getAttribute("data-pdp-gallery-thumb"), "0");

    await page.locator('[data-pdp-gallery-thumb="1"]').click();
    await page.waitForFunction(() => document.querySelector("[data-pdp-image]").getAttribute("src").endsWith("assets/img/bananas.jpg"));
    assert.equal(await page.locator("[data-pdp-gallery-counter]").innerText(), "2 / 3");
    assert.equal(await page.locator("[data-pdp-gallery-thumb].is-active").getAttribute("data-pdp-gallery-thumb"), "1");

    await page.locator("[data-pdp-gallery-next]").click();
    await page.waitForFunction(() => document.querySelector("[data-pdp-image]").getAttribute("src").endsWith("assets/img/bread.jpg"));
    assert.equal(await page.locator("[data-pdp-gallery-counter]").innerText(), "3 / 3");

    const media = await page.locator("[data-pdp-media]").boundingBox();
    await page.mouse.move(media.x + media.width * 0.75, media.y + media.height * 0.5);
    await page.mouse.down();
    await page.mouse.move(media.x + media.width * 0.2, media.y + media.height * 0.5, { steps: 6 });
    await page.mouse.up();
    await page.waitForFunction(() => document.querySelector("[data-pdp-image]").getAttribute("src").endsWith("assets/img/avocado.jpg"));
    assert.equal(await page.locator("[data-pdp-gallery-counter]").innerText(), "1 / 3");

    const back = page.locator("[data-pdp-back]");
    assert.equal(await back.getAttribute("href"), "catalog.html?category=" + encodeURIComponent(GALLERY_CATEGORY_NAME));
    assert.match(await back.innerText(), /В каталог/i);

    await page.locator('[data-lang="kz"]:visible').first().click();
    await page.waitForFunction(() => document.documentElement.lang === "kk");
    await page.waitForFunction(() => document.querySelector("[data-pdp-name]")?.textContent === "PDP Товар С Галереей (KK)");
    assert.equal((await page.locator("[data-pdp-category]").innerText()).trim().toLowerCase(), GALLERY_CATEGORY_NAME_KZ.toLowerCase());
    assert.match(await page.locator("[data-pdp-back]").innerText(), /Каталогқа/i);
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("product gallery skips a broken image and falls back when no usable image remains", async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  try {
    await page.goto(`${app.base}/product.html?id=${encodeURIComponent(brokenGalleryProduct.legacyId)}&lang=ru`, { waitUntil: "domcontentloaded" });
    await waitForPdp(page, brokenGalleryProduct.legacyId);
    await page.waitForFunction(() => document.querySelector("[data-pdp-image]").getAttribute("src")?.endsWith("assets/img/milk.jpg"));
    assert.equal(await page.locator("[data-pdp-gallery-counter]").innerText(), "2 / 2");
    assert.equal(await page.locator("[data-pdp-media]").evaluate((el) => el.classList.contains("is-image-missing")), false);
  } finally {
    await context.close();
  }
});

test("product gallery uses dots and stays within 360/390 mobile viewports", async () => {
  for (const width of [360, 390]) {
    const context = await browser.newContext({ viewport: { width, height: 844 }, hasTouch: true });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(String(error)));
    try {
      await page.goto(`${app.base}/product.html?id=${encodeURIComponent(galleryProduct.legacyId)}&lang=ru`, { waitUntil: "domcontentloaded" });
      await waitForPdp(page, galleryProduct.legacyId);
      await page.waitForFunction(() => document.querySelectorAll("[data-pdp-gallery-dot]").length === 3);
      assert.equal(await page.locator("[data-pdp-gallery-thumbs]").isHidden(), true);
      assert.equal(await page.locator("[data-pdp-gallery-dots]").isVisible(), true);
      assert.equal(await page.locator("[data-pdp-gallery-dots]").evaluate((el) => el.getBoundingClientRect().width > 0), true);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true, `${width}px overflow`);
      await page.locator('[data-pdp-gallery-dot="2"]').click();
      await page.waitForFunction(() => document.querySelector("[data-pdp-image]").getAttribute("src").endsWith("assets/img/bread.jpg"));
      assert.equal(await page.locator("[data-pdp-gallery-counter]").innerText(), "3 / 3");
      assert.equal(await page.locator("[data-pdp-gallery-dot].is-active").getAttribute("data-pdp-gallery-dot"), "2");
      assert.equal(errors.length, 0, errors.join("; "));
    } finally {
      await context.close();
    }
  }
});

test("product page is usable on mobile 360/390 without horizontal overflow", async () => {
  for (const [width, height] of [[360, 780], [390, 844]]) {
    const context = await browser.newContext({ viewport: { width, height } });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(String(error)));
    try {
      await page.goto(`${app.base}/product.html?id=${encodeURIComponent(product.legacyId)}&lang=ru`, { waitUntil: "domcontentloaded" });
      await waitForPdp(page, product.legacyId);
      await page.waitForFunction(() => {
        const add = document.querySelector("[data-pdp-add]");
        return Boolean(add && !add.disabled);
      }, null, { timeout: 30000 });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true, `${width}px overflow`);
      assert.match(await page.locator("[data-pdp-name]").innerText(), /PDP Товар Со Скидкой/);
      assert.match(await page.locator("[data-pdp-price]").innerText(), /100\s*₸/);
      assert.equal(await page.locator("[data-pdp-add]").isVisible(), true);
      const stacked = await page.locator("[data-pdp]").evaluate((root) => {
        const media = root.querySelector("[data-pdp-media]").getBoundingClientRect();
        const info = root.querySelector(".pdp-info").getBoundingClientRect();
        return media.bottom <= info.top + 2;
      });
      assert.equal(stacked, true, `${width}px: photo is above the product information`);
      await page.locator("[data-pdp-plus]").click();
      await page.locator("[data-pdp-add]").click();
      await page.waitForFunction((id) => {
        const line = window.NissoOrderStore.readCart().find((item) => item.id === id);
        return Boolean(line && line.qty === 2);
      }, product.legacyId);
      assert.match(await page.locator("[data-pdp-add-label]").innerText(), /В корзине:\s*2/);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true, `${width}px overflow after add`);
      assert.equal(errors.length, 0, errors.join("; "));
    } finally {
      await context.close();
    }
  }
});
