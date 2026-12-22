"use strict";

const { before, after, test } = require("node:test");
const assert = require("node:assert/strict");
const { chromium } = require("playwright-core");

const { startApp } = require("../support/app-server");
const { openAdminClient } = require("../support/test-db");
const fx = require("../support/fixtures");

const CHROME = process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const FAKE_ORDER_ID = "11111111-1111-4111-8111-111111111111";

let app;
let admin;
let browser;
let product;

const normalize = (value) => String(value || "").replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();

function fakeOrder(body, method) {
  const subtotalMinor = Number(product.priceMinor) * 2;
  const deliveryMinor = method === "pickup" ? 0 : 99000;
  return {
    id: FAKE_ORDER_ID,
    number: "NS-20990101-000777",
    status: "pending",
    paymentStatus: "unpaid",
    paymentMethod: body.paymentMethod || "cash",
    fulfillmentType: method,
    deliveryDate: method === "delivery" ? body.deliveryDate : null,
    deliveryWindowStart: method === "delivery" ? body.deliveryWindowStart : null,
    deliveryWindowEnd: method === "delivery" ? body.deliveryWindowEnd : null,
    currency: "KZT",
    subtotalMinor,
    discountMinor: 0,
    deliveryMinor,
    totalMinor: subtotalMinor + deliveryMinor,
    itemCount: 2,
    placedAt: new Date().toISOString(),
    customer: {
      name: body.customer.name,
      phone: body.customer.phone,
      address: body.customer.address,
      comment: body.customer.comment
    },
    items: [{
      productId: product.legacyId,
      name: product.name,
      image: "assets/img/eggs.jpg",
      quantity: 2,
      unitPriceMinor: product.priceMinor,
      lineTotalMinor: subtotalMinor,
      unitLabel: "1 кг",
      sku: "SYNTHETIC-CHECKOUT-261"
    }]
  };
}

async function waitForStore(page) {
  await page.waitForFunction(() => (
    document.documentElement.dataset.nissoStoreReady === "1" &&
    window.NissoStore && window.NissoStore.isSearchReady()
  ), null, { timeout: 30000 });
}

async function openStore(page) {
  await page.goto(`${app.base}/?lang=ru`, { waitUntil: "domcontentloaded" });
  await waitForStore(page);
}

async function addProductToCart(page) {
  await page.evaluate(async (id) => {
    await window.NissoStore.addToCart(id, null, 2);
  }, product.legacyId);
}

async function openCheckout(page) {
  await page.locator("[data-open-cart]:visible").first().click();
  await page.locator("[data-cart-drawer].is-open").waitFor({ state: "visible", timeout: 15000 });
  await page.locator("[data-checkout]").click();
  await page.locator("[data-checkout-modal].is-open").waitFor({ state: "visible", timeout: 15000 });
  await page.waitForFunction(() => {
    const slot = document.querySelector("#customerDeliverySlot");
    return Boolean(slot && !slot.disabled && slot.value);
  }, null, { timeout: 20000 });
}

async function fillGuestDelivery(page, { comment = "" } = {}) {
  await page.fill("#customerName", "Гость Оформление");
  await page.fill("#customerPhone", "77000000000");
  await page.fill("#customerAddress", "Мангилик Ел, 17, кв. 5");
  await page.fill("#customerDeliveryDate", "2099-01-01");
  await page.locator("#customerDeliveryDate").dispatchEvent("change");
  await page.waitForFunction(() => {
    const select = document.querySelector("#customerDeliverySlot");
    return Boolean(select && !select.disabled && select.value.startsWith("2099-01-01"));
  }, null, { timeout: 15000 });
  await page.locator("#customerDeliverySlot").selectOption({ index: 1 });
  if (comment) await page.fill("#customerComment", comment);
}

async function useOrderMock(page, mode, method = "delivery") {
  let captured = null;
  await page.route("**/api/orders", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    const body = route.request().postDataJSON();
    captured = body;
    if (mode === "error") {
      return route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "Синтетическая ошибка" }) });
    }
    const order = fakeOrder(body, method);
    return route.fulfill({
      status: 201,
      contentType: "application/json",
      body: JSON.stringify({ order, accessToken: "synthetic-order-token" })
    });
  });
  return () => captured;
}

