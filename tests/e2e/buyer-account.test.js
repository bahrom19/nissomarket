"use strict";

const { before, after, test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { chromium } = require("playwright-core");

const { startApp } = require("../support/app-server");
const { openAdminClient } = require("../support/test-db");
const fx = require("../support/fixtures");
const { hashPassword } = require("../../customer-auth");
const { normalizeKzMobilePhone } = require("../../phone-utils");

const PASSWORD = "Synthetic buyer frontend password 123";
const CHROME = process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

let app;
let admin;
let browser;
let product;
let variant;

function codeFromHash(secret, challengeId, purpose, hash) {
  const expected = String(hash).trim();
  for (let value = 0; value < 1000000; value += 1) {
    const code = String(value).padStart(6, "0");
    const digest = crypto.createHmac("sha256", secret)
      .update(`${challengeId}:${purpose}:${code}`)
      .digest("hex");
    if (digest === expected) return code;
  }
  throw new Error("Could not derive synthetic OTP code");
}

async function challengeFor(phone, purpose, excludeId = null) {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    const result = await admin.query(
      "SELECT id, code_hash FROM public.customer_verification_challenges WHERE phone=$1 AND purpose=$2 AND ($3::uuid IS NULL OR id <> $3::uuid) ORDER BY created_at DESC LIMIT 1",
      [phone, purpose, excludeId]
    );
    if (result.rows[0]) {
      return {
        id: result.rows[0].id,
        code: codeFromHash(app.otpSecret, result.rows[0].id, purpose, result.rows[0].code_hash)
      };
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("No synthetic challenge found");
}

async function deriveCode(phone, purpose) {
  return (await challengeFor(phone, purpose)).code;
}

async function createBuyerAccount() {
  const phone = normalizeKzMobilePhone(fx.syntheticPhone());
  const customer = await admin.query(
    `INSERT INTO public.customers(phone, full_name, email, phone_normalized, phone_normalized_state)
     VALUES ($1,'Legacy Frontend Name','legacy-frontend@example.invalid',$1,'supported') RETURNING id`,
    [phone]
  );
  const id = customer.rows[0].id;
  await admin.query(
    `INSERT INTO public.customer_accounts(customer_id, password_hash, phone_verified_at, display_name)
     VALUES ($1,$2,now(),'Frontend Account Name')`,
    [id, await hashPassword(PASSWORD)]
  );
  return { id, phone, password: PASSWORD };
}

async function expireSessions(account) {
  await admin.query(
    "UPDATE public.customer_sessions SET created_at=now()-interval '2 hours', expires_at=now()-interval '1 hour' WHERE customer_id=$1",
    [account.id]
  );
}

async function createOrderFor(account, {
  claim = true,
  secondsAgo = 0,
  delivery = true,
  customerName = "Order Recipient",
  comment = "frontend buyer comment",
  itemName = product.name,
  orderNumber = null,
  address = "Сатпаев, Синтетическая улица, 1",
  totalMinor = null
} = {}) {
  const orderId = crypto.randomUUID();
  const deliveryAddress = delivery ? JSON.stringify({ address }) : null;
  const orderTotal = totalMinor == null ? product.priceMinor : totalMinor;
  await admin.query(
    `INSERT INTO public.orders
       (id, store_id, order_number, customer_id, status, payment_status, fulfillment_type, locale, currency,
        subtotal_minor, discount_minor, delivery_minor, total_minor, item_count, customer_name, customer_phone,
        delivery_address, comment, idempotency_key, placed_at)
     VALUES ($1,$2,$3,$4,'confirmed','paid',$5,'ru','KZT',$6,0,0,$6,1,$7,$8,
             $9::jsonb,$10,$11, now() - make_interval(secs => $12))`,
    [orderId, fx.STORE_ID, orderNumber || "FE-" + crypto.randomUUID(), account.id, delivery ? "delivery" : "pickup",
      orderTotal, customerName, account.phone, deliveryAddress, comment, "frontend-" + crypto.randomUUID(), secondsAgo]
  );
  await admin.query(
    `INSERT INTO public.order_items
       (store_id, order_id, line_no, product_id, variant_id, sku, name_ru, unit_label, quantity,
        unit_price_minor, line_subtotal_minor, line_discount_minor, line_total_minor)
     VALUES ($1,$2,1,$3,$4,$5,$6,$7,1,$8,$8,0,$8)`,
    [fx.STORE_ID, orderId, product.id, variant.id, variant.sku, itemName, variant.unit_label, orderTotal]
  );
  if (claim) {
    await admin.query(
      "INSERT INTO public.customer_order_claims(order_id, customer_id, claim_method) VALUES ($1,$2,'session')",
      [orderId, account.id]
    );
  }
  return orderId;
}

async function newPage(options = {}) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, ...options });
  const page = await context.newPage();
  const errors = [];
  const consoleEntries = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  page.on("console", (message) => consoleEntries.push({ type: message.type(), text: message.text() }));
  return { context, page, errors, consoleEntries };
}

async function loginUi(page, account, password = PASSWORD) {
  await page.goto(app.base + "/login.html");
  await page.fill("#loginPhone", account.phone);
  await page.fill("#loginPassword", password);
  await page.click("[data-login-submit]");
  await page.waitForURL(/account\.html/);
  await page.locator("[data-account-content]").waitFor({ state: "visible" });
}

function waitForApi(page, pathname) {
  return page.waitForResponse((response) => new URL(response.url()).pathname === pathname);
}

async function waitForBuyerNav(page, selector) {
  const locator = page.locator(selector).first();
  await locator.waitFor({ state: "visible" });
  await page.waitForFunction((value) => {
    const element = document.querySelector(value);
    return Boolean(element && element.getAttribute("aria-busy") === "false");
  }, selector);
  return locator;
}

async function buyerNavState(page, selector = ".buyer-nav-header") {
  return page.evaluate((value) => {
    const element = document.querySelector(value);
    if (!element) return null;
    return {
      label: element.innerText.trim(),
      href: element.getAttribute("href"),
      busy: element.getAttribute("aria-busy")
    };
  }, selector);
}

