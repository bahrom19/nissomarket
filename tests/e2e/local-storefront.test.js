"use strict";

const { before, after, test } = require("node:test");
const assert = require("node:assert/strict");
const { chromium } = require("playwright-core");

const { startApp } = require("../support/app-server");
const { openAdminClient } = require("../support/test-db");
const { TestHttpClient } = require("../support/http");
const fx = require("../support/fixtures");
const { dateInTimeZone } = require("../../delivery-slots");

let app;
let admin;
let browser;
let owner;
let category;
let customer;
const products = [];
const orders = [];
const cartTokens = [];

function chromePath() {
  const value = process.env.CHROME_PATH;
  if (!value) throw new Error("CHROME_PATH is required for test:e2e (headless Chromium executable)");
  return value;
}

function layout(page) {
  return page.evaluate(() => {
    const r = (sel) => {
      const el = document.querySelector(sel);
      if (!el) return null;
      const b = el.getBoundingClientRect();
      return { x: b.x, y: b.y, w: b.width, h: b.height, cy: b.y + b.height / 2, right: b.right };
    };
    return {
      logo: r(".header-inner .logo"),
      search: r(".header-inner [data-toggle-global-search]"),
      lang: r(".header-inner .lang-switch"),
      cart: r(".header-inner .cart-button"),
      menu: r(".header-inner .menu-button"),
      overflow: document.documentElement.scrollWidth > innerWidth + 1
    };
  });
}

async function counts(page) {
  return page.evaluate(() => ({
    slides: document.querySelectorAll("[data-promo-slider] .mk-slide").length,
    categories: document.querySelectorAll("[data-category-grid] .mk-category-tile").length,
    super: document.querySelectorAll("[data-superprice-grid] .product-card").length,
    popular: document.querySelectorAll("[data-popular-grid] .product-card").length,
    fresh: document.querySelectorAll("[data-new-grid] .product-card").length,
    recommend: document.querySelectorAll("[data-recommend-grid] .product-card").length
  }));
}

