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