before(async () => {
  admin = await openAdminClient();
  await fx.resetTestFixtures(admin);
  app = await startApp();
  const category = await fx.createCategory(admin, "frontend-account");
  product = await fx.createProduct(admin, { categoryId: category.id, name: "Синтетический товар кабинета" });
  const variantResult = await admin.query(
    "SELECT id, sku, unit_label FROM public.product_variants WHERE product_id=$1 AND is_default",
    [product.id]
  );
  variant = variantResult.rows[0];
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

test("registration UI completes phone verification and creates an account", { timeout: 60000 }, async () => {
  const { context, page, errors, consoleEntries } = await newPage();
  const phone = normalizeKzMobilePhone(fx.syntheticPhone());
  try {
    await page.goto(app.base + "/register.html");
    await page.evaluate(() => {
      localStorage.setItem("nissomarket_cart_v1", JSON.stringify([{ id: "registration-cart-product", qty: 1 }]));
      localStorage.setItem("nissomarket_cart_token_v1", "registration-guest-cart-token");
    });
    await page.fill("[data-register-phone-input]", phone);
    await page.click("[data-register-start]");
    await page.locator('[data-register-step="2"]').waitFor({ state: "visible" });
    const code = await deriveCode(phone, "registration");
    assert.equal((await page.locator("body").innerText()).includes(code), false, "OTP must not be shown in the page");
    await page.fill("[data-register-code]", code);
    await page.click("[data-register-verify]");
    await page.locator('[data-register-step="3"]').waitFor({ state: "visible" });
    assert.equal(await page.locator("[data-register-code]").inputValue(), "");
    await page.fill("[data-register-name]", "UI Registered Buyer");
    await page.fill("[data-register-password]", PASSWORD);
    await page.fill("[data-register-confirm]", PASSWORD);
    await page.check("[data-register-consent]");
    await page.click("[data-register-complete]");
    await page.waitForURL(/account\.html/);
    await page.locator("[data-account-content]").waitFor({ state: "visible" });
    assert.equal(await page.inputValue("[data-profile-name]"), "UI Registered Buyer");
    assert.equal(await page.inputValue("[data-profile-phone]"), phone);
    const registrationStorage = await page.evaluate(() => Object.fromEntries(Object.entries(localStorage)));
    assert.equal(registrationStorage.nissomarket_cart_v1, JSON.stringify([{ id: "registration-cart-product", qty: 1 }]));
    assert.equal(registrationStorage.nissomarket_cart_token_v1, "registration-guest-cart-token");
    await page.locator("[data-orders-empty]").waitFor({ state: "visible" });
    const sessionCookie = (await context.cookies()).find((cookie) => cookie.name === "nissomarket_customer_session");
    const csrfCookie = (await context.cookies()).find((cookie) => cookie.name === "nissomarket_customer_csrf");
    assert.ok(sessionCookie && sessionCookie.httpOnly);
    assert.ok(csrfCookie && !csrfCookie.httpOnly);
    assert.equal(consoleEntries.some((entry) => entry.text.includes(code)), false);
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("login, profile edit, expired session and logout work without Web Storage tokens", { timeout: 60000 }, async () => {
  const account = await createBuyerAccount();
  const { context, page, errors, consoleEntries } = await newPage();
  try {
    await page.goto(app.base + "/login.html");
    await page.evaluate(() => {
      localStorage.setItem("nissomarket_cart_v1", JSON.stringify([{ id: "synthetic-cart-product", qty: 2 }]));
      localStorage.setItem("nissomarket_cart_token_v1", "synthetic-guest-cart-token");
    });
    await page.fill("#loginPhone", account.phone);
    await page.fill("#loginPassword", "Wrong synthetic password 123");
    await page.click("[data-login-submit]");
    await page.locator("[data-login-alert].is-error").waitFor({ state: "visible" });
    assert.match(await page.locator("[data-login-alert]").innerText(), /Неверный телефон или пароль/);
    assert.match(page.url(), /login\.html/);
    await page.fill("#loginPassword", PASSWORD);
    await page.click("[data-login-submit]");
    await page.waitForURL(/account\.html/);
    await page.locator("[data-account-content]").waitFor({ state: "visible" });
    const storage = await page.evaluate(() => Object.fromEntries(Object.entries(localStorage)));
    assert.equal(JSON.stringify(storage).includes("nissomarket_customer_session"), false);
    assert.equal(JSON.stringify(storage).includes("nissomarket_customer_csrf"), false);
    assert.equal(storage.nissomarket_cart_v1, JSON.stringify([{ id: "synthetic-cart-product", qty: 2 }]));
    assert.equal(storage.nissomarket_cart_token_v1, "synthetic-guest-cart-token");
    assert.equal(await page.locator("[data-profile-phone]").getAttribute("readonly"), "");
    assert.equal(await page.inputValue("[data-profile-phone]"), account.phone);

    await page.fill("[data-profile-name]", "Edited Frontend Name");
    await page.click("[data-profile-save]");
    await page.locator("[data-profile-alert].is-success").waitFor({ state: "visible" });
    assert.match(await page.locator("[data-profile-alert]").innerText(), /Имя сохранено/);

    await admin.query(
      "UPDATE public.customer_sessions SET created_at=now() - interval '2 hours', expires_at=now() - interval '1 hour' WHERE customer_id=$1",
      [account.id]
    );
    await page.goto(app.base + "/account.html");
    await page.waitForURL(/login\.html/);

    await page.fill("#loginPhone", account.phone);
    await page.fill("#loginPassword", PASSWORD);
    await page.click("[data-login-submit]");
    await page.waitForURL(/account\.html/);
    await page.locator("[data-account-content]").waitFor({ state: "visible" });
    await page.click("[data-logout]");
    await page.waitForURL(/login\.html\?loggedOut=1/);
    await page.locator("[data-login-alert]").waitFor({ state: "visible" });
    const meStatus = await page.evaluate(() => fetch("/api/customer-auth/me", { credentials: "same-origin" }).then((response) => response.status));
    assert.equal(meStatus, 401);
    const afterLogout = await page.evaluate(() => Object.fromEntries(Object.entries(localStorage)));
    assert.equal(afterLogout.nissomarket_cart_v1, storage.nissomarket_cart_v1);
    assert.equal(afterLogout.nissomarket_cart_token_v1, storage.nissomarket_cart_token_v1);
    assert.equal(consoleEntries.some((entry) => entry.text.includes(PASSWORD)), false);
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("recovery UI confirms a new password and old sessions do not remain", { timeout: 60000 }, async () => {
  const account = await createBuyerAccount();
  const newPassword = "Synthetic recovered frontend 456";
  const existing = await newPage();
  const { context, page, errors } = await newPage();
  try {
    await loginUi(existing.page, account);
    await page.goto(app.base + "/recovery.html");
    await page.fill("[data-recovery-phone-input]", account.phone);
    await page.click("[data-recovery-start]");
    await page.locator('[data-recovery-step="2"]').waitFor({ state: "visible" });
    const code = await deriveCode(account.phone, "recovery");
    await page.fill("[data-recovery-code]", code);
    await page.click("[data-recovery-verify]");
    await page.locator('[data-recovery-step="3"]').waitFor({ state: "visible" });
    await page.fill("[data-recovery-password]", newPassword);
    await page.fill("[data-recovery-confirm]", newPassword);
    await page.click("[data-recovery-complete]");
    await page.waitForURL(/login\.html\?recovered=1/);
    await page.locator("[data-login-alert]").waitFor({ state: "visible" });
    await existing.page.goto(app.base + "/account.html");
    await existing.page.waitForURL(/login\.html/);
    await loginUi(page, account, newPassword);
    assert.equal(await page.inputValue("[data-profile-name]"), "Frontend Account Name");
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
    await existing.context.close();
  }
});

test("account order history paginates and order details stay owner-only", { timeout: 60000 }, async () => {
  const owner = await createBuyerAccount();
  const foreign = await createBuyerAccount();
  const ownOrders = [];
  for (let index = 0; index < 6; index += 1) ownOrders.push(await createOrderFor(owner, { secondsAgo: index * 60 }));
  const foreignOrder = await createOrderFor(foreign, { secondsAgo: 30 });
  const guestOrder = await createOrderFor(owner, { claim: false, secondsAgo: 20 });
  const { context, page, errors } = await newPage();
  try {
    await loginUi(page, owner);
    await page.locator("[data-orders-list] .buyer-order-card").first().waitFor({ state: "visible" });
    assert.equal(await page.locator("[data-orders-list] .buyer-order-card").count(), 5);
    assert.equal(await page.locator("[data-orders-next]").isEnabled(), true);
    await page.locator("[data-orders-next]").click();
    await page.waitForFunction(() => document.querySelectorAll("[data-orders-list] .buyer-order-card").length === 1);
    assert.equal(await page.locator("[data-orders-next]").isDisabled(), true);

    await page.locator("[data-orders-list] .buyer-order-card").first().click();
    await page.waitForURL(/order\.html\?id=/);
    await page.locator("[data-order-detail]").waitFor({ state: "visible" });
    const detailText = await page.locator("[data-order-detail]").innerText();
    assert.match(detailText, /Синтетический товар кабинета/);
    assert.match(detailText, /Сатпаев, Синтетическая улица, 1/);
    assert.equal(detailText.includes("Order Recipient"), true);
    assert.equal(detailText.includes(owner.phone), false);
    assert.equal(detailText.includes(foreign.phone), false);

    await page.goto(app.base + "/order.html?id=" + foreignOrder);
    await page.locator("[data-order-error]").waitFor({ state: "visible" });
    assert.match(await page.locator("[data-order-error]").innerText(), /Заказ не найден/);
    await page.goto(app.base + "/order.html?id=" + guestOrder);
    await page.locator("[data-order-error]").waitFor({ state: "visible" });
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("empty order state, unauthenticated redirect, KZ labels and mobile layout work", { timeout: 60000 }, async () => {
  const account = await createBuyerAccount();
  const anonymous = await newPage();
  try {
    await anonymous.page.goto(app.base + "/account.html");
    await anonymous.page.waitForURL(/login\.html/);
  } finally {
    await anonymous.context.close();
  }
  const { context, page, errors } = await newPage({ viewport: { width: 390, height: 844 } });
  try {
    await page.goto(app.base + "/login.html?lang=kz");
    await page.waitForFunction(() => document.documentElement.lang === "kk");
    assert.match(await page.locator("h1").innerText(), /Кіру/);
    assert.match(await page.locator('label[for="loginPassword"]').innerText(), /ҚҰПИЯСӨЗ/i);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
    await page.goto(app.base + "/register.html?lang=kz");
    await page.waitForFunction(() => document.documentElement.lang === "kk");
    assert.match(await page.locator("h1").innerText(), /Тіркелу/);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
    await page.goto(app.base + "/login.html?lang=ru");
    await loginUi(page, account);
    await page.locator("[data-orders-empty]").waitFor({ state: "visible" });
    await page.goto(app.base + "/account.html?lang=kz");
    await page.waitForFunction(() => document.documentElement.lang === "kk");
    await page.locator("[data-account-content]").waitFor({ state: "visible" });
    assert.match(await page.locator("#orders h2").innerText(), /Менің тапсырыстарым/);
    assert.equal(await page.locator('meta[name="robots"]').getAttribute("content"), "noindex, nofollow");
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("service worker does not cache buyer API or account/auth pages", { timeout: 60000 }, async () => {
  const account = await createBuyerAccount();
  const { context, page, errors } = await newPage();
  try {
    await loginUi(page, account);
    const cachedPaths = await page.evaluate(async () => {
      await navigator.serviceWorker.ready;
      const paths = [];
      for (const name of await caches.keys()) {
        const cache = await caches.open(name);
        for (const request of await cache.keys()) paths.push(new URL(request.url).pathname);
      }
      return paths;
    });
    const forbidden = cachedPaths.filter((path) => path.startsWith("/api/") ||
      ["/login.html", "/register.html", "/recovery.html", "/account.html", "/addresses.html", "/order.html", "/profile.html", "/orders.html"].includes(path));
    assert.deepEqual(forbidden, []);
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("registration handles invalid OTP, expired challenge, resend and expired ticket", { timeout: 120000 }, async () => {
  const { context, page, errors } = await newPage();
  const phone = normalizeKzMobilePhone(fx.syntheticPhone());
  try {
    await page.goto(app.base + "/register.html");
    await page.fill("[data-register-phone-input]", phone);

    let response = waitForApi(page, "/api/customer-auth/register/start");
    await page.click("[data-register-start]");
    await response;
    await page.locator('[data-register-step="2"]').waitFor({ state: "visible" });
    const first = await challengeFor(phone, "registration");

    const wrongCode = first.code === "000000" ? "000001" : "000000";
    response = waitForApi(page, "/api/customer-auth/register/verify");
    await page.fill("[data-register-code]", wrongCode);
    await page.click("[data-register-verify]");
    await response;
    await page.locator("[data-register-alert].is-error").waitFor({ state: "visible" });
    assert.match(await page.locator("[data-register-alert]").innerText(), /Неверный или просроченный код/);
    assert.equal(await page.locator('[data-register-step="2"]').isVisible(), true);

    await admin.query("UPDATE public.customer_verification_challenges SET created_at=now()-interval '2 hours', expires_at=now()-interval '1 hour' WHERE id=$1", [first.id]);
    response = waitForApi(page, "/api/customer-auth/register/verify");
    await page.fill("[data-register-code]", first.code);
    await page.click("[data-register-verify]");
    await response;
    await page.waitForFunction(() => !document.querySelector("[data-register-verify]").disabled);
    assert.equal(await page.locator('[data-register-step="2"]').isVisible(), true);
    assert.match(await page.locator("[data-register-alert]").innerText(), /Неверный или просроченный код/);

    response = waitForApi(page, "/api/customer-auth/register/start");
    await page.click("[data-register-resend]");
    await response;
    await page.waitForFunction(() => {
      const alert = document.querySelector("[data-register-alert]");
      return alert && alert.textContent.includes("Код отправлен");
    });
    const second = await challengeFor(phone, "registration", first.id);
    response = waitForApi(page, "/api/customer-auth/register/verify");
    await page.fill("[data-register-code]", second.code);
    await page.click("[data-register-verify]");
    await response;
    await page.locator('[data-register-step="3"]').waitFor({ state: "visible" });
    assert.equal(await page.locator("[data-register-code]").inputValue(), "");

    await admin.query("UPDATE public.customer_verification_challenges SET ticket_expires_at=now()-interval '1 minute' WHERE id=$1", [second.id]);
    const beforeTicketError = Number((await admin.query("SELECT count(*) FROM public.customer_verification_challenges WHERE phone=$1 AND purpose='registration'", [phone])).rows[0].count);
    await page.fill("[data-register-name]", "Expired Ticket Buyer");
    await page.fill("[data-register-password]", "Synthetic review password 456");
    await page.fill("[data-register-confirm]", "Synthetic review password 456");
    await page.check("[data-register-consent]");
    await page.check("[data-register-marketing]");
    await page.check("[data-register-whatsapp]");
    response = waitForApi(page, "/api/customer-auth/register/complete");
    await page.click("[data-register-complete]");
    await response;
    await page.locator('[data-register-step="1"]').waitFor({ state: "visible" });
    assert.match(await page.locator("[data-register-alert]").innerText(), /Срок подтверждения истёк/);
    const afterTicketError = Number((await admin.query("SELECT count(*) FROM public.customer_verification_challenges WHERE phone=$1 AND purpose='registration'", [phone])).rows[0].count);
    assert.equal(afterTicketError, beforeTicketError, "ticket error must not automatically send a new OTP");
    assert.equal(await page.locator("[data-register-name]").inputValue(), "Expired Ticket Buyer");
    assert.equal(await page.locator("[data-register-consent]").isChecked(), true);
    assert.equal(await page.locator("[data-register-marketing]").isChecked(), true);
    assert.equal(await page.locator("[data-register-whatsapp]").isChecked(), true);
    assert.equal(await page.locator("[data-register-password]").inputValue(), "");
    assert.equal(await page.locator("[data-register-confirm]").inputValue(), "");
    assert.equal(await page.locator("[data-register-start]").isVisible(), true);
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("recovery returns to the phone step when its verification ticket expired", { timeout: 120000 }, async () => {
  const account = await createBuyerAccount();
  const { context, page, errors } = await newPage();
  try {
    await page.goto(app.base + "/recovery.html");
    await page.fill("[data-recovery-phone-input]", account.phone);
    let response = waitForApi(page, "/api/customer-auth/recovery/start");
    await page.click("[data-recovery-start]");
    await response;
    await page.locator('[data-recovery-step="2"]').waitFor({ state: "visible" });
    const challenge = await challengeFor(account.phone, "recovery");
    response = waitForApi(page, "/api/customer-auth/recovery/verify");
    await page.fill("[data-recovery-code]", challenge.code);
    await page.click("[data-recovery-verify]");
    await response;
    await page.locator('[data-recovery-step="3"]').waitFor({ state: "visible" });
    assert.equal(await page.locator("[data-recovery-code]").inputValue(), "");
    await admin.query("UPDATE public.customer_verification_challenges SET ticket_expires_at=now()-interval '1 minute' WHERE id=$1", [challenge.id]);
    const beforeTicketError = Number((await admin.query("SELECT count(*) FROM public.customer_verification_challenges WHERE phone=$1 AND purpose='recovery'", [account.phone])).rows[0].count);
    await page.fill("[data-recovery-password]", "Synthetic recovered ticket password 456");
    await page.fill("[data-recovery-confirm]", "Synthetic recovered ticket password 456");
    response = waitForApi(page, "/api/customer-auth/recovery/complete");
    await page.click("[data-recovery-complete]");
    await response;
    await page.locator('[data-recovery-step="1"]').waitFor({ state: "visible" });
    assert.match(await page.locator("[data-recovery-alert]").innerText(), /Срок подтверждения истёк/);
    const afterTicketError = Number((await admin.query("SELECT count(*) FROM public.customer_verification_challenges WHERE phone=$1 AND purpose='recovery'", [account.phone])).rows[0].count);
    assert.equal(afterTicketError, beforeTicketError, "ticket error must not automatically send a new OTP");
    assert.equal(await page.locator("[data-recovery-start]").isVisible(), true);
    assert.equal(await page.locator("[data-recovery-password]").inputValue(), "");
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("login recovers after 429 and 5xx responses and then uses the real backend", { timeout: 60000 }, async () => {
  const account = await createBuyerAccount();
  const { context, page, errors } = await newPage();
  let mode = "429";
  try {
    await page.route("**/api/customer-auth/login", async (route) => {
      if (mode === "429") {
        mode = "503";
        return route.fulfill({
          status: 429,
          contentType: "application/json",
          body: JSON.stringify({ error: "Слишком много попыток. Попробуйте позже." })
        });
      }
      if (mode === "503") {
        mode = "real";
        return route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({ error: "Сервис временно недоступен" })
        });
      }
      return route.continue();
    });
    await page.goto(app.base + "/login.html");
    await page.fill("#loginPhone", account.phone);
    await page.fill("#loginPassword", PASSWORD);
    await page.click("[data-login-submit]");
    await page.locator("[data-login-alert].is-error").waitFor({ state: "visible" });
    assert.match(await page.locator("[data-login-alert]").innerText(), /Слишком много попыток/);
    assert.equal(await page.locator("[data-login-submit]").isEnabled(), true);
    assert.match(page.url(), /login\.html/);

    await page.click("[data-login-submit]");
    await page.waitForFunction(() => {
      const alert = document.querySelector("[data-login-alert]");
      return alert && alert.textContent.includes("Сервис временно недоступен");
    });
    assert.equal(await page.locator("[data-login-submit]").isEnabled(), true);

    await page.click("[data-login-submit]");
    await page.waitForURL(/account\.html/);
    await page.locator("[data-account-content]").waitFor({ state: "visible" });
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("login ignores a second submit while the first request is in flight", { timeout: 60000 }, async () => {
  const account = await createBuyerAccount();
  const { context, page, errors } = await newPage();
  let loginRequests = 0;
  try {
    await page.route("**/api/customer-auth/login", async (route) => {
      loginRequests += 1;
      await new Promise((resolve) => setTimeout(resolve, 150));
      await route.continue();
    });
    await page.goto(app.base + "/login.html");
    await page.fill("#loginPhone", account.phone);
    await page.fill("#loginPassword", PASSWORD);
    await page.locator("[data-login-submit]").dblclick({ delay: 0 });
    await page.waitForURL(/account\.html/);
    await page.locator("[data-account-content]").waitFor({ state: "visible" });
    assert.equal(loginRequests, 1);
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("logout in one tab clears the personal data and redirects another open tab", { timeout: 60000 }, async () => {
  const account = await createBuyerAccount();
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const first = await context.newPage();
  const second = await context.newPage();
  try {
    await loginUi(first, account);
    await second.goto(app.base + "/account.html");
    await second.locator("[data-account-content]").waitFor({ state: "visible" });
    await first.click("[data-logout]");
    await first.waitForURL(/login\.html\?loggedOut=1/);
    await second.waitForURL(/login\.html\?loggedOut=1/);
    assert.equal(await second.locator("[data-account-content]").isVisible().catch(() => false), false);
    assert.equal((await second.locator("body").innerText()).includes("Frontend Account Name"), false);
  } finally {
    await context.close();
  }
});

test("storage-event logout fallback works when BroadcastChannel is unavailable", { timeout: 60000 }, async () => {
  const account = await createBuyerAccount();
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await context.addInitScript(() => {
    try { Object.defineProperty(window, "BroadcastChannel", { configurable: true, value: undefined }); }
    catch { window.BroadcastChannel = undefined; }
  });
  const first = await context.newPage();
  const second = await context.newPage();
  try {
    await first.goto(app.base + "/login.html");
    assert.equal(await first.evaluate(() => typeof window.BroadcastChannel), "undefined");
    await first.fill("#loginPhone", account.phone);
    await first.fill("#loginPassword", PASSWORD);
    await first.click("[data-login-submit]");
    await first.waitForURL(/account\.html/);
    await first.locator("[data-account-content]").waitFor({ state: "visible" });
    await second.goto(app.base + "/account.html");
    await second.locator("[data-account-content]").waitFor({ state: "visible" });
    await first.click("[data-logout]");
    await first.waitForURL(/login\.html\?loggedOut=1/);
    await second.waitForURL(/login\.html\?loggedOut=1/);
    assert.equal((await second.locator("body").innerText()).includes("Frontend Account Name"), false);
  } finally {
    await context.close();
  }
});

test("returning to a previously opened account tab after logout revalidates and hides PII", { timeout: 60000 }, async () => {
  const account = await createBuyerAccount();
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const first = await context.newPage();
  const second = await context.newPage();
  try {
    await loginUi(first, account);
    await second.goto(app.base + "/account.html");
    await second.locator("[data-account-content]").waitFor({ state: "visible" });
    await second.goto(app.base + "/index.html");
    await first.click("[data-logout]");
    await first.waitForURL(/login\.html\?loggedOut=1/);
    await second.goBack();
    await second.waitForURL(/login\.html/);
    assert.equal(await second.locator("[data-account-content]").isVisible().catch(() => false), false);
    assert.equal((await second.locator("body").innerText()).includes("Frontend Account Name"), false);
  } finally {
    await context.close();
  }
});

test("returning to a visible account tab revalidates an expired session", { timeout: 60000 }, async () => {
  const account = await createBuyerAccount();
  const { context, page, errors } = await newPage();
  try {
    await loginUi(page, account);
    await admin.query("UPDATE public.customer_sessions SET created_at=now()-interval '2 hours', expires_at=now()-interval '1 hour' WHERE customer_id=$1", [account.id]);
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await page.waitForURL(/login\.html\?expired=1/);
    assert.equal(await page.locator("[data-account-content]").isVisible().catch(() => false), false);
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("rapid double-click on order pagination makes one request and stays on the account page", { timeout: 60000 }, async () => {
  const account = await createBuyerAccount();
  for (let index = 0; index < 6; index += 1) await createOrderFor(account, { secondsAgo: index * 60 });
  const { context, page, errors } = await newPage();
  let requests = 0;
  try {
    await loginUi(page, account);
    await page.locator("[data-orders-list] .buyer-order-card").first().waitFor({ state: "visible" });
    page.on("request", (request) => {
      if (new URL(request.url()).pathname === "/api/customer-account/orders") requests += 1;
    });
    await page.locator("[data-orders-next]").dblclick({ delay: 0 });
    await page.waitForFunction(() => document.querySelectorAll("[data-orders-list] .buyer-order-card").length === 1);
    await page.waitForTimeout(800);
    assert.equal(requests, 1);
    assert.match(page.url(), /account\.html/);
    assert.equal(await page.locator("[data-order-detail]").count(), 0);
    assert.equal(await page.locator("[data-orders-next]").isDisabled(), true);
    assert.equal(await page.locator("[data-orders-prev]").isEnabled(), true);
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("order list and details render synthetic HTML payloads as text", { timeout: 60000 }, async () => {
  const account = await createBuyerAccount();
  const payload = '<img src=x onerror="window.__xss=1"><script>window.__xss=2</script>';
  const orderId = await createOrderFor(account, {
    customerName: payload,
    comment: payload,
    itemName: payload,
    orderNumber: payload,
    address: payload
  });
  const { context, page, errors } = await newPage();
  const dialogs = [];
  page.on("dialog", async (dialog) => { dialogs.push(dialog.message()); await dialog.dismiss(); });
  try {
    await loginUi(page, account);
    await page.locator("[data-orders-list] .buyer-order-card").first().waitFor({ state: "visible" });
    const listState = await page.evaluate(() => ({
      xss: window.__xss || null,
      injectedImages: document.querySelectorAll('[data-orders-list] img[src="x"]').length,
      injectedScripts: document.querySelectorAll("[data-orders-list] script").length
    }));
    assert.deepEqual(listState, { xss: null, injectedImages: 0, injectedScripts: 0 });
    assert.ok((await page.locator("[data-orders-list]").innerText()).includes(payload));

    await page.goto(app.base + "/order.html?id=" + orderId);
    await page.locator("[data-order-detail]").waitFor({ state: "visible" });
    const detailState = await page.evaluate(() => ({
      xss: window.__xss || null,
      injectedImages: document.querySelectorAll('[data-order-detail] img[src="x"]').length,
      injectedScripts: document.querySelectorAll("[data-order-detail] script").length
    }));
    assert.deepEqual(detailState, { xss: null, injectedImages: 0, injectedScripts: 0 });
    assert.ok((await page.locator("[data-order-detail]").innerText()).includes(payload));
    assert.deepEqual(dialogs, []);
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("RU/KZ covers all seven pages, preserves registration state and passes 360/390/430px", { timeout: 120000 }, async () => {
  const account = await createBuyerAccount();
  const orderId = await createOrderFor(account);
  const { context, page, errors } = await newPage();
  try {
    const midStepPhone = normalizeKzMobilePhone(fx.syntheticPhone());
    await page.goto(app.base + "/register.html");
    await page.fill("[data-register-phone-input]", midStepPhone);
    const startResponse = waitForApi(page, "/api/customer-auth/register/start");
    await page.click("[data-register-start]");
    await startResponse;
    await page.locator('[data-register-step="2"]').waitFor({ state: "visible" });
    await page.click('[data-lang="kz"]');
    await page.waitForFunction(() => document.documentElement.lang === "kk");
    assert.equal(await page.locator('[data-register-step="2"]').isVisible(), true);
    await page.click('[data-lang="ru"]');
    await page.waitForFunction(() => document.documentElement.lang === "ru");
    assert.equal(await page.locator('[data-register-step="2"]').isVisible(), true);

    await loginUi(page, account);
    const kzPages = [
      { path: "login.html", title: "Кіру — Nissomarket", subtitle: "Тапсырыстарыңызды көру және профиліңізді басқару үшін кіріңіз." },
      { path: "register.html", title: "Тіркелу — Nissomarket", subtitle: "Телефонды растап, аккаунт жасаңыз. Құпиясөз кемінде 12 таңбадан тұруы керек." },
      { path: "recovery.html", title: "Құпиясөзді қалпына келтіру — Nissomarket", subtitle: "Телефонды растап, жаңа құпиясөз орнатыңыз. Ескі сессиялар аяқталады." },
      { path: "account.html", title: "Жеке кабинет — Nissomarket" },
      { path: "order.html?id=" + orderId, title: "Тапсырыс — Nissomarket" },
      { path: "profile.html", title: "Профиль — Nissomarket" },
      { path: "orders.html", title: "Менің тапсырыстарым — Nissomarket" }
    ];
    for (const item of kzPages) {
      const url = app.base + "/" + item.path + (item.path.includes("?") ? "&" : "?") + "lang=kz";
      await page.goto(url);
      await page.waitForFunction((title) => document.documentElement.lang === "kk" && document.title === title, item.title);
      if (item.subtitle) assert.equal((await page.locator(".buyer-card > .buyer-subtitle").innerText()).trim(), item.subtitle);
      if (item.path === "account.html") await page.locator("[data-account-content]").waitFor({ state: "visible" });
      if (item.path.startsWith("order.html")) await page.locator("[data-order-detail]").waitFor({ state: "visible" });
    }

    const allPages = ["login.html", "register.html", "recovery.html", "account.html", "order.html?id=" + orderId, "profile.html", "orders.html"];
    for (const width of [360, 390, 430]) {
      await page.setViewportSize({ width, height: 844 });
      for (const target of allPages) {
        const url = app.base + "/" + target + (target.includes("?") ? "&" : "?") + "lang=ru";
        await page.goto(url);
        if (target === "account.html") await page.locator("[data-account-content]").waitFor({ state: "visible" });
        if (target.startsWith("order.html")) await page.locator("[data-order-detail]").waitFor({ state: "visible" });
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
        assert.equal(overflow, false, `${target} overflows at ${width}px`);
      }
    }
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("service worker removes a pre-seeded private v25 cache and keeps offline fallback public", { timeout: 120000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  try {
    await page.route("**/js/pwa.js", (route) => route.fulfill({
      status: 200,
      contentType: "application/javascript",
      body: "/* review: delay initial SW registration */"
    }));
    await page.goto(app.base + "/login.html");
    const seeded = await page.evaluate(async () => {
      const old = await caches.open("nissomarket-static-v25");
      await old.put("/account.html", new Response("<!doctype html><title>OLD ACCOUNT</title><p>OLD PRIVATE ACCOUNT</p>", { headers: { "Content-Type": "text/html" } }));
      await old.put("/profile.html", new Response("<!doctype html><title>OLD PROFILE</title><p>OLD PRIVATE PROFILE</p>", { headers: { "Content-Type": "text/html" } }));
      await old.put("/api/customer-account/profile", new Response('{"profile":{"displayName":"OLD PRIVATE PROFILE"}}', { headers: { "Content-Type": "application/json" } }));
      return (await old.keys()).map((request) => new URL(request.url).pathname);
    });
    assert.ok(seeded.includes("/account.html"));
    await page.unroute("**/js/pwa.js");
    await page.evaluate(async () => {
      await navigator.serviceWorker.register("/sw.js");
      await navigator.serviceWorker.ready;
    });
    await page.waitForTimeout(800);
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller));
    await page.evaluate(async () => {
      await fetch("/account.html?review=1", { cache: "no-store" });
      await fetch("/api/customer-account/profile?review=1", { cache: "no-store" });
    });
    const cacheState = await page.evaluate(async () => {
      const names = await caches.keys();
      const paths = [];
      for (const name of names) {
        const cache = await caches.open(name);
        for (const request of await cache.keys()) paths.push(new URL(request.url).pathname);
      }
      return { names, paths };
    });
    assert.ok(cacheState.names.includes("nissomarket-static-v29"));
    assert.equal(cacheState.names.includes("nissomarket-static-v25"), false);
    assert.deepEqual(cacheState.paths.filter((path) => path.startsWith("/api/") ||
      ["/login.html", "/register.html", "/recovery.html", "/account.html", "/order.html", "/profile.html", "/orders.html"].includes(path)), []);

    await context.setOffline(true);
    await page.goto(app.base + "/catalog.html", { waitUntil: "domcontentloaded" });
    assert.match(await page.locator("body").innerText(), /Нет подключения/);
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.setOffline(false).catch(() => {});
    await context.close();
  }
});

test("orders keep the current page after a 5xx and recover on retry", { timeout: 60000 }, async () => {
  const account = await createBuyerAccount();
  for (let index = 0; index < 6; index += 1) await createOrderFor(account, { secondsAgo: index * 60 });
  const { context, page, errors } = await newPage();
  try {
    await loginUi(page, account);
    await page.locator("[data-orders-list] .buyer-order-card").first().waitFor({ state: "visible" });
    assert.equal(await page.locator("[data-orders-list] .buyer-order-card").count(), 5);
    let failNextOrders = true;
    await page.route("**/api/customer-account/orders?*", async (route) => {
      if (!failNextOrders) return route.continue();
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ error: "Сервис временно недоступен" })
      });
    });
    await page.click("[data-orders-next]");
    await page.locator("[data-orders-error]").waitFor({ state: "visible" });
    assert.match(await page.locator("[data-orders-error]").innerText(), /Сервис временно недоступен/);
    assert.equal(await page.locator("[data-orders-list] .buyer-order-card").count(), 5);
    assert.match(page.url(), /account\.html/);
    failNextOrders = false;
    await page.waitForFunction(() => {
      const next = document.querySelector("[data-orders-next]");
      return Boolean(next && !next.disabled && next.getAttribute("aria-busy") === "false");
    });
    const retryResponse = page.waitForResponse((response) => {
      return new URL(response.url()).pathname === "/api/customer-account/orders" &&
        response.request().method() === "GET" && response.status() === 200;
    });
    await page.click("[data-orders-next]");
    await retryResponse;
    await page.waitForFunction(() => document.querySelectorAll("[data-orders-list] .buyer-order-card").length === 1);
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("registration keeps name and consents, clears secrets and can restart after a changed ticket error", { timeout: 120000 }, async () => {
  const { context, page, errors } = await newPage();
  const phone = normalizeKzMobilePhone(fx.syntheticPhone());
  try {
    await page.goto(app.base + "/register.html");
    await page.fill("[data-register-phone-input]", phone);
    let response = waitForApi(page, "/api/customer-auth/register/start");
    await page.click("[data-register-start]");
    await response;
    await page.locator('[data-register-step="2"]').waitFor({ state: "visible" });
    const first = await challengeFor(phone, "registration");
    response = waitForApi(page, "/api/customer-auth/register/verify");
    await page.fill("[data-register-code]", first.code);
    await page.click("[data-register-verify]");
    await response;
    await page.locator('[data-register-step="3"]').waitFor({ state: "visible" });
    await page.fill("[data-register-name]", "Preserved Name");
    await page.fill("[data-register-password]", "Synthetic review password 456");
    await page.fill("[data-register-confirm]", "Synthetic review password 456");
    await page.check("[data-register-consent]");
    await page.check("[data-register-marketing]");
    await page.check("[data-register-whatsapp]");
    await page.route("**/api/customer-auth/register/complete", (route) => route.fulfill({
      status: 400,
      contentType: "application/json",
      body: JSON.stringify({ error: "TICKET_CHANGED_CONTRACT_MESSAGE" })
    }));
    response = waitForApi(page, "/api/customer-auth/register/complete");
    await page.click("[data-register-complete]");
    await response;
    await page.locator("[data-register-alert].is-error").waitFor({ state: "visible" });
    assert.equal(await page.locator('[data-register-step="3"]').isVisible(), true);
    const restart = page.locator("[data-register-restart]");
    assert.equal(await restart.isVisible(), true);
    await restart.focus();
    assert.equal(await page.evaluate(() => document.activeElement === document.querySelector("[data-register-restart]")), true);
    const beforeRestart = Number((await admin.query("SELECT count(*) FROM public.customer_verification_challenges WHERE phone=$1 AND purpose='registration'", [phone])).rows[0].count);
    await restart.click();
    await page.locator('[data-register-step="1"]').waitFor({ state: "visible" });
    const afterRestart = Number((await admin.query("SELECT count(*) FROM public.customer_verification_challenges WHERE phone=$1 AND purpose='registration'", [phone])).rows[0].count);
    assert.equal(afterRestart, beforeRestart, "restart must not request a new OTP automatically");
    assert.equal(await page.locator("[data-register-name]").inputValue(), "Preserved Name");
    assert.equal(await page.locator("[data-register-consent]").isChecked(), true);
    assert.equal(await page.locator("[data-register-marketing]").isChecked(), true);
    assert.equal(await page.locator("[data-register-whatsapp]").isChecked(), true);
    assert.equal(await page.locator("[data-register-password]").inputValue(), "");
    assert.equal(await page.locator("[data-register-confirm]").inputValue(), "");
    assert.equal(await page.locator("[data-register-code]").inputValue(), "");

    await page.unroute("**/api/customer-auth/register/complete");
    response = waitForApi(page, "/api/customer-auth/register/start");
    await page.click("[data-register-start]");
    await response;
    await page.locator('[data-register-step="2"]').waitFor({ state: "visible" });
    const second = await challengeFor(phone, "registration", first.id);
    response = waitForApi(page, "/api/customer-auth/register/verify");
    await page.fill("[data-register-code]", second.code);
    await page.click("[data-register-verify]");
    await response;
    await page.locator('[data-register-step="3"]').waitFor({ state: "visible" });
    assert.equal(await page.locator("[data-register-name]").inputValue(), "Preserved Name");
    assert.equal(await page.locator("[data-register-consent]").isChecked(), true);
    assert.equal(await page.locator("[data-register-marketing]").isChecked(), true);
    assert.equal(await page.locator("[data-register-whatsapp]").isChecked(), true);
    await page.fill("[data-register-password]", "Synthetic review password 456");
    await page.fill("[data-register-confirm]", "Synthetic review password 456");
    const completeRequest = page.waitForRequest((request) => new URL(request.url()).pathname === "/api/customer-auth/register/complete");
    await page.click("[data-register-complete]");
    const request = await completeRequest;
    const body = request.postDataJSON();
    assert.equal(body.name, "Preserved Name");
    assert.deepEqual(body.consents, { personalData: true, marketing: true, whatsappNotifications: true });
    await page.waitForURL(/account\.html/);
    await page.locator("[data-account-content]").waitFor({ state: "visible" });
    assert.equal(await page.inputValue("[data-profile-name]"), "Preserved Name");
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("recovery can restart after a changed ticket error and complete with a new password", { timeout: 120000 }, async () => {
  const account = await createBuyerAccount();
  const { context, page, errors } = await newPage();
  const newPassword = "Synthetic recovery after restart 456";
  try {
    await page.goto(app.base + "/recovery.html");
    await page.fill("[data-recovery-phone-input]", account.phone);
    let response = waitForApi(page, "/api/customer-auth/recovery/start");
    await page.click("[data-recovery-start]");
    await response;
    await page.locator('[data-recovery-step="2"]').waitFor({ state: "visible" });
    const first = await challengeFor(account.phone, "recovery");
    response = waitForApi(page, "/api/customer-auth/recovery/verify");
    await page.fill("[data-recovery-code]", first.code);
    await page.click("[data-recovery-verify]");
    await response;
    await page.locator('[data-recovery-step="3"]').waitFor({ state: "visible" });
    await page.fill("[data-recovery-password]", "Synthetic review password 456");
    await page.fill("[data-recovery-confirm]", "Synthetic review password 456");
    await page.route("**/api/customer-auth/recovery/complete", (route) => route.fulfill({
      status: 400,
      contentType: "application/json",
      body: JSON.stringify({ error: "TICKET_CHANGED_CONTRACT_MESSAGE" })
    }));
    response = waitForApi(page, "/api/customer-auth/recovery/complete");
    await page.click("[data-recovery-complete]");
    await response;
    await page.locator("[data-recovery-alert].is-error").waitFor({ state: "visible" });
    assert.equal(await page.locator('[data-recovery-step="3"]').isVisible(), true);
    assert.equal(await page.locator("[data-recovery-restart]").isVisible(), true);
    const beforeRestart = Number((await admin.query("SELECT count(*) FROM public.customer_verification_challenges WHERE phone=$1 AND purpose='recovery'", [account.phone])).rows[0].count);
    await page.click("[data-recovery-restart]");
    await page.locator('[data-recovery-step="1"]').waitFor({ state: "visible" });
    const afterRestart = Number((await admin.query("SELECT count(*) FROM public.customer_verification_challenges WHERE phone=$1 AND purpose='recovery'", [account.phone])).rows[0].count);
    assert.equal(afterRestart, beforeRestart, "restart must not request a new OTP automatically");
    assert.equal(await page.locator("[data-recovery-password]").inputValue(), "");
    assert.equal(await page.locator("[data-recovery-confirm]").inputValue(), "");

    await page.unroute("**/api/customer-auth/recovery/complete");
    response = waitForApi(page, "/api/customer-auth/recovery/start");
    await page.click("[data-recovery-start]");
    await response;
    await page.locator('[data-recovery-step="2"]').waitFor({ state: "visible" });
    const second = await challengeFor(account.phone, "recovery", first.id);
    response = waitForApi(page, "/api/customer-auth/recovery/verify");
    await page.fill("[data-recovery-code]", second.code);
    await page.click("[data-recovery-verify]");
    await response;
    await page.locator('[data-recovery-step="3"]').waitFor({ state: "visible" });
    await page.fill("[data-recovery-password]", newPassword);
    await page.fill("[data-recovery-confirm]", newPassword);
    await page.click("[data-recovery-complete]");
    await page.waitForURL(/login\.html\?recovered=1/);
    await page.fill("#loginPhone", account.phone);
    await page.fill("#loginPassword", newPassword);
    await page.click("[data-login-submit]");
    await page.waitForURL(/account\.html/);
    await page.locator("[data-account-content]").waitFor({ state: "visible" });
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("a normal quick second Next click loads page three with no artificial cooldown", { timeout: 60000 }, async () => {
  const account = await createBuyerAccount();
  for (let index = 0; index < 11; index += 1) await createOrderFor(account, { secondsAgo: index * 60 });
  const { context, page, errors } = await newPage();
  let requests = 0;
  try {
    await loginUi(page, account);
    await page.locator("[data-orders-list] .buyer-order-card").first().waitFor({ state: "visible" });
    page.on("request", (request) => {
      if (new URL(request.url()).pathname === "/api/customer-account/orders") requests += 1;
    });
    let response = waitForApi(page, "/api/customer-account/orders");
    await page.click("[data-orders-next]");
    await response;
    await page.waitForFunction(() => document.querySelectorAll("[data-orders-list] .buyer-order-card").length === 5);
    await page.waitForTimeout(250);
    response = waitForApi(page, "/api/customer-account/orders");
    await page.click("[data-orders-next]");
    await response;
    await page.waitForFunction(() => document.querySelectorAll("[data-orders-list] .buyer-order-card").length === 1);
    assert.equal(requests, 2);
    assert.match(page.url(), /account\.html/);
    assert.equal(await page.locator("[data-orders-next]").isDisabled(), true);
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("a delayed real /me response after logout cannot restore the account UI", { timeout: 60000 }, async () => {
  const account = await createBuyerAccount();
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const first = await context.newPage();
  const second = await context.newPage();
  let releaseMe;
  let releaseLogin;
  let resolveMeSeen;
  let resolveLoginSeen;
  let meSeen = new Promise((resolve) => { resolveMeSeen = resolve; });
  let loginSeen = new Promise((resolve) => { resolveLoginSeen = resolve; });
  const meGate = new Promise((resolve) => { releaseMe = resolve; });
  const loginGate = new Promise((resolve) => { releaseLogin = resolve; });
  let meIntercepted = false;
  let meFulfilled = false;
  try {
    await loginUi(first, account);
    await second.goto(app.base + "/account.html");
    await second.locator("[data-account-content]").waitFor({ state: "visible" });
    await first.route("**/api/customer-auth/me", async (route) => {
      if (meIntercepted) return route.continue();
      meIntercepted = true;
      const realResponse = await route.fetch();
      resolveMeSeen();
      await meGate;
      try {
        await route.fulfill({ response: realResponse });
        meFulfilled = true;
      } catch {
        /* the tab may have navigated; the test still verifies the logout state */
      }
    });
    await first.route("**/login.html*", async (route) => {
      resolveLoginSeen();
      await loginGate;
      await route.continue();
    });
    await first.evaluate(() => window.dispatchEvent(new Event("pageshow")));
    await meSeen;
    await second.click("[data-logout]");
    await loginSeen;
    releaseMe();
    await first.waitForTimeout(150);
    assert.match(first.url(), /account\.html/);
    // The held response was a real backend 200 for the old session, not a mock.
    assert.equal(meFulfilled, true);
    releaseLogin();
    await first.waitForURL(/login\.html/);
    assert.equal(await first.locator("[data-account-content]").isVisible().catch(() => false), false);
    assert.equal(await first.locator("[data-profile-name]").count(), 0);
    assert.equal((await first.locator("body").innerText()).includes("Frontend Account Name"), false);
  } finally {
    releaseMe();
    releaseLogin();
    await context.close();
  }
});

test("KZ auth errors cover login, invalid OTP, recovery and expired ticket", { timeout: 120000 }, async () => {
  const account = await createBuyerAccount();
  const { context, page, errors } = await newPage();
  try {
    await page.goto(app.base + "/login.html?lang=kz");
    await page.waitForFunction(() => document.documentElement.lang === "kk");
    await page.fill("#loginPhone", account.phone);
    await page.fill("#loginPassword", "Wrong synthetic password 123");
    await page.click("[data-login-submit]");
    await page.locator("[data-login-alert].is-error").waitFor({ state: "visible" });
    assert.match(await page.locator("[data-login-alert]").innerText(), /Телефон немесе құпиясөз қате/);

    const phone = normalizeKzMobilePhone(fx.syntheticPhone());
    await page.goto(app.base + "/register.html?lang=kz");
    await page.fill("[data-register-phone-input]", phone);
    let response = waitForApi(page, "/api/customer-auth/register/start");
    await page.click("[data-register-start]");
    await response;
    await page.locator('[data-register-step="2"]').waitFor({ state: "visible" });
    const challenge = await challengeFor(phone, "registration");
    const wrongCode = challenge.code === "000000" ? "000001" : "000000";
    response = waitForApi(page, "/api/customer-auth/register/verify");
    await page.fill("[data-register-code]", wrongCode);
    await page.click("[data-register-verify]");
    await response;
    await page.locator("[data-register-alert].is-error").waitFor({ state: "visible" });
    assert.match(await page.locator("[data-register-alert]").innerText(), /Код қате немесе мерзімі өтті/);

    response = waitForApi(page, "/api/customer-auth/register/verify");
    await page.fill("[data-register-code]", challenge.code);
    await page.click("[data-register-verify]");
    await response;
    await page.locator('[data-register-step="3"]').waitFor({ state: "visible" });
    await admin.query("UPDATE public.customer_verification_challenges SET ticket_expires_at=now()-interval '1 minute' WHERE id=$1", [challenge.id]);
    await page.fill("[data-register-name]", "KZ Expired Ticket");
    await page.fill("[data-register-password]", "Synthetic review password 456");
    await page.fill("[data-register-confirm]", "Synthetic review password 456");
    await page.check("[data-register-consent]");
    response = waitForApi(page, "/api/customer-auth/register/complete");
    await page.click("[data-register-complete]");
    await response;
    await page.locator('[data-register-step="1"]').waitFor({ state: "visible" });
    assert.match(await page.locator("[data-register-alert]").innerText(), /Растау мерзімі өтті/);

    await page.goto(app.base + "/recovery.html?lang=kz");
    await page.fill("[data-recovery-phone-input]", account.phone);
    response = waitForApi(page, "/api/customer-auth/recovery/start");
    await page.click("[data-recovery-start]");
    await response;
    await page.locator('[data-recovery-step="2"]').waitFor({ state: "visible" });
    const recoveryChallenge = await challengeFor(account.phone, "recovery");
    const wrongRecovery = recoveryChallenge.code === "000000" ? "000001" : "000000";
    response = waitForApi(page, "/api/customer-auth/recovery/verify");
    await page.fill("[data-recovery-code]", wrongRecovery);
    await page.click("[data-recovery-verify]");
    await response;
    await page.locator("[data-recovery-alert].is-error").waitFor({ state: "visible" });
    assert.match(await page.locator("[data-recovery-alert]").innerText(), /Код қате немесе мерзімі өтті/);
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("KZ account and order states cover loading, empty, pagination error and not found", { timeout: 120000 }, async () => {
  const emptyAccount = await createBuyerAccount();
  const foldedAccount = await createBuyerAccount();
  for (let index = 0; index < 6; index += 1) await createOrderFor(foldedAccount, { secondsAgo: index * 60 });
  const { context, page, errors } = await newPage();
  try {
    await loginUi(page, emptyAccount);
    await page.route("**/api/customer-auth/me", async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 300));
      await route.continue();
    });
    await page.route("**/api/customer-account/orders?*", async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 500));
      await route.continue();
    });
    await page.goto(app.base + "/account.html?lang=kz");
    await page.locator("[data-account-loading]").waitFor({ state: "visible" });
    assert.equal(await page.locator("[data-account-loading]").innerText(), "Жүктелуде...");
    await page.locator("[data-account-content]").waitFor({ state: "visible" });
    await page.locator("[data-orders-loading]").waitFor({ state: "visible" });
    assert.equal(await page.locator("[data-orders-loading]").innerText(), "Тапсырыстар жүктелуде...");
    await page.locator("[data-orders-empty]").waitFor({ state: "visible" });
    assert.match(await page.locator("[data-orders-empty]").innerText(), /Әзірге тапсырыс жоқ/);
    await page.unroute("**/api/customer-auth/me");
    await page.unroute("**/api/customer-account/orders?*");

    await page.goto(app.base + "/order.html?id=not-a-uuid&lang=kz");
    await page.locator("[data-order-error]").waitFor({ state: "visible" });
    assert.equal(await page.locator("[data-order-error]").innerText(), "Тапсырыс табылмады.");

    await page.goto(app.base + "/login.html?lang=kz");
    await page.fill("#loginPhone", foldedAccount.phone);
    await page.fill("#loginPassword", PASSWORD);
    await page.click("[data-login-submit]");
    await page.waitForURL(/account\.html/);
    await page.locator("[data-orders-list] .buyer-order-card").first().waitFor({ state: "visible" });
    await page.route("**/api/customer-account/orders?*", (route) => route.fulfill({
      status: 503,
      contentType: "application/json",
      body: JSON.stringify({ error: "Сервис временно недоступен" })
    }));
    await page.click("[data-orders-next]");
    await page.locator("[data-orders-error]").waitFor({ state: "visible" });
    assert.match(await page.locator("[data-orders-error]").innerText(), /Қызмет уақытша қолжетімсіз/);
    await page.unroute("**/api/customer-account/orders?*");

    const anonymous = await browser.newContext();
    const anonymousPage = await anonymous.newPage();
    await anonymousPage.goto(app.base + "/account.html?lang=kz");
    await anonymousPage.waitForURL(/login\.html/);
    await anonymousPage.waitForFunction(() => document.documentElement.lang === "kk");
    assert.match(await anonymousPage.locator("h1").innerText(), /Кіру/);
    await anonymous.close();
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("guest desktop and mobile navigation show a working login link", { timeout: 60000 }, async () => {
  const desktop = await newPage();
  try {
    await desktop.page.goto(app.base + "/index.html");
    const header = await waitForBuyerNav(desktop.page, ".buyer-nav-header");
    assert.equal((await header.innerText()).trim(), "Войти");
    assert.equal(await header.getAttribute("href"), "login.html");
    await header.click();
    await desktop.page.waitForURL(/login\.html/);
    assert.equal(desktop.errors.length, 0, desktop.errors.join("; "));
  } finally {
    await desktop.context.close();
  }

  const mobile = await newPage({ viewport: { width: 390, height: 844 } });
  try {
    await mobile.page.goto(app.base + "/index.html");
    const nav = await waitForBuyerNav(mobile.page, ".app-nav [data-buyer-nav]");
    assert.equal((await nav.innerText()).trim(), "Войти");
    assert.equal(await nav.getAttribute("href"), "login.html");
    assert.equal(await mobile.page.locator(".buyer-nav-header").isVisible(), false);
    await mobile.page.click("[data-open-menu]");
    await mobile.page.locator(".mobile-menu.is-open").waitFor({ state: "visible" });
    const menuLink = await waitForBuyerNav(mobile.page, ".mobile-menu [data-buyer-nav]");
    assert.equal((await menuLink.innerText()).includes("Войти"), true);
    assert.equal(await menuLink.getAttribute("href"), "login.html");

    for (const width of [360, 390, 430]) {
      await mobile.page.setViewportSize({ width, height: 844 });
      await mobile.page.goto(app.base + "/index.html");
      await waitForBuyerNav(mobile.page, ".app-nav [data-buyer-nav]");
      assert.equal(await mobile.page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1), false, `guest navigation overflow at ${width}px`);
    }
    await mobile.page.setViewportSize({ width: 390, height: 844 });
    await mobile.page.goto(app.base + "/login.html");
    const loginNav = await waitForBuyerNav(mobile.page, ".app-nav [data-buyer-nav]");
    assert.equal((await loginNav.innerText()).trim(), "Войти");
    assert.equal(mobile.errors.length, 0, mobile.errors.join("; "));
  } finally {
    await mobile.context.close();
  }
});

test("authenticated navigation shows cabinet, links correctly and returns to login after logout", { timeout: 60000 }, async () => {
  const account = await createBuyerAccount();
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const accountPage = await context.newPage();
  const publicPage = await context.newPage();
  try {
    await loginUi(accountPage, account);
    await publicPage.goto(app.base + "/index.html");
    const header = await waitForBuyerNav(publicPage, ".buyer-nav-header");
    assert.equal((await header.innerText()).trim(), "Кабинет");
    assert.equal(await header.getAttribute("href"), "account.html");
    await header.click();
    await publicPage.waitForURL(/account\.html/);
    await publicPage.locator("[data-account-content]").waitFor({ state: "visible" });
    await publicPage.setViewportSize({ width: 390, height: 844 });
    await publicPage.goto(app.base + "/index.html");
    const nav = await waitForBuyerNav(publicPage, ".app-nav [data-buyer-nav]");
    assert.equal((await nav.innerText()).trim(), "Кабинет");
    assert.equal(await nav.getAttribute("href"), "account.html");
    assert.equal(await publicPage.locator(".buyer-nav-header").isVisible(), false);
    for (const width of [360, 390, 430]) {
      await publicPage.setViewportSize({ width, height: 844 });
      await publicPage.goto(app.base + "/index.html");
      await waitForBuyerNav(publicPage, ".app-nav [data-buyer-nav]");
      assert.equal(await publicPage.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1), false, `authenticated navigation overflow at ${width}px`);
    }
    await publicPage.setViewportSize({ width: 390, height: 844 });
    await publicPage.goto(app.base + "/index.html");
    await waitForBuyerNav(publicPage, ".app-nav [data-buyer-nav]");
    await accountPage.click("[data-logout]");
    await accountPage.waitForURL(/login\.html\?loggedOut=1/);
    await publicPage.waitForFunction(() => {
      const header = document.querySelector(".buyer-nav-header");
      const nav = document.querySelector(".app-nav [data-buyer-nav]");
      return header && nav && header.getAttribute("aria-busy") === "false" &&
        header.textContent.includes("Войти") && nav.textContent.includes("Войти");
    });
    assert.equal(await publicPage.locator(".buyer-nav-header").getAttribute("href"), "login.html");
    assert.equal(await publicPage.locator(".app-nav [data-buyer-nav]").getAttribute("href"), "login.html");
  } finally {
    await context.close();
  }
});

test("guest navigation remains guest on 401 and network error", { timeout: 60000 }, async () => {
  const unauthorized = await newPage();
  try {
    await unauthorized.page.route("**/api/customer-auth/me", (route) => route.fulfill({
      status: 401,
      contentType: "application/json",
      body: JSON.stringify({ error: "Требуется вход покупателя" })
    }));
    await unauthorized.page.goto(app.base + "/index.html");
    const header = await waitForBuyerNav(unauthorized.page, ".buyer-nav-header");
    assert.equal((await header.innerText()).trim(), "Войти");
    assert.equal(unauthorized.errors.length, 0, unauthorized.errors.join("; "));
  } finally {
    await unauthorized.context.close();
  }

  const network = await newPage();
  try {
    await network.page.route("**/api/customer-auth/me", (route) => route.abort());
    await network.page.goto(app.base + "/index.html");
    const header = await waitForBuyerNav(network.page, ".buyer-nav-header");
    assert.equal((await header.innerText()).trim(), "Войти");
    assert.equal((await network.page.locator(".buyer-nav-header").getAttribute("href")), "login.html");
    assert.equal(network.errors.length, 0, network.errors.join("; "));
  } finally {
    await network.context.close();
  }
});

test("buyer navigation shows no false cabinet while /me is pending and keeps its width stable", { timeout: 60000 }, async () => {
  const account = await createBuyerAccount();
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  let release;
  let resolveSeen;
  const gate = new Promise((resolve) => { release = resolve; });
  const seen = new Promise((resolve) => { resolveSeen = resolve; });
  let intercepted = false;
  try {
    await loginUi(page, account);
    await page.route("**/api/customer-auth/me", async (route) => {
      if (intercepted) return route.continue();
      intercepted = true;
      const realResponse = await route.fetch();
      resolveSeen();
      await gate;
      await route.fulfill({ response: realResponse });
    });
    await page.goto(app.base + "/index.html");
    await seen;
    const header = page.locator(".buyer-nav-header");
    assert.notEqual((await header.innerText()).trim(), "Кабинет");
    assert.equal(await header.getAttribute("aria-busy"), "true");
    const before = await header.boundingBox();
    release();
    await page.waitForFunction(() => {
      const element = document.querySelector(".buyer-nav-header");
      return element && element.getAttribute("aria-busy") === "false" && element.textContent.includes("Кабинет");
    });
    const after = await header.boundingBox();
    assert.ok(before && after);
    assert.equal(Math.round(before.width), Math.round(after.width));
    assert.equal(await header.getAttribute("href"), "account.html");
  } finally {
    release();
    await context.close();
  }
});

test("guest navigation labels switch RU/KZ and keep KZ login wording", { timeout: 60000 }, async () => {
  const { context, page, errors } = await newPage();
  try {
    await page.goto(app.base + "/index.html?lang=kz");
    const header = await waitForBuyerNav(page, ".buyer-nav-header");
    assert.equal((await header.innerText()).trim(), "Кіру");
    await page.click('.header-actions [data-lang="ru"]');
    await page.waitForFunction(() => {
      const element = document.querySelector(".buyer-nav-header");
      return element && element.textContent.includes("Войти");
    });
    await page.click('.header-actions [data-lang="kz"]');
    await page.waitForFunction(() => {
      const element = document.querySelector(".buyer-nav-header");
      return element && element.textContent.includes("Кіру");
    });
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("public buyer navigation returns to login via storage logout fallback", { timeout: 60000 }, async () => {
  const account = await createBuyerAccount();
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await context.addInitScript(() => {
    try { Object.defineProperty(window, "BroadcastChannel", { configurable: true, value: undefined }); }
    catch { window.BroadcastChannel = undefined; }
  });
  const accountPage = await context.newPage();
  const publicPage = await context.newPage();
  try {
    await loginUi(accountPage, account);
    await publicPage.goto(app.base + "/index.html");
    await waitForBuyerNav(publicPage, ".buyer-nav-header");
    await accountPage.click("[data-logout]");
    await accountPage.waitForURL(/login\.html\?loggedOut=1/);
    await publicPage.waitForFunction(() => {
      const header = document.querySelector(".buyer-nav-header");
      return header && header.getAttribute("aria-busy") === "false" && header.textContent.includes("Войти");
    });
    assert.equal(await publicPage.locator(".buyer-nav-header").getAttribute("href"), "login.html");
  } finally {
    await context.close();
  }
});

test("BFCache pageshow drops a stale cabinet label before /me responds", { timeout: 60000 }, async () => {
  const account = await createBuyerAccount();
  const { context, page, errors } = await newPage();
  let release;
  let resolveSeen;
  const gate = new Promise((resolve) => { release = resolve; });
  const seen = new Promise((resolve) => { resolveSeen = resolve; });
  let intercepted = false;
  let stateAtIntercept = null;
  try {
    await loginUi(page, account);
    await page.goto(app.base + "/index.html");
    await waitForBuyerNav(page, ".buyer-nav-header");
    assert.equal((await page.locator(".buyer-nav-header").innerText()).trim(), "Кабинет");
    await expireSessions(account);
    await page.route("**/api/customer-auth/me", async (route) => {
      if (intercepted) return route.continue();
      intercepted = true;
      stateAtIntercept = await buyerNavState(page);
      const realResponse = await route.fetch();
      resolveSeen();
      await gate;
      await route.fulfill({ response: realResponse });
    });
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
    await seen;
    assert.deepEqual(stateAtIntercept, { label: "Войти", href: "login.html", busy: "true" });
    const header = page.locator(".buyer-nav-header");
    assert.equal((await header.innerText()).trim(), "Войти");
    assert.equal(await header.getAttribute("aria-busy"), "true");
    assert.equal(await header.getAttribute("href"), "login.html");
    release();
    await page.waitForFunction(() => {
      const element = document.querySelector(".buyer-nav-header");
      return element && element.getAttribute("aria-busy") === "false" && element.textContent.includes("Войти");
    });
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    release();
    await context.close();
  }
});

test("visibility return clears a stale cabinet label before revalidation", { timeout: 60000 }, async () => {
  const account = await createBuyerAccount();
  const { context, page, errors } = await newPage();
  let release;
  let resolveSeen;
  const gate = new Promise((resolve) => { release = resolve; });
  const seen = new Promise((resolve) => { resolveSeen = resolve; });
  let intercepted = false;
  let stateAtIntercept = null;
  try {
    await loginUi(page, account);
    await page.goto(app.base + "/index.html");
    await waitForBuyerNav(page, ".buyer-nav-header");
    assert.equal((await page.locator(".buyer-nav-header").innerText()).trim(), "Кабинет");
    await expireSessions(account);
    await page.route("**/api/customer-auth/me", async (route) => {
      if (intercepted) return route.continue();
      intercepted = true;
      stateAtIntercept = await buyerNavState(page);
      const realResponse = await route.fetch();
      resolveSeen();
      await gate;
      await route.fulfill({ response: realResponse });
    });
    await page.evaluate(() => {
      if (document.visibilityState !== "visible") throw new Error("Test page must be visible");
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await seen;
    assert.deepEqual(stateAtIntercept, { label: "Войти", href: "login.html", busy: "true" });
    const header = page.locator(".buyer-nav-header");
    assert.equal((await header.innerText()).trim(), "Войти");
    assert.equal(await header.getAttribute("aria-busy"), "true");
    release();
    await page.waitForFunction(() => {
      const element = document.querySelector(".buyer-nav-header");
      return element && element.getAttribute("aria-busy") === "false" && element.textContent.includes("Войти");
    });
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    release();
    await context.close();
  }
});

test("BFCache revalidation restores cabinet after a 200 /me", { timeout: 60000 }, async () => {
  const account = await createBuyerAccount();
  const { context, page, errors } = await newPage();
  let release;
  let resolveSeen;
  const gate = new Promise((resolve) => { release = resolve; });
  const seen = new Promise((resolve) => { resolveSeen = resolve; });
  let intercepted = false;
  let stateAtIntercept = null;
  try {
    await loginUi(page, account);
    await page.goto(app.base + "/index.html");
    await waitForBuyerNav(page, ".buyer-nav-header");
    assert.equal((await page.locator(".buyer-nav-header").innerText()).trim(), "Кабинет");
    await page.route("**/api/customer-auth/me", async (route) => {
      if (intercepted) return route.continue();
      intercepted = true;
      stateAtIntercept = await buyerNavState(page);
      const realResponse = await route.fetch();
      resolveSeen();
      await gate;
      await route.fulfill({ response: realResponse });
    });
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
    await seen;
    assert.deepEqual(stateAtIntercept, { label: "Войти", href: "login.html", busy: "true" });
    release();
    await page.waitForFunction(() => {
      const element = document.querySelector(".buyer-nav-header");
      return element && element.getAttribute("aria-busy") === "false" && element.textContent.includes("Кабинет");
    });
    assert.equal(await page.locator(".buyer-nav-header").getAttribute("href"), "account.html");
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    release();
    await context.close();
  }
});

test("BFCache revalidation keeps guest after a 503 /me", { timeout: 60000 }, async () => {
  const account = await createBuyerAccount();
  const { context, page, errors } = await newPage();
  let release;
  let resolveSeen;
  const gate = new Promise((resolve) => { release = resolve; });
  const seen = new Promise((resolve) => { resolveSeen = resolve; });
  let intercepted = false;
  let stateAtIntercept = null;
  try {
    await loginUi(page, account);
    await page.goto(app.base + "/index.html");
    await waitForBuyerNav(page, ".buyer-nav-header");
    await page.route("**/api/customer-auth/me", async (route) => {
      if (intercepted) return route.continue();
      intercepted = true;
      stateAtIntercept = await buyerNavState(page);
      resolveSeen();
      await gate;
      await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "Сервис временно недоступен" }) });
    });
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
    await seen;
    assert.deepEqual(stateAtIntercept, { label: "Войти", href: "login.html", busy: "true" });
    release();
    await page.waitForFunction(() => {
      const element = document.querySelector(".buyer-nav-header");
      return element && element.getAttribute("aria-busy") === "false" && element.textContent.includes("Войти");
    });
    assert.equal(await page.locator(".buyer-nav-header").getAttribute("href"), "login.html");
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    release();
    await context.close();
  }
});

test("BFCache revalidation keeps guest after a network error", { timeout: 60000 }, async () => {
  const account = await createBuyerAccount();
  const { context, page, errors } = await newPage();
  let resolveSeen;
  const seen = new Promise((resolve) => { resolveSeen = resolve; });
  let intercepted = false;
  let stateAtIntercept = null;
  try {
    await loginUi(page, account);
    await page.goto(app.base + "/index.html");
    await waitForBuyerNav(page, ".buyer-nav-header");
    await page.route("**/api/customer-auth/me", async (route) => {
      if (intercepted) return route.continue();
      intercepted = true;
      stateAtIntercept = await buyerNavState(page);
      resolveSeen();
      await route.abort();
    });
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
    await seen;
    assert.deepEqual(stateAtIntercept, { label: "Войти", href: "login.html", busy: "true" });
    await page.waitForFunction(() => {
      const element = document.querySelector(".buyer-nav-header");
      return element && element.getAttribute("aria-busy") === "false" && element.textContent.includes("Войти");
    });
    assert.equal(await page.locator(".buyer-nav-header").getAttribute("href"), "login.html");
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("a 5xx /me response keeps public buyer navigation in guest state", { timeout: 60000 }, async () => {
  const { context, page, errors } = await newPage();
  try {
    await page.route("**/api/customer-auth/me", (route) => route.fulfill({
      status: 503,
      contentType: "application/json",
      body: JSON.stringify({ error: "Сервис временно недоступен" })
    }));
    await page.goto(app.base + "/index.html");
    const header = await waitForBuyerNav(page, ".buyer-nav-header");
    assert.equal((await header.innerText()).trim(), "Войти");
    assert.equal(await header.getAttribute("href"), "login.html");
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("a delayed public /me response after logout cannot restore cabinet", { timeout: 60000 }, async () => {
  const account = await createBuyerAccount();
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const accountPage = await context.newPage();
  const publicPage = await context.newPage();
  let release;
  let resolveSeen;
  const gate = new Promise((resolve) => { release = resolve; });
  const seen = new Promise((resolve) => { resolveSeen = resolve; });
  let intercepted = false;
  let fulfilled = false;
  try {
    await loginUi(accountPage, account);
    await publicPage.goto(app.base + "/index.html");
    await waitForBuyerNav(publicPage, ".buyer-nav-header");
    await publicPage.route("**/api/customer-auth/me", async (route) => {
      if (intercepted) return route.continue();
      intercepted = true;
      const realResponse = await route.fetch();
      resolveSeen();
      await gate;
      try {
        await route.fulfill({ response: realResponse });
        fulfilled = true;
      } catch {
        /* the response may outlive the tab; the final nav state is what matters */
      }
    });
    await publicPage.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
    await seen;
    await accountPage.click("[data-logout]");
    await accountPage.waitForURL(/login\.html\?loggedOut=1/);
    await publicPage.waitForFunction(() => {
      const header = document.querySelector(".buyer-nav-header");
      return header && header.getAttribute("aria-busy") === "false" && header.textContent.includes("Войти");
    });
    release();
    await publicPage.waitForTimeout(150);
    assert.equal(fulfilled, true);
    assert.equal((await publicPage.locator(".buyer-nav-header").innerText()).trim(), "Войти");
    assert.equal(await publicPage.locator(".buyer-nav-header").getAttribute("href"), "login.html");
  } finally {
    release();
    await context.close();
  }
});

test("auth-aware navigation is present on all nine buyer/storefront pages", { timeout: 120000 }, async () => {
  const account = await createBuyerAccount();
  const orderId = await createOrderFor(account);
  const { context, page, errors } = await newPage();
  try {
    await loginUi(page, account);
    const paths = [
      "/index.html",
      "/catalog.html",
      "/orders.html",
      "/profile.html",
      "/login.html",
      "/register.html",
      "/recovery.html",
      "/account.html",
      "/order.html?id=" + orderId
    ];
    for (const path of paths) {
      await page.goto(app.base + path);
      const header = await waitForBuyerNav(page, ".buyer-nav-header");
      assert.equal((await header.innerText()).trim(), "Кабинет", path);
      assert.equal(await header.getAttribute("href"), "account.html", path);
    }
  } finally {
    await context.close();
  }

  const guest = await newPage();
  try {
    for (const path of ["/index.html", "/catalog.html", "/orders.html", "/profile.html", "/login.html", "/register.html", "/recovery.html"]) {
      await guest.page.goto(app.base + path);
      const header = await waitForBuyerNav(guest.page, ".buyer-nav-header");
      assert.equal((await header.innerText()).trim(), "Войти", path);
      assert.equal(await header.getAttribute("href"), "login.html", path);
    }
    assert.equal(guest.errors.length, 0, guest.errors.join("; "));
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await guest.context.close();
  }
});

test("local history label switches RU/KZ and appears in the mobile menu", { timeout: 60000 }, async () => {
  const { context, page, errors } = await newPage();
  try {
    await page.goto(app.base + "/index.html?lang=kz");
    await waitForBuyerNav(page, ".buyer-nav-header");
    const desktopLink = page.locator('.main-nav a[href="profile.html"]');
    await page.waitForFunction(() => {
      const link = document.querySelector('.main-nav a[href="profile.html"]');
      return link && link.textContent.includes("Құрылғыдағы тарих");
    });
    assert.equal((await desktopLink.innerText()).trim(), "Құрылғыдағы тарих");
    await page.click('.header-actions [data-lang="ru"]');
    await page.waitForFunction(() => {
      const link = document.querySelector('.main-nav a[href="profile.html"]');
      return link && link.textContent.includes("История на устройстве");
    });
    await page.click('.header-actions [data-lang="kz"]');
    await page.waitForFunction(() => {
      const link = document.querySelector('.main-nav a[href="profile.html"]');
      return link && link.textContent.includes("Құрылғыдағы тарих");
    });

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(app.base + "/index.html?lang=kz");
    await page.click("[data-open-menu]");
    await page.locator(".mobile-menu.is-open").waitFor({ state: "visible" });
    const mobileLink = page.locator('.mobile-menu a[href="profile.html"]');
    await mobileLink.waitFor({ state: "visible" });
    assert.equal((await mobileLink.innerText()).includes("Құрылғыдағы тарих"), true);
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("mobile history link opens profile and closes the menu", { timeout: 60000 }, async () => {
  const { context, page, errors } = await newPage({ viewport: { width: 390, height: 844 } });
  try {
    await page.goto(app.base + "/index.html");
    await waitForBuyerNav(page, ".app-nav [data-buyer-nav]");
    await page.click("[data-open-menu]");
    await page.locator(".mobile-menu.is-open").waitFor({ state: "visible" });
    const link = page.locator('.mobile-menu a[href="profile.html"]');
    await link.focus();
    assert.equal(await page.evaluate(() => document.activeElement && document.activeElement.getAttribute("href")), "profile.html");
    await link.click();
    await page.waitForURL(/profile\.html/);
    await page.locator("#profileTitle").waitFor({ state: "visible" });
    assert.equal(await page.locator(".mobile-menu.is-open").count(), 0);
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("mobile history link works with keyboard and touch", { timeout: 60000 }, async () => {
  const keyboard = await newPage({ viewport: { width: 390, height: 844 } });
  try {
    await keyboard.page.goto(app.base + "/index.html");
    await waitForBuyerNav(keyboard.page, ".app-nav [data-buyer-nav]");
    assert.equal(await keyboard.page.locator(".app-nav > *").count(), 5);
    assert.equal((await keyboard.page.locator(".app-nav [data-buyer-nav]").innerText()).trim(), "Войти");
    await keyboard.page.click("[data-open-menu]");
    await keyboard.page.locator(".mobile-menu.is-open").waitFor({ state: "visible" });
    const link = keyboard.page.locator('.mobile-menu a[href="profile.html"]');
    await link.focus();
    assert.equal(await keyboard.page.evaluate(() => document.activeElement && document.activeElement.getAttribute("href")), "profile.html");
    await keyboard.page.keyboard.press("Enter");
    await keyboard.page.waitForURL(/profile\.html/);
    await keyboard.page.locator("#profileTitle").waitFor({ state: "visible" });
    assert.equal(await keyboard.page.locator(".mobile-menu.is-open").count(), 0);
    assert.equal(await keyboard.page.locator(".app-nav > *").count(), 5);
    assert.equal(keyboard.errors.length, 0, keyboard.errors.join("; "));
  } finally {
    await keyboard.context.close();
  }

  const touch = await newPage({ viewport: { width: 360, height: 640 }, hasTouch: true });
  try {
    await touch.page.goto(app.base + "/index.html");
    await waitForBuyerNav(touch.page, ".app-nav [data-buyer-nav]");
    assert.equal(await touch.page.locator(".app-nav > *").count(), 5);
    await touch.page.tap("[data-open-menu]");
    await touch.page.locator(".mobile-menu.is-open").waitFor({ state: "visible" });
    const link = touch.page.locator('.mobile-menu a[href="profile.html"]');
    await link.scrollIntoViewIfNeeded();
    await link.tap();
    await touch.page.waitForURL(/profile\.html/);
    await touch.page.locator("#profileTitle").waitFor({ state: "visible" });
    assert.equal(await touch.page.locator(".mobile-menu.is-open").count(), 0);
    assert.equal(touch.errors.length, 0, touch.errors.join("; "));
  } finally {
    await touch.context.close();
  }
});

test("navigation and header fit mobile 360/390/430 and desktop widths", { timeout: 90000 }, async () => {
  const { context, page, errors } = await newPage();
  try {
    const mobileSizes = [[360, 640], [390, 844], [430, 932], [360, 560]];
    for (const [width, height] of mobileSizes) {
      await page.setViewportSize({ width, height });
      await page.goto(app.base + "/index.html");
      await waitForBuyerNav(page, ".app-nav [data-buyer-nav]");
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1), false, `mobile width ${width}x${height}`);
      assert.equal(await page.locator(".app-nav > *").count(), 5, `app-nav count ${width}x${height}`);
      assert.equal((await page.locator(".app-nav [data-buyer-nav]").innerText()).trim(), "Войти");
      await page.click("[data-open-menu]");
      await page.locator(".mobile-menu.is-open").waitFor({ state: "visible" });
      await page.waitForFunction(() => {
        const menu = document.querySelector(".mobile-menu");
        if (!menu) return false;
        const transform = getComputedStyle(menu).transform;
        return transform === "none" || transform === "matrix(1, 0, 0, 1, 0, 0)";
      });
      const layout = await page.evaluate(() => {
        const menu = document.querySelector(".mobile-menu");
        const footer = document.querySelector(".mobile-menu-foot");
        const rows = Array.from(document.querySelectorAll(".mobile-nav > a")).map((row) => {
          const rect = row.getBoundingClientRect();
          return { top: rect.top, bottom: rect.bottom };
        });
        const overlap = rows.some((row, index) => index > 0 && row.top < rows[index - 1].bottom - 1);
        return {
          overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
          overflowY: getComputedStyle(menu).overflowY,
          overlap,
          footerVisible: footer.getBoundingClientRect().bottom <= window.innerHeight + 1
        };
      });
      assert.equal(layout.overflow, false, `open mobile menu width ${width}x${height}`);
      assert.equal(layout.overflowY, "auto");
      assert.equal(layout.overlap, false, `mobile menu rows overlap ${width}x${height}`);
      const profileLink = page.locator('.mobile-menu a[href="profile.html"]');
      await profileLink.focus();
      assert.equal(await page.evaluate(() => document.activeElement && document.activeElement.getAttribute("href")), "profile.html");
      await page.locator(".mobile-menu").evaluate((element) => { element.scrollTop = element.scrollHeight; });
      await page.waitForFunction(() => {
        const footer = document.querySelector(".mobile-menu-foot");
        return footer && footer.getBoundingClientRect().bottom <= window.innerHeight + 1;
      });
      assert.equal(await page.evaluate(() => document.activeElement && document.activeElement.getAttribute("href")), "profile.html");
    }
    for (const width of [861, 1024, 1180, 1280]) {
      await page.setViewportSize({ width, height: 800 });
      await page.goto(app.base + "/index.html");
      await waitForBuyerNav(page, ".buyer-nav-header");
      const overflow = await page.evaluate(() => {
        const actions = document.querySelector(".header-actions");
        return {
          page: document.documentElement.scrollWidth > window.innerWidth + 1,
          header: actions ? actions.getBoundingClientRect().right > window.innerWidth + 1 : false
        };
      });
      assert.equal(overflow.page, false, `page width ${width}`);
      assert.equal(overflow.header, false, `header width ${width}`);
    }
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("authenticated checkout creates an account-claimed order visible in account details", { timeout: 90000 }, async () => {
  const account = await createBuyerAccount();
  const { context, page, errors } = await newPage({ viewport: { width: 1280, height: 900 } });
  try {
    await loginUi(page, account);
    const savedAddress = await page.evaluate(async () => {
      const result = await window.NissoBuyer.api.createAddress({
        label: "Дом",
        city: "Сатпаев",
        street: "Мангилик Ел",
        house: "17",
        apartment: "42",
        isDefault: true
      });
      return result.address;
    });
    await page.goto(app.base + "/index.html");
    await page.waitForFunction((id) => {
      return Boolean(window.NissoStore && window.NissoStore.getProducts().some((product) => product.id === id));
    }, product.legacyId);
    await page.evaluate(async (id) => {
      await window.NissoStore.addToCart(id, null, 1);
    }, product.legacyId);
    await page.locator("[data-cart-count]").first().waitFor({ state: "visible" });
    await page.click("[data-open-cart]");
    await page.locator("[data-cart-drawer].is-open").waitFor({ state: "visible" });
    await page.click("[data-checkout]");
    await page.locator("[data-checkout-modal].is-open").waitFor({ state: "visible" });
    assert.equal(await page.inputValue("#customerName"), "Frontend Account Name");
    assert.equal(await page.inputValue("#customerPhone"), account.phone);
    assert.equal(await page.locator("#customerName").isEditable(), false);
    assert.equal(await page.locator("#customerPhone").isEditable(), false);
    const addressSelect = page.locator("[data-saved-address]");
    await addressSelect.waitFor({ state: "visible" });
    assert.equal(await addressSelect.inputValue(), savedAddress.id);
    assert.equal(await page.inputValue("#customerAddress"), savedAddress.formattedAddress);
    assert.equal(await page.locator("#customerAddress").isEditable(), false);
    assert.equal(await page.inputValue("#customerCity"), savedAddress.city);
    assert.equal(await page.locator("#customerCity").isEditable(), false);
    await addressSelect.selectOption("");
    assert.equal(await page.inputValue("#customerAddress"), "");
    assert.equal(await page.locator("#customerAddress").isEditable(), true);
    assert.equal(await page.locator("#customerCity").isEditable(), true);
    await addressSelect.selectOption(savedAddress.id);
    assert.equal(await page.inputValue("#customerAddress"), savedAddress.formattedAddress);
    assert.equal(await page.locator("#customerAddress").isEditable(), false);
    assert.equal(await page.locator("#customerCity").isEditable(), false);
    await page.locator('label:has(input[name="payment"][value="QR"])').click();
    await page.fill("#customerDeliveryDate", "2099-01-01");
    await page.locator("#customerDeliveryDate").dispatchEvent("change");
    await page.waitForFunction(() => {
      const select = document.querySelector("#customerDeliverySlot");
      return Boolean(select && !select.disabled && select.value.startsWith("2099-01-01"));
    });
    const deliverySlot = page.locator("#customerDeliverySlot");
    const deliveryWindowStart = await deliverySlot.inputValue();
    const deliveryWindowEnd = await deliverySlot.locator("option:checked").getAttribute("data-end");
    assert.equal(await page.locator("[data-delivery-date-field]").isVisible(), true);
    await page.fill("#customerComment", "authenticated UI checkout");
    await page.evaluate(() => { window.open = () => null; });
    const orderResponse = page.waitForResponse((response) => {
      return new URL(response.url()).pathname === "/api/orders" && response.request().method() === "POST";
    });
    await page.click("[data-submit-order]");
    const response = await orderResponse;
    assert.equal(response.status(), 201, await response.text());
    const orderBody = await response.json();
    assert.equal(orderBody.order.customer.name, "Frontend Account Name");
    assert.equal(orderBody.order.customer.phone, account.phone);
    assert.equal(orderBody.order.customer.comment, "authenticated UI checkout");
    assert.equal(orderBody.order.customer.address.address, savedAddress.formattedAddress);
    assert.equal(orderBody.order.deliveryDate, "2099-01-01");
    assert.equal(orderBody.order.deliveryWindowStart, deliveryWindowStart);
    assert.equal(orderBody.order.deliveryWindowEnd, deliveryWindowEnd);
    const orderNumber = orderBody.order.number;
    assert.match(orderNumber, /^NS-\d{8}-\d{6}$/);
    await page.locator("[data-success-modal].is-open").waitFor({ state: "visible" });
    assert.equal((await page.locator("[data-success-id]").innerText()).trim(), orderNumber);
    assert.equal((await page.locator("[data-success-wa]").getAttribute("href")).includes(encodeURIComponent(orderNumber)), true);
    const message = await page.locator("[data-copy-order]").getAttribute("data-order-message");
    assert.equal(message.includes("№ " + orderNumber), true);
    assert.equal(message.includes("MS-"), false);
    await page.click(".success-close");
    await page.goto(app.base + "/orders.html");
    const localCard = page.locator("[data-orders-list] .order-card").first();
    await localCard.waitFor({ state: "visible" });
    assert.equal((await localCard.innerText()).includes(orderNumber), true);
    const localWhatsApp = page.locator("[data-orders-list] [data-order-wa]").first();
    assert.equal((await localWhatsApp.getAttribute("href")).includes(encodeURIComponent(orderNumber)), true);
    await page.goto(app.base + "/account.html");
    await page.locator("[data-account-content]").waitFor({ state: "visible" });
    const card = page.locator("[data-orders-list] .buyer-order-card").first();
    await card.waitFor({ state: "visible" });
    assert.equal((await card.innerText()).includes(orderNumber), true);
    await card.click();
    await page.waitForURL(/order\.html\?id=/);
    const detail = page.locator("[data-order-detail]");
    await detail.waitFor({ state: "visible" });
    assert.equal((await detail.innerText()).includes(orderNumber), true);
    assert.equal((await detail.innerText()).includes("Frontend Account Name"), true);
    assert.equal((await detail.innerText()).includes(savedAddress.formattedAddress), true);
    assert.equal((await detail.innerText()).includes(orderBody.order.deliveryWindowStart), false);
    assert.equal((await detail.innerText()).includes("09:00–11:00"), true);
    assert.equal((await detail.innerText()).includes("Tampered Checkout Name"), false);
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("guest checkout remains editable and opens when account lookup fails", { timeout: 60000 }, async () => {
  const normal = await newPage({ viewport: { width: 1280, height: 900 } });
  try {
    await normal.page.goto(app.base + "/index.html");
    await normal.page.waitForFunction((id) => {
      return Boolean(window.NissoStore && window.NissoStore.getProducts().some((product) => product.id === id));
    }, product.legacyId);
    await normal.page.evaluate(async (id) => {
      await window.NissoStore.addToCart(id, null, 1);
    }, product.legacyId);
    await normal.page.click("[data-open-cart]");
    await normal.page.locator("[data-cart-drawer].is-open").waitFor({ state: "visible" });
    await normal.page.click("[data-checkout]");
    await normal.page.locator("[data-checkout-modal].is-open").waitFor({ state: "visible" });
    assert.equal(await normal.page.locator("[data-saved-address-field]").isVisible(), false);
    assert.equal(await normal.page.inputValue("#customerCity"), "Сатпаев");
    assert.equal(await normal.page.locator("#customerCity").isEditable(), true);
    assert.equal(await normal.page.inputValue("#customerName"), "");
    assert.equal(await normal.page.inputValue("#customerPhone"), "");
    assert.equal(await normal.page.locator("#customerName").isEditable(), true);
    assert.equal(await normal.page.locator("#customerPhone").isEditable(), true);
    assert.equal(await normal.page.locator("[data-delivery-date-field]").isVisible(), true);
    assert.equal(await normal.page.locator("[data-delivery-slot-field]").isVisible(), true);
    await normal.page.locator('label:has(input[name="method"][value="pickup"])').click();
    assert.equal(await normal.page.locator("[data-delivery-date-field]").isVisible(), false);
    assert.equal(await normal.page.locator("[data-delivery-slot-field]").isVisible(), false);
    assert.equal(normal.errors.length, 0, normal.errors.join("; "));
  } finally {
    await normal.context.close();
  }

  const failed = await newPage({ viewport: { width: 1280, height: 900 } });
  try {
    await failed.page.goto(app.base + "/index.html");
    await failed.page.route("**/api/customer-auth/me", (route) => route.abort());
    await failed.page.waitForFunction((id) => {
      return Boolean(window.NissoStore && window.NissoStore.getProducts().some((product) => product.id === id));
    }, product.legacyId);
    await failed.page.evaluate(async (id) => {
      await window.NissoStore.addToCart(id, null, 1);
    }, product.legacyId);
    await failed.page.click("[data-open-cart]");
    await failed.page.locator("[data-cart-drawer].is-open").waitFor({ state: "visible" });
    await failed.page.click("[data-checkout]");
    await failed.page.locator("[data-checkout-modal].is-open").waitFor({ state: "visible" });
    assert.equal(await failed.page.inputValue("#customerName"), "");
    assert.equal(await failed.page.locator("#customerName").isEditable(), true);
    assert.equal(await failed.page.locator("#customerPhone").isEditable(), true);
    assert.equal(failed.errors.length, 0, failed.errors.join("; "));
  } finally {
    await failed.context.close();
  }
});

test("legacy local orders remain viewable without a canonical server number", { timeout: 60000 }, async () => {
  const { context, page, errors } = await newPage();
  try {
    await page.goto(app.base + "/index.html");
    await page.evaluate(() => {
      const legacy = {
        id: "MS-LEGACY-001",
        createdAt: new Date().toISOString(),
        dateLabel: "01.01.2026, 10:00",
        items: [{ id: "legacy-product", name: "Legacy item", qty: 1, price: 100, unit: "шт" }],
        subtotal: 100,
        delivery: 0,
        total: 100,
        customer: {
          name: "Legacy Customer",
          phone: "+77000000000",
          method: "pickup",
          address: "",
          payment: "QR"
        },
        status: "prepared",
        message: "Новый заказ\n№ MS-LEGACY-001\nLegacy item"
      };
      localStorage.setItem("nissomarket_orders_v1", JSON.stringify([legacy]));
    });
    await page.goto(app.base + "/orders.html");
    const card = page.locator("[data-orders-list] .order-card").first();
    await card.waitFor({ state: "visible" });
    assert.equal((await card.innerText()).includes("MS-LEGACY-001"), true);
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("buyer address book supports add, edit, default and delete", { timeout: 90000 }, async () => {
  const account = await createBuyerAccount();
  const { context, page, errors } = await newPage({ viewport: { width: 1280, height: 900 } });
  try {
    await loginUi(page, account);
    await page.goto(app.base + "/addresses.html");
    await page.locator("[data-addresses-content]").waitFor({ state: "visible" });
    await page.fill('[name="label"]', "Дом");
    await page.fill('[name="city"]', "Сатпаев");
    await page.fill('[name="street"]', "Мангилик Ел");
    await page.fill('[name="house"]', "17");
    await page.fill('[name="apartment"]', "42");
    await page.click("[data-address-save]");
    await page.locator(".address-card").first().waitFor({ state: "visible" });
    assert.match(await page.locator(".address-card").first().innerText(), /Дом/);
    assert.match(await page.locator(".address-card").first().innerText(), /Мангилик Ел/);

    await page.fill('[name="label"]', "Работа");
    await page.fill('[name="city"]', "Сатпаев");
    await page.fill('[name="street"]', "Абая");
    await page.fill('[name="house"]', "5");
    await page.check('[name="isDefault"]');
    await page.click("[data-address-save]");
    await page.waitForFunction(() => document.querySelectorAll(".address-card").length === 2);
    assert.equal(await page.locator(".address-card.is-default").count(), 1);
    assert.match(await page.locator(".address-card.is-default").innerText(), /Работа/);

    await page.locator("[data-address-default]").first().click();
    await page.waitForFunction(() => {
      const first = document.querySelector(".address-card");
      return Boolean(first && first.classList.contains("is-default") && first.textContent.includes("Дом"));
    });

    await page.locator("[data-address-edit]").first().click();
    await page.fill('[name="street"]', "Мангилик Ел, 17А");
    await page.click("[data-address-save]");
    await page.waitForFunction(() => {
      return document.querySelector(".address-card.is-default") &&
        document.querySelector(".address-card.is-default").textContent.includes("17А");
    });

    page.once("dialog", (dialog) => dialog.accept());
    await page.locator("[data-address-delete]").last().click();
    await page.waitForFunction(() => document.querySelectorAll(".address-card").length === 1);
    assert.equal(await page.locator(".address-card").count(), 1);
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});


test("buyer account displays order amounts from minor units in history and details", async () => {
  const account = await createBuyerAccount();
  const orderNumber = "FE-AMOUNT-1347";
  await createOrderFor(account, { totalMinor: 134700, orderNumber });
  const { context, page, errors } = await newPage({ viewport: { width: 1280, height: 900 } });
  try {
    await loginUi(page, account);
    const card = page.locator(".buyer-order-card").filter({ hasText: orderNumber }).first();
    await card.waitFor({ state: "visible" });
    const cardText = (await card.innerText()).replace(/\u00a0/g, " ");
    assert.ok(cardText.includes("1 347 ₸"), "history amount must use major units");
    assert.equal(cardText.includes("134 700 ₸"), false, "history must not show raw minor units");
    await card.click();
    await page.waitForURL(/order\.html\?id=/);
    const detail = page.locator("[data-order-detail]");
    await detail.waitFor({ state: "visible" });
    const detailText = (await detail.innerText()).replace(/\u00a0/g, " ");
    assert.ok(detailText.includes("1 347 ₸"), "detail total must use major units");
    assert.ok(detailText.includes("Товары"), "detail items section is present");
    assert.equal(detailText.includes("134 700 ₸"), false, "detail must not show raw minor units");
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("cart restores API-only and mixed catalog products after login and reload", async () => {
  const account = await createBuyerAccount();
  const category = await fx.createCategory(admin, "cart-dynamic");
  const staticProduct = await fx.createProduct(admin, {
    categoryId: category.id,
    name: "Static-like cart product",
    priceMinor: 12900
  });
  await admin.query("UPDATE public.products SET legacy_id=$1 WHERE id=$2", ["tomatoes-cherry", staticProduct.id]);
  staticProduct.legacyId = "tomatoes-cherry";
  const { context, page, errors } = await newPage({ viewport: { width: 1280, height: 900 } });
  try {
    await page.goto(app.base + "/index.html");
    await page.waitForFunction((ids) => {
      return Boolean(window.NissoStore && ids.every((id) => window.NissoStore.getProducts().some((product) => product.id === id)));
    }, [product.legacyId, staticProduct.legacyId]);
    await page.evaluate((item) => window.NissoStore.addToCart(item.id, null, item.qty), { id: product.legacyId, qty: 2 });
    await page.evaluate((item) => window.NissoStore.addToCart(item.id, null, item.qty), { id: staticProduct.legacyId, qty: 1 });
    await page.waitForFunction(() => Array.from(document.querySelectorAll("[data-cart-count]")).some((el) => el.textContent.trim() === "3"));

    await loginUi(page, account);
    await page.goto(app.base + "/index.html");
    await page.waitForFunction((ids) => {
      return Boolean(window.NissoStore && ids.every((id) => window.NissoStore.getProducts().some((product) => product.id === id)));
    }, [product.legacyId, staticProduct.legacyId]);
    await page.waitForFunction(() => Array.from(document.querySelectorAll("[data-cart-count]")).some((el) => el.textContent.trim() === "3"));
    const afterLogin = await page.evaluate(() => JSON.parse(localStorage.getItem("nissomarket_cart_v1") || "[]"));
    assert.deepEqual(afterLogin.map((line) => [line.id, line.qty]).sort(), [
      [product.legacyId, 2],
      [staticProduct.legacyId, 1]
    ].sort());
    const serverCart = await page.evaluate(async () => {
      const token = localStorage.getItem("nissomarket_cart_token_v1");
      const response = await fetch("/api/cart", { headers: { "X-Cart-Token": token } });
      return response.json();
    });
    assert.deepEqual(serverCart.cart.items.map((item) => [item.productId, Number(item.quantity)]).sort(), [
      [product.legacyId, 2],
      [staticProduct.legacyId, 1]
    ].sort());

    await page.reload();
    await page.waitForFunction((ids) => {
      return Boolean(window.NissoStore && ids.every((id) => window.NissoStore.getProducts().some((product) => product.id === id)));
    }, [product.legacyId, staticProduct.legacyId]);
    await page.waitForFunction(() => Array.from(document.querySelectorAll("[data-cart-count]")).some((el) => el.textContent.trim() === "3"));
    const afterReload = await page.evaluate(() => JSON.parse(localStorage.getItem("nissomarket_cart_v1") || "[]"));
    assert.deepEqual(afterReload.map((line) => [line.id, line.qty]).sort(), [
      [product.legacyId, 2],
      [staticProduct.legacyId, 1]
    ].sort());
    await page.click("[data-open-cart]");
    await page.locator("[data-cart-drawer].is-open").waitFor({ state: "visible" });
    const drawerText = await page.locator("[data-cart-drawer]").innerText();
    assert.ok(drawerText.includes(product.name), "API-only product must be visible");
    assert.ok(drawerText.includes(staticProduct.name), "static-matching product must be visible");
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("guest pickup history shows order metadata and opens token-protected details", { timeout: 120000 }, async () => {
  const { context, page, errors } = await newPage({ viewport: { width: 1280, height: 900 } });
  const phone = fx.syntheticPhone();
  try {
    await page.goto(app.base + "/index.html");
    await page.waitForFunction((id) => {
      return Boolean(window.NissoStore && window.NissoStore.getProducts().some((item) => item.id === id));
    }, product.legacyId);
    await page.evaluate(async (id) => {
      await window.NissoStore.addToCart(id, null, 1);
    }, product.legacyId);
    await page.click("[data-open-cart]");
    await page.locator("[data-cart-drawer].is-open").waitFor({ state: "visible" });
    await page.click("[data-checkout]");
    await page.locator("[data-checkout-modal].is-open").waitFor({ state: "visible" });
    await page.locator('label:has(input[name="method"][value="pickup"])').click();
    await page.fill("#customerName", "Guest Pickup History");
    await page.fill("#customerPhone", phone);
    await page.evaluate(() => { window.open = () => null; });
    const responsePromise = page.waitForResponse((response) => {
      return new URL(response.url()).pathname === "/api/orders" && response.request().method() === "POST";
    });
    await page.click("[data-submit-order]");
    const response = await responsePromise;
    assert.equal(response.status(), 201);
    const body = await response.json();
    assert.equal(body.order.fulfillmentType, "pickup");
    assert.equal(body.order.deliveryDate, null);
    await page.locator("[data-success-modal].is-open").waitFor({ state: "visible" });

    const local = await page.evaluate((orderId) => {
      return window.NissoOrderStore.readOrders().find((order) => order.serverId === orderId);
    }, body.order.id);
    assert.ok(local, "local order copy exists");
    assert.equal(local.customer.method, "pickup");
    for (const field of ["deliveryDate", "deliveryWindowStart", "deliveryWindowEnd"]) {
      assert.equal(Object.prototype.hasOwnProperty.call(local, field), false, `${field} must not be stored for pickup`);
    }
    assert.equal(local.items[0].size, null, "server unit label must not be copied into size");
    assert.equal(local.items[0].unit, "1 кг");

    await page.goto(app.base + "/orders.html");
    const card = page.locator(`[data-order-card="${body.order.id}"]`);
    await card.waitFor({ state: "visible" });
    const cardText = (await card.innerText()).replace(/\u00a0/g, " ");
    const expectedTotal = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 0 }).format(product.priceMinor / 100) + " ₸";
    assert.ok(cardText.includes(body.order.number), "order number");
    assert.match(cardText, /Дата создания:/);
    assert.equal(await card.getAttribute("data-order-method"), "pickup");
    assert.match(cardText, /Самовывоз/);
    assert.equal(await card.getAttribute("data-order-status"), "pending");
    assert.match(cardText, /ожидает подтверждения/i);
    assert.ok(cardText.includes(expectedTotal), "order total");
    assert.match(cardText, /1 товар/i);
    assert.ok(cardText.includes("₸"));
    const typeScale = await card.evaluate((element) => ({
      number: parseFloat(getComputedStyle(element.querySelector(".order-id")).fontSize),
      meta: parseFloat(getComputedStyle(element.querySelector(".order-card-meta")).fontSize)
    }));
    assert.ok(typeScale.number >= 20 && typeScale.number > typeScale.meta, JSON.stringify(typeScale));
    const line = await card.locator(".order-line span").first().innerText();
    assert.equal((line.match(/1 кг/g) || []).length, 1, line);
    await page.setViewportSize({ width: 360, height: 800 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1), false,
      "guest order history must not overflow at 360px");
    await page.setViewportSize({ width: 1280, height: 900 });
    const details = card.locator("[data-order-details]");
    assert.equal(await details.getAttribute("href"), `order.html?id=${body.order.id}`);
    const tokenRequest = page.waitForRequest((request) => {
      return new URL(request.url()).pathname === `/api/orders/${body.order.id}` && request.method() === "GET";
    });
    await details.click();
    const request = await tokenRequest;
    assert.ok(request.headers()["x-order-token"], "guest detail request carries X-Order-Token");
    await page.waitForURL(new RegExp(`order\\.html\\?id=${body.order.id}`));
    await page.locator("[data-order-detail]").waitFor({ state: "visible" });
    const detailText = (await page.locator("[data-order-detail]").innerText()).replace(/\u00a0/g, " ");
    assert.ok(detailText.includes(body.order.number));
    assert.match(detailText, /Самовывоз/);
    assert.ok(detailText.includes("Guest Pickup History"));
    assert.equal(await page.locator(".buyer-back").getAttribute("href"), "orders.html");
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("order history shows different units once and omits empty units", { timeout: 60000 }, async () => {
  const { context, page, errors } = await newPage();
  try {
    await page.goto(app.base + "/index.html");
    await page.evaluate(() => {
      const order = {
        id: "local-unit-history",
        number: "LOCAL-UNIT-HISTORY",
        createdAt: "2026-12-19T07:00:00.000Z",
        dateLabel: "19.12.2026, 12:00",
        items: [
          { id: "unit-same", name: "Товар с одинаковой единицей", size: "500 г", unit: "500 г", qty: 1, price: 100 },
          { id: "unit-different", name: "Товар с разными единицами", size: "1 шт", unit: "500 г", qty: 2, price: 50 },
          { id: "unit-empty", name: "Товар без единицы", size: "", unit: "", qty: 1, price: 10 },
          { id: "unit-size-only", name: "Товар без единицы, с размером", size: "1 шт", unit: "", qty: 1, price: 10 }
        ],
        subtotal: 220,
        delivery: 0,
        total: 220,
        customer: { name: "Local Unit Guest", phone: "77000000078", method: "pickup", address: "", payment: "Наличные" },
        status: "prepared"
      };
      localStorage.setItem("nissomarket_orders_v1", JSON.stringify([order]));
    });
    await page.goto(app.base + "/orders.html");
    const card = page.locator('[data-order-card="local-unit-history"]');
    await card.waitFor({ state: "visible" });
    const lines = await card.locator(".order-line span").allInnerTexts();
    assert.deepEqual(lines, [
      "Товар с одинаковой единицей · 500 г × 1",
      "Товар с разными единицами · 1 шт · 500 г × 2",
      "Товар без единицы × 1",
      "Товар без единицы, с размером · 1 шт × 1"
    ]);
    assert.equal(lines[0].includes("500 г · 500 г"), false);
    assert.equal(lines[2].includes(" · × "), false);
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("authorized pickup history shows number, date, method and total", { timeout: 60000 }, async () => {
  const account = await createBuyerAccount();
  const orderNumber = "FE-PICKUP-HISTORY";
  const orderId = await createOrderFor(account, { delivery: false, orderNumber });
  const { context, page, errors } = await newPage({ viewport: { width: 1280, height: 900 } });
  try {
    await loginUi(page, account);
    const card = page.locator(`[data-order-card="${orderId}"]`);
    await card.waitFor({ state: "visible" });
    const cardText = (await card.innerText()).replace(/\u00a0/g, " ");
    const expectedTotal = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 0 }).format(product.priceMinor / 100) + " ₸";
    assert.ok(cardText.includes(orderNumber));
    assert.match(cardText, /Дата создания:/);
    assert.match(cardText, /Самовывоз/);
    assert.match(cardText, /Подтверждён/);
    assert.ok(cardText.includes(expectedTotal));
    assert.equal(await card.getAttribute("href"), `order.html?id=${orderId}`);
    assert.equal(await card.getAttribute("data-order-method"), "pickup");
    const numberSize = await card.locator(".buyer-order-number").evaluate((element) => parseFloat(getComputedStyle(element).fontSize));
    assert.ok(numberSize >= 18, `order number font size is ${numberSize}`);
    await card.click();
    await page.waitForURL(/order\.html\?id=/);
    await page.locator("[data-order-detail]").waitFor({ state: "visible" });
    const detailText = (await page.locator("[data-order-detail]").innerText()).replace(/\u00a0/g, " ");
    assert.ok(detailText.includes(orderNumber));
    assert.match(detailText, /Самовывоз/);
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});
