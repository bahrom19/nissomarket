"use strict";

process.env.CUSTOMER_AUTH_MODE = "test";
process.env.NODE_ENV = "test";

const { before, after, test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { Pool } = require("pg");

const { openAdminClient, appDatabaseEnv } = require("../support/test-db");
const { beginHold, waitForLockWaiters, releaseHold, warmPool } = require("../support/concurrency");
const fx = require("../support/fixtures");
const commerce = require("../../commerce-service");
const { CustomerAuthService, hashPassword } = require("../../customer-auth");
const { TestOtpProvider } = require("../../customer-otp-provider");
const { normalizeKzMobilePhone } = require("../../phone-utils");

const OTP_SECRET = "test-otp-hmac-secret-" + "c".repeat(48);
const RATE_SECRET = "test-rate-hmac-secret-" + "d".repeat(48);
const PASSWORD = "Synthetic buyer password 123";

let admin;
let category;
let product;
let authPool;
let authService;
let provider;

function syntheticPhone() {
  return normalizeKzMobilePhone(fx.syntheticPhone());
}

async function createBuyerAccount({ phone = syntheticPhone() } = {}) {
  const hash = await hashPassword(PASSWORD);
  const customer = await admin.query(
    `INSERT INTO public.customers(phone, full_name, email, phone_normalized, phone_normalized_state)
     VALUES ($1,'Legacy Profile Name','legacy@example.invalid',$1,'supported') RETURNING id`,
    [phone]
  );
  const customerId = customer.rows[0].id;
  await admin.query(
    `INSERT INTO public.customer_accounts(customer_id, password_hash, phone_verified_at, display_name)
     VALUES ($1,$2,now(),'Account Display Name')`,
    [customerId, hash]
  );
  return { id: customerId, phone, fullName: "Legacy Profile Name", email: "legacy@example.invalid" };
}

async function addOldOrder(customerId, phone) {
  const result = await admin.query(
    `INSERT INTO public.orders
       (store_id, order_number, customer_id, fulfillment_type, currency,
        subtotal_minor, total_minor, item_count, customer_name, customer_phone, idempotency_key)
     VALUES ($1,$2,$3,'pickup','KZT',100,100,0,'Legacy Order',$4,$5)
     RETURNING id`,
    [fx.STORE_ID, "OLD-" + crypto.randomUUID(), customerId, phone, "legacy-" + crypto.randomUUID()]
  );
  return result.rows[0].id;
}

async function newCart() {
  const cart = await commerce.createCart(fx.STORE_ID);
  await commerce.addItem(cart.cartToken, product.legacyId, 1);
  return cart.cartToken;
}

function orderBody(phone, name) {
  return {
    customer: {
      name,
      phone,
      method: "pickup",
      payment: "QR",
      comment: "synthetic checkout"
    },
    expectedTotalMinor: product.priceMinor
  };
}

before(async () => {
  admin = await openAdminClient();
  await fx.resetTestFixtures(admin);
  const env = appDatabaseEnv();
  process.env.CATALOG_DB_HOST = env.CATALOG_DB_HOST;
  process.env.CATALOG_DB_PORT = env.CATALOG_DB_PORT;
  process.env.CATALOG_DB_NAME = env.CATALOG_DB_NAME;
  process.env.CATALOG_DB_USER = env.CATALOG_DB_USER;
  process.env.CATALOG_DB_PASSWORD = env.CATALOG_DB_PASSWORD;
  process.env.CATALOG_DB_ROLE = env.CATALOG_DB_ROLE;
  process.env.CATALOG_DB_SSL_MODE = "disable";
  process.env.AUTH_DB_HOST = env.AUTH_DB_HOST;
  process.env.AUTH_DB_PORT = env.AUTH_DB_PORT;
  process.env.AUTH_DB_NAME = env.AUTH_DB_NAME;
  process.env.AUTH_DB_USER = env.AUTH_DB_USER;
  process.env.AUTH_DB_PASSWORD = env.AUTH_DB_PASSWORD;
  process.env.AUTH_DB_ROLE = env.AUTH_DB_ROLE;
  process.env.AUTH_DB_SSL_MODE = "disable";
  process.env.ORDER_TOKEN_SECRET = "synthetic-order-token-secret-" + "x".repeat(32);
  category = await fx.createCategory(admin, "buyer-orders");
  product = await fx.createProduct(admin, { categoryId: category.id, name: "Synthetic buyer order product" });
  await fx.ensureProductInventory(admin, product, { onHand: 1000000 });
  authPool = new Pool({
    host: env.AUTH_DB_HOST,
    port: Number(env.AUTH_DB_PORT),
    database: env.AUTH_DB_NAME,
    user: env.AUTH_DB_USER,
    password: env.AUTH_DB_PASSWORD,
    options: "-c role=" + env.AUTH_DB_ROLE
  });
  provider = new TestOtpProvider();
  authService = new CustomerAuthService({
    pool: authPool,
    provider,
    otpSecret: OTP_SECRET,
    rateLimitSecret: RATE_SECRET,
    registrationEnabled: true,
    recoveryEnabled: true,
    config: {
      otpCooldownSeconds: 0,
      sendPhoneLimit: 100,
      sendIpLimit: 100,
      verifyIpLimit: 100,
      completionIpLimit: 100,
      loginPhoneLimit: 100,
      loginIpLimit: 100
    }
  });
});

after(async () => {
  try {
    await commerce.close();
    if (authService) await authService.close();
    else if (authPool) await authPool.end().catch(() => {});
    if (admin) await fx.resetTestFixtures(admin);
  } finally {
    if (admin) await admin.end().catch(() => {});
  }
});

test("authenticated checkout uses a verified session, adds a claim, and preserves legacy profile fields", async () => {
  const account = await createBuyerAccount();
  const session = await authService.createSession(account.id);
  const oldOrderId = await addOldOrder(account.id, account.phone);
  const cartToken = await newCart();
  const orderIdempotencyKey = fx.uid("buyer-order-key");
  const result = await commerce.createOrderForBuyer(
    session.token,
    cartToken,
    orderBody(account.phone, "Checkout Recipient"),
    orderIdempotencyKey
  );
  const orderId = result.order.id;

  const order = await admin.query("SELECT customer_id, customer_phone FROM public.orders WHERE id=$1", [orderId]);
  assert.equal(order.rows[0].customer_id, account.id);
  assert.equal(order.rows[0].customer_phone, account.phone);
  const claim = await admin.query(
    "SELECT customer_id, claim_method FROM public.customer_order_claims WHERE order_id=$1",
    [orderId]
  );
  assert.deepEqual(claim.rows[0], { customer_id: account.id, claim_method: "session" });

  const profile = await admin.query("SELECT full_name, email FROM public.customers WHERE id=$1", [account.id]);
  assert.deepEqual(profile.rows[0], { full_name: account.fullName, email: account.email });

  const orderList = await commerce.customerListOrdersForBuyer(session.token);
  assert.equal(orderList.some((row) => row.id === orderId), true);
  assert.equal(orderList.some((row) => row.id === oldOrderId), false);
  const detail = await commerce.customerGetOrderForBuyer(session.token, orderId);
  assert.equal(detail.id, orderId);
  assert.equal(detail.customer.phone, account.phone);
  await assert.rejects(
    commerce.customerGetOrderForBuyer(session.token, oldOrderId),
    { message: "Заказ не найден" }
  );
});

test("arbitrary buyerCustomer/account arguments and staff-like tokens do not create buyer claims", async () => {
  const account = await createBuyerAccount();
  const cartToken = await newCart();
  const result = await commerce.createOrder(
    cartToken,
    orderBody(account.phone, "Guest Recipient"),
    fx.uid("untrusted-claim-key"),
    { customerId: account.id }
  );
  const claim = await admin.query(
    "SELECT count(*)::int AS n FROM public.customer_order_claims WHERE order_id=$1",
    [result.order.id]
  );
  assert.equal(claim.rows[0].n, 0);

  await assert.rejects(
    commerce.createOrderForBuyer("not-a-buyer-session", cartToken, orderBody(account.phone, "Guest Recipient"), fx.uid("bad-session-key")),
    { status: 401 }
  );
  await assert.rejects(
    commerce.createOrderForBuyer(account.id, cartToken, orderBody(account.phone, "Guest Recipient"), fx.uid("id-as-session-key")),
    { status: 401 }
  );
  await assert.rejects(
    commerce.createOrderForBuyer("nissomarket_session=staff-token", cartToken, orderBody(account.phone, "Guest Recipient"), fx.uid("staff-cookie-key")),
    { status: 401 }
  );
  await assert.rejects(commerce.customerListOrdersForBuyer(account.id), { status: 401 });
  await assert.rejects(commerce.customerGetOrderForBuyer(account.id, result.order.id), { status: 401 });
  assert.equal(commerce.customerListOrders, undefined);
  assert.equal(commerce.customerGetOrder, undefined);

  const propertyAfter = await admin.query("SELECT count(*)::int AS n FROM public.customer_order_claims WHERE customer_id=$1", [account.id]);
  assert.equal(propertyAfter.rows[0].n, 0);
});

test("buyer order methods reject suspended and phone-unverified accounts", async () => {
  const suspended = await createBuyerAccount();
  const suspendedSession = await authService.createSession(suspended.id);
  await admin.query("UPDATE public.customer_accounts SET status='suspended' WHERE customer_id=$1", [suspended.id]);
  await assert.rejects(
    commerce.createOrderForBuyer(suspendedSession.token, "not-used", orderBody(suspended.phone, "Suspended"), fx.uid("suspended-order")),
    { status: 401 }
  );
  await assert.rejects(commerce.customerListOrdersForBuyer(suspendedSession.token), { status: 401 });

  const unverified = await createBuyerAccount();
  const unverifiedSession = await authService.createSession(unverified.id);
  await admin.query("UPDATE public.customer_accounts SET phone_verified_at=NULL WHERE customer_id=$1", [unverified.id]);
  await assert.rejects(
    commerce.createOrderForBuyer(unverifiedSession.token, "not-used", orderBody(unverified.phone, "Unverified"), fx.uid("unverified-order")),
    { status: 401 }
  );
  await assert.rejects(commerce.customerGetOrderForBuyer(unverifiedSession.token, crypto.randomUUID()), { status: 401 });

  const unsupported = await createBuyerAccount();
  const unsupportedSession = await authService.createSession(unsupported.id);
  await admin.query(
    "UPDATE public.customers SET phone_normalized=NULL, phone_normalized_state='unsupported' WHERE id=$1",
    [unsupported.id]
  );
  await assert.rejects(commerce.customerListOrdersForBuyer(unsupportedSession.token), { status: 401 });
  await assert.rejects(
    commerce.createOrderForBuyer(unsupportedSession.token, "not-used", orderBody(unsupported.phone, "Unsupported Identity"), fx.uid("unsupported-identity-order")),
    { status: 401 }
  );

  const anonymized = await createBuyerAccount();
  const anonymizedSession = await authService.createSession(anonymized.id);
  await admin.query("UPDATE public.customers SET anonymized_at=now() WHERE id=$1", [anonymized.id]);
  await assert.rejects(commerce.customerListOrdersForBuyer(anonymizedSession.token), { status: 401 });
  await assert.rejects(
    commerce.createOrderForBuyer(anonymizedSession.token, "not-used", orderBody(anonymized.phone, "Anonymized Identity"), fx.uid("anonymized-identity-order")),
    { status: 401 }
  );
});

test("a real staff session token is not accepted as buyer identity", async () => {
  const staff = await fx.createUser(admin, { label: "buyer-boundary-staff" });
  const staffToken = crypto.randomBytes(32).toString("base64url");
  await admin.query(
    "INSERT INTO public.sessions(token_hash, user_id, csrf_secret, expires_at) VALUES ($1,$2,'synthetic-csrf',now()+interval '1 hour')",
    [crypto.createHash("sha256").update(staffToken).digest("hex"), staff.id]
  );
  await assert.rejects(commerce.customerListOrdersForBuyer(staffToken), { status: 401 });
  await assert.rejects(
    commerce.createOrderForBuyer(staffToken, await newCart(), orderBody(syntheticPhone(), "Staff Token Guest"), fx.uid("staff-session-order")),
    { status: 401 }
  );
});

test("raw buyer session tokens do not appear in logs or error messages", async () => {
  const account = await createBuyerAccount();
  const session = await authService.createSession(account.id);
  const output = [];
  const originals = { log: console.log, error: console.error, warn: console.warn };
  console.log = (...args) => output.push(args.join(" "));
  console.error = (...args) => output.push(args.join(" "));
  console.warn = (...args) => output.push(args.join(" "));
  try {
    const list = await commerce.customerListOrdersForBuyer(session.token);
    assert.ok(Array.isArray(list));
    let invalidError;
    try {
      await commerce.customerListOrdersForBuyer("not-a-valid-buyer-session");
    } catch (error) {
      invalidError = error;
    }
    assert.ok(invalidError);
    assert.equal(invalidError.message.includes("not-a-valid-buyer-session"), false);
    assert.equal(output.some((line) => line.includes(session.token)), false);
    assert.equal(output.some((line) => line.includes("not-a-valid-buyer-session")), false);
  } finally {
    console.log = originals.log;
    console.error = originals.error;
    console.warn = originals.warn;
  }
});

test("a customer without a buyer account cannot obtain a buyer session", async () => {
  const phone = syntheticPhone();
  const customer = await admin.query(
    "INSERT INTO public.customers(phone, full_name, phone_normalized, phone_normalized_state) VALUES ($1,'No Account',$1,'supported') RETURNING id",
    [phone]
  );
  await assert.rejects(
    authService.createSession(customer.rows[0].id),
    { code: "CUSTOMER_AUTH_SESSION_FORBIDDEN", status: 401 }
  );
});

test("guest checkout uses one normalized customer identity for canonical and legacy formats", async () => {
  const account = await createBuyerAccount();
  const legacyPhone = "8" + account.phone.slice(2);
  const cart = await newCart();
  const legacyOrder = await commerce.createOrder(
    cart,
    orderBody(legacyPhone, "Legacy Format Guest"),
    fx.uid("legacy-format-order")
  );
  const countAfterLegacy = await admin.query(
    "SELECT count(*)::int AS n FROM public.customers WHERE phone_normalized=$1",
    [account.phone]
  );
  assert.equal(countAfterLegacy.rows[0].n, 1);
  const order = await admin.query("SELECT customer_id FROM public.orders WHERE id=$1", [legacyOrder.order.id]);
  assert.equal(order.rows[0].customer_id, account.id);
  const guestProfile = await admin.query(
    "SELECT phone, full_name, email FROM public.customers WHERE id=$1",
    [account.id]
  );
  assert.deepEqual(guestProfile.rows[0], {
    phone: account.phone,
    full_name: account.fullName,
    email: account.email
  });

  const canonicalCart = await newCart();
  await commerce.createOrder(
    canonicalCart,
    orderBody(account.phone, "Canonical Format Guest"),
    fx.uid("canonical-format-order")
  );
  const countAfterCanonical = await admin.query(
    "SELECT count(*)::int AS n FROM public.customers WHERE phone_normalized=$1",
    [account.phone]
  );
  assert.equal(countAfterCanonical.rows[0].n, 1);
  const claims = await admin.query(
    "SELECT count(*)::int AS n FROM public.customer_order_claims WHERE customer_id=$1",
    [account.id]
  );
  assert.equal(claims.rows[0].n, 0);
});

test("guest checkout creates only when no normalized customer exists and rejects N matches", async () => {
  const newPhone = syntheticPhone();
  const zeroMatchCart = await newCart();
  await commerce.createOrder(zeroMatchCart, orderBody(newPhone, "New Guest"), fx.uid("new-guest-order"));
  const created = await admin.query("SELECT count(*)::int AS n FROM public.customers WHERE phone_normalized=$1", [newPhone]);
  assert.equal(created.rows[0].n, 1);

  const duplicate = syntheticPhone();
  await admin.query(
    "INSERT INTO public.customers(phone, full_name, phone_normalized, phone_normalized_state) VALUES ($1,'Duplicate A',$2,'supported')",
    ["8" + duplicate.slice(2), duplicate]
  );
  await admin.query(
    "INSERT INTO public.customers(phone, full_name, phone_normalized, phone_normalized_state) VALUES ($1,'Duplicate B',$1,'supported')",
    [duplicate]
  );
  const before = await admin.query("SELECT count(*)::int AS n FROM public.customers WHERE phone_normalized=$1", [duplicate]);
  const nCart = await newCart();
  await assert.rejects(
    commerce.createOrder(nCart, orderBody(duplicate, "Ambiguous Guest"), fx.uid("ambiguous-guest-order")),
    { status: 409 }
  );
  const after = await admin.query("SELECT count(*)::int AS n FROM public.customers WHERE phone_normalized=$1", [duplicate]);
  assert.equal(after.rows[0].n, before.rows[0].n);
});

test("concurrent guest checkouts create one normalized customer", async () => {
  const phone = syntheticPhone();
  const cartA = await newCart();
  const cartB = await newCart();
  await warmPool(commerce.getPool(), 2);
  await beginHold(
    admin,
    "SELECT pg_advisory_xact_lock(hashtextextended($1,0))",
    [`customer-phone:${phone}`]
  );
  const resultsPromise = Promise.allSettled([
    commerce.createOrder(cartA, orderBody(phone, "Concurrent Guest A"), fx.uid("concurrent-guest-a")),
    commerce.createOrder(cartB, orderBody("8" + phone.slice(2), "Concurrent Guest B"), fx.uid("concurrent-guest-b"))
  ]);
  try {
    await waitForLockWaiters(admin, 2);
  } finally {
    await releaseHold(admin);
  }
  const results = await resultsPromise;
  assert.equal(results.every((r) => r.status === "fulfilled"), true);
  const count = await admin.query("SELECT count(*)::int AS n FROM public.customers WHERE phone_normalized=$1", [phone]);
  assert.equal(count.rows[0].n, 1);
});

test("concurrent guest checkout and registration share one customer identity", async () => {
  const phone = syntheticPhone();
  const started = await authService.startRegistration({ phone, ip: "127.0.0.1" });
  const code = provider.peekCode(started.challengeId);
  const verified = await authService.verifyChallenge({ challengeId: started.challengeId, code, ip: "127.0.0.1" });
  const cart = await newCart();
  await Promise.all([warmPool(authService.pool, 2), warmPool(commerce.getPool(), 2)]);
  await beginHold(
    admin,
    "SELECT pg_advisory_xact_lock(hashtextextended($1,0))",
    [`customer-phone:${phone}`]
  );
  const resultsPromise = Promise.allSettled([
    commerce.createOrder(cart, orderBody(phone, "Concurrent Guest"), fx.uid("concurrent-checkout-registration")),
    authService.completeRegistration({
      ticket: verified.ticket,
      password: PASSWORD,
      name: "Concurrent Registered",
      consents: { personalData: true },
      ip: "127.0.0.1"
    })
  ]);
  try {
    await waitForLockWaiters(admin, 2);
  } finally {
    await releaseHold(admin);
  }
  const results = await resultsPromise;
  assert.equal(results.every((r) => r.status === "fulfilled"), true);
  const customers = await admin.query("SELECT id FROM public.customers WHERE phone_normalized=$1", [phone]);
  assert.equal(customers.rows.length, 1);
  const accounts = await admin.query("SELECT count(*)::int AS n FROM public.customer_accounts WHERE customer_id=$1", [customers.rows[0].id]);
  assert.equal(accounts.rows[0].n, 1);
  const claims = await admin.query("SELECT count(*)::int AS n FROM public.customer_order_claims WHERE customer_id=$1", [customers.rows[0].id]);
  assert.equal(claims.rows[0].n, 0);
});

test("guest checkout rolls back a newly created customer when order creation fails", async () => {
  const brokenProduct = await fx.createProduct(admin, { categoryId: category.id, name: "No Variant Product" });
  await admin.query("DELETE FROM public.product_variants WHERE product_id=$1", [brokenProduct.id]);
  const cart = await commerce.createCart(fx.STORE_ID);
  await commerce.addItem(cart.cartToken, brokenProduct.legacyId, 1);
  const phone = syntheticPhone();
  await assert.rejects(
    commerce.createOrder(cart.cartToken, {
      customer: { name: "Rollback Guest", phone, method: "pickup", payment: "QR" },
      expectedTotalMinor: brokenProduct.priceMinor
    }, fx.uid("rollback-order-key"))
  );
  const count = await admin.query("SELECT count(*)::int AS n FROM public.customers WHERE phone_normalized=$1", [phone]);
  assert.equal(count.rows[0].n, 0);
});

test("guest checkout preserves fixed-line compatibility without making a buyer identity", async () => {
  const fixed = "+7 727 123 45 67";
  await admin.query(
    "INSERT INTO public.customers(phone, full_name, email, phone_normalized_state) VALUES ($1,'Fixed Legacy','fixed@example.invalid','unsupported')",
    [fixed]
  );
  const cart = await newCart();
  await commerce.createOrder(cart, orderBody(fixed, "Fixed New Name"), fx.uid("fixed-line-guest"));
  const customer = await admin.query(
    "SELECT phone, full_name, email, phone_normalized, phone_normalized_state FROM public.customers WHERE phone=$1",
    [fixed]
  );
  assert.deepEqual(customer.rows[0], {
    phone: fixed,
    full_name: "Fixed Legacy",
    email: "fixed@example.invalid",
    phone_normalized: null,
    phone_normalized_state: "unsupported"
  });
  const claims = await admin.query(
    "SELECT count(*)::int AS n FROM public.customer_order_claims c JOIN public.customers cu ON cu.id=c.customer_id WHERE cu.phone=$1",
    [fixed]
  );
  assert.equal(claims.rows[0].n, 0);
});

test("claim UPDATE mismatch is rejected and DELETE only revokes account access", async () => {
  const accountA = await createBuyerAccount();
  const accountB = await createBuyerAccount();
  const orderId = await addOldOrder(accountA.id, accountA.phone);
  await admin.query(
    "INSERT INTO public.customer_order_claims(order_id, customer_id, claim_method) VALUES ($1,$2,'support')",
    [orderId, accountA.id]
  );
  await assert.rejects(
    admin.query("UPDATE public.customer_order_claims SET customer_id=$1 WHERE order_id=$2", [accountB.id, orderId]),
    /CUSTOMER_ORDER_CLAIM_MISMATCH/
  );
  let claim = await admin.query("SELECT customer_id FROM public.customer_order_claims WHERE order_id=$1", [orderId]);
  assert.equal(claim.rows[0].customer_id, accountA.id);
  const sessionA = await authService.createSession(accountA.id);
  assert.equal(
    (await commerce.customerListOrdersForBuyer(sessionA.token)).some((row) => row.id === orderId),
    true
  );
  const deleted = await admin.query("DELETE FROM public.customer_order_claims WHERE order_id=$1", [orderId]);
  assert.equal(deleted.rowCount, 1);
  const listAfter = await commerce.customerListOrdersForBuyer(sessionA.token);
  assert.equal(listAfter.some((row) => row.id === orderId), false);
  const order = await admin.query("SELECT customer_id FROM public.orders WHERE id=$1", [orderId]);
  assert.equal(order.rows[0].customer_id, accountA.id);
  const claimAfter = await admin.query("SELECT count(*)::int AS n FROM public.customer_order_claims WHERE order_id=$1", [orderId]);
  assert.equal(claimAfter.rows[0].n, 0);
});

test("a claim whose customer does not own the order is rejected", async () => {
  const accountA = await createBuyerAccount();
  const accountB = await createBuyerAccount();
  const oldOrderId = await addOldOrder(accountA.id, accountA.phone);
  await assert.rejects(
    admin.query(
      "INSERT INTO public.customer_order_claims(order_id, customer_id, claim_method) VALUES ($1,$2,'support')",
      [oldOrderId, accountB.id]
    ),
    /CUSTOMER_ORDER_CLAIM_MISMATCH/
  );
  const claims = await admin.query("SELECT count(*)::int AS n FROM public.customer_order_claims WHERE order_id=$1", [oldOrderId]);
  assert.equal(claims.rows[0].n, 0);
});