before(async () => {
  admin = await openAdminClient();
  await fx.resetTestFixtures(admin);
  app = await startApp();
  const category = await fx.createCategory(admin, "checkout-261");
  await admin.query(
    "UPDATE public.category_translations SET name=$1 WHERE category_id=$2 AND locale='ru'",
    ["Оформление 26.2", category.id]
  );
  product = await fx.createProduct(admin, {
    categoryId: category.id,
    name: "Оформление Товар",
    priceMinor: 100000,
    image: "assets/img/eggs.jpg"
  });
  await admin.query(
    "UPDATE public.products SET package_label=$1 WHERE id=$2",
    ["1 кг", product.id]
  );
  await admin.query(
    "UPDATE public.product_translations SET name=$1 WHERE product_id=$2 AND locale='kk'",
    ["Рәсімдеу Тауары", product.id]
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

test("guest checkout validates contacts, shows selected delivery in summary and totals", async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  try {
    await openStore(page);
    await addProductToCart(page);
    await openCheckout(page);

    assert.equal(await page.locator("#checkoutTitle").innerText(), "Как получить заказ?");
    assert.equal(await page.locator('input[name="method"][value="delivery"]').isChecked(), true);
    assert.equal(await page.locator("[data-address-field]").isVisible(), true);
    assert.equal(await page.locator("[data-delivery-date-field]").isVisible(), true);
    assert.equal(await page.locator("[data-delivery-slot-field]").isVisible(), true);
    assert.equal(await page.locator("[data-pickup-note]").isHidden(), true);
    assert.match(await page.locator(".payment-note").innerText(), /QR и удалённая оплата подтверждаются вручную/);
    assert.match(await page.locator(".payment-note").innerText(), /Наличные оплачиваются при получении/);

    const summary = page.locator(".checkout-summary");
    assert.equal(await page.locator("[data-summary-method]").innerText(), "Доставка");
    assert.equal(await page.locator("[data-summary-address-row]").isHidden(), true);
    assert.equal(normalize(await page.locator("[data-summary-count]").innerText()), "2 товара");
    assert.equal(normalize(await summary.locator("[data-summary-subtotal]").innerText()), "2 000 ₸");
    assert.equal(normalize(await summary.locator("[data-summary-delivery]").innerText()), "990 ₸");
    assert.equal(normalize(await summary.locator("[data-summary-total]").innerText()), "2 990 ₸");

    await page.locator("[data-submit-order]").click();
    assert.equal(await page.locator('[data-error-for="name"]').isVisible(), true);
    assert.equal(await page.locator('[data-error-for="phone"]').isVisible(), true);
    assert.equal(await page.locator('[data-error-for="address"]').isVisible(), true);
    assert.equal(await page.locator("[data-success-modal].is-open").count(), 0);

    await page.fill("#customerName", "Гость Оформление");
    await page.fill("#customerPhone", "123");
    await page.fill("#customerAddress", "Мангилик Ел, 17, кв. 5");
    await page.locator("[data-submit-order]").click();
    assert.equal(await page.locator('[data-error-for="phone"]').isVisible(), true);
    assert.match(await page.locator('[data-error-for="phone"]').innerText(), /\+7 700 000 00 00/);

    await page.fill("#customerPhone", "77000000000");
    await page.fill("#customerDeliveryDate", "2099-01-01");
    await page.locator("#customerDeliveryDate").dispatchEvent("change");
    await page.waitForFunction(() => {
      const select = document.querySelector("#customerDeliverySlot");
      return Boolean(select && !select.disabled && select.value.startsWith("2099-01-01"));
    }, null, { timeout: 15000 });
    await page.locator("#customerDeliverySlot").selectOption({ index: 1 });
    const selectedLabel = await page.locator("#customerDeliverySlot option:checked").innerText();

    assert.match(await page.locator("[data-summary-address]").innerText(), /Сатпаев, Мангилик Ел, 17, кв\. 5/);
    assert.equal(await page.locator("[data-summary-address-row]").isVisible(), true);
    assert.equal(await page.locator("[data-summary-window-row]").isVisible(), true);
    assert.match(await page.locator("[data-summary-window]").innerText(), /01\.01\.2099/);
    assert.match(await page.locator("[data-summary-window]").innerText(), new RegExp(selectedLabel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    await page.locator('label:has(input[name="method"][value="pickup"])').click();
    assert.equal(await page.locator("[data-summary-method]").innerText(), "Самовывоз");
    assert.equal(await page.locator("[data-summary-address-row]").isHidden(), true);
    assert.equal(await page.locator("[data-summary-window-row]").isHidden(), true);
    assert.equal(await page.locator("[data-address-field]").isHidden(), true);
    assert.equal(await page.locator("[data-city-field]").isHidden(), true);
    assert.equal(await page.locator("[data-delivery-date-field]").isHidden(), true);
    assert.equal(await page.locator("[data-delivery-slot-field]").isHidden(), true);
    assert.equal(await page.locator("[data-pickup-note]").isVisible(), true);
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("guest delivery success shows order details, link and clears the cart after API success", async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  try {
    await openStore(page);
    await addProductToCart(page);
    await openCheckout(page);
    await fillGuestDelivery(page, { comment: "Позвонить перед доставкой" });
    const getRequest = await useOrderMock(page, "success", "delivery");
    const slotStart = await page.locator("#customerDeliverySlot").inputValue();
    const slotEnd = await page.locator("#customerDeliverySlot option:checked").getAttribute("data-end");
    await page.evaluate(() => { window.open = () => null; });

    await page.locator("[data-submit-order]").click();
    await page.locator("[data-success-modal].is-open").waitFor({ state: "visible", timeout: 15000 });
    const request = getRequest();
    assert.equal(request.customer.method, "delivery");
    assert.equal(request.customer.address, "Сатпаев, Мангилик Ел, 17, кв. 5");
    assert.equal(request.customer.comment, "Позвонить перед доставкой");
    assert.equal(request.deliveryDate, "2099-01-01");
    assert.equal(request.deliveryWindowStart, slotStart);
    assert.equal(request.deliveryWindowEnd, slotEnd);

    assert.equal((await page.locator("[data-success-id]").innerText()).trim(), "NS-20990101-000777");
    assert.equal(normalize(await page.locator("[data-success-total]").innerText()), "2 990 ₸");
    assert.equal(normalize(await page.locator("[data-success-method]").innerText()), "Доставка");
    assert.equal(await page.locator("[data-success-order-link]").getAttribute("href"), "order.html?id=" + FAKE_ORDER_ID);
    assert.match(await page.locator(".success-note").innerText(), /Заказ уже создан/);
    await page.waitForFunction(() => window.NissoOrderStore.readCart().length === 0);
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("pickup hides delivery fields, omits delivery slot from the request and shows pickup in success", async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  try {
    await openStore(page);
    await addProductToCart(page);
    await openCheckout(page);
    await page.locator('label:has(input[name="method"][value="pickup"])').click();
    await page.fill("#customerName", "Гость Самовывоз");
    await page.fill("#customerPhone", "77000000001");
    assert.equal(await page.locator("[data-address-field]").isHidden(), true);
    assert.equal(await page.locator("[data-city-field]").isHidden(), true);
    assert.equal(await page.locator("[data-delivery-date-field]").isHidden(), true);
    assert.equal(await page.locator("[data-delivery-slot-field]").isHidden(), true);
    assert.equal(await page.locator("[data-saved-address-field]").isHidden(), true);
    assert.equal(await page.locator("[data-pickup-note]").isVisible(), true);
    assert.equal(await page.locator("[data-summary-method]").innerText(), "Самовывоз");
    assert.equal(await page.locator("[data-summary-address-row]").isHidden(), true);
    assert.equal(await page.locator("[data-summary-window-row]").isHidden(), true);
    assert.equal(normalize(await page.locator(".checkout-summary [data-summary-delivery]").innerText()), "Бесплатно");
    assert.equal(normalize(await page.locator(".checkout-summary [data-summary-total]").innerText()), "2 000 ₸");

    const getRequest = await useOrderMock(page, "success", "pickup");
    await page.evaluate(() => { window.open = () => null; });
    await page.locator("[data-submit-order]").click();
    await page.locator("[data-success-modal].is-open").waitFor({ state: "visible", timeout: 15000 });
    const request = getRequest();
    assert.equal(request.customer.method, "pickup");
    assert.equal(Object.prototype.hasOwnProperty.call(request, "deliveryDate"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(request, "deliveryWindowStart"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(request, "deliveryWindowEnd"), false);
    assert.equal(normalize(await page.locator("[data-success-method]").innerText()), "Самовывоз");
    assert.equal(normalize(await page.locator("[data-success-total]").innerText()), "2 000 ₸");
    assert.equal(await page.locator("[data-success-order-link]").getAttribute("href"), "order.html?id=" + FAKE_ORDER_ID);
    await page.waitForFunction(() => window.NissoOrderStore.readCart().length === 0);
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("checkout API error preserves cart and entered form data with a clear error", async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  try {
    await openStore(page);
    await addProductToCart(page);
    await openCheckout(page);
    await fillGuestDelivery(page, { comment: "Не потерять при ошибке" });
    await useOrderMock(page, "error", "delivery");
    await page.evaluate(() => { window.open = () => null; });

    await page.locator("[data-submit-order]").click();
    const error = page.locator("[data-checkout-error]");
    await error.waitFor({ state: "visible", timeout: 15000 });
    assert.match(await error.innerText(), /Не удалось подготовить заказ/);
    assert.equal(await page.locator("[data-checkout-modal].is-open").count(), 1);
    assert.equal(await page.locator("[data-success-modal].is-open").count(), 0);
    assert.equal(await page.inputValue("#customerName"), "Гость Оформление");
    assert.equal(await page.inputValue("#customerPhone"), "77000000000");
    assert.equal(await page.inputValue("#customerAddress"), "Мангилик Ел, 17, кв. 5");
    assert.equal(await page.inputValue("#customerDeliveryDate"), "2099-01-01");
    assert.equal(await page.inputValue("#customerComment"), "Не потерять при ошибке");
    assert.equal(await page.locator("[data-submit-order]").isDisabled(), false);
    assert.equal(await page.evaluate(() => window.NissoOrderStore.readCart().length), 1);
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("unavailable delivery slots disable the selector and prevent confirmation", async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  let orderRequests = 0;
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/orders") orderRequests += 1;
  });
  try {
    await openStore(page);
    await addProductToCart(page);
    await openCheckout(page);
    await page.route("**/api/delivery-slots**", (route) => {
      const date = new URL(route.request().url()).searchParams.get("date");
      if (date === "2099-01-02") {
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            timezone: "Asia/Almaty",
            today: "2099-01-01",
            minDate: "2099-01-01",
            date: "2099-01-02",
            slots: []
          })
        });
      }
      return route.continue();
    });
    await page.fill("#customerDeliveryDate", "2099-01-02");
    await page.locator("#customerDeliveryDate").dispatchEvent("change");
    await page.waitForFunction(() => {
      const select = document.querySelector("#customerDeliverySlot");
      return Boolean(select && select.disabled && select.textContent.includes("Нет доступных интервалов"));
    }, null, { timeout: 15000 });
    assert.equal(await page.locator("[data-summary-window-row]").isHidden(), true);

    await page.fill("#customerName", "Гость Без Слота");
    await page.fill("#customerPhone", "77000000002");
    await page.fill("#customerAddress", "Мангилик Ел, 17");
    await page.locator("[data-submit-order]").click();
    assert.equal(await page.locator('[data-error-for="deliverySlot"]').isVisible(), true);
    assert.equal(orderRequests, 0);
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("checkout KZ labels and summary copy are translated", async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  try {
    await openStore(page);
    await page.locator('[data-lang="kz"]:visible').first().click();
    await page.waitForFunction(() => new URL(location.href).searchParams.get("lang") === "kz");
    await addProductToCart(page);
    await openCheckout(page);
    assert.equal(await page.locator("#checkoutTitle").innerText(), "Тапсырысты қалай алу керек?");
    assert.match(await page.locator(".payment-note").innerText(), /QR және қашықтан төлеу қолмен расталады/);
    assert.match(await page.locator(".payment-note").innerText(), /Қолма-қол ақша алынған кезде төленеді/);
    assert.equal(await page.locator("[data-summary-method]").innerText(), "Жеткізу");
    const summary = await page.locator(".checkout-summary").innerText();
    assert.match(summary, /Алу тәсілі/);
    assert.match(summary, /Жеткізу/);
    assert.match(summary, /2 тауар/);
    assert.match(summary, /Барлығы/);
    await page.fill("#customerAddress", "Мәңгілік Ел, 17");
    assert.match(await page.locator("[data-summary-address]").innerText(), /Мәңгілік Ел, 17/);
    assert.match(await page.locator("[data-summary-address-row]").innerText(), /Мекенжай/i);
    assert.match(await page.locator('label[for="customerName"]').innerText(), /Аты/i);
    assert.match(await page.locator('label[for="customerComment"]').innerText(), /Пікір/i);
    await page.locator('label:has(input[name="method"][value="pickup"])').click();
    assert.equal(await page.locator("[data-summary-method]").innerText(), "Өзі алып кету");
    await page.fill("#customerName", "Қонақ");
    await page.fill("#customerPhone", "77000000003");
    await useOrderMock(page, "success", "pickup");
    await page.evaluate(() => { window.open = () => null; });
    await page.locator("[data-submit-order]").click();
    await page.locator("[data-success-modal].is-open").waitFor({ state: "visible", timeout: 15000 });
    assert.equal(await page.locator("[data-success-method]").innerText(), "Өзі алып кету");
    assert.match(await page.locator("[data-success-order-link]").innerText(), /Тапсырысты көру/i);
    assert.match(await page.locator(".success-note").innerText(), /Тапсырыс құрылды/);
    assert.match(await page.locator("[data-success-order-link]").getAttribute("href"), /order\.html\?id=/);
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("checkout is usable at 360 and 390 px without horizontal overflow", async () => {
  for (const width of [360, 390]) {
    const context = await browser.newContext({ viewport: { width, height: 844 } });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(String(error)));
    try {
      await openStore(page);
      await addProductToCart(page);
      await openCheckout(page);
      const metrics = await page.evaluate(() => {
        const panel = document.querySelector(".checkout-panel");
        const submit = document.querySelector("[data-submit-order]");
        const summary = document.querySelector(".checkout-summary");
        const submitRect = submit.getBoundingClientRect();
        return {
          documentOverflow: document.documentElement.scrollWidth > window.innerWidth + 1,
          panelOverflow: panel.scrollWidth > panel.clientWidth + 1,
          submitHeight: submitRect.height,
          submitWidth: submitRect.width,
          summaryVisible: summary.getBoundingClientRect().height > 0
        };
      });
      assert.equal(metrics.documentOverflow, false, `document overflow at ${width}px`);
      assert.equal(metrics.panelOverflow, false, `panel overflow at ${width}px`);
      assert.ok(metrics.submitHeight >= 48 && metrics.submitWidth >= width - 100, JSON.stringify(metrics));
      assert.equal(metrics.summaryVisible, true);
      assert.equal(await page.locator("[data-summary-method]").isVisible(), true);
      assert.equal(errors.length, 0, errors.join("; "));
    } finally {
      await context.close();
    }
  }
});

test("checkout modal initially focuses the customer name field", async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  try {
    await openStore(page);
    await addProductToCart(page);
    await openCheckout(page);
    await page.waitForFunction(() => document.activeElement && document.activeElement.id === "customerName", null, { timeout: 5000 });
    assert.equal(await page.evaluate(() => document.activeElement.id), "customerName");
  } finally {
    await context.close();
  }
});

test("checkout delayed modal focus does not steal focus from an active field", async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  try {
    await openStore(page);
    await addProductToCart(page);
    await page.evaluate(() => {
      const original = window.setTimeout;
      window.__phase375OriginalSetTimeout = original;
      window.__phase375FocusTimers = [];
      window.setTimeout = function(callback, delay, ...args) {
        if (delay === 70) {
          window.__phase375FocusTimers.push(callback);
          return 0;
        }
        return original.call(window, callback, delay, ...args);
      };
    });
    await openCheckout(page);
    assert.equal(await page.evaluate(() => window.__phase375FocusTimers.length > 0), true);
    await page.locator("#customerComment").focus();
    await page.fill("#customerComment", "Не потерять при ошибке");
    await page.evaluate(() => {
      const callbacks = window.__phase375FocusTimers.splice(0);
      window.setTimeout = window.__phase375OriginalSetTimeout;
      for (const callback of callbacks) callback();
    });
    assert.equal(await page.evaluate(() => document.activeElement && document.activeElement.id), "customerComment");
    assert.equal(await page.inputValue("#customerComment"), "Не потерять при ошибке");
    assert.equal(await page.inputValue("#customerName"), "");
  } finally {
    await context.close();
  }
});