before(async () => {
  chromePath();
  admin = await openAdminClient();
  await fx.resetTestFixtures(admin);
  app = await startApp();
  owner = await fx.createUser(admin, { superAdmin: true, label: "e2e-owner" });
  category = await fx.createCategory(admin, "e2e");
  for (let i = 0; i < 12; i += 1) {
    const name = i === 0 ? "Тестовое молоко E2E" : `Синтетический товар E2E ${i}`;
    const product = await fx.createProduct(admin, { categoryId: category.id, name, priceMinor: 12345 + i * 100 });
    if (i < 6) {
      await admin.query("UPDATE public.products SET compare_at_price_minor=$1 WHERE id=$2", [product.priceMinor + 1000, product.id]);
    }
    products.push(product);
  }
  customer = await fx.createCustomer(admin, { label: "e2e customer" });
  for (let i = 0; i < 2; i += 1) {
    const info = await fx.createOrderViaApi(new TestHttpClient(app.base), admin, {
      product: products[i],
      customer,
      comment: `Synthetic E2E test order ${i}`
    });
    assert.equal(info.response.status, 201, JSON.stringify(info.response.body));
    cartTokens.push(info.cartToken);
    orders.push(info);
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

test("RU/KZ homepage renders all rails and search reaches catalog", async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  await page.goto(`${app.base}/?lang=ru`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(1200);
  const c = await counts(page);
  assert.equal(errors.length, 0, errors.join("; "));
  assert.ok(c.slides > 0, "banners");
  assert.ok(c.categories > 0, "categories");
  assert.ok(c.super > 0, "superprice");
  assert.ok(c.popular > 0, "popular");
  assert.ok(c.fresh > 0, "new");
  assert.ok(c.recommend > 0, "recommended");
  assert.equal(await page.locator("html").getAttribute("lang"), "ru");

  await page.locator('[data-lang="kz"]:visible').first().click();
  await page.waitForTimeout(250);
  assert.equal(await page.locator("html").getAttribute("lang"), "kk");

  await page.goto(`${app.base}/?lang=ru`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(900);
  await page.fill("[data-home-search]", "молок");
  await page.locator("[data-home-search-form]").evaluate((form) => form.requestSubmit());
  await page.waitForTimeout(700);
  assert.ok(page.url().includes("catalog.html") && page.url().includes("q="), page.url());
  assert.ok((await page.locator("[data-products-grid] .product-card").count()) > 0);
  await context.close();
});

test("mobile header controls are usable at 360/390/430 and language switching works", async () => {
  for (const width of [360, 390, 430]) {
    const context = await browser.newContext({ viewport: { width, height: 700 } });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(String(error)));
    await page.goto(`${app.base}/?lang=ru`, { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(700);
    const g = await layout(page);
    assert.equal(errors.length, 0, `${width}: ${errors.join("; ")}`);
    assert.equal(g.overflow, false, `${width}: ${JSON.stringify(g)}`);
    assert.ok(g.logo && g.search && g.lang && g.cart && g.menu, `${width}: controls visible`);
    assert.ok(g.search.h >= 38 && g.cart.h >= 38 && g.menu.h >= 38, `${width}: touch sizes`);
    await page.locator('[data-lang="kz"]:visible').first().click();
    await page.waitForTimeout(200);
    assert.equal(await page.locator("html").getAttribute("lang"), "kk", `${width}: language switch`);
    await context.close();
  }
});

test("admin login, order details, CSRF rejection and unauthenticated rejection", async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  await page.goto(`${app.base}/admin.html?lang=ru`, { waitUntil: "domcontentloaded" });
  await page.fill("#adminLogin", owner.email);
  await page.fill("#adminPassword", owner.password);
  await page.locator("[data-login-submit]").click();
  await page.waitForSelector("[data-admin-view]:not([hidden])");
  await page.goto(`${app.base}/admin-orders.html?lang=ru`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(900);

  const target = orders[0].order;
  const card = page.locator(`[data-admin-order="${target.id}"]`);
  assert.equal(await card.count(), 1);
  await card.click({ position: { x: 40, y: 20 } });
  await page.waitForTimeout(700);
  assert.equal(await page.locator("[data-order-modal].is-open").count(), 1);
  const detail = await page.locator("[data-order-modal]").innerText();
  assert.ok(detail.includes(target.number), "order number");
  assert.ok(detail.includes(customer.phone), "phone");
  assert.ok(detail.includes(products[0].name), "item name");
  assert.ok(detail.includes("Synthetic E2E test order 0"), "comment");
  assert.ok(detail.toLowerCase().includes("способ оплаты"), "payment method label");
  assert.ok(detail.includes("QR"), "payment method");
  assert.ok(detail.toLowerCase().includes("интервал доставки"), "delivery window label");
  assert.ok(detail.includes("09:00–11:00"), "delivery window");

  await admin.query("UPDATE public.orders SET payment_method=NULL, delivery_date=NULL, delivery_window_start=NULL, delivery_window_end=NULL WHERE id=$1", [orders[1].order.id]);
  await page.locator("[data-close-order].admin-close").click();
  await page.waitForFunction(() => {
    const modal = document.querySelector("[data-order-modal]");
    return Boolean(modal && !modal.classList.contains("is-open"));
  });
  const legacyCard = page.locator(`[data-admin-order="${orders[1].order.id}"]`);
  await legacyCard.click({ position: { x: 40, y: 20 } });
  await page.waitForTimeout(700);
  const legacyDetail = await page.locator("[data-order-modal]").innerText();
  assert.ok(legacyDetail.toLowerCase().includes("способ оплаты"), "legacy payment method label");
  assert.ok(legacyDetail.includes("Не указан"), "legacy payment method fallback");
  assert.ok(legacyDetail.includes("Не указано"), "legacy delivery window fallback");

  const csrfStatus = await page.evaluate(async (id) => {
    const response = await fetch(`/api/admin/orders/${id}/status`, {
      method: "PATCH",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", "X-Requested-With": "nissomarket-admin" },
      body: JSON.stringify({ status: "confirmed", reason: "E2E no-csrf check" })
    });
    return response.status;
  }, target.id);
  assert.equal(csrfStatus, 403);

  const anonymous = await browser.newContext();
  const anonymousPage = await anonymous.newPage();
  await anonymousPage.goto(`${app.base}/`, { waitUntil: "domcontentloaded" });
  const unauthStatus = await anonymousPage.evaluate(async (id) => {
    const response = await fetch(`/api/admin/orders/${id}`, { credentials: "same-origin" });
    return response.status;
  }, target.id);
  assert.equal(unauthStatus, 401);
  assert.equal(errors.length, 0, errors.join("; "));
  await anonymous.close();
  await context.close();
});


test("admin delivery workspace filters by date/status, separates pickup and legacy orders and opens the existing order card", async () => {
  const scheduled09 = await fx.createOrderViaApi(new TestHttpClient(app.base), admin, {
    product: products[0],
    customer,
    comment: "Delivery workspace 09"
  });
  const scheduled11 = await fx.createOrderViaApi(new TestHttpClient(app.base), admin, {
    product: products[1],
    customer,
    comment: "Delivery workspace 11"
  });
  const legacy = await fx.createOrderViaApi(new TestHttpClient(app.base), admin, {
    product: products[0],
    customer,
    comment: "Legacy delivery without interval"
  });
  const pickup = await fx.createOrderViaApi(new TestHttpClient(app.base), admin, {
    product: products[1],
    customer,
    method: "pickup",
    comment: "Pickup workspace"
  });
  for (const result of [scheduled09, scheduled11, legacy, pickup]) {
    assert.equal(result.response.status, 201, JSON.stringify(result.response.body));
    cartTokens.push(result.cartToken);
  }
  await admin.query("UPDATE public.orders SET delivery_date='2099-01-02', delivery_window_start='2099-01-02T04:00:00.000Z', delivery_window_end='2099-01-02T06:00:00.000Z' WHERE id=$1", [scheduled09.order.id]);
  await admin.query("UPDATE public.orders SET delivery_date='2099-01-02', delivery_window_start='2099-01-02T06:00:00.000Z', delivery_window_end='2099-01-02T08:00:00.000Z' WHERE id=$1", [scheduled11.order.id]);
  await admin.query("UPDATE public.orders SET delivery_date=NULL, delivery_window_start=NULL, delivery_window_end=NULL WHERE id=$1", [legacy.order.id]);
  const statusClient = new TestHttpClient(app.base);
  assert.equal((await statusClient.login(owner.email, owner.password)).status, 200);
  const statusUpdate = await statusClient.request(`/api/admin/orders/${scheduled09.order.id}/status`, {
    method: "PATCH",
    headers: statusClient.csrfHeaders(),
    body: { status: "confirmed", reason: "delivery workspace test" }
  });
  assert.equal(statusUpdate.status, 200, JSON.stringify(statusUpdate.body));

  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  try {
    await page.goto(`${app.base}/admin.html?lang=ru`, { waitUntil: "domcontentloaded" });
    await page.fill("#adminLogin", owner.email);
    await page.fill("#adminPassword", owner.password);
    await page.locator("[data-login-submit]").click();
    await page.waitForSelector("[data-admin-view]:not([hidden])");
    await page.goto(`${app.base}/admin-deliveries.html?lang=ru`, { waitUntil: "domcontentloaded" });
    await page.locator("[data-deliveries-app]").waitFor({ state: "visible" });
    assert.equal(await page.inputValue("[data-deliveries-date]"), dateInTimeZone(new Date(), "Asia/Almaty"));
    await page.fill("[data-deliveries-date]", "2099-01-02");
    await page.locator("[data-deliveries-date]").dispatchEvent("change");
    await page.waitForFunction(() => document.querySelectorAll("[data-delivery-list] .admin-delivery-card").length === 2);

    const scheduledIds = await page.locator("[data-delivery-list] .admin-delivery-card").evaluateAll((cards) => cards.map((card) => card.dataset.adminOrder));
    assert.deepEqual(scheduledIds, [scheduled09.order.id, scheduled11.order.id]);
    const firstCard = page.locator(`[data-delivery-list] [data-admin-order="${scheduled09.order.id}"]`);
    const firstText = await firstCard.innerText();
    assert.ok(firstText.includes(scheduled09.order.number), "order number");
    assert.ok(firstText.includes("09:00–11:00"), "delivery interval");
    assert.ok(firstText.includes(customer.name), "customer name");
    assert.ok(firstText.includes(customer.phone), "customer phone");
    assert.ok(firstText.includes("Synthetic test address, Satpayev"), "delivery address");
    assert.ok(firstText.includes(products[0].name), "order composition");
    assert.ok(firstText.includes("₸"), "order total");
    assert.ok(firstText.includes("Подтверждён"), "current status");

    assert.equal(await page.locator(`[data-delivery-list] [data-admin-order="${legacy.order.id}"]`).count(), 0);
    assert.equal(await page.locator(`[data-legacy-delivery-list] [data-admin-order="${legacy.order.id}"]`).count(), 1);
    assert.equal(await page.locator(`[data-delivery-list] [data-admin-order="${pickup.order.id}"]`).count(), 0);
    assert.equal(await page.locator(`[data-pickup-list] [data-admin-order="${pickup.order.id}"]`).count(), 1);

    await page.selectOption("[data-deliveries-status]", "confirmed");
    assert.equal(await page.locator("[data-delivery-list] .admin-delivery-card").count(), 1);
    assert.equal(await page.locator(`[data-delivery-list] [data-admin-order="${scheduled09.order.id}"]`).count(), 1);
    await page.selectOption("[data-deliveries-status]", "");

    await firstCard.locator("[data-order-open]").click();
    await page.locator("[data-order-modal].is-open").waitFor({ state: "visible" });
    await page.waitForFunction(() => document.querySelector("[data-order-detail]")?.textContent.includes("Delivery workspace 09"));
    const detail = await page.locator("[data-order-modal]").innerText();
    assert.ok(detail.includes(scheduled09.order.number), "existing order card");
    assert.ok(detail.includes("09:00–11:00"), "existing order card interval");
    assert.ok(detail.includes(products[0].name), "existing order card item");
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("admin delivery workspace loads all order pages before date filtering", async () => {
  const prefix = "page-e2e-" + Date.now();
  const date = "2099-01-07";
  await admin.query(
    `INSERT INTO public.orders(
       store_id,order_number,customer_id,fulfillment_type,locale,currency,
       subtotal_minor,discount_minor,delivery_minor,total_minor,item_count,
       customer_name,customer_phone,delivery_address,idempotency_key,
       delivery_date,delivery_window_start,delivery_window_end)
     SELECT $1, $2 || '-' || lpad(g::text,4,'0'), $3, 'delivery','ru','KZT',
            1000,0,0,1000,0,$4,$5,'{"address":"Bulk workspace address"}'::jsonb,
            $2 || '-key-' || lpad(g::text,4,'0'), $6::date,
            ($6::date + time '09:00') AT TIME ZONE 'Asia/Almaty',
            ($6::date + time '11:00') AT TIME ZONE 'Asia/Almaty'
       FROM generate_series(1,205) AS g`,
    [fx.STORE_ID, prefix, customer.id, customer.name, customer.phone, date]
  );
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  try {
    await page.goto(`${app.base}/admin.html?lang=ru`, { waitUntil: "domcontentloaded" });
    await page.fill("#adminLogin", owner.email);
    await page.fill("#adminPassword", owner.password);
    await page.locator("[data-login-submit]").click();
    await page.waitForSelector("[data-admin-view]:not([hidden])");
    await page.goto(`${app.base}/admin-deliveries.html?lang=ru`, { waitUntil: "domcontentloaded" });
    await page.locator("[data-deliveries-app]").waitFor({ state: "visible" });
    await page.fill("[data-deliveries-date]", date);
    await page.locator("[data-deliveries-date]").dispatchEvent("change");
    await page.waitForFunction(() => document.querySelectorAll("[data-delivery-list] .admin-delivery-card").length === 205);
    assert.equal(await page.locator("[data-delivery-count]").innerText(), "205");
  } finally {
    await context.close();
  }
});

test("admin customers page lists, searches and opens customer cards with order history", async () => {
  const registered = await fx.createCustomer(admin, { label: "e2e-admin-customer" });
  await admin.query(
    `INSERT INTO public.customer_accounts(customer_id,password_hash,phone_verified_at,display_name,status)
     VALUES ($1,'synthetic-e2e-customer-hash',now(),'Registered E2E Customer','active')`,
    [registered.id]
  );
  const historyCustomer = await fx.createCustomer(admin, { label: "e2e-admin-history" });
  const historyOrder = await fx.createOrderViaApi(new TestHttpClient(app.base), admin, {
    product: products[0],
    customer: historyCustomer,
    comment: "Customer admin history order"
  });
  assert.equal(historyOrder.response.status, 201, JSON.stringify(historyOrder.response.body));
  cartTokens.push(historyOrder.cartToken);

  const statusClient = new TestHttpClient(app.base);
  assert.equal((await statusClient.login(owner.email, owner.password)).status, 200);
  for (const status of ["confirmed", "preparing", "ready", "completed"]) {
    const changed = await statusClient.request(`/api/admin/orders/${historyOrder.order.id}/status`, {
      method: "PATCH",
      headers: statusClient.csrfHeaders(),
      body: { status, reason: "customer admin test" }
    });
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
  }

  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  try {
    await page.goto(`${app.base}/admin.html?lang=ru`, { waitUntil: "domcontentloaded" });
    await page.fill("#adminLogin", owner.email);
    await page.fill("#adminPassword", owner.password);
    await page.locator("[data-login-submit]").click();
    await page.waitForSelector("[data-admin-view]:not([hidden])");
    await page.goto(`${app.base}/admin-customers.html?lang=ru`, { waitUntil: "domcontentloaded" });
    await page.locator("[data-customers-app]").waitFor({ state: "visible" });
    await page.fill("[data-customers-search]", "e2e-admin-customer");
    await page.waitForFunction(() => document.querySelectorAll("[data-customer-row]").length === 1);
    const registeredRow = page.locator(`[data-customer-row="${registered.id}"]`);
    assert.equal(await registeredRow.count(), 1);
    assert.match(await registeredRow.innerText(), /Registered E2E Customer/);

    await registeredRow.locator("[data-customer-open]").first().click();
    await page.locator("[data-customer-modal].is-open").waitFor({ state: "visible" });
    await page.waitForFunction(() => document.querySelector("[data-customer-detail]")?.textContent.includes("Registered E2E Customer"));
    const registeredDetail = await page.locator("[data-customer-detail]").innerText();
    assert.match(registeredDetail, /Зарегистрирован/);
    assert.match(registeredDetail, /Заказов\s+0/i);
    assert.match(registeredDetail, /Заказов пока нет/);
    await page.locator("[data-customer-modal] [data-close-customer].admin-close").click();
    await page.waitForFunction(() => !document.querySelector("[data-customer-modal]").classList.contains("is-open"));

    await page.fill("[data-customers-search]", historyCustomer.phone);
    await page.waitForFunction((id) => Boolean(document.querySelector(`[data-customer-row="${id}"]`)), historyCustomer.id);
    const guestRow = page.locator(`[data-customer-row="${historyCustomer.id}"]`);
    assert.equal(await guestRow.count(), 1);
    assert.match(await guestRow.innerText(), /Гость/);
    await guestRow.locator("[data-customer-open]").first().click();
    await page.locator("[data-customer-modal].is-open").waitFor({ state: "visible" });
    await page.waitForFunction(() => document.querySelector("[data-customer-detail]")?.textContent.includes("Synthetic e2e-admin-history"));
    const guestDetail = await page.locator("[data-customer-detail]").innerText();
    assert.match(guestDetail, /Заказов\s+1/i);
    assert.match(guestDetail, /Завершённых\s+1/i);
    assert.match(guestDetail, /История заказов/);
    const historyOrderButton = page.locator("[data-customer-order-open]").filter({ hasText: historyOrder.order.number });
    assert.equal(await historyOrderButton.count(), 1);
    await historyOrderButton.click();
    await page.locator("[data-order-modal].is-open").waitFor({ state: "visible" });
    await page.waitForFunction((number) => document.querySelector("[data-order-modal]")?.textContent.includes(number), historyOrder.order.number);
    const orderModal = await page.locator("[data-order-modal]").innerText();
    assert.ok(orderModal.includes(historyOrder.order.number), "existing order card opens");
    assert.ok(orderModal.includes(products[0].name), "existing order card item");
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("Inter is used across storefront and admin with Latin, Cyrillic and Kazakh coverage", async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  try {
    await page.goto(`${app.base}/index.html?lang=ru`, { waitUntil: "domcontentloaded" });
    const storefront = await page.evaluate(async () => {
      await document.fonts.ready;
      const font = (text) => document.fonts.load('16px Inter', text).then((faces) => faces.length);
      return {
        body: getComputedStyle(document.body).fontFamily,
        heading: getComputedStyle(document.querySelector(".section-title")).fontFamily,
        latin: await font("Nissomarket"),
        cyrillic: await font("Сатпаев"),
        kazakh: await font("Әғқңөұүһі"),
        interFaces: Array.from(document.fonts).filter((face) => face.family.replace(/["']/g, "") === "Inter").length
      };
    });
    assert.match(storefront.body, /Inter/);
    assert.match(storefront.heading, /Inter/);
    assert.ok(storefront.latin > 0, "Inter Latin face loads");
    assert.ok(storefront.cyrillic > 0, "Inter Cyrillic face loads");
    assert.ok(storefront.kazakh > 0, "Inter Kazakh face loads");
    assert.ok(storefront.interFaces > 0, "Inter font faces are registered");

    await page.goto(`${app.base}/admin.html?lang=ru`, { waitUntil: "domcontentloaded" });
    const admin = await page.evaluate(async () => {
      await document.fonts.ready;
      return {
        body: getComputedStyle(document.body).fontFamily,
        heading: document.querySelector(".admin-login-copy h1")
          ? getComputedStyle(document.querySelector(".admin-login-copy h1")).fontFamily
          : ""
      };
    });
    assert.match(admin.body, /Inter/);
    if (admin.heading) assert.match(admin.heading, /Inter/);
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("homepage rails honor explicit product settings and keep legacy fallback", async () => {
  await admin.query(
    "UPDATE public.products SET metadata = COALESCE(metadata,'{}'::jsonb) || jsonb_build_object('homeSections',$1::jsonb,'homeOrder',$2::int) WHERE id=$3",
    [JSON.stringify(["superprice", "popular", "new", "recommended"]), 1, products[11].id]
  );
  await admin.query(
    "UPDATE public.products SET metadata = COALESCE(metadata,'{}'::jsonb) || jsonb_build_object('homeSections',$1::jsonb,'homeOrder',$2::int) WHERE id=$3",
    [JSON.stringify(["popular"]), 2, products[10].id]
  );
  await admin.query(
    "UPDATE public.products SET metadata = COALESCE(metadata,'{}'::jsonb) || '{\"homeSections\":[]}'::jsonb WHERE id=$1",
    [products[0].id]
  );
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  try {
    await page.goto(`${app.base}/?lang=ru`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction((id) => Boolean(document.querySelector(`[data-superprice-grid] [data-mk-product="${id}"]`)), products[11].legacyId);
    const ids = async (selector) => page.locator(`${selector} [data-mk-product]`).evaluateAll((cards) =>
      cards.map((card) => card.dataset.mkProduct));
    const sections = {
      superprice: await ids("[data-superprice-grid]"),
      popular: await ids("[data-popular-grid]"),
      fresh: await ids("[data-new-grid]"),
      recommended: await ids("[data-recommend-grid]")
    };
    for (const [section, list] of Object.entries(sections)) {
      assert.ok(list.includes(products[11].legacyId), `${section}: explicit product is included`);
      assert.equal(list.includes(products[0].legacyId), false, `${section}: explicit empty product is excluded`);
    }
    assert.deepEqual(sections.popular.slice(0, 2), [products[11].legacyId, products[10].legacyId],
      "popular: explicit homeOrder sorts selected products first");
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("admin product form exposes and saves home page placement", async () => {
  const formCategory = await fx.createCategory(admin, "home-form");
  await admin.query(
    "UPDATE public.category_translations SET name=$1 WHERE category_id=$2 AND locale='ru'",
    ["Овощи, фрукты, зелень", formCategory.id]
  );
  const formProduct = await fx.createProduct(admin, {
    categoryId: formCategory.id,
    name: "Synthetic form home product",
    priceMinor: 32100,
    image: "assets/img/tomatoes.jpg"
  });
  await admin.query(
    "UPDATE public.products SET metadata=$1::jsonb WHERE id=$2",
    [JSON.stringify({ homeSections: ["popular"], homeOrder: 5, otherKey: "keep-form" }), formProduct.id]
  );
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  try {
    await page.goto(`${app.base}/admin.html?lang=ru`, { waitUntil: "domcontentloaded" });
    await page.fill("#adminLogin", owner.email);
    await page.fill("#adminPassword", owner.password);
    await page.click("[data-login-submit]");
    await page.waitForSelector("[data-admin-view]:not([hidden])");
    await page.locator(`[data-edit="${formProduct.legacyId}"]`).click();
    await page.locator("[data-form-modal].is-open").waitFor({ state: "visible" });
    assert.equal(await page.locator('[data-home-sections] input[value="popular"]').isChecked(), true);
    assert.equal(await page.locator('[data-home-sections] input[value="superprice"]').isChecked(), false);
    assert.equal(await page.inputValue("#productHomeOrder"), "5");
    await page.uncheck('[data-home-sections] input[value="popular"]');
    await page.check('[data-home-sections] input[value="superprice"]');
    await page.check('[data-home-sections] input[value="recommended"]');
    await page.fill("#productHomeOrder", "9");
    await page.click("[data-save-product]");
    await page.waitForFunction(() => {
      const modal = document.querySelector("[data-form-modal]");
      const error = document.querySelector("[data-form-error]");
      return !modal.classList.contains("is-open") || (error && !error.hidden);
    }, null, { timeout: 10000 });
    const formError = await page.locator("[data-form-error]").innerText();
    assert.equal(await page.locator("[data-form-modal]").evaluate((el) => el.classList.contains("is-open")), false, formError);
    const metadata = (await admin.query("SELECT metadata FROM public.products WHERE id=$1", [formProduct.id])).rows[0].metadata;
    assert.deepEqual(metadata.homeSections, ["superprice", "recommended"]);
    assert.equal(metadata.homeOrder, 9);
    assert.equal(metadata.otherKey, "keep-form");
  } finally {
    await context.close();
  }
  assert.equal(errors.length, 0, errors.join("; "));
});

test("admin categories page creates, renames, reorders and toggles visibility", async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  try {
    await page.goto(`${app.base}/admin.html?lang=ru`, { waitUntil: "domcontentloaded" });
    await page.fill("#adminLogin", owner.email);
    await page.fill("#adminPassword", owner.password);
    await page.click("[data-login-submit]");
    await page.waitForSelector("[data-admin-view]:not([hidden])");
    await page.goto(`${app.base}/admin-categories.html?lang=ru`, { waitUntil: "domcontentloaded" });
    await page.locator("[data-categories-app]:not([hidden])").waitFor({ state: "visible" });

    const name = `Синтетическая категория UI ${fx.uid("cat")}`;
    await page.fill('[data-category-create] input[name="name"]', name);
    await page.fill('[data-category-create] input[name="sortOrder"]', "5");
    await page.click('[data-category-create] button[type="submit"]');
    await page.waitForFunction((value) =>
      Array.from(document.querySelectorAll("[data-category-name]")).some((input) => input.value === value), name);
    const categories = (await page.evaluate(async () => (await fetch("/api/admin/categories")).json())).categories;
    const created = categories.find((category) => category.name === name);
    assert.ok(created, "category API contains the new category");

    let row = page.locator(`[data-category-row="${created.id}"]`);
    const renamed = `${name} переименована`;
    await row.locator("[data-category-name]").fill(renamed);
    await row.locator("[data-category-show-home]").uncheck();
    await row.locator("[data-category-active]").uncheck();
    await row.locator("[data-category-save]").click();
    await page.waitForFunction(() => document.querySelector("[data-categories-status]")?.textContent.includes("Категория сохранена"));
    let updated = (await page.evaluate(async () => (await fetch("/api/admin/categories")).json())).categories
      .find((category) => category.id === created.id);
    assert.equal(updated.name, renamed);
    assert.equal(updated.showOnHome, false);
    assert.equal(updated.isActive, false);

    row = page.locator(`[data-category-row="${created.id}"]`);
    await row.locator("[data-category-active]").check();
    await row.locator("[data-category-save]").click();
    await page.waitForFunction(() => document.querySelector("[data-categories-status]")?.textContent.includes("Категория сохранена"));
    updated = (await page.evaluate(async () => (await fetch("/api/admin/categories")).json())).categories
      .find((category) => category.id === created.id);
    assert.equal(updated.isActive, true);

    await page.goto(`${app.base}/admin.html?lang=ru`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector("[data-admin-view]:not([hidden])");
    await page.waitForFunction((code) => Boolean(document.querySelector(`#productCategory option[value="${code}"]`)), created.code);
    assert.equal(await page.locator(`#productCategory option[value="${created.code}"]`).count(), 1);
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("home and catalog follow category order, show_on_home and is_active", async () => {
  const suffix = fx.uid("homecat");
  const catA = await fx.createCategory(admin, "home-order-a");
  const catB = await fx.createCategory(admin, "home-order-b");
  const nameA = `Синтетическая категория A ${suffix}`;
  const nameB = `Синтетическая категория B ${suffix}`;
  await admin.query("UPDATE public.category_translations SET name=$1 WHERE category_id=$2 AND locale='ru'", [nameA, catA.id]);
  await admin.query("UPDATE public.category_translations SET name=$1 WHERE category_id=$2 AND locale='ru'", [nameB, catB.id]);
  const productA = await fx.createProduct(admin, { categoryId: catA.id, name: `Synthetic category A product ${suffix}` });
  await fx.createProduct(admin, { categoryId: catB.id, name: `Synthetic category B product ${suffix}` });
  await admin.query(
    "UPDATE public.categories SET sort_order=1, show_on_home=false, is_active=true WHERE id=$1", [catA.id]
  );
  await admin.query(
    "UPDATE public.categories SET sort_order=2, show_on_home=true, is_active=true WHERE id=$1", [catB.id]
  );
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  const homeNames = async () => page.locator("[data-category-grid] [data-mk-category]").evaluateAll((tiles) =>
    tiles.map((tile) => tile.dataset.mkCategory));
  try {
    await page.goto(`${app.base}/?lang=ru`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction((name) =>
      Array.from(document.querySelectorAll("[data-category-grid] [data-mk-category]")).some((tile) => tile.dataset.mkCategory === name), nameB);
    let names = await homeNames();
    assert.ok(names.includes(nameB), "show_on_home=true category appears on home");
    assert.equal(names.includes(nameA), false, "show_on_home=false category is hidden from home");

    await admin.query("UPDATE public.categories SET show_on_home=true WHERE id=$1", [catA.id]);
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForFunction((name) =>
      Array.from(document.querySelectorAll("[data-category-grid] [data-mk-category]")).some((tile) => tile.dataset.mkCategory === name), nameA);
    names = await homeNames();
    assert.ok(names.indexOf(nameA) < names.indexOf(nameB), "category order follows sort_order");

    await admin.query("UPDATE public.categories SET show_on_home=false WHERE id=$1", [catA.id]);
    await page.goto(`${app.base}/catalog.html?lang=ru`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction((name) =>
      Array.from(document.querySelectorAll("[data-category-filter] option")).some((option) => option.value === name), nameA);
    assert.equal(await page.locator(`[data-category-filter] option[value="${nameA}"]`).count(), 1,
      "show_on_home=false category remains available in catalog");
    const catalogOrder = await page.locator("[data-category-filter] option").evaluateAll((options) =>
      options.map((option) => option.value));
    assert.ok(catalogOrder.indexOf(nameA) < catalogOrder.indexOf(nameB),
      "catalog category filter follows sort_order");

    await admin.query("UPDATE public.categories SET is_active=false WHERE id=$1", [catA.id]);
    const publicProducts = await new TestHttpClient(app.base).request("/api/products");
    assert.equal(publicProducts.body.products.some((product) => product.id === productA.legacyId), false,
      "inactive category products leave the public catalog");
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForFunction((name) =>
      Array.from(document.querySelectorAll("[data-category-filter] option")).some((option) => option.value === name), nameB);
    assert.equal(await page.locator(`[data-category-filter] option[value="${nameA}"]`).count(), 0,
      "inactive category is unavailable in product category selection");

    await admin.query("UPDATE public.categories SET is_active=true, show_on_home=true WHERE id=$1", [catA.id]);
    await page.goto(`${app.base}/?lang=ru`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction((name) =>
      Array.from(document.querySelectorAll("[data-category-grid] [data-mk-category]")).some((tile) => tile.dataset.mkCategory === name), nameA);
    assert.equal(await page.locator(`[data-category-grid] [data-mk-category="${nameA}"]`).count(), 1,
      "reactivated category returns to home");
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("empty categories are hidden from home even with show_on_home enabled", async () => {
  const category = await fx.createCategory(admin, "empty-home");
  const name = `Пустая категория ${fx.uid("home-empty")}`;
  await admin.query("UPDATE public.category_translations SET name=$1 WHERE category_id=$2 AND locale='ru'", [name, category.id]);
  await admin.query(
    "UPDATE public.categories SET show_on_home=true, is_active=true, sort_order=3 WHERE id=$1", [category.id]
  );
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  const homeNames = async () => page.locator("[data-category-grid] [data-mk-category]").evaluateAll((tiles) =>
    tiles.map((tile) => tile.dataset.mkCategory));
  try {
    await page.goto(`${app.base}/?lang=ru`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction((value) => Boolean(
      window.NissoCategories && window.NissoCategories.get() &&
      window.NissoCategories.get().some((item) => item.name === value)
    ), name);
    await page.locator("[data-category-grid] [data-mk-category]").first().waitFor({ state: "visible" });
    let names = await homeNames();
    assert.equal(names.includes(name), false, "empty category is not shown on home");

    await fx.createProduct(admin, { categoryId: category.id, name: `Synthetic empty category product ${fx.uid("empty")}` });
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForFunction((value) =>
      Array.from(document.querySelectorAll("[data-category-grid] [data-mk-category]")).some((tile) => tile.dataset.mkCategory === value), name);
    names = await homeNames();
    assert.ok(names.includes(name), "category appears after receiving an active product");
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("catalog search handles partial names, case, whitespace, suggestions, empty state and cart", async () => {
  const searchProduct = await fx.createProduct(admin, {
    categoryId: category.id,
    name: "Поисковая Ягода 500",
    priceMinor: 9900,
    image: "assets/img/avocado.jpg"
  });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  const waitForCards = (count) => page.waitForFunction((n) =>
    document.querySelectorAll("[data-products-grid] .product-card").length === n, count);
  try {
    await page.goto(`${app.base}/catalog.html?lang=ru`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction((id) => Boolean(
      window.NissoStore && window.NissoStore.getProducts().some((product) => product.id === id)
    ), searchProduct.legacyId);

    const input = page.locator("[data-search]");
    await input.fill("поисковая ягода 500");
    await waitForCards(1);
    assert.match(await page.locator("[data-products-grid]").innerText(), /Поисковая Ягода 500/);

    await input.fill("   ПОИСКОВАЯ    ЯГОД ");
    await page.waitForTimeout(200);
    await waitForCards(1);
    const suggestion = page.locator(".catalog-search-combobox [data-search-suggestions] [data-search-suggestion]").first();
    await suggestion.waitFor({ state: "visible" });
    assert.equal(await page.locator(".catalog-search-combobox [data-search-suggestions] [data-search-suggestion]").count(), 1);
    const suggestionText = (await suggestion.innerText()).replace(/\u00a0/g, " ");
    assert.match(suggestionText, /Поисковая Ягода 500/);
    assert.match(suggestionText, /99\s*₸/);
    assert.match(await suggestion.locator("img").getAttribute("src"), /assets\/img\/avocado\.jpg/);

    await suggestion.click();
    await page.locator("[data-product-modal].is-open").waitFor({ state: "visible" });
    assert.match(await page.locator("[data-product-name]").innerText(), /Поисковая Ягода 500/);
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => !document.querySelector("[data-product-modal]").classList.contains("is-open"));
    assert.equal(await input.inputValue(), "   ПОИСКОВАЯ    ЯГОД ");

    await input.fill("совсем нет такого товара");
    await page.locator("[data-catalog-empty]").waitFor({ state: "visible" });
    assert.equal(await page.locator("[data-catalog-empty] h3").innerText(), "Ничего не нашлось");
    assert.match(await page.locator("[data-catalog-empty] p").innerText(), /Попробуйте другой запрос/);
    assert.match(await page.locator("[data-catalog-empty] [data-reset-filters]").innerText(), /Очистить поиск/);
    assert.match((await page.locator(".catalog-search-combobox [data-search-suggestions]").innerText()).replace(/\u00a0/g, " "), /Ничего не нашлось/);

    await page.locator("[data-search-clear]").click();
    await page.waitForFunction(() => document.querySelector("[data-search]").value === "");
    await page.locator("[data-catalog-empty]").waitFor({ state: "hidden" });
    await page.locator(".catalog-search-combobox [data-search-suggestions]").waitFor({ state: "hidden" });
    assert.ok((await page.locator("[data-products-grid] .product-card").count()) > 1);

    await page.selectOption("[data-catalog-sort]", "price-asc");
    await page.waitForTimeout(150);
    const prices = await page.locator("[data-products-grid] .product-price-row > span:first-child").evaluateAll((els) =>
      els.map((el) => Number(el.textContent.replace(/[^\d]/g, ""))));
    assert.ok(prices.length > 1);
    assert.deepEqual(prices, [...prices].sort((left, right) => left - right));

    await page.locator(`[data-quick-add="${searchProduct.legacyId}"]`).click();
    await page.waitForFunction((id) =>
      window.NissoOrderStore.readCart().some((line) => line.id === id), searchProduct.legacyId);
    assert.equal(await page.evaluate((id) =>
      window.NissoOrderStore.readCart().some((line) => line.id === id), searchProduct.legacyId), true);
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("home search suggestions show photo, name and price and open the product", async () => {
  const searchProduct = await fx.createProduct(admin, {
    categoryId: category.id,
    name: `Домашняя Ягода ${fx.uid("home-search")}`,
    priceMinor: 7700,
    image: "assets/img/bananas.jpg"
  });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  try {
    await page.goto(`${app.base}/?lang=ru`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction((id) => Boolean(
      window.NissoStore && window.NissoStore.getProducts().some((product) => product.id === id)
    ), searchProduct.legacyId);
    await page.fill("[data-home-search]", "домашняя");
    const suggestion = page.locator(".mk-search-combobox [data-search-suggestions] [data-search-suggestion]").first();
    await suggestion.waitFor({ state: "visible" });
    assert.equal(await page.locator(".mk-search-combobox [data-search-suggestions] [data-search-suggestion]").count(), 1);
    const text = (await suggestion.innerText()).replace(/\u00a0/g, " ");
    assert.match(text, /Домашняя Ягода/);
    assert.match(text, /77\s*₸/);
    assert.match(await suggestion.locator("img").getAttribute("src"), /assets\/img\/bananas\.jpg/);
    await suggestion.click();
    await page.locator("[data-product-modal].is-open").waitFor({ state: "visible" });
    assert.match(await page.locator("[data-product-name]").innerText(), /Домашняя Ягода/);
    assert.equal(page.url().includes("catalog.html"), false, "suggestion stays on the home page");
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => !document.querySelector("[data-product-modal]").classList.contains("is-open"));
    assert.equal(await page.locator("[data-home-search]").inputValue(), "домашняя");
    await page.fill("[data-home-search]", "совсем нет такого");
    await page.waitForFunction(() => {
      const panel = document.querySelector(".mk-search-combobox [data-search-suggestions]");
      return panel && !panel.hidden && /Ничего не нашлось/.test(panel.textContent);
    });
    await page.locator("[data-home-search-clear]").click();
    await page.waitForFunction(() => document.querySelector("[data-home-search]").value === "");
    await page.locator(".mk-search-combobox [data-search-suggestions]").waitFor({ state: "hidden" });
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("header search shows suggestions on home and keeps catalog filtering in sync", async () => {
  const searchProduct = await fx.createProduct(admin, {
    categoryId: category.id,
    name: `Шапка Поисковая ${fx.uid("header-search")}`,
    priceMinor: 5500,
    image: "assets/img/coffee.jpg"
  });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  try {
    await page.goto(`${app.base}/?lang=ru`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction((id) => Boolean(
      window.NissoStore && window.NissoStore.getProducts().some((product) => product.id === id)
    ), searchProduct.legacyId);
    await page.fill("[data-global-search]", "шапка");
    const headerPanel = page.locator(".header-search [data-search-suggestions]");
    const headerSuggestion = headerPanel.locator("[data-search-suggestion]").first();
    await headerSuggestion.waitFor({ state: "visible" });
    assert.equal(await headerPanel.locator("[data-search-suggestion]").count(), 1);
    const headerText = (await headerSuggestion.innerText()).replace(/\u00a0/g, " ");
    assert.match(headerText, /Шапка Поисковая/);
    assert.match(headerText, /55\s*₸/);
    assert.equal(await page.locator(".mk-search-combobox [data-search-suggestions]").isHidden(), true);
    await headerSuggestion.click();
    await page.locator("[data-product-modal].is-open").waitFor({ state: "visible" });
    assert.match(await page.locator("[data-product-name]").innerText(), /Шапка Поисковая/);
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => !document.querySelector("[data-product-modal]").classList.contains("is-open"));
    assert.equal(await page.locator("[data-global-search]").inputValue(), "шапка");

    await page.goto(`${app.base}/catalog.html?lang=ru`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction((id) => Boolean(
      window.NissoStore && window.NissoStore.getProducts().some((product) => product.id === id)
    ), searchProduct.legacyId);
    await page.fill("[data-global-search]", "шапка");
    await headerPanel.locator("[data-search-suggestion]").first().waitFor({ state: "visible" });
    await page.waitForFunction(() => document.querySelectorAll("[data-products-grid] .product-card").length === 1);
    assert.equal(await page.locator("[data-search]").inputValue(), "шапка");
    assert.equal(await page.locator(".catalog-search-combobox [data-search-suggestions]").isHidden(), true);
    await page.locator("[data-global-search-clear]").click();
    await page.waitForFunction(() => document.querySelector("[data-global-search]").value === "" &&
      document.querySelector("[data-search]").value === "");
    await headerPanel.waitFor({ state: "hidden" });
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("search finds products by filled Kazakh name and description", async () => {
  const searchProduct = await fx.createProduct(admin, {
    categoryId: category.id,
    name: "Казахский Поисковый Товар",
    priceMinor: 8800,
    image: "assets/img/honey.jpg"
  });
  await admin.query(
    "UPDATE public.product_translations SET name=$1, description=$2 WHERE product_id=$3 AND locale='kk'",
    ["Көктемгі Алма Ағашы", "Тәтті Жеміс Сипаттамасы", searchProduct.id]
  );
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  const assertOneResult = async (query) => {
    await page.fill("[data-search]", query);
    await page.waitForTimeout(300);
    assert.equal(await page.locator("[data-products-grid] .product-card").count(), 1, query);
    const suggestion = page.locator(".catalog-search-combobox .search-suggestion-title").first();
    await suggestion.waitFor({ state: "visible" });
    assert.equal(await suggestion.innerText(), "Көктемгі Алма Ағашы", query);
    assert.match(await page.locator("[data-products-grid]").innerText(), /Көктемгі Алма Ағашы/, query);
  };
  try {
    await page.goto(`${app.base}/catalog.html?lang=kz`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction((id) => Boolean(
      window.NissoStore && window.NissoStore.isSearchReady() &&
      window.NissoStore.getSearchProducts().some((product) => product.id === id)
    ), searchProduct.legacyId);
    await assertOneResult("көктемгі алма ағашы");
    await assertOneResult("тәтті жеміс сипаттамасы");
    await assertOneResult("казахский поисковый товар");
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("search suggestions wait for public products instead of using static fallback", async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  let releaseProducts;
  const productsGate = new Promise((resolve) => { releaseProducts = resolve; });
  await page.route("**/api/products", async (route) => {
    await productsGate;
    await route.continue();
  });
  try {
    await page.goto(`${app.base}/catalog.html?lang=ru&q=${encodeURIComponent("молок")}`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => document.querySelector("[data-search]")?.value === "молок");
    await page.locator("[data-search]").click();
    await page.waitForTimeout(250);
    assert.equal(await page.locator(".catalog-search-combobox [data-search-suggestions]").isHidden(), true);
    assert.equal(await page.locator(".catalog-search-combobox [data-search-suggestion]").count(), 0);
    assert.equal(await page.evaluate(() => window.NissoStore.isSearchReady()), false);
    releaseProducts();
    await page.waitForFunction(() => Boolean(window.NissoStore && window.NissoStore.isSearchReady()));
    const suggestion = page.locator(".catalog-search-combobox [data-search-suggestion]").first();
    await suggestion.waitFor({ state: "visible" });
    assert.match(await suggestion.innerText(), /Тестовое молоко E2E/);
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    releaseProducts();
    await context.close();
  }
});

test("search suggestions exclude archived and inactive-category products", async () => {
  const activeCategory = await fx.createCategory(admin, "search-active");
  const inactiveCategory = await fx.createCategory(admin, "search-inactive");
  await admin.query("UPDATE public.categories SET is_active=false WHERE id=$1", [inactiveCategory.id]);
  const archived = await fx.createProduct(admin, {
    categoryId: activeCategory.id,
    name: "Архивный Поисковый Товар"
  });
  await admin.query("UPDATE public.products SET status='archived' WHERE id=$1", [archived.id]);
  const inactiveCategoryProduct = await fx.createProduct(admin, {
    categoryId: inactiveCategory.id,
    name: "Скрытый Поисковый Товар"
  });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  try {
    await page.goto(`${app.base}/catalog.html?lang=ru`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => Boolean(window.NissoStore && window.NissoStore.isSearchReady()));
    const storeNames = await page.evaluate(() => window.NissoStore.getSearchProducts().map((product) => product.name));
    assert.equal(storeNames.includes(archived.name), false);
    assert.equal(storeNames.includes(inactiveCategoryProduct.name), false);
    for (const query of ["архивный поисковый товар", "скрытый поисковый товар"]) {
      await page.fill("[data-search]", query);
      await page.waitForTimeout(300);
      assert.equal(await page.locator(".catalog-search-combobox [data-search-suggestion]").count(), 0, query);
      assert.equal(await page.locator("[data-products-grid] .product-card").count(), 0, query);
      assert.equal(await page.locator("[data-catalog-empty]").isVisible(), true, query);
    }
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("search suggestions remain usable on mobile catalog and home", async () => {
  const searchProduct = await fx.createProduct(admin, {
    categoryId: category.id,
    name: `Мобильная Ягода ${fx.uid("mobile-search")}`,
    priceMinor: 6600,
    image: "assets/img/cheese.jpg"
  });
  const checkPanel = async (page, root) => {
    const panel = page.locator(`${root} [data-search-suggestions]`);
    await panel.waitFor({ state: "visible" });
    const panelBox = await panel.boundingBox();
    const optionBox = await page.locator(`${root} [data-search-suggestion]`).first().boundingBox();
    assert.ok(panelBox, "suggestion panel is rendered");
    assert.ok(optionBox, "suggestion option is rendered");
    assert.ok(panelBox.x >= 0 && panelBox.x + panelBox.width <= 361, "suggestions fit the mobile viewport");
    assert.ok(optionBox.height >= 44, "suggestion keeps a comfortable touch target");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true);
  };
  for (const pageName of ["catalog", "home"]) {
    const context = await browser.newContext({ viewport: { width: 360, height: 780 } });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(String(error)));
    try {
      const url = pageName === "catalog" ? `${app.base}/catalog.html?lang=ru` : `${app.base}/?lang=ru`;
      await page.goto(url, { waitUntil: "domcontentloaded" });
      await page.waitForFunction((id) => Boolean(
        window.NissoStore && window.NissoStore.getProducts().some((product) => product.id === id)
      ), searchProduct.legacyId);
      const root = pageName === "catalog" ? ".catalog-search-combobox" : ".mk-search-combobox";
      await page.fill(pageName === "catalog" ? "[data-search]" : "[data-home-search]", "мобильная");
      await checkPanel(page, root);
      await page.locator(`${root} [data-search-suggestion]`).first().click();
      await page.locator("[data-product-modal].is-open").waitFor({ state: "visible" });
      assert.match(await page.locator("[data-product-name]").innerText(), /Мобильная Ягода/);
      assert.equal(errors.length, 0, errors.join("; "));
    } finally {
      await context.close();
    }
  }
});

test("catalog sorting, filters, active chips and URL state work together", async () => {
  const filterCategory = await fx.createCategory(admin, "filters-242");
  const categoryName = "Каталог Фильтры";
  await admin.query("UPDATE public.category_translations SET name=$1 WHERE category_id=$2", [categoryName, filterCategory.id]);
  const apple = await fx.createProduct(admin, { categoryId: filterCategory.id, name: "Яблоко", priceMinor: 10000 });
  const orange = await fx.createProduct(admin, { categoryId: filterCategory.id, name: "Апельсин", priceMinor: 20000 });
  const banana = await fx.createProduct(admin, { categoryId: filterCategory.id, name: "Банан", priceMinor: 30000 });
  const apricot = await fx.createProduct(admin, { categoryId: filterCategory.id, name: "Абрикос", priceMinor: 5000 });
  await admin.query("UPDATE public.products SET compare_at_price_minor=$1 WHERE id=$2", [12000, apple.id]);
  await admin.query("UPDATE public.products SET compare_at_price_minor = base_price_minor WHERE id=$1", [orange.id]);
  await admin.query("UPDATE public.products SET compare_at_price_minor=$1 WHERE id=$2", [8000, apricot.id]);

  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  const waitNames = (expected) => page.waitForFunction((names) => {
    const actual = Array.from(document.querySelectorAll("[data-products-grid] .product-name button"))
      .map((el) => el.textContent.trim());
    return JSON.stringify(actual) === JSON.stringify(names);
  }, expected);
  const search = page.locator("[data-search]");
  const minInput = page.locator(".catalog-sidebar [data-price-min]");
  const maxInput = page.locator(".catalog-sidebar [data-price-max]");
  const discount = page.locator(".catalog-sidebar [data-only-discount]");
  const discountSwitch = page.locator(".catalog-sidebar .catalog-switch");
  const setDiscount = async (checked) => {
    if ((await discount.isChecked()) !== checked) await discountSwitch.click();
  };
  const setPrice = async (input, value) => {
    await input.fill(value);
    await input.evaluate((el) => el.dispatchEvent(new Event("change", { bubbles: true })));
  };
  const fillSearch = async (value) => {
    await search.fill(value);
    await page.keyboard.press("Escape");
    if (value) await page.locator('[data-catalog-remove="query"]').waitFor({ state: "visible" });
  };
  const chips = () => page.locator("[data-catalog-active] .catalog-chip").count();
  try {
    await page.goto(`${app.base}/catalog.html?lang=ru&category=${encodeURIComponent(categoryName)}`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => Boolean(window.NissoStore && window.NissoStore.isSearchReady()));
    const defaultOrder = ["Яблоко", "Апельсин", "Банан", "Абрикос"];
    await waitNames(defaultOrder);

    await page.selectOption("[data-catalog-sort]", "price-asc");
    await waitNames(["Абрикос", "Яблоко", "Апельсин", "Банан"]);
    await page.selectOption("[data-catalog-sort]", "price-desc");
    await waitNames(["Банан", "Апельсин", "Яблоко", "Абрикос"]);
    await page.selectOption("[data-catalog-sort]", "name-asc");
    await waitNames(["Абрикос", "Апельсин", "Банан", "Яблоко"]);
    assert.equal(new URL(page.url()).searchParams.get("sort"), "name-asc");
    await page.selectOption("[data-catalog-sort]", "default");
    await waitNames(defaultOrder);

    await setDiscount(true);
    await waitNames(["Яблоко", "Абрикос"]);
    await setDiscount(false);
    await waitNames(defaultOrder);

    await setPrice(minInput, "80");
    await waitNames(["Яблоко", "Апельсин", "Банан"]);
    await setPrice(maxInput, "210");
    await waitNames(["Яблоко", "Апельсин"]);
    assert.equal(await chips(), 3);

    await setDiscount(true);
    await fillSearch("яблоко");
    await waitNames(["Яблоко"]);
    await page.selectOption("[data-catalog-sort]", "name-asc");
    await waitNames(["Яблоко"]);
    assert.equal(await chips(), 5);
    assert.equal(await page.locator("[data-catalog-active] [data-catalog-reset]").innerText(), "Сбросить всё");
    assert.equal(await page.locator(".catalog-result-count strong").innerText(), "1");
    let params = new URL(page.url()).searchParams;
    assert.equal(params.get("category"), categoryName);
    assert.equal(params.get("q"), "яблоко");
    assert.equal(params.get("min"), "80");
    assert.equal(params.get("max"), "210");
    assert.equal(params.get("discount"), "1");
    assert.equal(params.get("sort"), "name-asc");

    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => Boolean(window.NissoStore && window.NissoStore.isSearchReady()));
    await waitNames(["Яблоко"]);
    assert.equal(await search.inputValue(), "яблоко");
    assert.equal(await minInput.inputValue(), "80");
    assert.equal(await maxInput.inputValue(), "210");
    assert.equal(await discount.isChecked(), true);
    assert.equal(await page.locator("[data-catalog-sort]").inputValue(), "name-asc");
    assert.equal(await chips(), 5);

    await page.locator('[data-catalog-remove="query"]').click();
    await waitNames(["Яблоко"]);
    assert.equal(await search.inputValue(), "");
    assert.equal(await chips(), 4);

    await page.locator('[data-catalog-remove="onlyDiscount"]').click();
    await waitNames(["Апельсин", "Яблоко"]);
    assert.equal(await discount.isChecked(), false);
    assert.equal(await chips(), 3);

    await page.locator('[data-catalog-remove="priceMin"]').click();
    await waitNames(["Абрикос", "Апельсин", "Яблоко"]);
    assert.equal(await minInput.inputValue(), "");
    assert.equal(await chips(), 2);

    await page.locator('[data-catalog-remove="priceMax"]').click();
    await waitNames(["Абрикос", "Апельсин", "Банан", "Яблоко"]);
    assert.equal(await maxInput.inputValue(), "");
    assert.equal(await chips(), 1);

    await page.locator('[data-catalog-remove="category"]').click();
    await page.waitForFunction(() => document.querySelectorAll("[data-catalog-active] .catalog-chip").length === 0);
    assert.equal(await page.locator("[data-catalog-active] [data-catalog-reset]").count(), 0);

    await fillSearch("яблоко");
    await waitNames(["Яблоко"]);
    await setPrice(minInput, "90");
    await setDiscount(true);
    await page.selectOption("[data-catalog-sort]", "price-desc");
    await waitNames(["Яблоко"]);
    assert.equal(await chips(), 3);
    await page.locator("[data-catalog-active] [data-catalog-reset]").click();
    await page.waitForFunction(() => document.querySelector("[data-search]").value === "");
    await page.waitForFunction(() => document.querySelectorAll("[data-catalog-active] .catalog-chip").length === 0);
    assert.ok(await page.locator("[data-products-grid] .product-card").count() > 4);
    assert.equal(await minInput.inputValue(), "");
    assert.equal(await maxInput.inputValue(), "");
    assert.equal(await discount.isChecked(), false);
    assert.equal(await page.locator("[data-catalog-sort]").inputValue(), "default");
    assert.equal(await chips(), 0);
    params = new URL(page.url()).searchParams;
    ["category", "q", "min", "max", "discount", "sort"].forEach((key) => assert.equal(params.get(key), null, key));

    await fillSearch("яблоко");
    await waitNames(["Яблоко"]);
    await setPrice(minInput, "90");
    await setDiscount(true);
    await page.selectOption("[data-catalog-sort]", "name-asc");
    await waitNames(["Яблоко"]);
    await page.locator("[data-catalog-category]").filter({ hasText: categoryName }).first().click();
    await waitNames(["Яблоко"]);
    assert.equal(await search.inputValue(), "яблоко");
    assert.equal(await minInput.inputValue(), "90");
    assert.equal(await discount.isChecked(), true);
    assert.equal(await page.locator("[data-catalog-sort]").inputValue(), "name-asc");
    assert.equal(await chips(), 4);
    await page.locator('[data-catalog-category="all"]').click();
    await page.waitForFunction(() => document.querySelectorAll("[data-catalog-active] .catalog-chip").length === 3);
    assert.equal(await search.inputValue(), "яблоко");
    assert.equal(await page.locator("[data-catalog-sort]").inputValue(), "name-asc");
    await page.locator("[data-catalog-active] [data-catalog-reset]").click();
    await page.waitForFunction(() => document.querySelector("[data-search]").value === "");

    await fillSearch("яблоко");
    await waitNames(["Яблоко"]);
    await page.locator(`[data-quick-add="${apple.legacyId}"]`).click();
    await page.waitForFunction((id) => Boolean(
      window.NissoOrderStore && window.NissoOrderStore.readCart().some((line) => line.id === id)
    ), apple.legacyId);
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("catalog filters and sorting remain compact and persistent on mobile 360/390", async () => {
  const filterCategory = await fx.createCategory(admin, "mobile-filters-242");
  const categoryName = "Мобильные Фильтры";
  await admin.query("UPDATE public.category_translations SET name=$1 WHERE category_id=$2", [categoryName, filterCategory.id]);
  const apple = await fx.createProduct(admin, { categoryId: filterCategory.id, name: "Мобильное Яблоко", priceMinor: 10000 });
  const banana = await fx.createProduct(admin, { categoryId: filterCategory.id, name: "Мобильный Банан", priceMinor: 20000 });
  await admin.query("UPDATE public.products SET compare_at_price_minor=$1 WHERE id=$2", [12000, apple.id]);
  await admin.query("UPDATE public.products SET compare_at_price_minor = base_price_minor WHERE id=$1", [banana.id]);

  for (const [width, height] of [[360, 780], [390, 844]]) {
    const context = await browser.newContext({ viewport: { width, height } });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(String(error)));
    const waitNames = (expected) => page.waitForFunction((names) => {
      const actual = Array.from(document.querySelectorAll("[data-products-grid] .product-name button"))
        .map((el) => el.textContent.trim());
      return JSON.stringify(actual) === JSON.stringify(names);
    }, expected);
    try {
      await page.goto(`${app.base}/catalog.html?lang=ru&category=${encodeURIComponent(categoryName)}`, { waitUntil: "domcontentloaded" });
      await page.waitForFunction(() => Boolean(window.NissoStore && window.NissoStore.isSearchReady()));
      await waitNames(["Мобильное Яблоко", "Мобильный Банан"]);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true, `${width}px overflow`);

      await page.locator("[data-open-catalog-filters]").click();
      await page.locator(".catalog-sheet.is-open").waitFor({ state: "visible" });
      const sheetBox = await page.locator(".catalog-sheet-panel").boundingBox();
      assert.ok(sheetBox && sheetBox.x >= 0 && sheetBox.x + sheetBox.width <= width + 1, `${width}px filter sheet fits`);
      await page.locator(".catalog-sheet-body [data-price-min]").fill("80");
      await page.locator(".catalog-sheet-body [data-price-max]").fill("210");
      await page.locator(".catalog-sheet-body .catalog-switch").click();
      await page.locator("[data-catalog-apply]").click();
      await page.locator(".catalog-sheet.is-open").waitFor({ state: "hidden" });
      await waitNames(["Мобильное Яблоко"]);
      assert.equal(await page.locator(".catalog-filter-count").innerText(), "4");
      assert.equal(await page.locator("[data-catalog-active] .catalog-chip").count(), 4);

      await page.selectOption("[data-catalog-sort]", "name-asc");
      await page.fill("[data-search]", "мобильн");
      await page.keyboard.press("Escape");
      await page.locator('[data-catalog-remove="query"]').waitFor({ state: "visible" });
      await waitNames(["Мобильное Яблоко"]);
      assert.equal(await page.locator(".catalog-filter-count").innerText(), "5");
      assert.equal(await page.locator("[data-catalog-active] .catalog-chip").count(), 5);
      assert.equal(await page.locator("[data-catalog-active] [data-catalog-reset]").isVisible(), true);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true, `${width}px overflow after filters`);

      await page.reload({ waitUntil: "domcontentloaded" });
      await page.waitForFunction(() => Boolean(window.NissoStore && window.NissoStore.isSearchReady()));
      await waitNames(["Мобильное Яблоко"]);
      assert.equal(await page.locator("[data-search]").inputValue(), "мобильн");
      assert.equal(await page.locator(".catalog-sheet-body [data-price-min]").inputValue(), "80");
      assert.equal(await page.locator(".catalog-sheet-body [data-price-max]").inputValue(), "210");
      assert.equal(await page.locator(".catalog-sheet-body [data-only-discount]").isChecked(), true);
      assert.equal(await page.locator("[data-catalog-sort]").inputValue(), "name-asc");
      assert.equal(await page.locator("[data-catalog-active] .catalog-chip").count(), 5);

      await page.locator('[data-catalog-remove="onlyDiscount"]').click();
      await waitNames(["Мобильное Яблоко", "Мобильный Банан"]);
      assert.equal(await page.locator("[data-catalog-active] .catalog-chip").count(), 4);
      await page.locator("[data-catalog-active] [data-catalog-reset]").click();
      await page.waitForFunction(() => document.querySelector("[data-search]").value === "");
      await page.waitForFunction(() => document.querySelectorAll("[data-catalog-active] .catalog-chip").length === 0);
      assert.equal(await page.locator("[data-catalog-sort]").inputValue(), "default");
      assert.equal(await page.locator(".catalog-filter-count").isHidden(), true);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true, `${width}px overflow after reset`);
      assert.equal(errors.length, 0, errors.join("; "));
    } finally {
      await context.close();
    }
  }
});

test("product cards show valid discounts, units, photo fallbacks and synchronize quantity", async () => {
  const cardCategory = await fx.createCategory(admin, "product-cards-243");
  const categoryName = "Карточки Desktop";
  await admin.query("UPDATE public.category_translations SET name=$1 WHERE category_id=$2", [categoryName, cardCategory.id]);
  const discountProduct = await fx.createProduct(admin, {
    categoryId: cardCategory.id, name: "Карточка Скидка", priceMinor: 10000, image: "assets/img/milk.jpg"
  });
  const regularProduct = await fx.createProduct(admin, {
    categoryId: cardCategory.id, name: "Карточка Без Скидки", priceMinor: 15000, image: "assets/img/bread.jpg"
  });
  const noPhotoProduct = await fx.createProduct(admin, {
    categoryId: cardCategory.id, name: "Карточка Без Фото", priceMinor: 5000
  });
  await admin.query("UPDATE public.products SET compare_at_price_minor=$1, package_label=$2, badge_code=$3 WHERE id=$4",
    [12000, "500 г", "Сезон", discountProduct.id]);
  await admin.query("UPDATE public.products SET compare_at_price_minor = base_price_minor, package_label=$1 WHERE id=$2",
    ["1 л", regularProduct.id]);
  await admin.query("UPDATE public.products SET package_label=$1 WHERE id=$2", ["1 шт", noPhotoProduct.id]);
  await admin.query(
    "UPDATE public.product_translations SET name=$1 WHERE product_id=$2 AND locale='kk'",
    ["Карточка Жеңілдік", discountProduct.id]
  );
  for (const [order, item] of [[0, discountProduct], [1, regularProduct], [2, noPhotoProduct]]) {
    await admin.query(
      "UPDATE public.products SET metadata=$1::jsonb WHERE id=$2",
      [JSON.stringify({ homeSections: ["popular"], homeOrder: order }), item.id]
    );
  }

  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  const cartQty = (id) => page.evaluate((productId) => {
    const line = window.NissoOrderStore.readCart().find((item) => item.id === productId && !item.size);
    return line ? line.qty : 0;
  }, id);
  const waitQty = (id, qty) => page.waitForFunction(({ productId, expected }) => {
    const line = window.NissoOrderStore.readCart().find((item) => item.id === productId && !item.size);
    return (line ? line.qty : 0) === expected;
  }, { productId: id, expected: qty });
  const cardStyle = async (card) => card.locator(".card-media").evaluate((media) => {
    const image = media.querySelector("img");
    const rect = media.getBoundingClientRect();
    return {
      ratio: rect.height ? rect.width / rect.height : 0,
      fit: image ? getComputedStyle(image).objectFit : "",
      missing: media.classList.contains("is-image-missing")
    };
  });
  try {
    await page.goto(`${app.base}/?lang=ru`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => Boolean(window.NissoStore && window.NissoStore.isSearchReady()));
    const popularCard = (id) => page.locator(`[data-popular-grid] [data-mk-product="${id}"]`).first();
    await popularCard(discountProduct.legacyId).waitFor({ state: "visible" });
    const homeDiscount = popularCard(discountProduct.legacyId);
    const homeRegular = popularCard(regularProduct.legacyId);
    const homeNoPhoto = popularCard(noPhotoProduct.legacyId);
    await homeRegular.waitFor({ state: "visible" });
    await homeNoPhoto.waitFor({ state: "visible" });

    const discountText = (await homeDiscount.innerText()).replace(/\u00a0/g, " ");
    assert.match(discountText, /Карточка Скидка/);
    assert.match(discountText, /100\s*₸/);
    assert.match(discountText, /120\s*₸/);
    assert.match(discountText, /−17%/);
    assert.match(discountText, /500\s*г/);
    assert.equal(await homeDiscount.locator(".product-discount").innerText(), "−17%");
    assert.match(await homeDiscount.locator(".product-badge").innerText(), /Сезон/i);
    assert.equal(await homeRegular.locator("s").count(), 0);
    assert.equal(await homeRegular.locator(".product-discount").count(), 0);
    assert.match((await homeRegular.innerText()).replace(/\u00a0/g, " "), /1\s*л/);
    assert.equal(await homeNoPhoto.locator(".card-media").evaluate((el) => el.classList.contains("is-image-missing")), true);
    assert.equal(await homeNoPhoto.locator(".card-photo-fallback").isVisible(), true);
    assert.match(await homeNoPhoto.locator(".card-photo-fallback").innerText(), /Нет фото/i);
    assert.match((await homeNoPhoto.innerText()).replace(/\u00a0/g, " "), /1\s*шт/);
    const homeStyle = await cardStyle(homeDiscount);
    assert.ok(Math.abs(homeStyle.ratio - 0.8) < 0.03, `home card ratio ${homeStyle.ratio}`);
    assert.equal(homeStyle.fit, "contain");

    await page.locator('[data-lang="kz"]:visible').first().click();
    await page.waitForFunction((id) => Boolean(
      document.querySelector(`[data-popular-grid] [data-mk-product="${id}"] .product-name`) &&
      document.querySelector(`[data-popular-grid] [data-mk-product="${id}"] .product-name`).textContent.includes("Карточка Жеңілдік")
    ), discountProduct.legacyId);
    assert.match(await homeDiscount.locator(".product-name").innerText(), /Карточка Жеңілдік/);
    assert.match(await homeNoPhoto.locator(".card-photo-fallback").innerText(), /Фото жоқ/i);
    assert.equal(await homeDiscount.locator(".product-discount").innerText(), "−17%");
    await page.locator('[data-lang="ru"]:visible').first().click();
    await page.waitForFunction((id) => {
      const name = document.querySelector(`[data-popular-grid] [data-mk-product="${id}"] .product-name`);
      return name && name.textContent.includes("Карточка Скидка");
    }, discountProduct.legacyId);

    await homeDiscount.locator(`[data-mk-add="${discountProduct.legacyId}"]`).click();
    await waitQty(discountProduct.legacyId, 1);
    await homeDiscount.locator("[data-card-qty]").waitFor({ state: "visible" });
    assert.equal(await homeDiscount.locator("[data-card-qty-value]").innerText(), "1");
    assert.equal(await homeDiscount.locator(".quick-add").isHidden(), true);
    assert.match(await homeDiscount.locator("[data-card-in-cart]").innerText(), /В корзине:\s*1/);
    await homeDiscount.locator("[data-mk-plus]").click();
    await waitQty(discountProduct.legacyId, 2);
    assert.equal(await homeDiscount.locator("[data-card-qty-value]").innerText(), "2");
    await homeDiscount.locator("[data-mk-minus]").click();
    await waitQty(discountProduct.legacyId, 1);
    assert.equal(await homeDiscount.locator("[data-card-qty-value]").innerText(), "1");
    await homeDiscount.locator("[data-mk-plus]").click();
    await waitQty(discountProduct.legacyId, 2);

    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => Boolean(window.NissoStore && window.NissoStore.isSearchReady()));
    await popularCard(discountProduct.legacyId).waitFor({ state: "visible" });
    await page.waitForFunction((id) => document.querySelector(`[data-popular-grid] [data-mk-product="${id}"] [data-card-qty-value]`)?.textContent === "2", discountProduct.legacyId);

    await page.goto(`${app.base}/catalog.html?lang=ru&category=${encodeURIComponent(categoryName)}`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => Boolean(window.NissoStore && window.NissoStore.isSearchReady()));
    const catalogDiscount = page.locator("[data-products-grid] .product-card").filter({ hasText: "Карточка Скидка" }).first();
    await catalogDiscount.waitFor({ state: "visible" });
    assert.equal(await catalogDiscount.locator("[data-card-qty-value]").innerText(), "2");
    assert.equal(await catalogDiscount.locator(".quick-add").isHidden(), true);
    assert.match((await catalogDiscount.innerText()).replace(/\u00a0/g, " "), /−17%/);
    assert.match((await catalogDiscount.innerText()).replace(/\u00a0/g, " "), /500\s*г/);
    const catalogStyle = await cardStyle(catalogDiscount);
    assert.ok(Math.abs(catalogStyle.ratio - 0.8) < 0.03, `catalog card ratio ${catalogStyle.ratio}`);
    assert.equal(catalogStyle.fit, "contain");
    await catalogDiscount.locator("[data-card-plus]").click();
    await waitQty(discountProduct.legacyId, 3);
    assert.equal(await catalogDiscount.locator("[data-card-qty-value]").innerText(), "3");
    const catalogNoPhoto = page.locator("[data-products-grid] .product-card").filter({ hasText: "Карточка Без Фото" }).first();
    await catalogNoPhoto.locator(`[data-quick-add="${noPhotoProduct.legacyId}"]`).click();
    await waitQty(noPhotoProduct.legacyId, 1);
    assert.equal(await catalogNoPhoto.locator("[data-card-qty-value]").innerText(), "1");

    await page.goto(`${app.base}/?lang=ru`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => Boolean(window.NissoStore && window.NissoStore.isSearchReady()));
    await popularCard(discountProduct.legacyId).waitFor({ state: "visible" });
    assert.equal(await cartQty(discountProduct.legacyId), 3);
    assert.equal(await popularCard(discountProduct.legacyId).locator("[data-card-qty-value]").innerText(), "3");
    assert.equal(await popularCard(noPhotoProduct.legacyId).locator("[data-card-qty-value]").innerText(), "1");

    const homeDiscountAgain = popularCard(discountProduct.legacyId);
    await homeDiscountAgain.locator(".card-open").click();
    await page.locator("[data-product-modal].is-open").waitFor({ state: "visible" });
    assert.equal(await page.locator("[data-product-modal].is-open [data-product-discount]").innerText(), "−17%");
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => !document.querySelector("[data-product-modal]").classList.contains("is-open"));
    await popularCard(noPhotoProduct.legacyId).locator(".card-open").click();
    await page.locator("[data-product-modal].is-open").waitFor({ state: "visible" });
    assert.equal(await page.locator("[data-product-modal].is-open .product-media").evaluate((el) => el.classList.contains("is-image-missing")), true);
    assert.match(await page.locator("[data-product-modal].is-open .product-media .card-photo-fallback").innerText(), /Нет фото/i);
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("product cards stay consistent and usable on mobile 360/390", async () => {
  const cardCategory = await fx.createCategory(admin, "product-cards-mobile-243");
  const categoryName = "Карточки Mobile";
  await admin.query("UPDATE public.category_translations SET name=$1 WHERE category_id=$2", [categoryName, cardCategory.id]);
  const discountProduct = await fx.createProduct(admin, {
    categoryId: cardCategory.id, name: "Мобильная Карточка Скидка", priceMinor: 10000, image: "assets/img/pasta.jpg"
  });
  const noPhotoProduct = await fx.createProduct(admin, {
    categoryId: cardCategory.id, name: "Мобильная Карточка Без Фото", priceMinor: 5000
  });
  await admin.query("UPDATE public.products SET compare_at_price_minor=$1, package_label=$2 WHERE id=$3",
    [12000, "500 г", discountProduct.id]);
  await admin.query("UPDATE public.products SET package_label=$1 WHERE id=$2", ["1 шт", noPhotoProduct.id]);
  for (const [order, item] of [[0, discountProduct], [1, noPhotoProduct]]) {
    await admin.query(
      "UPDATE public.products SET metadata=$1::jsonb WHERE id=$2",
      [JSON.stringify({ homeSections: ["new"], homeOrder: order }), item.id]
    );
  }

  for (const [width, height] of [[360, 780], [390, 844]]) {
    const context = await browser.newContext({ viewport: { width, height } });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(String(error)));
    const waitQty = (id, qty) => page.waitForFunction(({ productId, expected }) => {
      const line = window.NissoOrderStore.readCart().find((item) => item.id === productId && !item.size);
      return (line ? line.qty : 0) === expected;
    }, { productId: id, expected: qty });
    try {
      await page.goto(`${app.base}/?lang=ru`, { waitUntil: "domcontentloaded" });
      await page.waitForFunction(() => Boolean(window.NissoStore && window.NissoStore.isSearchReady()));
      const homeDiscount = page.locator(`[data-new-grid] [data-mk-product="${discountProduct.legacyId}"]`).first();
      const homeNoPhoto = page.locator(`[data-new-grid] [data-mk-product="${noPhotoProduct.legacyId}"]`).first();
      await homeDiscount.waitFor({ state: "visible" });
      await homeNoPhoto.waitFor({ state: "visible" });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true, `${width}px home overflow`);
      const discountText = (await homeDiscount.innerText()).replace(/\u00a0/g, " ");
      assert.match(discountText, /Мобильная Карточка Скидка/);
      assert.match(discountText, /−17%/);
      assert.match(discountText, /500\s*г/);
      assert.equal(await homeDiscount.locator(".card-media").evaluate((media) => {
        const image = media.querySelector("img");
        const rect = media.getBoundingClientRect();
        return Math.abs(rect.width / rect.height - 0.8) < 0.03 && getComputedStyle(image).objectFit === "contain";
      }), true, `${width}px home image ratio/contain`);
      assert.equal(await homeNoPhoto.locator(".card-media").evaluate((el) => el.classList.contains("is-image-missing")), true);
      assert.equal(await homeNoPhoto.locator(".card-photo-fallback").isVisible(), true);
      assert.match(await homeNoPhoto.locator(".card-photo-fallback").innerText(), /Нет фото/i);

      await homeDiscount.locator(`[data-mk-add="${discountProduct.legacyId}"]`).click();
      await waitQty(discountProduct.legacyId, 1);
      await homeDiscount.locator("[data-card-qty]").waitFor({ state: "visible" });
      assert.equal(await homeDiscount.locator("[data-card-qty-value]").innerText(), "1");
      await homeDiscount.locator("[data-mk-plus]").click();
      await waitQty(discountProduct.legacyId, 2);
      assert.equal(await homeDiscount.locator("[data-card-qty-value]").innerText(), "2");
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true, `${width}px home overflow after add`);

      await page.goto(`${app.base}/catalog.html?lang=ru&category=${encodeURIComponent(categoryName)}`, { waitUntil: "domcontentloaded" });
      await page.waitForFunction(() => Boolean(window.NissoStore && window.NissoStore.isSearchReady()));
      const catalogDiscount = page.locator("[data-products-grid] .product-card").filter({ hasText: "Мобильная Карточка Скидка" }).first();
      await catalogDiscount.waitFor({ state: "visible" });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true, `${width}px catalog overflow`);
      assert.equal(await catalogDiscount.locator("[data-card-qty-value]").innerText(), "2");
      assert.equal(await catalogDiscount.locator(".card-media").evaluate((media) => {
        const image = media.querySelector("img");
        const rect = media.getBoundingClientRect();
        return Math.abs(rect.width / rect.height - 0.8) < 0.03 && getComputedStyle(image).objectFit === "contain";
      }), true, `${width}px catalog image ratio/contain`);
      assert.match((await catalogDiscount.innerText()).replace(/\u00a0/g, " "), /−17%/);
      assert.equal(errors.length, 0, errors.join("; "));
    } finally {
      await context.close();
    }
  }
});
