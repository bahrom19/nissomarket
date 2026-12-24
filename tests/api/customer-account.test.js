"use strict";

const { before, after, test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

const { startApp } = require("../support/app-server");
const { openAdminClient } = require("../support/test-db");
const { TestHttpClient } = require("../support/http");
const fx = require("../support/fixtures");
const { hashPassword } = require("../../customer-auth");
const { normalizeKzMobilePhone } = require("../../phone-utils");

const PASSWORD = "Synthetic account API password 123";

let app;
let admin;
let owner;
let category;
let product;
let variant;

async function createBuyerAccount() {
  const phone = normalizeKzMobilePhone(fx.syntheticPhone());
  const customer = await admin.query(
    `INSERT INTO public.customers(phone, full_name, email, phone_normalized, phone_normalized_state)
     VALUES ($1,'Legacy Profile Name','legacy@example.invalid',$1,'supported') RETURNING id, phone`,
    [phone]
  );
  const id = customer.rows[0].id;
  await admin.query(
    `INSERT INTO public.customer_accounts(customer_id, password_hash, phone_verified_at, display_name)
     VALUES ($1,$2,now(),'Account Display Name')`,
    [id, await hashPassword(PASSWORD)]
  );
  return { id, phone, password: PASSWORD };
}

async function loginBuyer(client, account) {
  return client.request("/api/customer-auth/login", {
    method: "POST",
    body: { phone: account.phone, password: account.password }
  });
}

async function cartWithProduct() {
  const client = new TestHttpClient(app.base);
  const cart = await client.request("/api/cart", { method: "POST", body: {} });
  assert.equal(cart.status, 201);
  const cartToken = cart.body.cartToken;
  const added = await client.request("/api/cart/items", {
    method: "POST",
    headers: { "X-Cart-Token": cartToken },
    body: { productId: product.legacyId, variantId: variant.id, quantity: 1 }
  });
  assert.equal(added.status, 200, JSON.stringify(added.body));
  return cartToken;
}

async function createOrderFor(account, { claim = true, secondsAgo = 0 } = {}) {
  const orderId = crypto.randomUUID();
  await admin.query(
    `INSERT INTO public.orders
       (id, store_id, order_number, customer_id, status, payment_status, fulfillment_type, locale, currency,
        subtotal_minor, discount_minor, delivery_minor, total_minor, item_count, customer_name, customer_phone,
        delivery_address, comment, idempotency_key, placed_at)
     VALUES ($1,$2,$3,$4,'pending','unpaid','pickup','ru','KZT',$5,0,0,$5,1,'Order Recipient',$6,
             NULL,'buyer comment',$7, now() - make_interval(secs => $8))`,
    [orderId, fx.STORE_ID, "ACC-" + crypto.randomUUID(), account.id, product.priceMinor, account.phone,
      "synthetic-account-" + crypto.randomUUID(), secondsAgo]
  );
  await admin.query(
    `INSERT INTO public.order_items
       (store_id, order_id, line_no, product_id, variant_id, sku, name_ru, unit_label, quantity,
        unit_price_minor, line_subtotal_minor, line_discount_minor, line_total_minor)
     VALUES ($1,$2,1,$3,$4,$5,$6,$7,1,$8,$8,0,$8)`,
    [fx.STORE_ID, orderId, product.id, variant.id, variant.sku, product.name, variant.unit_label, product.priceMinor]
  );
  if (claim) {
    await admin.query(
      "INSERT INTO public.customer_order_claims(order_id, customer_id, claim_method) VALUES ($1,$2,'session')",
      [orderId, account.id]
    );
  }
  return orderId;
}

before(async () => {
  admin = await openAdminClient();
  await fx.resetTestFixtures(admin);
  app = await startApp();
  owner = await fx.createUser(admin, { superAdmin: true, label: "account-api-owner" });
  category = await fx.createCategory(admin, "account-api");
  product = await fx.createProduct(admin, { categoryId: category.id, name: "Synthetic account product" });
  await fx.ensureProductInventory(admin, product, { onHand: 1000000 });
  const result = await admin.query(
    "SELECT id, sku, unit_label FROM public.product_variants WHERE product_id=$1 AND is_default",
    [product.id]
  );
  variant = result.rows[0];
});

after(async () => {
  try {
    if (app) await app.stop();
    if (admin) await fx.resetTestFixtures(admin);
  } finally {
    if (admin) await admin.end().catch(() => {});
  }
});

test("buyer profile reads safe account fields and updates only display_name", async () => {
  const account = await createBuyerAccount();
  const client = new TestHttpClient(app.base);
  assert.equal((await loginBuyer(client, account)).status, 200);

  const read = await client.request("/api/customer-account/profile");
  assert.equal(read.status, 200);
  assert.equal(read.body.profile.displayName, "Account Display Name");
  assert.equal(read.body.profile.phone, account.phone);
  assert.equal(read.body.profile.phoneVerified, true);
  assert.ok(read.body.profile.createdAt);
  assert.equal(read.headers.get("cache-control"), "no-store");
  assert.equal(JSON.stringify(read.body).includes("Legacy Profile Name"), false);
  assert.equal(JSON.stringify(read.body).includes("legacy@example.invalid"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(read.body.profile, "customerId"), false);

  const updated = await client.request("/api/customer-account/profile", {
    method: "PATCH",
    headers: client.customerCsrfHeaders(),
    body: { display_name: "Updated Display Name" }
  });
  assert.equal(updated.status, 200, JSON.stringify(updated.body));
  assert.equal(updated.body.profile.displayName, "Updated Display Name");
  const legacy = await admin.query(
    "SELECT c.full_name, c.email, a.display_name FROM public.customers c JOIN public.customer_accounts a ON a.customer_id=c.id WHERE c.id=$1",
    [account.id]
  );
  assert.deepEqual(legacy.rows[0], {
    full_name: "Legacy Profile Name",
    email: "legacy@example.invalid",
    display_name: "Updated Display Name"
  });

  const phoneAttempt = await client.request("/api/customer-account/profile", {
    method: "PATCH",
    headers: client.customerCsrfHeaders(),
    body: { displayName: "Another Name", phone: "+77000000000" }
  });
  assert.equal(phoneAttempt.status, 400);
  const customerIdAttempt = await client.request("/api/customer-account/profile", {
    method: "PATCH",
    headers: client.customerCsrfHeaders(),
    body: { displayName: "Another Name", customerId: account.id }
  });
  assert.equal(customerIdAttempt.status, 400);

  const invalidBodies = [
    { displayName: "" },
    { displayName: "   " },
    { displayName: null },
    { displayName: {} },
    { displayName: { nested: "name" } },
    { displayName: [] },
    { displayName: ["Ab"] },
    { displayName: 123 },
    { displayName: true },
    { displayName: "Valid Name", display_name: "Different Name" },
    { displayName: "Valid Name", unknownField: "value" },
    { displayName: "Valid Name", accountId: account.id },
    { displayName: "Valid Name", account_id: account.id }
  ];
  for (const body of invalidBodies) {
    const invalid = await client.request("/api/customer-account/profile", {
      method: "PATCH",
      headers: client.customerCsrfHeaders(),
      body
    });
    assert.equal(invalid.status, 400, JSON.stringify(body));
    assert.equal(invalid.headers.get("cache-control"), "no-store");
  }
  const stillUpdated = await admin.query(
    "SELECT display_name FROM public.customer_accounts WHERE customer_id=$1",
    [account.id]
  );
  assert.equal(stillUpdated.rows[0].display_name, "Updated Display Name");

  const missingCsrf = await client.request("/api/customer-account/profile", {
    method: "PATCH",
    body: { displayName: "No CSRF" }
  });
  assert.equal(missingCsrf.status, 403);
  assert.equal(missingCsrf.headers.get("cache-control"), "no-store");
  const wrongOrigin = await client.request("/api/customer-account/profile", {
    method: "PATCH",
    headers: { ...client.customerCsrfHeaders(), Origin: "https://evil-test.invalid" },
    body: { displayName: "Wrong Origin" }
  });
  assert.equal(wrongOrigin.status, 403);
  assert.equal(wrongOrigin.headers.get("cache-control"), "no-store");

  const anonymous = await new TestHttpClient(app.base).request("/api/customer-account/profile");
  assert.equal(anonymous.status, 401);
  assert.equal(anonymous.headers.get("cache-control"), "no-store");
  const staff = new TestHttpClient(app.base);
  assert.equal((await staff.login(owner.email, owner.password)).status, 200);
  const staffProfile = await staff.request("/api/customer-account/profile");
  assert.equal(staffProfile.status, 401);
  assert.equal(staffProfile.headers.get("cache-control"), "no-store");
});

test("expired and revoked buyer sessions cannot read profile or orders", async () => {
  const account = await createBuyerAccount();
  for (const mode of ["expired", "revoked"]) {
    const client = new TestHttpClient(app.base);
    assert.equal((await loginBuyer(client, account)).status, 200);
    if (mode === "expired") {
      await admin.query(
        "UPDATE public.customer_sessions SET created_at=now() - interval '2 hours', expires_at=now() - interval '1 hour' WHERE customer_id=$1",
        [account.id]
      );
    } else {
      await admin.query("UPDATE public.customer_sessions SET revoked_at=now() WHERE customer_id=$1", [account.id]);
    }
    const profileError = await client.request("/api/customer-account/profile");
    assert.equal(profileError.status, 401);
    assert.equal(profileError.headers.get("cache-control"), "no-store");
    const ordersError = await client.request("/api/customer-account/orders");
    assert.equal(ordersError.status, 401);
    assert.equal(ordersError.headers.get("cache-control"), "no-store");
  }
});

test("buyer order history uses claims, paginates, and hides guest or foreign orders", async () => {
  const ownerAccount = await createBuyerAccount();
  const foreignAccount = await createBuyerAccount();
  const ownerClient = new TestHttpClient(app.base);
  const foreignClient = new TestHttpClient(app.base);
  assert.equal((await loginBuyer(ownerClient, ownerAccount)).status, 200);
  assert.equal((await loginBuyer(foreignClient, foreignAccount)).status, 200);

  const ownNewest = await createOrderFor(ownerAccount, { secondsAgo: 0 });
  const ownMiddle = await createOrderFor(ownerAccount, { secondsAgo: 60 });
  const ownOldest = await createOrderFor(ownerAccount, { secondsAgo: 120 });
  const foreign = await createOrderFor(foreignAccount, { secondsAgo: 30 });
  const guestWithoutClaim = await createOrderFor(ownerAccount, { claim: false, secondsAgo: 10 });

  const firstPage = await ownerClient.request("/api/customer-account/orders", { method: "GET" });
  assert.equal(firstPage.status, 200);
  assert.equal(firstPage.headers.get("cache-control"), "no-store");
  assert.equal(firstPage.body.orders.length, 3);
  assert.deepEqual(firstPage.body.orders.map((order) => order.id), [ownNewest, ownMiddle, ownOldest]);
  assert.equal(firstPage.body.orders.some((order) => order.id === foreign), false);
  assert.equal(firstPage.body.orders.some((order) => order.id === guestWithoutClaim), false);
  assert.equal(firstPage.body.pagination.limit, 20);
  assert.equal(firstPage.body.pagination.offset, 0);
  assert.equal(firstPage.body.pagination.hasMore, false);

  const paged = await ownerClient.request("/api/customer-account/orders?limit=2&offset=1");
  assert.equal(paged.status, 200);
  assert.deepEqual(paged.body.orders.map((order) => order.id), [ownMiddle, ownOldest]);
  assert.equal(paged.body.pagination.hasMore, false);
  assert.equal(paged.body.pagination.nextOffset, null);

  const limited = await ownerClient.request("/api/customer-account/orders?limit=1");
  assert.equal(limited.status, 200);
  assert.equal(limited.body.orders.length, 1);
  assert.equal(limited.body.pagination.hasMore, true);
  assert.equal(limited.body.pagination.nextOffset, 1);

  assert.equal((await ownerClient.request("/api/customer-account/orders?limit=101")).status, 400);
  assert.equal((await ownerClient.request("/api/customer-account/orders?limit=0")).status, 400);

  const paginationCases = [
    ["", 400],
    ["   ", 400],
    ["abc", 400],
    ["-1", 400],
    ["1.5", 400],
    ["100001", 400],
    ["1e20", 400],
    ["9007199254740992", 400],
    ["Infinity", 400],
    ["0", 200],
    ["1", 200],
    ["100000", 200]
  ];
  for (const [offset, expected] of paginationCases) {
    const result = await ownerClient.request(`/api/customer-account/orders?offset=${encodeURIComponent(offset)}`);
    assert.equal(result.status, expected, `offset=${JSON.stringify(offset)}`);
    assert.equal(result.headers.get("cache-control"), "no-store");
  }
  assert.equal((await ownerClient.request("/api/customer-account/orders?limit=100")).status, 200);

  const detail = await ownerClient.request(`/api/customer-account/orders/${ownNewest}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.headers.get("cache-control"), "no-store");
  assert.equal(detail.body.order.id, ownNewest);
  assert.equal(detail.body.order.items[0].name, product.name);
  assert.equal(detail.body.order.totalMinor, product.priceMinor);
  assert.equal(detail.body.order.customer.name, "Order Recipient");
  assert.equal(detail.body.order.customer.address, null);
  assert.equal(detail.body.order.customer.comment, "buyer comment");
  assert.equal(Object.prototype.hasOwnProperty.call(detail.body.order.customer, "phone"), false);
  assert.equal(JSON.stringify(detail.body).includes("storeId"), false);
  assert.equal(JSON.stringify(detail.body).includes("customerId"), false);

  const foreignDetail = await ownerClient.request(`/api/customer-account/orders/${foreign}`);
  assert.equal(foreignDetail.status, 404);
  assert.equal(foreignDetail.headers.get("cache-control"), "no-store");
  const guestDetail = await ownerClient.request(`/api/customer-account/orders/${guestWithoutClaim}`);
  assert.equal(guestDetail.status, 404);
  assert.equal(guestDetail.headers.get("cache-control"), "no-store");
  const missingDetail = await ownerClient.request(`/api/customer-account/orders/${crypto.randomUUID()}`);
  assert.equal(missingDetail.status, 404);
  assert.equal(missingDetail.headers.get("cache-control"), "no-store");
  const unauthenticatedDetail = await new TestHttpClient(app.base).request(`/api/customer-account/orders/${ownNewest}`);
  assert.equal(unauthenticatedDetail.status, 401);
  assert.equal(unauthenticatedDetail.headers.get("cache-control"), "no-store");

  const staff = new TestHttpClient(app.base);
  assert.equal((await staff.login(owner.email, owner.password)).status, 200);
  const staffList = await staff.request("/api/customer-account/orders");
  assert.equal(staffList.status, 401);
  assert.equal(staffList.headers.get("cache-control"), "no-store");
  const staffDetail = await staff.request(`/api/customer-account/orders/${ownNewest}`);
  assert.equal(staffDetail.status, 401);
  assert.equal(staffDetail.headers.get("cache-control"), "no-store");

  const ignoredCustomerId = await ownerClient.request(`/api/customer-account/orders?customerId=${foreignAccount.id}`, {
    headers: { "X-Customer-Id": foreignAccount.id }
  });
  assert.equal(ignoredCustomerId.status, 200);
  assert.equal(ignoredCustomerId.body.orders.some((order) => order.id === foreign), false);
});


test("invalid pagination is rejected before the order query", async () => {
  const account = await createBuyerAccount();
  const client = new TestHttpClient(app.base);
  assert.equal((await loginBuyer(client, account)).status, 200);
  await admin.query("BEGIN");
  await admin.query("LOCK TABLE public.customer_order_claims IN ACCESS EXCLUSIVE MODE");
  try {
    const result = await Promise.race([
      client.request("/api/customer-account/orders?offset=100001"),
      new Promise((resolve) => setTimeout(() => resolve({ timeout: true }), 1500))
    ]);
    assert.equal(result.timeout, undefined, "invalid offset reached the order query");
    assert.equal(result.status, 400);
    assert.equal(result.headers.get("cache-control"), "no-store");
  } finally {
    await admin.query("ROLLBACK");
  }
});

test("authenticated checkout uses the session identity, claims the order, and appears in the account", async () => {
  const account = await createBuyerAccount();
  const foreign = await createBuyerAccount();
  const client = new TestHttpClient(app.base);
  assert.equal((await loginBuyer(client, account)).status, 200);
  const cartToken = await cartWithProduct();
  const key = fx.uid("buyer-http-order");
  const body = {
    customer: {
      name: "Tampered Client Buyer",
      phone: foreign.phone,
      address: "Tampered street, 1",
      method: "pickup",
      payment: "QR",
      comment: "authenticated checkout"
    },
    expectedTotalMinor: product.priceMinor,
    buyerCustomerId: foreign.id,
    customerId: foreign.id
  };
  const first = await client.request("/api/orders", {
    method: "POST",
    headers: { "X-Cart-Token": cartToken, "Idempotency-Key": key },
    body
  });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  assert.equal(first.body.order.customer.name, "Account Display Name");
  assert.equal(first.body.order.customer.phone, account.phone);
  assert.equal(first.body.order.customer.comment, "authenticated checkout");
  const orderId = first.body.order.id;

  const row = await admin.query(
    "SELECT customer_id, customer_name, customer_phone FROM public.orders WHERE id=$1",
    [orderId]
  );
  assert.deepEqual(row.rows[0], {
    customer_id: account.id,
    customer_name: "Account Display Name",
    customer_phone: account.phone
  });
  const claim = await admin.query(
    "SELECT customer_id, claim_method FROM public.customer_order_claims WHERE order_id=$1",
    [orderId]
  );
  assert.deepEqual(claim.rows[0], { customer_id: account.id, claim_method: "session" });
  const foreignClaim = await admin.query(
    "SELECT count(*)::int AS n FROM public.customer_order_claims WHERE customer_id=$1",
    [foreign.id]
  );
  assert.equal(foreignClaim.rows[0].n, 0);

  const list = await client.request("/api/customer-account/orders");
  assert.equal(list.status, 200);
  assert.equal(list.body.orders.some((order) => order.id === orderId), true);
  const detail = await client.request("/api/customer-account/orders/" + orderId);
  assert.equal(detail.status, 200, JSON.stringify(detail.body));
  assert.equal(detail.body.order.id, orderId);

  const replay = await client.request("/api/orders", {
    method: "POST",
    headers: { "X-Cart-Token": cartToken, "Idempotency-Key": key },
    body
  });
  assert.equal(replay.status, 201, JSON.stringify(replay.body));
  assert.equal(replay.body.order.id, orderId);
  assert.equal(replay.body.replayed, true);
  const count = await admin.query(
    "SELECT count(*)::int AS n FROM public.orders WHERE idempotency_key=$1",
    [key]
  );
  assert.equal(count.rows[0].n, 1);
});

test("buyer me exposes the legacy full name for checkout prefill fallback", async () => {
  const account = await createBuyerAccount();
  await admin.query("UPDATE public.customer_accounts SET display_name=NULL WHERE customer_id=$1", [account.id]);
  const client = new TestHttpClient(app.base);
  assert.equal((await loginBuyer(client, account)).status, 200);
  const me = await client.request("/api/customer-auth/me");
  assert.equal(me.status, 200);
  assert.equal(me.body.customer.displayName, null);
  assert.equal(me.body.fullName, "Legacy Profile Name");
});


test("authenticated checkout persists all three payment methods", async () => {
  const account = await createBuyerAccount();
  const client = new TestHttpClient(app.base);
  assert.equal((await loginBuyer(client, account)).status, 200);
  for (const [label, code] of [["Наличные", "cash"], ["Удалённая оплата", "remote"], ["QR", "qr"]]) {
    const cartToken = await cartWithProduct();
    const response = await client.request("/api/orders", {
      method: "POST",
      headers: { "X-Cart-Token": cartToken, "Idempotency-Key": fx.uid("buyer-payment-" + code) },
      body: {
        customer: {
          name: "Ignored Name",
          phone: account.phone,
          method: "pickup",
          payment: label,
          comment: "payment method " + code
        },
        expectedTotalMinor: product.priceMinor
      }
    });
    assert.equal(response.status, 201, JSON.stringify(response.body));
    assert.equal(response.body.order.paymentMethod, code);
    const saved = await admin.query("SELECT payment_method FROM public.orders WHERE id=$1", [response.body.order.id]);
    assert.equal(saved.rows[0].payment_method, code);
  }
});

test("buyer address book supports CRUD and default selection only within the owner account", async () => {
  const owner = await createBuyerAccount();
  const foreign = await createBuyerAccount();
  const ownerClient = new TestHttpClient(app.base);
  const foreignClient = new TestHttpClient(app.base);
  assert.equal((await loginBuyer(ownerClient, owner)).status, 200);
  assert.equal((await loginBuyer(foreignClient, foreign)).status, 200);

  const rejectedCity = await ownerClient.request("/api/customer-account/addresses", {
    method: "POST",
    headers: ownerClient.customerCsrfHeaders(),
    body: { label: "Другой город", city: "Алматы", street: "Абая", house: "1" }
  });
  assert.equal(rejectedCity.status, 400);
  assert.match(rejectedCity.body.error, /Сатпаев/);

  const first = await ownerClient.request("/api/customer-account/addresses", {
    method: "POST",
    headers: ownerClient.customerCsrfHeaders(),
    body: { label: "Дом", city: "Сатпаев", street: "Мангилик Ел", house: "17", apartment: "42" }
  });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  assert.equal(first.body.address.label, "Дом");
  assert.equal(first.body.address.isDefault, false);
  assert.equal(first.body.address.formattedAddress, "Сатпаев, Мангилик Ел, 17, кв. 42");

  const second = await ownerClient.request("/api/customer-account/addresses", {
    method: "POST",
    headers: ownerClient.customerCsrfHeaders(),
    body: { label: "Работа", city: "Сатпаев", street: "Абая", house: "5", isDefault: true }
  });
  assert.equal(second.status, 201, JSON.stringify(second.body));
  assert.equal(second.body.address.isDefault, true);

  const update = await ownerClient.request("/api/customer-account/addresses/" + first.body.address.id, {
    method: "PATCH",
    headers: ownerClient.customerCsrfHeaders(),
    body: { street: "Мангилик Ел, 17А", isDefault: true }
  });
  assert.equal(update.status, 200, JSON.stringify(update.body));
  assert.equal(update.body.address.street, "Мангилик Ел, 17А");
  assert.equal(update.body.address.isDefault, true);

  const list = await ownerClient.request("/api/customer-account/addresses");
  assert.equal(list.status, 200);
  assert.equal(list.body.addresses.length, 2);
  assert.equal(list.body.addresses.filter((address) => address.isDefault).length, 1);
  assert.equal(list.body.addresses.find((address) => address.isDefault).id, first.body.address.id);

  const foreignList = await foreignClient.request("/api/customer-account/addresses");
  assert.equal(foreignList.status, 200);
  assert.equal(foreignList.body.addresses.length, 0);
  const foreignUpdate = await foreignClient.request("/api/customer-account/addresses/" + first.body.address.id, {
    method: "PATCH",
    headers: foreignClient.customerCsrfHeaders(),
    body: { street: "Foreign" }
  });
  assert.equal(foreignUpdate.status, 404);
  const foreignDefault = await foreignClient.request("/api/customer-account/addresses/" + first.body.address.id + "/default", {
    method: "POST",
    headers: foreignClient.customerCsrfHeaders()
  });
  assert.equal(foreignDefault.status, 404);
  const foreignDelete = await foreignClient.request("/api/customer-account/addresses/" + first.body.address.id, {
    method: "DELETE",
    headers: foreignClient.customerCsrfHeaders()
  });
  assert.equal(foreignDelete.status, 404);

  const legacy = await admin.query(
    "INSERT INTO public.customer_addresses(customer_id,city,street,house) VALUES ($1,'Сатпаев','Legacy','1') RETURNING id",
    [owner.id]
  );
  const legacyList = await ownerClient.request("/api/customer-account/addresses");
  assert.equal(legacyList.body.addresses.some((address) => address.id === legacy.rows[0].id), false);

  const deleted = await ownerClient.request("/api/customer-account/addresses/" + first.body.address.id, {
    method: "DELETE",
    headers: ownerClient.customerCsrfHeaders()
  });
  assert.equal(deleted.status, 200);
  const afterDelete = await ownerClient.request("/api/customer-account/addresses");
  assert.equal(afterDelete.body.addresses.some((address) => address.id === first.body.address.id), false);
  assert.equal(afterDelete.body.addresses.some((address) => address.id === second.body.address.id), true);
});
