"use strict";

const { before, after, test } = require("node:test");
const assert = require("node:assert/strict");
const { chromium } = require("playwright-core");

const { startApp } = require("../support/app-server");
const { openAdminClient } = require("../support/test-db");
const { TestHttpClient } = require("../support/http");
const fx = require("../support/fixtures");
const { waitForPdp } = require("../support/pdp");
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

async function loginAdminUi(page) {
  // A late initial 401 can call showLogin() after a successful login and close an
  // open admin form, so drain the initial session check before entering credentials.
  const initialAuth = page.waitForResponse((response) =>
    new URL(response.url()).pathname === "/api/auth/me"
  );
  await page.goto(`${app.base}/admin.html?lang=ru`, { waitUntil: "domcontentloaded" });
  await initialAuth;
  await page.fill("#adminLogin", owner.email);
  await page.fill("#adminPassword", owner.password);
  await page.click("[data-login-submit]");
  await page.waitForSelector("[data-admin-view]:not([hidden])");
  await page.waitForFunction(() => document.querySelectorAll(".admin-product").length > 0);
}

async function waitForProductRows(page, count) {
  await page.waitForFunction((expected) => document.querySelectorAll(".admin-product").length === expected, count);
}

async function openBulkPriceModal(page) {
  await page.locator("[data-admin-bulk-price]").click();
  await page.locator("[data-bulk-price-modal].is-open").waitFor({ state: "visible" });
}

async function openBulkStatusModal(page) {
  await page.locator("[data-admin-bulk-status]").click();
  await page.locator("[data-bulk-status-modal].is-open").waitFor({ state: "visible" });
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

test("admin creates a product with a Russian name and no manual ID", async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  let internalId = null;
  try {
    await page.goto(`${app.base}/admin.html?lang=ru`, { waitUntil: "domcontentloaded" });
    await loginAdminUi(page);
    await page.locator("[data-add-product]").first().click();
    await page.locator("[data-form-modal].is-open").waitFor({ state: "visible" });
    await page.fill("#productName", "Томаты «Черри»");
    await page.selectOption("#productCategory", category.code);
    await page.fill("#productUnit", "500 г");
    await page.selectOption("#productSaleUnit", "package");
    await page.fill("#productPrice", "590");
    await page.fill("#productOldPrice", "650");
    await page.fill("#productBadge", "Хит");
    await page.fill("#productDescription", "Синтетическое описание для проверки создания без ручного ID");
    await page.fill("[data-image-path]", "assets/img/tomatoes.jpg");
    const productResponsePromise = page.waitForResponse((response) =>
      new URL(response.url()).pathname === "/api/admin/products" &&
      response.request().method() === "POST"
    );
    await page.click("[data-save-product]");
    const productResponse = await productResponsePromise;
    assert.equal(productResponse.status(), 201);
    const productPayload = await productResponse.json();
    const createdProduct = productPayload && productPayload.product;
    assert.ok(createdProduct, "product creation response contains the created product");
    assert.ok(createdProduct.internalId, "product creation response contains the internal product id");
    internalId = createdProduct.internalId;
    assert.equal(createdProduct.id, "tomaty-cherri");

    const created = (await admin.query(
      "SELECT p.id, p.legacy_id, p.status, pt.name FROM public.products p JOIN public.product_translations pt ON pt.product_id=p.id AND pt.locale='ru' WHERE p.store_id=$1 AND p.id=$2 AND p.legacy_id=$3",
      [fx.STORE_ID, internalId, createdProduct.id]
    )).rows[0];
    assert.ok(created, "created product is found by the returned internal id");
    assert.equal(created.legacy_id, "tomaty-cherri");
    assert.equal(created.name, "Томаты «Черри»");
    assert.equal(created.status, "active");
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    if (!internalId) {
      const rows = await admin.query(
        "SELECT p.id FROM public.products p JOIN public.product_translations pt ON pt.product_id=p.id AND pt.locale='ru' WHERE p.store_id=$1 AND pt.name=$2",
        [fx.STORE_ID, "Томаты «Черри»"]
      );
      for (const row of rows.rows) await fx.deleteProduct(admin, row.id);
    } else {
      await fx.deleteProduct(admin, internalId);
    }
    await context.close();
  }
});

test("admin can create a draft product from the product form", async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  const productName = `Черновик E2E ${fx.uid("draft")}`;
  let internalId = null;
  try {
    await loginAdminUi(page);
    await page.locator("[data-add-product]").first().click();
    await page.locator("[data-form-modal].is-open").waitFor({ state: "visible" });
    await page.fill("#productName", productName);
    await page.selectOption("#productCategory", category.code);
    await page.fill("#productUnit", "1 кг");
    await page.selectOption("#productSaleUnit", "package");
    await page.fill("#productPrice", "480");
    await page.fill("[data-image-path]", "assets/img/about.jpg");
    await page.selectOption("#productStatus", "draft");
    await page.click("[data-save-product]");
    await page.waitForFunction(() => {
      const modal = document.querySelector("[data-form-modal]");
      const error = document.querySelector("[data-form-error]");
      return !modal.classList.contains("is-open") || (error && !error.hidden);
    }, null, { timeout: 10000 });
    const formError = await page.locator("[data-form-error]").innerText();
    assert.equal(await page.locator("[data-form-modal]").evaluate((el) => el.classList.contains("is-open")), false, formError);
    const row = (await admin.query(
      "SELECT p.id, p.status FROM public.products p JOIN public.product_translations pt ON pt.product_id=p.id AND pt.locale='ru' WHERE p.store_id=$1 AND pt.name=$2",
      [fx.STORE_ID, productName]
    )).rows[0];
    assert.ok(row, "draft product was created");
    internalId = row.id;
    assert.equal(row.status, "draft");
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    if (!internalId) {
      const rows = await admin.query(
        "SELECT p.id FROM public.products p JOIN public.product_translations pt ON pt.product_id=p.id AND pt.locale='ru' WHERE p.store_id=$1 AND pt.name=$2",
        [fx.STORE_ID, productName]
      );
      for (const row of rows.rows) await fx.deleteProduct(admin, row.id);
    } else {
      await fx.deleteProduct(admin, internalId);
    }
    await context.close();
  }
});

test("admin product status filter, edit preservation, archive and restore", async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  const errors = [];
  let dialogMessage = "";
  page.on("pageerror", (error) => errors.push(String(error)));
  page.on("dialog", async (dialog) => {
    dialogMessage = dialog.message();
    await dialog.accept();
  });
  const suffix = fx.uid("status-e2e");
  const activeProduct = await fx.createProduct(admin, {
    categoryId: category.id,
    name: `Статус Active ${suffix}`,
    priceMinor: 51000,
    image: "assets/img/hero.jpg"
  });
  const draftProduct = await fx.createProduct(admin, {
    categoryId: category.id,
    name: `Статус Draft ${suffix}`,
    priceMinor: 52000,
    image: "assets/img/manual-home-test-20261219.png"
  });
  const archivedProduct = await fx.createProduct(admin, {
    categoryId: category.id,
    name: `Статус Archived ${suffix}`,
    priceMinor: 53000,
    image: "assets/img/favicon.png"
  });
  await admin.query("UPDATE public.products SET status='draft' WHERE id=$1", [draftProduct.id]);
  await admin.query("UPDATE public.products SET status='archived' WHERE id=$1", [archivedProduct.id]);
  const row = (id) => page.locator(`[data-admin-product="${id}"]`);
  const statusOf = async (id) => (await admin.query("SELECT status FROM public.products WHERE id=$1", [id])).rows[0].status;
  try {
    await loginAdminUi(page);
    await row(archivedProduct.legacyId).waitFor({ state: "visible" });

    await page.selectOption("[data-admin-status-filter]", "draft");
    await row(draftProduct.legacyId).waitFor({ state: "visible" });
    assert.equal(await row(activeProduct.legacyId).count(), 0);
    assert.equal(await row(archivedProduct.legacyId).count(), 0);

    await page.selectOption("[data-admin-status-filter]", "archived");
    await row(archivedProduct.legacyId).waitFor({ state: "visible" });
    assert.equal(await row(activeProduct.legacyId).count(), 0);
    assert.equal(await row(draftProduct.legacyId).count(), 0);

    await page.selectOption("[data-admin-status-filter]", "active");
    await row(activeProduct.legacyId).waitFor({ state: "visible" });
    assert.equal(await row(draftProduct.legacyId).count(), 0);
    assert.equal(await row(archivedProduct.legacyId).count(), 0);

    await page.selectOption("[data-admin-status-filter]", "all");
    for (const product of [activeProduct, draftProduct, archivedProduct]) {
      await row(product.legacyId).waitFor({ state: "visible" });
    }

    await row(archivedProduct.legacyId).locator("[data-edit]").click();
    await page.locator("[data-form-modal].is-open").waitFor({ state: "visible" });
    assert.equal(await page.inputValue("#productStatus"), "archived");
    await page.fill("#productName", `${archivedProduct.name} обновлён`);
    await page.click("[data-save-product]");
    await page.waitForFunction(() => {
      const modal = document.querySelector("[data-form-modal]");
      const error = document.querySelector("[data-form-error]");
      return !modal.classList.contains("is-open") || (error && !error.hidden);
    }, null, { timeout: 10000 });
    assert.equal(await page.locator("[data-form-modal]").evaluate((el) => el.classList.contains("is-open")), false);
    assert.equal(await statusOf(archivedProduct.id), "archived");
    assert.equal(await row(archivedProduct.legacyId).getAttribute("data-product-status"), "archived");

    await row(archivedProduct.legacyId).locator('[data-restore][data-restore-status="draft"]').click();
    await page.waitForFunction((id) => {
      return document.querySelector(`[data-admin-product="${id}"]`)?.dataset.productStatus === "draft";
    }, archivedProduct.legacyId);
    assert.equal(await statusOf(archivedProduct.id), "draft");

    await row(activeProduct.legacyId).locator("[data-delete]").click();
    await page.waitForFunction((id) => {
      return document.querySelector(`[data-admin-product="${id}"]`)?.dataset.productStatus === "archived";
    }, activeProduct.legacyId);
    assert.match(dialogMessage, /Архивировать товар/);
    assert.equal(await statusOf(activeProduct.id), "archived");
    await page.waitForFunction(() => {
      const toast = document.querySelector("[data-toast-text]");
      return toast && toast.textContent.includes("Товар архивирован");
    });
    assert.equal(await row(activeProduct.legacyId).locator("[data-delete]").count(), 0);
    assert.equal(await row(activeProduct.legacyId).locator('[data-restore][data-restore-status="active"]').count(), 1);

    await row(activeProduct.legacyId).locator('[data-restore][data-restore-status="active"]').click();
    await page.waitForFunction((id) => {
      return document.querySelector(`[data-admin-product="${id}"]`)?.dataset.productStatus === "active";
    }, activeProduct.legacyId);
    assert.equal(await statusOf(activeProduct.id), "active");
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    for (const product of [activeProduct, draftProduct, archivedProduct]) await fx.deleteProduct(admin, product.id);
    await context.close();
  }
});

test("admin edits a product from an inactive category in KZ on mobile", async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  const inactiveCategory = await fx.createCategory(admin, "status-inactive-edit");
  const product = await fx.createProduct(admin, {
    categoryId: inactiveCategory.id,
    name: "Синтетический товар неактивной категории UI",
    priceMinor: 54000,
    image: "assets/img/about.jpg"
  });
  try {
    await admin.query("UPDATE public.categories SET is_active=false WHERE id=$1", [inactiveCategory.id]);
    await loginAdminUi(page);
    await page.locator('[data-lang="kz"]:visible').first().click();
    await page.waitForFunction(() => window.NissoI18n && window.NissoI18n.lang === "kz");
    await page.waitForFunction(() => {
      const options = Array.from(document.querySelectorAll("[data-admin-status-filter] option"));
      return options.some((option) => option.textContent.includes("Жоба")) &&
        options.some((option) => option.textContent.includes("Мұрағатта"));
    });
    const row = page.locator(`[data-admin-product="${product.legacyId}"]`);
    await row.waitFor({ state: "visible" });
    assert.equal((await row.locator(".admin-product-status").innerText()).trim(), "Белсенді");

    await row.locator("[data-edit]").click();
    await page.locator("[data-form-modal].is-open").waitFor({ state: "visible" });
    assert.equal(await page.inputValue("#productCategory"), inactiveCategory.code);
    assert.match(await page.locator("#productCategory option:checked").innerText(), /белсенді емес/);
    assert.equal(await page.inputValue("#productStatus"), "active");
    assert.match(await page.locator("#productStatus option:checked").innerText(), /Белсенді/);

    await page.setViewportSize({ width: 390, height: 844 });
    assert.equal(await page.locator("#productStatus").isVisible(), true);
    assert.equal(await page.locator("#productCategory").isVisible(), true);
    assert.equal(await page.locator("[data-form-modal] .admin-form-panel").evaluate((el) => el.scrollWidth > el.clientWidth + 1), false);
    await page.fill("#productPrice", "555");
    await page.click("[data-save-product]");
    await page.waitForFunction(() => {
      const modal = document.querySelector("[data-form-modal]");
      const error = document.querySelector("[data-form-error]");
      return !modal.classList.contains("is-open") || (error && !error.hidden);
    }, null, { timeout: 10000 });
    assert.equal(await page.locator("[data-form-modal]").evaluate((el) => el.classList.contains("is-open")), false);
    const saved = (await admin.query(
      "SELECT status, category_id FROM public.products WHERE id=$1",
      [product.id]
    )).rows[0];
    assert.equal(saved.status, "active");
    assert.equal(saved.category_id, inactiveCategory.id);
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await fx.deleteProduct(admin, product.id);
    await fx.deleteCategory(admin, inactiveCategory.id);
    await context.close();
  }
});

test("admin header fits every admin page at mobile and desktop widths", { timeout: 240000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  const pages = [
    "admin.html",
    "admin-categories.html",
    "admin-orders.html",
    "admin-deliveries.html",
    "admin-customers.html",
    "admin-stocktakes.html",
    "admin-stocktake.html",
    "admin-inventory-analytics.html",
    "admin-settings.html"
  ];
  const labels = ["Товары", "Категории", "Заказы", "Доставки", "Покупатели", "Инвентаризация", "Аналитика", "Настройки", "Открыть магазин"];
  try {
    await loginAdminUi(page);
    for (const width of [360, 390, 430, 680, 768, 900, 1024, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      for (const path of pages) {
        await page.goto(`${app.base}/${path}?lang=ru`, { waitUntil: "domcontentloaded" });
        await page.waitForSelector(".admin-header");
        await page.waitForFunction(() => Boolean(document.querySelector("[data-admin-menu-toggle]")));
        const state = await page.evaluate(() => {
          const toggle = document.querySelector("[data-admin-menu-toggle]");
          const desktopLinks = Array.from(document.querySelectorAll(".admin-header-actions > .admin-link"));
          return {
            scrollWidth: document.documentElement.scrollWidth,
            innerWidth: window.innerWidth,
            toggleVisible: Boolean(toggle && getComputedStyle(toggle).display !== "none"),
            desktopVisible: desktopLinks.filter((link) => getComputedStyle(link).display !== "none").length,
            logoutVisible: Boolean(document.querySelector("[data-logout]") && getComputedStyle(document.querySelector("[data-logout]")).display !== "none")
          };
        });
        assert.ok(state.scrollWidth <= state.innerWidth, `${path} @${width}: scrollWidth ${state.scrollWidth} > ${state.innerWidth}`);
        if (width <= 980) {
          assert.equal(state.toggleVisible, true, `${path} @${width}: menu toggle visible`);
          assert.equal(state.desktopVisible, 0, `${path} @${width}: desktop links hidden`);
          await page.locator("[data-admin-menu-toggle]").click();
          await page.locator("#adminMobileNav").waitFor({ state: "visible" });
          const menuLabels = (await page.locator("#adminMobileNav .admin-mobile-link").allTextContents()).map((label) => label.trim());
          assert.deepEqual(menuLabels, labels, `${path} @${width}: all sections available`);
          assert.equal(await page.locator('#adminMobileNav a[href="index.html"]').getAttribute("target"), "_blank");
          const openWidth = await page.evaluate(() => document.documentElement.scrollWidth);
          assert.ok(openWidth <= width, `${path} @${width}: opened menu overflow ${openWidth}`);
          await page.locator("[data-admin-menu-toggle]").click();
        } else {
          assert.equal(state.toggleVisible, false, `${path} @${width}: menu toggle hidden`);
          assert.equal(state.desktopVisible, labels.length, `${path} @${width}: desktop links visible`);
        }
        assert.equal(state.logoutVisible, true, `${path} @${width}: logout accessible`);
      }
    }
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("admin mobile menu navigates all sections, supports KZ and logout", { timeout: 150000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  const openMenu = async () => {
    await page.locator("[data-admin-menu-toggle]").click();
    await page.locator("#adminMobileNav").waitFor({ state: "visible" });
  };
  try {
    await loginAdminUi(page);
    const sequence = [
      ["admin-categories.html", "Категории"],
      ["admin-orders.html", "Заказы"],
      ["admin-deliveries.html", "Доставки"],
      ["admin-customers.html", "Покупатели"],
      ["admin-stocktakes.html", "Инвентаризация"],
      ["admin-inventory-analytics.html", "Аналитика"],
      ["admin.html", "Товары"]
    ];
    for (const [href, label] of sequence) {
      await openMenu();
      const link = page.locator(`#adminMobileNav a[href="${href}"]`);
      assert.ok((await link.innerText()).includes(label));
      await link.click();
      await page.waitForURL(new RegExp(href.replace(".", "\.")));
      await page.waitForSelector(".admin-header");
      await page.waitForFunction(() => Boolean(document.querySelector("[data-admin-menu-toggle]")));
    }

    await page.goto(`${app.base}/admin.html?lang=kz`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => window.NissoI18n && window.NissoI18n.lang === "kz");
    await page.waitForSelector(".admin-header");
    await openMenu();
    const kzLabels = (await page.locator("#adminMobileNav .admin-mobile-link").allTextContents()).map((label) => label.trim());
    assert.deepEqual(kzLabels, ["Тауарлар", "Санаттар", "Тапсырыстар", "Жеткізулер", "Сатып алушылар", "Түгендеу", "Аналитика", "Баптаулар", "Дүкенді ашу"]);
    assert.equal(await page.locator("[data-admin-menu-toggle]").getAttribute("aria-label"), "Мәзірді жабу");
    assert.equal((await page.locator("[data-logout]").innerText()).trim(), "Шығу");

    await page.locator("[data-logout]").click();
    await page.waitForURL(/admin\.html/);
    await page.locator("[data-login-view]:not([hidden])").waitFor({ state: "visible" });
    const meStatus = await page.evaluate(async () => {
      const response = await fetch("/api/auth/me", { credentials: "same-origin", headers: { Accept: "application/json" } });
      return response.status;
    });
    assert.equal(meStatus, 401);
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("admin bulk selection respects search, filters and keeps selected IDs across filters", async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  const suffix = fx.uid("bulk-selection");
  const created = [];
  try {
    const activeOne = await fx.createProduct(admin, { categoryId: category.id, name: `Bulk selection active one ${suffix}`, priceMinor: 11000 });
    const activeTwo = await fx.createProduct(admin, { categoryId: category.id, name: `Bulk selection active two ${suffix}`, priceMinor: 12000 });
    const draft = await fx.createProduct(admin, { categoryId: category.id, name: `Bulk selection draft ${suffix}`, priceMinor: 13000 });
    const archived = await fx.createProduct(admin, { categoryId: category.id, name: `Bulk selection archived ${suffix}`, priceMinor: 14000 });
    created.push(activeOne, activeTwo, draft, archived);
    await admin.query("UPDATE public.products SET status='draft' WHERE id=$1", [draft.id]);
    await admin.query("UPDATE public.products SET status='archived' WHERE id=$1", [archived.id]);
    await loginAdminUi(page);
    await page.fill("[data-admin-search]", suffix);
    await waitForProductRows(page, 4);
    await page.selectOption("[data-admin-status-filter]", "active");
    await waitForProductRows(page, 2);
    await page.locator("[data-admin-select-visible]").click();
    assert.equal((await page.locator("[data-admin-selected-count]").innerText()).trim(), "Выбрано: 2 товара");
    assert.equal(await page.locator("[data-select-product]:checked").count(), 2);

    await page.selectOption("[data-admin-status-filter]", "all");
    await waitForProductRows(page, 4);
    assert.equal((await page.locator("[data-admin-selected-count]").innerText()).trim(), "Выбрано: 2 товара");
    assert.equal(await page.locator(`[data-admin-product="${draft.legacyId}"] [data-select-product]`).isChecked(), false);
    assert.equal(await page.locator(`[data-admin-product="${archived.legacyId}"] [data-select-product]`).isChecked(), false);

    await page.selectOption("[data-admin-status-filter]", "draft");
    await waitForProductRows(page, 1);
    assert.equal((await page.locator("[data-admin-selected-count]").innerText()).trim(), "Выбрано: 2 товара");
    await page.locator(`[data-admin-product="${draft.legacyId}"] [data-select-product]`).check();
    assert.equal((await page.locator("[data-admin-selected-count]").innerText()).trim(), "Выбрано: 3 товара");
    await page.selectOption("[data-admin-status-filter]", "active");
    await waitForProductRows(page, 2);
    assert.equal((await page.locator("[data-admin-selected-count]").innerText()).trim(), "Выбрано: 3 товара");

    await page.locator("[data-admin-clear-selection]").click();
    assert.equal((await page.locator("[data-admin-selected-count]").innerText()).trim(), "Выбрано: 0 товаров");
    assert.equal(await page.locator("[data-select-product]:checked").count(), 0);
    await page.locator(`[data-admin-product="${activeOne.legacyId}"] [data-select-product]`).check();
    assert.equal((await page.locator("[data-admin-selected-count]").innerText()).trim(), "Выбрано: 1 товар");
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    for (const product of created) await fx.deleteProduct(admin, product.id);
    await context.close();
  }
});

test("admin bulk price previews changes, skips oldPrice conflicts, preserves fields and applies percent rounding", { timeout: 150000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  const errors = [];
  const dialogs = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  page.on("dialog", async (dialog) => {
    dialogs.push(dialog.message());
    await dialog.accept();
  });
  const suffix = fx.uid("bulk-price");
  const created = [];
  try {
    const valid = await fx.createProduct(admin, {
      categoryId: category.id,
      name: `Bulk price valid ${suffix}`,
      priceMinor: 129000,
      image: "assets/img/hero.jpg"
    });
    const conflict = await fx.createProduct(admin, {
      categoryId: category.id,
      name: `Bulk price conflict ${suffix}`,
      priceMinor: 200000
    });
    const low = await fx.createProduct(admin, {
      categoryId: category.id,
      name: `Bulk price low ${suffix}`,
      priceMinor: 9900
    });
    created.push(valid, conflict, low);
    await admin.query(
      "UPDATE public.products SET compare_at_price_minor=500000, badge_code='New', metadata='{\"homeSections\":[\"superprice\",\"new\"],\"homeOrder\":3}'::jsonb WHERE id=$1",
      [valid.id]
    );
    await admin.query("UPDATE public.products SET compare_at_price_minor=205000 WHERE id=$1", [conflict.id]);
    await loginAdminUi(page);
    await page.fill("[data-admin-search]", suffix);
    await waitForProductRows(page, 3);
    await page.selectOption("[data-admin-status-filter]", "active");
    await waitForProductRows(page, 3);
    await page.locator("[data-admin-select-visible]").click();
    await openBulkPriceModal(page);
    await page.fill("#bulkPriceAmount", "100");
    await page.waitForFunction(() => document.querySelectorAll(".admin-bulk-preview-row").length === 3);
    const summary = (await page.locator(".admin-bulk-preview-summary").innerText()).replace(/\s+/g, " ").trim();
    assert.match(summary, /Выбрано: 3 товара/);
    assert.match(summary, /К обновлению: 2/);
    assert.match(summary, /Пропущено: 1/);
    assert.match(await page.locator(".admin-bulk-preview-warning").innerText(), /Конфликт старой цены/);
    const warningText = (await page.locator(".admin-bulk-preview-warning").innerText()).replace(/\s+/g, " ");
    assert.match(warningText, /2\D*050\D*₸\D*<\D*2\D*100\D*₸/);

    await page.locator("[data-apply-bulk-price]").click();
    await page.locator("[data-bulk-price-result]").waitFor({ state: "visible" });
    assert.match(dialogs[0], /Обновить цены: 2 товара/);
    assert.match(dialogs[0], /Пропущено: 1/);
    assert.match(await page.locator("[data-bulk-result-summary]").innerText(), /Успешно: 2/);
    assert.match(await page.locator("[data-bulk-result-summary]").innerText(), /Пропущено: 1/);
    assert.equal(await page.locator(`[data-bulk-result-id="${conflict.legacyId}"]`).count(), 1);
    assert.equal((await page.locator("[data-admin-selected-count]").innerText()).trim(), "Выбрано: 1 товар");
    const afterFixed = (await admin.query("SELECT base_price_minor, compare_at_price_minor FROM public.products WHERE id=$1", [valid.id])).rows[0];
    assert.equal(afterFixed.base_price_minor, "139000");
    assert.equal(afterFixed.compare_at_price_minor, "500000");
    const conflictAfterFixed = (await admin.query("SELECT base_price_minor FROM public.products WHERE id=$1", [conflict.id])).rows[0];
    assert.equal(conflictAfterFixed.base_price_minor, "200000");
    const preserved = (await admin.query(
      `SELECT p.legacy_id, p.status, p.category_id, p.base_price_minor, p.compare_at_price_minor,
              p.badge_code, p.metadata, p.package_label, pt.name, pt.description,
              pt.details, pi.storage_key
         FROM public.products p
         JOIN public.product_translations pt ON pt.product_id=p.id AND pt.locale='ru'
         LEFT JOIN public.product_images pi ON pi.product_id=p.id AND pi.is_primary
        WHERE p.id=$1`,
      [valid.id]
    )).rows[0];
    assert.equal(preserved.legacy_id, valid.legacyId);
    assert.equal(preserved.status, "active");
    assert.equal(preserved.category_id, category.id);
    assert.equal(preserved.base_price_minor, "139000");
    assert.equal(preserved.compare_at_price_minor, "500000");
    assert.equal(preserved.badge_code, "New");
    assert.deepEqual(preserved.metadata.homeSections, ["superprice", "new"]);
    assert.equal(preserved.metadata.homeOrder, 3);
    assert.equal(preserved.package_label, "1 кг");
    assert.equal(preserved.name, valid.name);
    assert.equal(preserved.description, `Synthetic test description for ${valid.name}`);
    assert.deepEqual(preserved.details, []);
    assert.equal(preserved.storage_key, "assets/img/hero.jpg");

    await page.locator("[data-bulk-price-result] [data-close-bulk-price]").click();
    await page.locator("[data-bulk-price-modal].is-open").waitFor({ state: "hidden" });
    assert.equal(await page.inputValue("[data-admin-status-filter]"), "active");
    assert.equal(await page.inputValue("[data-admin-search]"), suffix);
    assert.equal((await page.locator('[data-admin-product="' + valid.legacyId + '"] [data-select-product]').isChecked()), false);

    await page.locator("[data-admin-clear-selection]").click();
    await page.locator(`[data-admin-product="${valid.legacyId}"] [data-select-product]`).check();
    await page.locator(`[data-admin-product="${low.legacyId}"] [data-select-product]`).check();
    await openBulkPriceModal(page);
    await page.selectOption("#bulkPriceMode", "percent");
    await page.selectOption("#bulkPriceDirection", "decrease");
    await page.fill("#bulkPriceAmount", "10");
    await page.waitForFunction(() => document.querySelectorAll(".admin-bulk-preview-row").length === 2);
    await page.locator("[data-apply-bulk-price]").click();
    await page.locator("[data-bulk-price-result]").waitFor({ state: "visible" });
    assert.match(await page.locator("[data-bulk-result-summary]").innerText(), /Успешно: 2/);
    const afterPercent = (await admin.query(
      "SELECT legacy_id, base_price_minor FROM public.products WHERE id = ANY($1::uuid[])",
      [[valid.id, low.id]]
    )).rows;
    const byId = new Map(afterPercent.map((row) => [row.legacy_id, row.base_price_minor]));
    assert.equal(byId.get(valid.legacyId), "125100");
    assert.equal(byId.get(low.legacyId), "17900");

    await page.locator("[data-bulk-price-result] [data-close-bulk-price]").click();
    await page.locator("[data-bulk-price-modal].is-open").waitFor({ state: "hidden" });
    await page.locator(`[data-admin-product="${low.legacyId}"] [data-select-product]`).check();
    await openBulkPriceModal(page);
    await page.selectOption("#bulkPriceDirection", "decrease");
    await page.fill("#bulkPriceAmount", "1000");
    await page.waitForFunction(() => document.querySelector(".admin-bulk-preview-warning")?.textContent.includes("больше нуля"));
    assert.equal(await page.locator("[data-apply-bulk-price]").isDisabled(), true);
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    for (const product of created) await fx.deleteProduct(admin, product.id);
    await context.close();
  }
});

test("admin bulk price reports partial PUT errors and keeps failed products selected", { timeout: 150000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  const errors = [];
  const requestCounts = new Map();
  page.on("pageerror", (error) => errors.push(String(error)));
  page.on("dialog", async (dialog) => dialog.accept());
  page.on("request", (request) => {
    if (request.method() !== "PUT") return;
    const match = request.url().match(/\/api\/admin\/products\/([^/?]+)$/);
    if (!match) return;
    const id = decodeURIComponent(match[1]);
    requestCounts.set(id, (requestCounts.get(id) || 0) + 1);
  });
  const suffix = fx.uid("bulk-partial");
  const created = [];
  try {
    const failing = await fx.createProduct(admin, { categoryId: category.id, name: `Bulk partial failing ${suffix}`, priceMinor: 10000 });
    const succeeding = await fx.createProduct(admin, { categoryId: category.id, name: `Bulk partial succeeding ${suffix}`, priceMinor: 20000 });
    created.push(failing, succeeding);
    await page.route(`**/api/admin/products/${encodeURIComponent(failing.legacyId)}`, async (route) => {
      if (route.request().method() !== "PUT") return route.continue();
      return route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ error: "Синтетическая ошибка обновления" })
      });
    });
    await loginAdminUi(page);
    await page.fill("[data-admin-search]", suffix);
    await waitForProductRows(page, 2);
    await page.selectOption("[data-admin-status-filter]", "active");
    await waitForProductRows(page, 2);
    await page.locator("[data-admin-select-visible]").click();
    await openBulkPriceModal(page);
    await page.fill("#bulkPriceAmount", "50");
    await page.waitForFunction(() => document.querySelectorAll(".admin-bulk-preview-row").length === 2);
    await page.locator("[data-apply-bulk-price]").click();
    await page.locator("[data-bulk-price-result]").waitFor({ state: "visible" });
    const resultSummary = await page.locator("[data-bulk-result-summary]").innerText();
    assert.match(resultSummary, /Успешно: 1/);
    assert.match(resultSummary, /Ошибок: 1/);
    assert.equal(await page.locator(`[data-bulk-result-id="${failing.legacyId}"]`).count(), 1);
    assert.match(await page.locator(`[data-bulk-result-id="${failing.legacyId}"]`).innerText(), /Синтетическая ошибка обновления/);
    assert.equal(requestCounts.get(failing.legacyId), 1);
    assert.equal(requestCounts.get(succeeding.legacyId), 1);
    assert.equal((await admin.query("SELECT base_price_minor FROM public.products WHERE id=$1", [failing.id])).rows[0].base_price_minor, "10000");
    assert.equal((await admin.query("SELECT base_price_minor FROM public.products WHERE id=$1", [succeeding.id])).rows[0].base_price_minor, "25000");
    assert.equal((await page.locator("[data-admin-selected-count]").innerText()).trim(), "Выбрано: 1 товар");

    await page.locator("[data-bulk-price-result] [data-close-bulk-price]").click();
    await page.locator("[data-bulk-price-modal].is-open").waitFor({ state: "hidden" });
    assert.equal(await page.locator(`[data-admin-product="${failing.legacyId}"] [data-select-product]`).isChecked(), true);
    assert.equal(await page.locator(`[data-admin-product="${succeeding.legacyId}"] [data-select-product]`).isChecked(), false);
    assert.equal(await page.inputValue("[data-admin-status-filter]"), "active");
    assert.equal(await page.inputValue("[data-admin-search]"), suffix);
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    for (const product of created) await fx.deleteProduct(admin, product.id);
    await context.close();
  }
});

test("admin bulk price preflight rejects stale preview and refreshes on demand", { timeout: 150000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  const errors = [];
  const dialogs = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  page.on("dialog", async (dialog) => {
    dialogs.push(dialog.message());
    await dialog.accept();
  });
  const suffix = fx.uid("bulk-stale");
  const created = [];
  try {
    const stale = await fx.createProduct(admin, { categoryId: category.id, name: `Bulk stale preview ${suffix}`, priceMinor: 10000 });
    const clean = await fx.createProduct(admin, { categoryId: category.id, name: `Bulk clean preview ${suffix}`, priceMinor: 20000 });
    created.push(stale, clean);
    await loginAdminUi(page);
    await page.fill("[data-admin-search]", suffix);
    await waitForProductRows(page, 2);
    await page.locator("[data-admin-select-visible]").click();
    await openBulkPriceModal(page);
    await page.fill("#bulkPriceAmount", "100");
    await page.waitForFunction(() => document.querySelectorAll(".admin-bulk-preview-row").length === 2);

    await admin.query(
      "UPDATE public.product_translations SET name=$2 WHERE product_id=$1 AND locale='ru'",
      [stale.id, `Bulk externally changed ${suffix}`]
    );
    await admin.query(
      "UPDATE public.products SET base_price_minor=15000, updated_at=updated_at + interval '1 second' WHERE id=$1",
      [stale.id]
    );

    await page.locator("[data-apply-bulk-price]").click();
    await page.locator("[data-bulk-price-result]").waitFor({ state: "visible" });
    assert.match(dialogs[0], /Обновить цены: 1 товар/);
    assert.match(dialogs[0], /Конфликтов: 1/);
    const resultSummary = await page.locator("[data-bulk-result-summary]").innerText();
    assert.match(resultSummary, /Успешно: 1/);
    assert.match(resultSummary, /Конфликтов: 1/);
    const conflictRow = page.locator(`[data-bulk-result-id="${stale.legacyId}"]`);
    assert.match(await conflictRow.getAttribute("class"), /is-conflict/);
    assert.match(await conflictRow.innerText(), /Конфликт/);
    assert.match(await conflictRow.innerText(), /изменён после открытия предпросмотра/);
    assert.equal((await admin.query("SELECT base_price_minor FROM public.products WHERE id=$1", [stale.id])).rows[0].base_price_minor, "15000");
    assert.equal((await admin.query("SELECT base_price_minor FROM public.products WHERE id=$1", [clean.id])).rows[0].base_price_minor, "30000");
    const staleName = (await admin.query(
      "SELECT pt.name FROM public.product_translations pt WHERE pt.product_id=$1 AND pt.locale='ru'",
      [stale.id]
    )).rows[0].name;
    assert.equal(staleName, `Bulk externally changed ${suffix}`);
    assert.equal((await page.locator("[data-admin-selected-count]").innerText()).trim(), "Выбрано: 1 товар");
    assert.equal(await page.locator(`[data-admin-product="${stale.legacyId}"] [data-select-product]`).isChecked(), true);
    assert.equal(await page.locator(`[data-admin-product="${clean.legacyId}"] [data-select-product]`).isChecked(), false);

    await page.locator("[data-bulk-result-refresh]").click();
    await page.locator("[data-bulk-price-form]").waitFor({ state: "visible" });
    assert.equal(await page.locator("[data-bulk-price-result]").isHidden(), true);
    assert.equal(await page.locator("[data-bulk-conflict-note]").isHidden(), true);
    assert.equal(await page.inputValue("#bulkPriceAmount"), "100");
    await page.waitForFunction(() => document.querySelectorAll(".admin-bulk-preview-row").length === 1);
    assert.equal(await page.locator(".admin-bulk-preview-warning").count(), 0);
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    for (const product of created) await fx.deleteProduct(admin, product.id);
    await context.close();
  }
});

test("admin bulk price handles a server 409 conflict and continues other PUTs", { timeout: 150000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  const errors = [];
  const putStatuses = new Map();
  const putBodies = new Map();
  page.on("pageerror", (error) => errors.push(String(error)));
  page.on("dialog", async (dialog) => dialog.accept());
  page.on("response", (response) => {
    if (response.request().method() !== "PUT") return;
    const match = response.url().match(/\/api\/admin\/products\/([^/?]+)$/);
    if (match) putStatuses.set(decodeURIComponent(match[1]), response.status());
  });
  page.on("request", (request) => {
    if (request.method() !== "PUT") return;
    const match = request.url().match(/\/api\/admin\/products\/([^/?]+)$/);
    if (match) putBodies.set(decodeURIComponent(match[1]), request.postDataJSON());
  });
  const suffix = fx.uid("bulk-409");
  const created = [];
  try {
    const conflicting = await fx.createProduct(admin, { categoryId: category.id, name: `Bulk 409 conflicting ${suffix}`, priceMinor: 10000 });
    const succeeding = await fx.createProduct(admin, { categoryId: category.id, name: `Bulk 409 succeeding ${suffix}`, priceMinor: 20000 });
    created.push(conflicting, succeeding);
    await page.route(`**/api/admin/products/${encodeURIComponent(conflicting.legacyId)}`, async (route) => {
      if (route.request().method() !== "PUT") return route.continue();
      await admin.query(
        "UPDATE public.product_translations SET name=$2 WHERE product_id=$1 AND locale='ru'",
        [conflicting.id, `Bulk 409 external ${suffix}`]
      );
      await admin.query(
        "UPDATE public.products SET base_price_minor=15000, updated_at=now() + interval '1 second' WHERE id=$1",
        [conflicting.id]
      );
      return route.continue();
    });
    await loginAdminUi(page);
    await page.fill("[data-admin-search]", suffix);
    await waitForProductRows(page, 2);
    await page.locator("[data-admin-select-visible]").click();
    await openBulkPriceModal(page);
    await page.fill("#bulkPriceAmount", "100");
    await page.waitForFunction(() => document.querySelectorAll(".admin-bulk-preview-row").length === 2);
    await page.locator("[data-apply-bulk-price]").click();
    await page.locator("[data-bulk-price-result]").waitFor({ state: "visible" });
    assert.equal(putStatuses.get(conflicting.legacyId), 409);
    assert.equal(putStatuses.get(succeeding.legacyId), 200);
    assert.equal(typeof putBodies.get(conflicting.legacyId).expectedUpdatedAt, "string");
    assert.equal(typeof putBodies.get(succeeding.legacyId).expectedUpdatedAt, "string");
    const resultSummary = await page.locator("[data-bulk-result-summary]").innerText();
    assert.match(resultSummary, /Успешно: 1/);
    assert.match(resultSummary, /Конфликтов: 1/);
    const conflictRow = page.locator(`[data-bulk-result-id="${conflicting.legacyId}"]`);
    assert.match(await conflictRow.getAttribute("class"), /is-conflict/);
    assert.match(await conflictRow.innerText(), /Конфликт/);
    assert.equal((await admin.query("SELECT base_price_minor FROM public.products WHERE id=$1", [conflicting.id])).rows[0].base_price_minor, "15000");
    assert.equal((await admin.query("SELECT base_price_minor FROM public.products WHERE id=$1", [succeeding.id])).rows[0].base_price_minor, "30000");
    const conflictName = (await admin.query(
      "SELECT pt.name FROM public.product_translations pt WHERE pt.product_id=$1 AND pt.locale='ru'",
      [conflicting.id]
    )).rows[0].name;
    assert.equal(conflictName, `Bulk 409 external ${suffix}`);
    assert.equal((await page.locator("[data-admin-selected-count]").innerText()).trim(), "Выбрано: 1 товар");
    assert.equal(await page.locator(`[data-admin-product="${conflicting.legacyId}"] [data-select-product]`).isChecked(), true);
    assert.equal(await page.locator(`[data-admin-product="${succeeding.legacyId}"] [data-select-product]`).isChecked(), false);
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    for (const product of created) await fx.deleteProduct(admin, product.id);
    await context.close();
  }
});

test("admin bulk price repeated submit sends one preflight GET and one PUT per product", { timeout: 150000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  const errors = [];
  const dialogs = [];
  let getCount = 0;
  const putCounts = new Map();
  page.on("pageerror", (error) => errors.push(String(error)));
  page.on("dialog", async (dialog) => {
    dialogs.push(dialog.message());
    await dialog.accept();
  });
  page.on("request", (request) => {
    if (request.method() === "GET" && /\/api\/admin\/products$/.test(request.url())) getCount += 1;
    if (request.method() !== "PUT") return;
    const match = request.url().match(/\/api\/admin\/products\/([^/?]+)$/);
    if (!match) return;
    const id = decodeURIComponent(match[1]);
    putCounts.set(id, (putCounts.get(id) || 0) + 1);
  });
  const suffix = fx.uid("bulk-repeat");
  const created = [];
  try {
    const one = await fx.createProduct(admin, { categoryId: category.id, name: `Bulk repeat one ${suffix}`, priceMinor: 10000 });
    const two = await fx.createProduct(admin, { categoryId: category.id, name: `Bulk repeat two ${suffix}`, priceMinor: 20000 });
    created.push(one, two);
    await loginAdminUi(page);
    await page.fill("[data-admin-search]", suffix);
    await waitForProductRows(page, 2);
    await page.locator("[data-admin-select-visible]").click();
    await openBulkPriceModal(page);
    await page.fill("#bulkPriceAmount", "50");
    await page.waitForFunction(() => document.querySelectorAll(".admin-bulk-preview-row").length === 2);
    const getsBeforeSubmit = getCount;
    await page.evaluate(() => {
      const form = document.querySelector("[data-bulk-price-form]");
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await page.locator("[data-bulk-price-result]").waitFor({ state: "visible" });
    assert.equal(getCount - getsBeforeSubmit, 1);
    assert.equal(dialogs.length, 1);
    assert.equal(putCounts.get(one.legacyId), 1);
    assert.equal(putCounts.get(two.legacyId), 1);
    assert.equal((await admin.query("SELECT base_price_minor FROM public.products WHERE id=$1", [one.id])).rows[0].base_price_minor, "15000");
    assert.equal((await admin.query("SELECT base_price_minor FROM public.products WHERE id=$1", [two.id])).rows[0].base_price_minor, "25000");
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    for (const product of created) await fx.deleteProduct(admin, product.id);
    await context.close();
  }
});

test("admin bulk price modal works in KZ on 360 and 390 mobile widths without overflow", { timeout: 120000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  const suffix = fx.uid("bulk-mobile");
  const created = [];
  try {
    const product = await fx.createProduct(admin, { categoryId: category.id, name: `Bulk mobile ${suffix}`, priceMinor: 129000 });
    created.push(product);
    await loginAdminUi(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.fill("[data-admin-search]", suffix);
    await waitForProductRows(page, 1);
    await page.locator("[data-admin-select-visible]").click();
    assert.equal((await page.locator("[data-admin-selected-count]").innerText()).trim(), "Выбрано: 1 товар");
    await page.locator('[data-lang="kz"]:visible').first().click();
    await page.waitForFunction(() => window.NissoI18n && window.NissoI18n.lang === "kz");
    await page.waitForFunction(() => document.querySelector("[data-admin-selected-count]")?.textContent.includes("Таңдалды"));
    assert.match(await page.locator("[data-admin-selected-count]").innerText(), /Таңдалды: 1 тауар/);
    await openBulkPriceModal(page);
    assert.equal((await page.locator("#bulkPriceTitle").innerText()).trim(), "Бағаларды өзгерту");
    assert.equal((await page.locator("[data-bulk-price-amount-label]").textContent()).trim(), "Сомаға, ₸");
    assert.deepEqual(
      (await page.locator("#bulkPriceMode option").allTextContents()).map((value) => value.trim()),
      ["Тұрақты сома", "Пайыз"]
    );
    await page.fill("#bulkPriceAmount", "10");
    await page.waitForFunction(() => document.querySelectorAll(".admin-bulk-preview-row").length === 1);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    await page.setViewportSize({ width: 360, height: 800 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    const overflow = await page.locator("[data-bulk-price-modal] .admin-form-panel").evaluate((el) => el.scrollWidth > el.clientWidth + 1);
    assert.equal(overflow, false);

    await admin.query(
      "UPDATE public.products SET updated_at=updated_at + interval '1 second' WHERE id=$1",
      [product.id]
    );
    await page.locator("[data-apply-bulk-price]").click();
    await page.locator("[data-bulk-price-result]").waitFor({ state: "visible" });
    assert.match(await page.locator("[data-bulk-result-summary]").innerText(), /Қақтығыстар: 1/);
    const conflictRow = page.locator(`[data-bulk-result-id="${product.legacyId}"]`);
    assert.match(await conflictRow.innerText(), /Қақтығыс/);
    assert.match(await conflictRow.innerText(), /өзгертілді/);
    assert.equal(await page.locator("[data-bulk-result-refresh]").isVisible(), true);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    await page.locator("[data-bulk-result-refresh]").click();
    await page.locator("[data-bulk-price-form]").waitFor({ state: "visible" });
    assert.equal(await page.locator("[data-bulk-conflict-note]").isHidden(), true);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    for (const product of created) await fx.deleteProduct(admin, product.id);
    await context.close();
  }
});

test("admin bulk status activates only drafts, skips archived and preserves product fields", { timeout: 150000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  const errors = [];
  const dialogs = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  page.on("dialog", async (dialog) => {
    dialogs.push(dialog.message());
    await dialog.accept();
  });
  const suffix = fx.uid("bulk-status-activate");
  const created = [];
  try {
    const draft = await fx.createProduct(admin, {
      categoryId: category.id,
      name: `Bulk status draft ${suffix}`,
      priceMinor: 10000,
      image: "assets/img/hero.jpg"
    });
    const active = await fx.createProduct(admin, { categoryId: category.id, name: `Bulk status active ${suffix}`, priceMinor: 12000 });
    const archived = await fx.createProduct(admin, { categoryId: category.id, name: `Bulk status archived ${suffix}`, priceMinor: 14000 });
    created.push(draft, active, archived);
    await admin.query(
      "UPDATE public.products SET status='draft', compare_at_price_minor=15000, badge_code='New', metadata='{\"homeSections\":[\"superprice\",\"popular\"],\"homeOrder\":4}'::jsonb WHERE id=$1",
      [draft.id]
    );
    await admin.query("UPDATE public.products SET status='archived' WHERE id=$1", [archived.id]);
    await loginAdminUi(page);
    await page.fill("[data-admin-search]", suffix);
    await waitForProductRows(page, 3);
    await page.locator("[data-admin-select-visible]").click();
    assert.equal((await page.locator("[data-admin-selected-count]").innerText()).trim(), "Выбрано: 3 товара");
    await openBulkStatusModal(page);
    assert.equal(await page.inputValue("#bulkStatusAction"), "");
    assert.equal(await page.locator("[data-apply-bulk-status]").isDisabled(), true);
    assert.equal(await page.locator("[data-bulk-status-preview] .admin-bulk-preview-row").count(), 0);

    await page.selectOption("#bulkStatusAction", "activate");
    await page.waitForFunction(() => document.querySelectorAll("[data-bulk-status-preview] .admin-bulk-preview-row").length === 3);
    const summary = (await page.locator("[data-bulk-status-preview] .admin-bulk-preview-summary").innerText()).replace(/\s+/g, " ").trim();
    assert.match(summary, /Выбрано: 3 товара/);
    assert.match(summary, /К изменению: 1/);
    assert.match(summary, /Пропущено: 2/);
    assert.match(summary, /Конфликтов: 0/);
    assert.match(await page.locator(`[data-bulk-status-preview-id="${draft.legacyId}"]`).innerText(), /Черновик/);
    assert.match(await page.locator(`[data-bulk-status-preview-id="${draft.legacyId}"]`).innerText(), /Активен/);
    assert.match(await page.locator(`[data-bulk-status-preview-id="${active.legacyId}"]`).innerText(), /Уже в этом статусе/);
    assert.match(await page.locator(`[data-bulk-status-preview-id="${archived.legacyId}"]`).innerText(), /используйте восстановление/);

    await page.locator("[data-apply-bulk-status]").click();
    await page.locator("[data-bulk-status-result]").waitFor({ state: "visible" });
    assert.match(dialogs[0], /Активировать: 1 товар/);
    assert.match(dialogs[0], /Пропущено: 2/);
    const resultSummary = (await page.locator("[data-bulk-status-result-summary]").innerText()).replace(/\s+/g, " ");
    assert.match(resultSummary, /Успешно: 1/);
    assert.match(resultSummary, /Ошибок: 0/);
    assert.match(resultSummary, /Конфликтов: 0/);
    assert.match(resultSummary, /Пропущено: 2/);
    assert.equal((await admin.query("SELECT status FROM public.products WHERE id=$1", [draft.id])).rows[0].status, "active");
    assert.equal((await admin.query("SELECT status FROM public.products WHERE id=$1", [active.id])).rows[0].status, "active");
    assert.equal((await admin.query("SELECT status FROM public.products WHERE id=$1", [archived.id])).rows[0].status, "archived");
    const preserved = (await admin.query(
      `SELECT p.status, p.category_id, p.base_price_minor, p.compare_at_price_minor,
              p.badge_code, p.metadata, pt.name, pt.description, pi.storage_key
         FROM public.products p
         JOIN public.product_translations pt ON pt.product_id=p.id AND pt.locale='ru'
         LEFT JOIN public.product_images pi ON pi.product_id=p.id AND pi.is_primary
        WHERE p.id=$1`,
      [draft.id]
    )).rows[0];
    assert.equal(preserved.status, "active");
    assert.equal(preserved.category_id, category.id);
    assert.equal(preserved.base_price_minor, "10000");
    assert.equal(preserved.compare_at_price_minor, "15000");
    assert.equal(preserved.badge_code, "New");
    assert.deepEqual(preserved.metadata.homeSections, ["superprice", "popular"]);
    assert.equal(preserved.metadata.homeOrder, 4);
    assert.equal(preserved.name, draft.name);
    assert.equal(preserved.description, `Synthetic test description for ${draft.name}`);
    assert.equal(preserved.storage_key, "assets/img/hero.jpg");
    assert.equal((await page.locator("[data-admin-selected-count]").innerText()).trim(), "Выбрано: 2 товара");
    assert.equal(await page.locator(`[data-admin-product="${draft.legacyId}"] [data-select-product]`).isChecked(), false);
    assert.equal(await page.locator(`[data-admin-product="${active.legacyId}"] [data-select-product]`).isChecked(), true);
    assert.equal(await page.locator(`[data-admin-product="${archived.legacyId}"] [data-select-product]`).isChecked(), true);
    assert.equal(await page.inputValue("[data-admin-search]"), suffix);
    assert.equal(await page.inputValue("[data-admin-status-filter]"), "all");
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    for (const product of created) await fx.deleteProduct(admin, product.id);
    await context.close();
  }
});

test("admin bulk status transitions draft, archive and both restore actions with explicit skips", { timeout: 200000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  const errors = [];
  let deleteCount = 0;
  page.on("pageerror", (error) => errors.push(String(error)));
  page.on("dialog", async (dialog) => dialog.accept());
  page.on("request", (request) => {
    if (request.method() === "DELETE" && /\/api\/admin\/products\//.test(request.url())) deleteCount += 1;
  });
  const suffix = fx.uid("bulk-status-matrix");
  const created = [];
  const checkbox = (product) => page.locator(`[data-admin-product="${product.legacyId}"] [data-select-product]`);
  const resetSelection = async () => {
    const clear = page.locator("[data-admin-clear-selection]");
    if (await clear.isEnabled()) await clear.click();
  };
  const applyAction = async (action, products) => {
    for (const product of products) await checkbox(product).check();
    await openBulkStatusModal(page);
    await page.selectOption("#bulkStatusAction", action);
    await page.waitForFunction(() => document.querySelectorAll("[data-bulk-status-preview] .admin-bulk-preview-row").length > 0);
    await page.locator("[data-apply-bulk-status]").click();
    await page.locator("[data-bulk-status-result]").waitFor({ state: "visible" });
    const summary = (await page.locator("[data-bulk-status-result-summary]").innerText()).replace(/\s+/g, " ");
    await page.locator("[data-bulk-status-result] [data-close-bulk-status]").click();
    await page.locator("[data-bulk-status-modal].is-open").waitFor({ state: "hidden" });
    await resetSelection();
    return summary;
  };
  try {
    const toDraft = await fx.createProduct(admin, { categoryId: category.id, name: `Bulk matrix to draft ${suffix}`, priceMinor: 11000 });
    const archiveActive = await fx.createProduct(admin, { categoryId: category.id, name: `Bulk matrix archive active ${suffix}`, priceMinor: 12000 });
    const archiveDraft = await fx.createProduct(admin, { categoryId: category.id, name: `Bulk matrix archive draft ${suffix}`, priceMinor: 13000 });
    const restoreActive = await fx.createProduct(admin, { categoryId: category.id, name: `Bulk matrix restore active ${suffix}`, priceMinor: 14000 });
    const restoreDraft = await fx.createProduct(admin, { categoryId: category.id, name: `Bulk matrix restore draft ${suffix}`, priceMinor: 15000 });
    created.push(toDraft, archiveActive, archiveDraft, restoreActive, restoreDraft);
    await admin.query("UPDATE public.products SET status='draft' WHERE id=$1", [archiveDraft.id]);
    await admin.query("UPDATE public.products SET status='archived' WHERE id=$1", [restoreActive.id]);
    await admin.query("UPDATE public.products SET status='archived' WHERE id=$1", [restoreDraft.id]);
    await loginAdminUi(page);
    await page.fill("[data-admin-search]", suffix);
    await waitForProductRows(page, 5);

    assert.match(await applyAction("draft", [toDraft]), /Успешно: 1/);
    assert.equal((await admin.query("SELECT status FROM public.products WHERE id=$1", [toDraft.id])).rows[0].status, "draft");

    const archiveSummary = await applyAction("archive", [archiveActive, archiveDraft, restoreActive]);
    assert.match(archiveSummary, /Успешно: 2/);
    assert.match(archiveSummary, /Пропущено: 1/);
    assert.equal((await admin.query("SELECT status FROM public.products WHERE id=$1", [archiveActive.id])).rows[0].status, "archived");
    assert.equal((await admin.query("SELECT status FROM public.products WHERE id=$1", [archiveDraft.id])).rows[0].status, "archived");
    assert.equal((await admin.query("SELECT status FROM public.products WHERE id=$1", [restoreActive.id])).rows[0].status, "archived");

    const restoreActiveSummary = await applyAction("restore-active", [restoreActive, toDraft]);
    assert.match(restoreActiveSummary, /Успешно: 1/);
    assert.match(restoreActiveSummary, /Пропущено: 1/);
    assert.equal((await admin.query("SELECT status FROM public.products WHERE id=$1", [restoreActive.id])).rows[0].status, "active");
    assert.equal((await admin.query("SELECT status FROM public.products WHERE id=$1", [toDraft.id])).rows[0].status, "draft");

    const restoreDraftSummary = await applyAction("restore-draft", [restoreDraft, restoreActive]);
    assert.match(restoreDraftSummary, /Успешно: 1/);
    assert.match(restoreDraftSummary, /Пропущено: 1/);
    assert.equal((await admin.query("SELECT status FROM public.products WHERE id=$1", [restoreDraft.id])).rows[0].status, "draft");
    assert.equal((await admin.query("SELECT status FROM public.products WHERE id=$1", [restoreActive.id])).rows[0].status, "active");
    assert.equal(await page.inputValue("[data-admin-search]"), suffix);
    assert.equal(deleteCount, 0);
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    for (const product of created) await fx.deleteProduct(admin, product.id);
    await context.close();
  }
});

test("admin bulk status reports preflight conflicts, server 409 and partial PUT errors", { timeout: 200000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  const errors = [];
  const dialogs = [];
  const requestCounts = new Map();
  const putStatuses = new Map();
  const putBodies = new Map();
  page.on("pageerror", (error) => errors.push(String(error)));
  page.on("dialog", async (dialog) => {
    dialogs.push(dialog.message());
    await dialog.accept();
  });
  page.on("request", (request) => {
    if (request.method() !== "PUT") return;
    const match = request.url().match(/\/api\/admin\/products\/([^/?]+)$/);
    if (!match) return;
    const id = decodeURIComponent(match[1]);
    requestCounts.set(id, (requestCounts.get(id) || 0) + 1);
    putBodies.set(id, request.postDataJSON());
  });
  page.on("response", (response) => {
    if (response.request().method() !== "PUT") return;
    const match = response.url().match(/\/api\/admin\/products\/([^/?]+)$/);
    if (match) putStatuses.set(decodeURIComponent(match[1]), response.status());
  });
  const suffix = fx.uid("bulk-status-conflict");
  const created = [];
  try {
    const stale = await fx.createProduct(admin, { categoryId: category.id, name: `Bulk status stale ${suffix}`, priceMinor: 10000 });
    const serverConflict = await fx.createProduct(admin, { categoryId: category.id, name: `Bulk status server conflict ${suffix}`, priceMinor: 10000 });
    const failing = await fx.createProduct(admin, { categoryId: category.id, name: `Bulk status failing ${suffix}`, priceMinor: 10000 });
    const succeeding = await fx.createProduct(admin, { categoryId: category.id, name: `Bulk status succeeding ${suffix}`, priceMinor: 10000 });
    created.push(stale, serverConflict, failing, succeeding);
    for (const product of created) {
      await admin.query("UPDATE public.products SET status='draft' WHERE id=$1", [product.id]);
    }
    await page.route(`**/api/admin/products/${encodeURIComponent(serverConflict.legacyId)}`, async (route) => {
      if (route.request().method() !== "PUT") return route.continue();
      await admin.query(
        "UPDATE public.product_translations SET name=$2 WHERE product_id=$1 AND locale='ru'",
        [serverConflict.id, `Bulk status server fresh ${suffix}`]
      );
      await admin.query(
        "UPDATE public.products SET base_price_minor=15000, updated_at=now() + interval '1 second' WHERE id=$1",
        [serverConflict.id]
      );
      return route.continue();
    });
    await page.route(`**/api/admin/products/${encodeURIComponent(failing.legacyId)}`, async (route) => {
      if (route.request().method() !== "PUT") return route.continue();
      return route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ error: "Синтетическая ошибка статуса" })
      });
    });
    await loginAdminUi(page);
    await page.fill("[data-admin-search]", suffix);
    await waitForProductRows(page, 4);
    await page.locator("[data-admin-select-visible]").click();
    await openBulkStatusModal(page);
    await page.selectOption("#bulkStatusAction", "activate");
    await page.waitForFunction(() => document.querySelectorAll("[data-bulk-status-preview] .admin-bulk-preview-row").length === 4);

    await admin.query(
      "UPDATE public.product_translations SET name=$2 WHERE product_id=$1 AND locale='ru'",
      [stale.id, `Bulk status stale fresh ${suffix}`]
    );
    await admin.query(
      "UPDATE public.products SET base_price_minor=15000, updated_at=updated_at + interval '1 second' WHERE id=$1",
      [stale.id]
    );
    await page.locator("[data-apply-bulk-status]").click();
    await page.locator("[data-bulk-status-result]").waitFor({ state: "visible" });
    assert.match(dialogs[0], /Активировать: 3 товара/);
    assert.match(dialogs[0], /Конфликтов: 1/);
    const resultSummary = (await page.locator("[data-bulk-status-result-summary]").innerText()).replace(/\s+/g, " ");
    assert.match(resultSummary, /Успешно: 1/);
    assert.match(resultSummary, /Ошибок: 1/);
    assert.match(resultSummary, /Конфликтов: 2/);
    assert.match(resultSummary, /Пропущено: 0/);
    assert.equal(requestCounts.get(stale.legacyId) || 0, 0);
    assert.equal(requestCounts.get(serverConflict.legacyId), 1);
    assert.equal(requestCounts.get(failing.legacyId), 1);
    assert.equal(requestCounts.get(succeeding.legacyId), 1);
    assert.equal(putStatuses.get(serverConflict.legacyId), 409);
    assert.equal(putStatuses.get(failing.legacyId), 500);
    assert.equal(putStatuses.get(succeeding.legacyId), 200);
    assert.equal(typeof putBodies.get(serverConflict.legacyId).expectedUpdatedAt, "string");
    assert.equal(typeof putBodies.get(failing.legacyId).expectedUpdatedAt, "string");
    assert.equal(typeof putBodies.get(succeeding.legacyId).expectedUpdatedAt, "string");
    assert.equal((await admin.query("SELECT status FROM public.products WHERE id=$1", [stale.id])).rows[0].status, "draft");
    assert.equal((await admin.query("SELECT status FROM public.products WHERE id=$1", [serverConflict.id])).rows[0].status, "draft");
    assert.equal((await admin.query("SELECT status FROM public.products WHERE id=$1", [failing.id])).rows[0].status, "draft");
    assert.equal((await admin.query("SELECT status FROM public.products WHERE id=$1", [succeeding.id])).rows[0].status, "active");
    assert.equal((await admin.query("SELECT base_price_minor FROM public.products WHERE id=$1", [stale.id])).rows[0].base_price_minor, "15000");
    assert.equal((await admin.query("SELECT base_price_minor FROM public.products WHERE id=$1", [serverConflict.id])).rows[0].base_price_minor, "15000");
    const staleName = (await admin.query(
      "SELECT pt.name FROM public.product_translations pt WHERE pt.product_id=$1 AND pt.locale='ru'",
      [stale.id]
    )).rows[0].name;
    const serverName = (await admin.query(
      "SELECT pt.name FROM public.product_translations pt WHERE pt.product_id=$1 AND pt.locale='ru'",
      [serverConflict.id]
    )).rows[0].name;
    assert.equal(staleName, `Bulk status stale fresh ${suffix}`);
    assert.equal(serverName, `Bulk status server fresh ${suffix}`);
    assert.equal((await page.locator("[data-admin-selected-count]").innerText()).trim(), "Выбрано: 3 товара");
    assert.equal(await page.locator(`[data-admin-product="${succeeding.legacyId}"] [data-select-product]`).isChecked(), false);
    assert.equal(await page.locator("[data-bulk-status-result-refresh]").isVisible(), true);
    await page.locator("[data-bulk-status-result-refresh]").click();
    await page.locator("[data-bulk-status-form]").waitFor({ state: "visible" });
    assert.equal(await page.locator("[data-bulk-status-result]").isHidden(), true);
    assert.equal(await page.locator("[data-bulk-status-conflict-note]").isHidden(), true);
    assert.equal(await page.inputValue("#bulkStatusAction"), "activate");
    assert.equal((await page.locator("[data-admin-selected-count]").innerText()).trim(), "Выбрано: 3 товара");
    await page.waitForFunction(() => document.querySelectorAll("[data-bulk-status-preview] .admin-bulk-preview-row").length === 3);
    assert.equal(await page.locator("[data-bulk-status-preview] .admin-bulk-preview-row.is-conflict").count(), 0);
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    for (const product of created) await fx.deleteProduct(admin, product.id);
    await context.close();
  }
});

test("admin bulk status repeated submit sends one preflight GET and one PUT per product", { timeout: 150000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  const errors = [];
  const dialogs = [];
  let getCount = 0;
  const putCounts = new Map();
  page.on("pageerror", (error) => errors.push(String(error)));
  page.on("dialog", async (dialog) => {
    dialogs.push(dialog.message());
    await dialog.accept();
  });
  page.on("request", (request) => {
    if (request.method() === "GET" && /\/api\/admin\/products$/.test(request.url())) getCount += 1;
    if (request.method() !== "PUT") return;
    const match = request.url().match(/\/api\/admin\/products\/([^/?]+)$/);
    if (!match) return;
    const id = decodeURIComponent(match[1]);
    putCounts.set(id, (putCounts.get(id) || 0) + 1);
  });
  const suffix = fx.uid("bulk-status-repeat");
  const created = [];
  try {
    const one = await fx.createProduct(admin, { categoryId: category.id, name: `Bulk status repeat one ${suffix}`, priceMinor: 10000 });
    const two = await fx.createProduct(admin, { categoryId: category.id, name: `Bulk status repeat two ${suffix}`, priceMinor: 20000 });
    created.push(one, two);
    await admin.query("UPDATE public.products SET status='draft' WHERE id = ANY($1::uuid[])", [[one.id, two.id]]);
    await loginAdminUi(page);
    await page.fill("[data-admin-search]", suffix);
    await waitForProductRows(page, 2);
    await page.locator("[data-admin-select-visible]").click();
    await openBulkStatusModal(page);
    await page.selectOption("#bulkStatusAction", "activate");
    await page.waitForFunction(() => document.querySelectorAll("[data-bulk-status-preview] .admin-bulk-preview-row").length === 2);
    const getsBeforeSubmit = getCount;
    await page.evaluate(() => {
      const form = document.querySelector("[data-bulk-status-form]");
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await page.locator("[data-bulk-status-result]").waitFor({ state: "visible" });
    assert.equal(getCount - getsBeforeSubmit, 1);
    assert.equal(dialogs.length, 1);
    assert.equal(putCounts.get(one.legacyId), 1);
    assert.equal(putCounts.get(two.legacyId), 1);
    assert.equal((await admin.query("SELECT status FROM public.products WHERE id=$1", [one.id])).rows[0].status, "active");
    assert.equal((await admin.query("SELECT status FROM public.products WHERE id=$1", [two.id])).rows[0].status, "active");
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    for (const product of created) await fx.deleteProduct(admin, product.id);
    await context.close();
  }
});

test("admin bulk status modal works in KZ on 360 and 390 widths", { timeout: 120000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  const suffix = fx.uid("bulk-status-mobile");
  const created = [];
  try {
    const draft = await fx.createProduct(admin, { categoryId: category.id, name: `Bulk status mobile draft ${suffix}`, priceMinor: 10000 });
    const archived = await fx.createProduct(admin, { categoryId: category.id, name: `Bulk status mobile archived ${suffix}`, priceMinor: 12000 });
    created.push(draft, archived);
    await admin.query("UPDATE public.products SET status='draft' WHERE id=$1", [draft.id]);
    await admin.query("UPDATE public.products SET status='archived' WHERE id=$1", [archived.id]);
    await loginAdminUi(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.fill("[data-admin-search]", suffix);
    await waitForProductRows(page, 2);
    await page.locator("[data-admin-select-visible]").click();
    await page.locator('[data-lang="kz"]:visible').first().click();
    await page.waitForFunction(() => window.NissoI18n && window.NissoI18n.lang === "kz");
    await openBulkStatusModal(page);
    assert.equal(await page.inputValue("#bulkStatusAction"), "");
    assert.equal(await page.locator("[data-apply-bulk-status]").isDisabled(), true);
    assert.equal((await page.locator("#bulkStatusTitle").innerText()).trim(), "Күйді өзгерту");
    assert.deepEqual(
      (await page.locator("#bulkStatusAction option").allTextContents()).map((value) => value.trim()),
      ["Әрекетті таңдаңыз", "Белсендіру", "Жобаға ауыстыру", "Мұрағаттау", "Белсенді күйге қалпына келтіру", "Жобаға қалпына келтіру"]
    );
    await page.selectOption("#bulkStatusAction", "activate");
    await page.waitForFunction(() => document.querySelectorAll("[data-bulk-status-preview] .admin-bulk-preview-row").length === 2);
    const summary = (await page.locator("[data-bulk-status-preview] .admin-bulk-preview-summary").innerText()).replace(/\s+/g, " ");
    assert.match(summary, /Таңдалды: 2 тауар/);
    assert.match(summary, /Өзгертілетін: 1/);
    assert.match(summary, /Өткізілді: 1/);
    assert.match(summary, /Қақтығыстар: 0/);
    assert.match(await page.locator(`[data-bulk-status-preview-id="${archived.legacyId}"]`).innerText(), /Мұрағатталған тауар/);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    await page.setViewportSize({ width: 360, height: 800 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    const overflow = await page.locator("[data-bulk-status-modal] .admin-form-panel").evaluate((el) => el.scrollWidth > el.clientWidth + 1);
    assert.equal(overflow, false);
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    for (const product of created) await fx.deleteProduct(admin, product.id);
    await context.close();
  }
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
    await page.waitForURL(/product\.html\?id=/);
    await page.locator("[data-pdp]").waitFor({ state: "visible" });
    assert.match(await page.locator("[data-pdp-name]").innerText(), /Поисковая Ягода 500/);
    assert.match((await page.locator("[data-pdp-price]").innerText()).replace(/\u00a0/g, " "), /99\s*₸/);
    await page.goBack({ waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => Boolean(window.NissoStore && window.NissoStore.isSearchReady()));
    await waitForCards(1);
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
    await page.waitForURL(/product\.html\?id=/);
    await waitForPdp(page, searchProduct.legacyId);
    assert.match(await page.locator("[data-pdp-name]").innerText(), /Домашняя Ягода/);
    assert.match((await page.locator("[data-pdp-price]").innerText()).replace(/\u00a0/g, " "), /77\s*₸/);
    await page.goto(`${app.base}/?lang=ru`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => Boolean(window.NissoStore && window.NissoStore.isSearchReady()));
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
    await page.waitForURL(/product\.html\?id=/);
    await page.locator("[data-pdp]").waitFor({ state: "visible" });
    assert.match(await page.locator("[data-pdp-name]").innerText(), /Шапка Поисковая/);
    assert.match((await page.locator("[data-pdp-price]").innerText()).replace(/\u00a0/g, " "), /55\s*₸/);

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
      await page.waitForURL(/product\.html\?id=/);
      await waitForPdp(page, searchProduct.legacyId);
      assert.match(await page.locator("[data-pdp-name]").innerText(), /Мобильная Ягода/);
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
    await page.waitForURL(/product\.html\?id=/);
    await waitForPdp(page, discountProduct.legacyId);
    assert.equal(await page.locator("[data-pdp-discount]").innerText(), "−17%");
    await page.goto(`${app.base}/product.html?id=${encodeURIComponent(noPhotoProduct.legacyId)}&lang=ru`, { waitUntil: "domcontentloaded" });
    await waitForPdp(page, noPhotoProduct.legacyId);
    assert.equal(await page.locator("[data-pdp-media]").evaluate((el) => el.classList.contains("is-image-missing")), true);
    assert.match(await page.locator("[data-pdp-media] .card-photo-fallback").innerText(), /Нет фото/i);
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

test("product package and sale unit display separately in catalog, search and product page", async () => {
  const suffix = fx.uid("unit-display");
  const unitCategory = await fx.createCategory(admin, suffix);
  const categoryName = `Единицы ${suffix}`;
  await admin.query(
    "UPDATE public.category_translations SET name=$1 WHERE category_id=$2 AND locale='ru'",
    [categoryName, unitCategory.id]
  );
  const unitProduct = await fx.createProduct(admin, {
    categoryId: unitCategory.id,
    name: `Единицы Товар ${suffix}`,
    priceMinor: 12000
  });
  await admin.query(
    "UPDATE public.products SET sale_unit='package', package_label='500 г' WHERE id=$1",
    [unitProduct.id]
  );
  await admin.query(
    "UPDATE public.product_variants SET unit_label='упаковка' WHERE product_id=$1 AND is_default",
    [unitProduct.id]
  );

  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  try {
    await page.goto(`${app.base}/catalog.html?lang=ru&category=${encodeURIComponent(categoryName)}`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => Boolean(window.NissoStore && window.NissoStore.isSearchReady()));
    const card = page.locator("[data-products-grid] .product-card").filter({ hasText: unitProduct.name }).first();
    await card.waitFor({ state: "visible" });
    const cardText = (await card.innerText()).replace(/\u00a0/g, " ");
    assert.match(cardText, /500\s*г/);
    assert.match(cardText, /упаковка/i);
    assert.equal((await card.locator("[data-product-unit]").innerText()).trim(), "упаковка");

    const search = page.locator("[data-search]");
    await search.fill(`${unitProduct.name} упаковка`);
    const suggestion = page.locator(".catalog-search-combobox [data-search-suggestions] [data-search-suggestion]").first();
    await suggestion.waitFor({ state: "visible" });
    assert.match((await suggestion.innerText()).replace(/\u00a0/g, " "), /Единицы Товар/i);

    await page.goto(`${app.base}/product.html?id=${encodeURIComponent(unitProduct.legacyId)}&lang=ru`, { waitUntil: "domcontentloaded" });
    await page.locator("[data-pdp-name]").waitFor({ state: "visible" });
    assert.equal((await page.locator("[data-pdp-unit-value]").innerText()).trim(), "500 г");
    assert.equal((await page.locator("[data-pdp-sale-unit-value]").innerText()).trim(), "упаковка");
    assert.match(await page.locator("[data-pdp-sale-unit-label]").innerText(), /Единица продажи/i);
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("admin product KZ content is loaded, independently saved and searchable", async () => {
  const suffix = fx.uid("admin-kz");
  const ruName = `Админ KZ RU ${suffix}`;
  const kzName = `Әкімші KZ ${suffix}`;
  const kzNameUpdated = `${kzName} жаңартылды`;
  let internalId = null;
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  try {
    await loginAdminUi(page);
    await page.locator("[data-add-product]").first().click();
    await page.locator("[data-form-modal].is-open").waitFor({ state: "visible" });
    await page.fill("#productName", ruName);
    await page.fill("#productNameKz", kzName);
    await page.selectOption("#productCategory", category.code);
    await page.fill("#productUnit", "500 г");
    await page.selectOption("#productSaleUnit", "package");
    await page.fill("#productPrice", "123");
    await page.fill("#productDescription", "RU description");
    await page.fill("#productDescriptionKz", "KZ description");
    await page.fill("#productDetails", "RU detail");
    await page.fill("#productDetailsKz", "KZ detail");
    // Modal closure is not proof of a save: showLogin() also closes the form.
    // Require the real create response and its RU/KK payload before querying the DB.
    const createResponsePromise = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return url.pathname === "/api/admin/products" && response.request().method() === "POST";
    });
    await page.click("[data-save-product]");
    const createResponse = await createResponsePromise;
    assert.equal(createResponse.status(), 201, "product create returns 201");
    const createPayload = await createResponse.json();
    const created = createPayload.product;
    assert.ok(created && created.internalId, "product create response contains internalId");
    internalId = created.internalId;

    const createRequestBody = createResponse.request().postDataJSON();
    assert.equal(createRequestBody.name, ruName);
    assert.equal(createRequestBody.nameKz, kzName);
    assert.equal(createRequestBody.descriptionKz, "KZ description");
    assert.deepEqual(createRequestBody.detailsKz, ["KZ detail"]);

    const listedProduct = (createPayload.products || []).find((product) => product.id === created.id);
    assert.ok(listedProduct, "created product appears in admin response");
    assert.equal(listedProduct.name, ruName);
    assert.equal(listedProduct.nameKz, kzName);
    assert.equal(listedProduct.descriptionKz, "KZ description");
    assert.deepEqual(listedProduct.detailsKz, ["KZ detail"]);

    await page.waitForFunction(() => !document.querySelector("[data-form-modal]").classList.contains("is-open"), null, { timeout: 10000 });
    assert.equal(await page.locator("[data-form-modal]").evaluate((el) => el.classList.contains("is-open")), false);

    const record = (await admin.query(
      `SELECT p.id, p.legacy_id, pt.name AS name_ru, ptk.name AS name_kk, ptk.description AS description_kk, ptk.details AS details_kk
         FROM public.products p
         JOIN public.product_translations pt ON pt.product_id=p.id AND pt.locale='ru'
         JOIN public.product_translations ptk ON ptk.product_id=p.id AND ptk.locale='kk'
        WHERE p.id=$1`,
      [internalId]
    )).rows[0];
    assert.ok(record, "product with KZ translation exists");
    assert.equal(record.name_ru, ruName);
    assert.equal(record.name_kk, kzName);
    assert.equal(record.description_kk, "KZ description");
    assert.deepEqual(record.details_kk, ["KZ detail"]);
    const legacyId = record.legacy_id;

    const row = page.locator(`[data-admin-product="${legacyId}"]`);
    await page.fill("[data-admin-search]", kzName);
    await row.waitFor({ state: "visible" });
    await row.locator("[data-edit]").click();
    await page.locator("[data-form-modal].is-open").waitFor({ state: "visible" });
    assert.equal(await page.inputValue("#productNameKz"), kzName);
    assert.equal(await page.inputValue("#productDescriptionKz"), "KZ description");
    assert.equal(await page.inputValue("#productDetailsKz"), "KZ detail");

    // Clearing KZ while editing RU must preserve the stored KZ translation.
    await page.fill("#productName", `${ruName} обновлён`);
    await page.fill("#productNameKz", "");
    await page.fill("#productDescriptionKz", "");
    await page.fill("#productDetailsKz", "");
    await page.click("[data-save-product]");
    await page.waitForFunction(() => !document.querySelector("[data-form-modal]").classList.contains("is-open"), null, { timeout: 10000 });
    let kz = (await admin.query(
      "SELECT name, description, details FROM public.product_translations WHERE product_id=$1 AND locale='kk'",
      [internalId]
    )).rows[0];
    assert.equal(kz.name, kzName);
    assert.equal(kz.description, "KZ description");
    assert.deepEqual(kz.details, ["KZ detail"]);

    // Editing only KZ name preserves RU content and the KZ description/details.
    await page.fill("[data-admin-search]", kzName);
    await row.waitFor({ state: "visible" });
    await row.locator("[data-edit]").click();
    await page.locator("[data-form-modal].is-open").waitFor({ state: "visible" });
    await page.fill("#productNameKz", kzNameUpdated);
    await page.click("[data-save-product]");
    await page.waitForFunction(() => !document.querySelector("[data-form-modal]").classList.contains("is-open"), null, { timeout: 10000 });
    const content = (await admin.query(
      `SELECT pt.name AS ru_name, ptk.name AS kk_name, ptk.description AS kk_description, ptk.details AS kk_details
         FROM public.products p
         JOIN public.product_translations pt ON pt.product_id=p.id AND pt.locale='ru'
         JOIN public.product_translations ptk ON ptk.product_id=p.id AND ptk.locale='kk'
        WHERE p.id=$1`,
      [internalId]
    )).rows[0];
    assert.equal(content.ru_name, `${ruName} обновлён`);
    assert.equal(content.kk_name, kzNameUpdated);
    assert.equal(content.kk_description, "KZ description");
    assert.deepEqual(content.kk_details, ["KZ detail"]);

    await page.fill("[data-admin-search]", kzNameUpdated);
    await page.locator('[data-lang="kz"]:visible').first().click();
    await page.waitForFunction(() => window.NissoI18n && window.NissoI18n.isKz());
    await row.waitFor({ state: "visible" });
    assert.match(await row.locator(".admin-product-main strong").innerText(), new RegExp(kzNameUpdated.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    if (internalId) await fx.deleteProduct(admin, internalId);
    await context.close();
  }
});

test("admin category KZ name is loaded and saved independently", async () => {
  const suffix = fx.uid("admin-cat-kz");
  const ruName = `Категория KZ RU ${suffix}`;
  const kzName = `Санат KZ ${suffix}`;
  const kzNameUpdated = `${kzName} жаңартылды`;
  let categoryId = null;
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  try {
    await loginAdminUi(page);
    await page.goto(`${app.base}/admin-categories.html?lang=ru`, { waitUntil: "domcontentloaded" });
    await page.locator("[data-categories-app]:not([hidden])").waitFor({ state: "visible" });
    await page.fill('[data-category-create] input[name="name"]', ruName);
    await page.fill('[data-category-create] input[name="nameKz"]', kzName);
    await page.click('[data-category-create] button[type="submit"]');
    await page.waitForFunction((value) =>
      Array.from(document.querySelectorAll("[data-category-name]")).some((input) => input.value === value), ruName);
    const categories = (await admin.query(
      "SELECT c.id FROM public.categories c JOIN public.category_translations ct ON ct.category_id=c.id AND ct.locale='ru' WHERE c.store_id=$1 AND ct.name=$2",
      [fx.STORE_ID, ruName]
    )).rows;
    assert.equal(categories.length, 1);
    categoryId = categories[0].id;
    let row = page.locator(`[data-category-row="${categoryId}"]`);
    await row.locator("[data-category-name-kz]").waitFor({ state: "visible" });
    assert.equal(await row.locator("[data-category-name-kz]").inputValue(), kzName);

    await row.locator("[data-category-name]").fill(`${ruName} обновлена`);
    const ruPatch = page.waitForResponse((response) =>
      response.url().endsWith(`/api/admin/categories/${categoryId}`) && response.request().method() === "PATCH");
    await row.locator("[data-category-save]").click();
    assert.equal((await ruPatch).status(), 200);
    await page.waitForFunction(() => document.querySelector("[data-categories-status]")?.textContent.includes("Категория сохранена"));
    let translations = (await admin.query(
      "SELECT locale, name FROM public.category_translations WHERE category_id=$1 ORDER BY locale",
      [categoryId]
    )).rows;
    assert.equal(translations.find((entry) => entry.locale === "ru").name, `${ruName} обновлена`);
    assert.equal(translations.find((entry) => entry.locale === "kk").name, kzName);

    row = page.locator(`[data-category-row="${categoryId}"]`);
    await row.locator("[data-category-name-kz]").fill(kzNameUpdated);
    const kzPatch = page.waitForResponse((response) =>
      response.url().endsWith(`/api/admin/categories/${categoryId}`) && response.request().method() === "PATCH");
    await row.locator("[data-category-save]").click();
    assert.equal((await kzPatch).status(), 200);
    await page.waitForFunction(() => document.querySelector("[data-categories-status]")?.textContent.includes("Категория сохранена"));
    translations = (await admin.query(
      "SELECT locale, name FROM public.category_translations WHERE category_id=$1 ORDER BY locale",
      [categoryId]
    )).rows;
    assert.equal(translations.find((entry) => entry.locale === "ru").name, `${ruName} обновлена`);
    assert.equal(translations.find((entry) => entry.locale === "kk").name, kzNameUpdated);

    row = page.locator(`[data-category-row="${categoryId}"]`);
    await row.locator("[data-category-name-kz]").fill("");
    const emptyKzPatch = page.waitForResponse((response) =>
      response.url().endsWith(`/api/admin/categories/${categoryId}`) && response.request().method() === "PATCH");
    await row.locator("[data-category-save]").click();
    assert.equal((await emptyKzPatch).status(), 200);
    await page.waitForFunction(() => document.querySelector("[data-categories-status]")?.textContent.includes("Категория сохранена"));
    translations = (await admin.query(
      "SELECT locale, name FROM public.category_translations WHERE category_id=$1 ORDER BY locale",
      [categoryId]
    )).rows;
    assert.equal(translations.find((entry) => entry.locale === "kk").name, kzNameUpdated);
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    if (categoryId) await fx.deleteCategory(admin, categoryId);
    await context.close();
  }
});

test("admin variant section supports add, edit, default switch, deactivation and API errors", async () => {
  const suffix = fx.uid("admin-variant");
  const product = await fx.createProduct(admin, {
    categoryId: category.id,
    name: `Variants UI ${suffix}`,
    priceMinor: 12345
  });
  await admin.query(
    "UPDATE public.product_variants SET unit_label='шт', size_label='1 шт' WHERE product_id=$1 AND is_default",
    [product.id]
  );
  await admin.query(
    "UPDATE public.products SET package_label='1 шт', sale_unit='piece' WHERE id=$1",
    [product.id]
  );
  const initialDefault = (await admin.query(
    "SELECT id FROM public.product_variants WHERE product_id=$1 AND is_default",
    [product.id]
  )).rows[0];
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  try {
    await loginAdminUi(page);
    await page.locator(`[data-admin-product="${product.legacyId}"]`).waitFor({ state: "visible" });
    await page.locator(`[data-admin-product="${product.legacyId}"] [data-edit]`).click();
    await page.locator("[data-form-modal].is-open").waitFor({ state: "visible" });
    const section = page.locator("[data-variants-section]");
    await section.waitFor({ state: "visible" });
    const defaultRow = page.locator(`[data-variant-row="${initialDefault.id}"]`);
    await defaultRow.waitFor({ state: "visible" });
    assert.equal(await defaultRow.locator("[data-variant-default]").count(), 0);
    assert.equal(await defaultRow.locator("[data-variant-deactivate]").count(), 0);

    await section.locator("[data-variant-add]").click();
    await page.locator("[data-variant-modal].is-open").waitFor({ state: "visible" });
    const variantKey = `v-${suffix}`;
    const variantSku = `SKU-${suffix}`;
    await page.fill("#variantKey", variantKey);
    await page.fill("#variantSku", variantSku);
    await page.fill("#variantSizeLabel", "500 г");
    await page.selectOption("#variantUnitLabel", "упаковка");
    await page.fill("#variantPrice", "150");
    await page.fill("#variantComparePrice", "180");
    await page.click("[data-variant-submit]");
    await page.waitForFunction(() => !document.querySelector("[data-variant-modal]").classList.contains("is-open"), null, { timeout: 10000 });
    const created = (await admin.query(
      "SELECT id, is_default FROM public.product_variants WHERE product_id=$1 AND variant_key=$2",
      [product.id, variantKey]
    )).rows[0];
    assert.ok(created);
    assert.equal(created.is_default, false);
    const createdRow = page.locator(`[data-variant-row="${created.id}"]`);
    await createdRow.waitFor({ state: "visible" });

    await createdRow.locator("[data-variant-edit]").click();
    await page.locator("[data-variant-modal].is-open").waitFor({ state: "visible" });
    assert.equal(await page.inputValue("#variantKey"), variantKey);
    assert.equal(await page.inputValue("#variantSku"), variantSku);
    assert.equal(await page.inputValue("#variantPrice"), "150");
    await page.fill("#variantPrice", "155");
    await page.click("[data-variant-submit]");
    await page.waitForFunction(() => !document.querySelector("[data-variant-modal]").classList.contains("is-open"), null, { timeout: 10000 });
    const edited = (await admin.query(
      "SELECT price_minor FROM public.product_variants WHERE id=$1",
      [created.id]
    )).rows[0];
    assert.equal(Number(edited.price_minor), 15500);

    await createdRow.locator("[data-variant-default]").click();
    await page.waitForFunction((id) => {
      const row = document.querySelector(`[data-variant-row="${id}"]`);
      return row && row.querySelector(".admin-variant-badge.is-default");
    }, created.id);
    const defaults = (await admin.query(
      "SELECT id FROM public.product_variants WHERE product_id=$1 AND is_default",
      [product.id]
    )).rows;
    assert.equal(defaults.length, 1);
    assert.equal(defaults[0].id, created.id);
    assert.equal(await page.inputValue("#productPrice"), "155");
    assert.equal(await page.inputValue("#productSaleUnit"), "package");
    assert.equal(await page.inputValue("#productUnit"), "500 г");
    assert.equal(await page.inputValue("#productUnitLabel"), "упаковка");

    const oldDefaultRow = page.locator(`[data-variant-row="${initialDefault.id}"]`);
    await oldDefaultRow.locator("[data-variant-deactivate]").click();
    await page.waitForFunction((id) => {
      const row = document.querySelector(`[data-variant-row="${id}"]`);
      return row && row.querySelector(".admin-variant-badge.is-inactive");
    }, initialDefault.id);
    const deactivated = (await admin.query(
      "SELECT is_active FROM public.product_variants WHERE id=$1",
      [initialDefault.id]
    )).rows[0];
    assert.equal(deactivated.is_active, false);
    assert.equal(await page.locator(`[data-variant-row="${created.id}"] [data-variant-deactivate]`).count(), 0);

    // Duplicate SKU must show the API error inside the variant editor.
    await section.locator("[data-variant-add]").click();
    await page.locator("[data-variant-modal].is-open").waitFor({ state: "visible" });
    await page.fill("#variantKey", `dup-${suffix}`);
    await page.fill("#variantSku", variantSku);
    await page.fill("#variantSizeLabel", "1 кг");
    await page.selectOption("#variantUnitLabel", "упаковка");
    await page.fill("#variantPrice", "160");
    await page.click("[data-variant-submit]");
    await page.locator("[data-variant-error]:not([hidden])").waitFor({ state: "visible" });
    assert.match(await page.locator("[data-variant-error]").innerText(), /SKU/i);
    assert.equal(await page.locator("[data-variant-modal].is-open").count(), 1);
    await page.locator("[data-variant-modal] .admin-close[data-close-variant-modal]").click();
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
    await fx.deleteProduct(admin, product.id);
  }
});

test("catalog, search and product page keep using the active default variant", async () => {
  const product = await fx.createProduct(admin, {
    categoryId: category.id,
    name: `Public variants storefront ${fx.uid("pv")}`,
    priceMinor: 12345
  });
  await admin.query(
    "UPDATE public.product_variants SET unit_label='шт', size_label='1 шт' WHERE product_id=$1 AND is_default",
    [product.id]
  );
  await admin.query(
    "UPDATE public.products SET package_label='1 шт', sale_unit='piece' WHERE id=$1",
    [product.id]
  );
  const apiClient = new TestHttpClient(app.base);
  assert.equal((await apiClient.login(owner.email, owner.password)).status, 200);
  const headers = { ...apiClient.csrfHeaders(), "X-Requested-With": "nissomarket-admin" };
  const key = fx.uid("pv-unit");
  const created = await apiClient.request("/api/admin/products/" + encodeURIComponent(product.legacyId) + "/variants", {
    method: "POST",
    headers,
    body: {
      variant_key: key,
      sku: `SKU-${key}`,
      size_label: "1 л",
      unit_label: "л",
      price_minor: 20000,
      compare_at_price_minor: 25000,
      is_active: true,
      is_default: false
    }
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const switched = await apiClient.request(
    "/api/admin/products/" + encodeURIComponent(product.legacyId) + "/variants/" + created.body.variant.id,
    { method: "PATCH", headers, body: { is_default: true } }
  );
  assert.equal(switched.status, 200, JSON.stringify(switched.body));
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  try {
    await page.goto(`${app.base}/catalog.html?lang=ru`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => Boolean(window.NissoStore && window.NissoStore.isSearchReady()));
    const search = page.locator("[data-search]");
    await search.fill(product.name);
    await page.locator(".catalog-search-combobox [data-search-suggestions] [data-search-suggestion]").first().waitFor({ state: "visible" });
    const suggestion = (await page.locator(".catalog-search-combobox [data-search-suggestions] [data-search-suggestion]").first().innerText()).replace(/\u00a0/g, " ");
    assert.match(suggestion, /200\s*₸/);
    const card = page.locator("[data-products-grid] .product-card").filter({ hasText: product.name }).first();
    await card.waitFor({ state: "visible" });
    const cardText = (await card.innerText()).replace(/\u00a0/g, " ");
    assert.match(cardText, /200\s*₸/);
    assert.match(cardText, /1\s*л/);
    assert.match(cardText, /л/);

    await page.goto(`${app.base}/product.html?id=${encodeURIComponent(product.legacyId)}&lang=ru`, { waitUntil: "domcontentloaded" });
    await page.locator("[data-pdp-name]").waitFor({ state: "visible" });
    assert.equal((await page.locator("[data-pdp-price]").innerText()).replace(/\u00a0/g, " ").trim(), "200 ₸");
    assert.equal((await page.locator("[data-pdp-unit-value]").innerText()).trim(), "1 л");
    assert.equal((await page.locator("[data-pdp-sale-unit-value]").innerText()).trim(), "л");
    assert.equal(await page.locator("[data-pdp] [data-size-options] button").count(), 0);
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
    await fx.deleteProduct(admin, product.id);
  }
});

async function createStorefrontVariantProduct(label, specs = [], { defaultKey = null, clearDefault = false } = {}) {
  const product = await fx.createProduct(admin, {
    categoryId: category.id,
    name: `Variant UI ${label} ${fx.uid("vi")}`,
    priceMinor: 12345
  });
  await admin.query(
    "UPDATE public.product_variants SET unit_label='шт', size_label='1 шт' WHERE product_id=$1 AND is_default",
    [product.id]
  );
  await admin.query(
    "UPDATE public.products SET package_label='1 шт', sale_unit='piece' WHERE id=$1",
    [product.id]
  );
  const client = new TestHttpClient(app.base);
  assert.equal((await client.login(owner.email, owner.password)).status, 200);
  const headers = { ...client.csrfHeaders(), "X-Requested-With": "nissomarket-admin" };
  const base = "/api/admin/products/" + encodeURIComponent(product.legacyId) + "/variants";
  const initial = (await client.request(base)).body.variants[0];
  const variants = { default: initial };
  for (const spec of specs) {
    const key = spec.key || fx.uid("variant");
    const created = await client.request(base, {
      method: "POST",
      headers,
      body: {
        variant_key: key,
        sku: `SKU-${key}-${fx.uid("sku")}`,
        size_label: "500 г",
        unit_label: "упаковка",
        price_minor: 15000,
        compare_at_price_minor: 18000,
        is_active: true,
        is_default: false,
        ...spec
      }
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    variants[key] = created.body.variant;
  }
  if (defaultKey && variants[defaultKey]) {
    const switched = await client.request(base + "/" + variants[defaultKey].id, {
      method: "PATCH", headers, body: { is_default: true }
    });
    assert.equal(switched.status, 200, JSON.stringify(switched.body));
    variants[defaultKey] = { ...variants[defaultKey], is_default: true };
  }
  if (clearDefault) {
    await admin.query("UPDATE public.product_variants SET is_default=false WHERE product_id=$1", [product.id]);
  }
  return { product, client, variants, base };
}

test("product page selects variants and updates price, old price, package and unit", async () => {
  const data = await createStorefrontVariantProduct("PDP", [
    { key: "alt-a", price_minor: 20000, compare_at_price_minor: 25000, size_label: "1 л", unit_label: "л" },
    { key: "alt-b", price_minor: 15000, compare_at_price_minor: 18000, size_label: "500 г", unit_label: "упаковка" },
    { key: "inactive", price_minor: 10000, compare_at_price_minor: null, is_active: false }
  ]);
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  try {
    await page.goto(`${app.base}/product.html?id=${encodeURIComponent(data.product.legacyId)}&lang=ru`, { waitUntil: "domcontentloaded" });
    await page.locator("[data-pdp-name]").waitFor({ state: "visible" });
    assert.equal(await page.locator("[data-pdp-variants]").isVisible(), true);
    assert.equal(await page.locator("[data-pdp-variant]").count(), 3);
    assert.equal(await page.locator(`[data-pdp-variant="${data.variants.inactive.id}"]`).count(), 0);
    assert.equal(await page.locator(`[data-pdp-variant="${data.variants.default.id}"]`).evaluate((el) => el.classList.contains("is-active")), true);
    assert.equal(await page.locator("[data-pdp-price]").innerText(), "123,45 ₸");
    assert.equal(await page.locator("[data-pdp-unit-value]").innerText(), "1 шт");
    assert.equal(await page.locator("[data-pdp-sale-unit-value]").innerText(), "шт");
    assert.equal(await page.locator("[data-pdp-unit]").count(), 1);
    assert.equal(await page.locator("[data-pdp-sale-unit]").count(), 1);

    await page.locator(`[data-pdp-variant="${data.variants["alt-b"].id}"]`).click();
    assert.equal(await page.locator("[data-pdp-price]").innerText(), "150 ₸");
    assert.equal(await page.locator("[data-pdp-old-price]").innerText(), "180 ₸");
    assert.equal(await page.locator("[data-pdp-unit-value]").innerText(), "500 г");
    assert.equal(await page.locator("[data-pdp-sale-unit-value]").innerText(), "упаковка");
    assert.equal(await page.locator("[data-pdp-product]").getAttribute("data-selected-variant-id"), data.variants["alt-b"].id);

    await page.locator(`[data-pdp-variant="${data.variants["alt-a"].id}"]`).click();
    assert.equal(await page.locator("[data-pdp-price]").innerText(), "200 ₸");
    assert.equal(await page.locator("[data-pdp-old-price]").innerText(), "250 ₸");
    assert.equal(await page.locator("[data-pdp-unit-value]").innerText(), "1 л");
    assert.equal(await page.locator("[data-pdp-sale-unit-value]").innerText(), "л");

    await page.locator('[data-lang="kz"]:visible').first().click();
    await page.waitForFunction(() => window.NissoI18n && window.NissoI18n.isKz());
    assert.match(await page.locator("[data-pdp-variants] .product-label-row").innerText(), /Нұсқа/i);
    await page.locator(`[data-pdp-variant="${data.variants["alt-b"].id}"]`).click();
    assert.match(await page.locator("[data-pdp-sale-unit-label]").innerText(), /Сату бірлігі/i);
    assert.equal(await page.locator("[data-pdp-sale-unit-value]").innerText(), "қаптама");
    assert.equal(await page.locator("[data-pdp-product]").getAttribute("data-selected-variant-id"), data.variants["alt-b"].id);

    await page.setViewportSize({ width: 390, height: 844 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true);
    assert.equal(await page.locator("[data-pdp-variants]").isVisible(), true);
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
    await admin.query("DELETE FROM public.product_variants WHERE product_id=$1", [data.product.id]);
    await fx.deleteProduct(admin, data.product.id);
  }
});

test("product page handles missing default, single variant and legacy payloads", async () => {
  const noDefault = await createStorefrontVariantProduct("NoDefault", [
    { key: "alt", price_minor: 20000, compare_at_price_minor: null, size_label: "1 л", unit_label: "л" }
  ], { clearDefault: true });
  const single = await createStorefrontVariantProduct("Single");
  const legacyProduct = await createStorefrontVariantProduct("Legacy");
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  try {
    await page.goto(`${app.base}/product.html?id=${encodeURIComponent(noDefault.product.legacyId)}&lang=ru`, { waitUntil: "domcontentloaded" });
    await page.locator("[data-pdp-name]").waitFor({ state: "visible" });
    assert.equal(await page.locator("[data-pdp-variant]").count(), 2);
    const selected = await page.locator("[data-pdp-product]").getAttribute("data-selected-variant-id");
    assert.equal(selected, noDefault.variants.default.id);
    assert.equal(await page.locator(`[data-pdp-variant="${selected}"]`).evaluate((el) => el.classList.contains("is-active")), true);

    await page.goto(`${app.base}/product.html?id=${encodeURIComponent(single.product.legacyId)}&lang=ru`, { waitUntil: "domcontentloaded" });
    await page.locator("[data-pdp-name]").waitFor({ state: "visible" });
    assert.equal(await page.locator("[data-pdp-variants]").isVisible(), false);
    assert.equal(await page.locator("[data-pdp-variant]").count(), 0);
    assert.equal(await page.locator("[data-pdp-unit-value]").innerText(), "1 шт");
    assert.equal(await page.locator("[data-pdp-sale-unit-value]").innerText(), "шт");

    const legacyContext = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const legacyPage = await legacyContext.newPage();
    // route.fetch() returns a Playwright APIResponse. Drain every product-route
    // handler before closing the context so response.json() cannot run against a
    // disposed APIResponse after the test has ended.
    const pendingProductRoutes = new Set();
    const productRouteErrors = [];
    async function settleProductRoutes() {
      while (pendingProductRoutes.size) {
        await Promise.allSettled([...pendingProductRoutes]);
      }
      if (productRouteErrors.length) throw productRouteErrors[0];
    }
    await legacyPage.route("**/api/products", (route) => {
      let task;
      task = (async () => {
        const response = await route.fetch();
        const payload = await response.json();
        payload.products = payload.products.map(({ variants, ...product }) => product);
        await route.fulfill({ response, json: payload });
      })()
        .catch((error) => {
          productRouteErrors.push(error);
          throw error;
        })
        .finally(() => {
          pendingProductRoutes.delete(task);
        });
      pendingProductRoutes.add(task);
      return task;
    });
    try {
      await legacyPage.goto(`${app.base}/product.html?id=${encodeURIComponent(legacyProduct.product.legacyId)}&lang=ru`, { waitUntil: "domcontentloaded" });
      await legacyPage.locator("[data-pdp-name]").waitFor({ state: "visible" });
      await legacyPage.waitForFunction(() => Boolean(window.NissoStore && window.NissoStore.isSearchReady()));
      await settleProductRoutes();
      assert.equal(await legacyPage.locator("[data-pdp-variants]").isVisible(), false);
      assert.equal(await legacyPage.locator("[data-pdp-variant]").count(), 0);
      assert.equal(await legacyPage.locator("[data-pdp-price]").innerText(), "123,45 ₸");
      assert.equal(await legacyPage.locator("[data-pdp-unit-value]").innerText(), "1 шт");
      assert.equal(await legacyPage.locator("[data-pdp-sale-unit-value]").innerText(), "шт");
    } finally {
      while (pendingProductRoutes.size) {
        await Promise.allSettled([...pendingProductRoutes]);
      }
      await legacyContext.close();
    }
    assert.equal(productRouteErrors.length, 0, productRouteErrors.map((error) => String(error)).join("; "));
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
    for (const item of [noDefault, single, legacyProduct]) {
      await admin.query("DELETE FROM public.product_variants WHERE product_id=$1", [item.product.id]);
      await fx.deleteProduct(admin, item.product.id);
    }
  }
});

test("Quick View selects variants, resets per product and supports a single active variant", async () => {
  const first = await createStorefrontVariantProduct("QV A", [
    { key: "alt", price_minor: 20000, compare_at_price_minor: 25000, size_label: "1 л", unit_label: "л" },
    { key: "inactive", price_minor: 10000, compare_at_price_minor: null, is_active: false }
  ]);
  const second = await createStorefrontVariantProduct("QV B", [
    { key: "alt", price_minor: 17000, compare_at_price_minor: null, size_label: "2 л", unit_label: "л" }
  ]);
  const single = await createStorefrontVariantProduct("QV Single");
  const noDefault = await createStorefrontVariantProduct("QV NoDefault", [
    { key: "alt", price_minor: 19000, compare_at_price_minor: null, size_label: "1 л", unit_label: "л" }
  ], { clearDefault: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  try {
    await page.goto(`${app.base}/catalog.html?lang=ru`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => Boolean(window.NissoStore && window.NissoStore.isSearchReady()));
    const openQuick = (id) => page.evaluate((productId) => window.NissoStore.openProduct(productId), id);
    await openQuick(first.product.legacyId);
    await page.locator("[data-product-modal].is-open").waitFor({ state: "visible" });
    assert.equal(await page.locator("[data-quick-variant]").count(), 2);
    assert.equal(await page.locator(`[data-quick-variant="${first.variants.inactive.id}"]`).count(), 0);
    assert.equal(await page.locator("[data-product-price]").innerText(), "123 ₸");
    assert.equal(await page.locator("[data-product-quick-package]").isVisible(), false);
    assert.equal(await page.locator("[data-product-quick-unit]").isVisible(), true);
    assert.equal(await page.locator("[data-product-quick-unit-value]").innerText(), "шт");

    await page.locator(`[data-quick-variant="${first.variants.alt.id}"]`).click();
    assert.equal(await page.locator("[data-product-price]").innerText(), "200 ₸");
    assert.equal(await page.locator("[data-product-old-price]").innerText(), "250 ₸");
    assert.equal(await page.locator("[data-product-quick-unit-value]").innerText(), "л");
    assert.equal(await page.locator("[data-product-modal]").getAttribute("data-selected-variant-id"), first.variants.alt.id);

    await page.locator("[data-product-modal] .modal-close:not(.modal-close-float)").click();
    await page.waitForFunction(() => !document.querySelector("[data-product-modal]").classList.contains("is-open"));
    await openQuick(second.product.legacyId);
    await page.locator("[data-product-modal].is-open").waitFor({ state: "visible" });
    assert.equal(await page.locator("[data-product-modal]").getAttribute("data-selected-variant-id"), second.variants.default.id);
    assert.equal(await page.locator("[data-product-price]").innerText(), "123 ₸");
    assert.equal(await page.locator(`[data-quick-variant="${second.variants.alt.id}"]`).evaluate((el) => el.classList.contains("is-active")), false);

    await page.locator("[data-product-modal] .modal-close:not(.modal-close-float)").click();
    await page.waitForFunction(() => !document.querySelector("[data-product-modal]").classList.contains("is-open"));
    await openQuick(first.product.legacyId);
    await page.locator("[data-product-modal].is-open").waitFor({ state: "visible" });
    assert.equal(await page.locator("[data-product-modal]").getAttribute("data-selected-variant-id"), first.variants.default.id);

    await page.locator("[data-product-modal] .modal-close:not(.modal-close-float)").click();
    await page.waitForFunction(() => !document.querySelector("[data-product-modal]").classList.contains("is-open"));
    await openQuick(single.product.legacyId);
    await page.locator("[data-product-modal].is-open").waitFor({ state: "visible" });
    assert.equal(await page.locator("[data-product-sizes]").isVisible(), false);
    assert.equal(await page.locator("[data-quick-variant]").count(), 0);
    assert.equal(await page.locator("[data-product-quick-package]").isVisible(), true);
    assert.equal(await page.locator("[data-product-quick-package-value]").innerText(), "1 шт");
    assert.equal(await page.locator("[data-product-quick-unit-value]").innerText(), "шт");
    assert.equal(await page.locator("[data-product-quick-package]").count(), 1);
    assert.equal(await page.locator("[data-product-quick-unit]").count(), 1);

    await page.locator("[data-product-modal] .modal-close:not(.modal-close-float)").click();
    await page.waitForFunction(() => !document.querySelector("[data-product-modal]").classList.contains("is-open"));
    await page.locator('[data-lang="kz"]:visible').first().click();
    await page.waitForFunction(() => window.NissoI18n && window.NissoI18n.isKz());
    await openQuick(single.product.legacyId);
    await page.locator("[data-product-modal].is-open").waitFor({ state: "visible" });
    assert.match(await page.locator("[data-product-quick-unit-label]").innerText(), /Сату бірлігі/i);
    assert.equal(await page.locator("[data-product-quick-unit-value]").innerText(), "дана");
    await page.locator("[data-product-modal] .modal-close:not(.modal-close-float)").click();
    await page.waitForFunction(() => !document.querySelector("[data-product-modal]").classList.contains("is-open"));

    await openQuick(noDefault.product.legacyId);
    await page.locator("[data-product-modal].is-open").waitFor({ state: "visible" });
    assert.equal(await page.locator("[data-quick-variant]").count(), 2);
    assert.equal(await page.locator("[data-product-modal]").getAttribute("data-selected-variant-id"), noDefault.variants.default.id);
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
    for (const item of [first, second, single, noDefault]) {
      await admin.query("DELETE FROM public.product_variants WHERE product_id=$1", [item.product.id]);
      await fx.deleteProduct(admin, item.product.id);
    }
  }
});
