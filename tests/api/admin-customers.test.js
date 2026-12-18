"use strict";

const { before, after, test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

const { startApp } = require("../support/app-server");
const { openAdminClient } = require("../support/test-db");
const { TestHttpClient } = require("../support/http");
const fx = require("../support/fixtures");

let app;
let admin;
let owner;
let catalogRole;
let registered;
let suspended;
let guest;
let legacy;

async function loginAs(user) {
  const client = new TestHttpClient(app.base);
  const result = await client.login(user.email, user.password);
  assert.equal(result.status, 200);
  return client;
}

async function addAccount(customer, displayName, status = "active") {
  await admin.query(
    `INSERT INTO public.customer_accounts
       (customer_id,password_hash,phone_verified_at,display_name,status)
     VALUES ($1,$2,now(),$3,$4)`,
    [customer.id, "synthetic-customer-account-hash", displayName, status]
  );
}

async function addOrder(customer, { status, totalMinor, placedAt, reference }) {
  const id = crypto.randomUUID();
  await admin.query(
    `INSERT INTO public.orders
       (id,store_id,order_number,customer_id,status,payment_status,fulfillment_type,locale,currency,
        subtotal_minor,discount_minor,delivery_minor,total_minor,item_count,
        customer_name,customer_phone,delivery_address,comment,idempotency_key,placed_at)
     VALUES ($1,$2,$3,$4,$5,$6,'pickup','ru','KZT',$7,0,0,$7,0,$8,$9,NULL,$10,$11,$12)`,
    [id, fx.STORE_ID, "CU-" + reference, customer.id, status,
      status === "completed" ? "paid" : "unpaid", totalMinor,
      customer.name, customer.phone, `customer-admin-${reference}`,
      `customer-admin-key-${reference}`, placedAt]
  );
  return id;
}

before(async () => {
  admin = await openAdminClient();
  await fx.resetTestFixtures(admin);
  app = await startApp();
  owner = await fx.createUser(admin, { superAdmin: true, label: "customer-admin-owner" });
  catalogRole = await fx.createUser(admin, { role: "catalog", label: "customer-admin-catalog" });

  registered = await fx.createCustomer(admin, { label: "registered customer" });
  await addAccount(registered, "Registered Display Name", "active");
  suspended = await fx.createCustomer(admin, { label: "suspended customer" });
  await addAccount(suspended, "Suspended Display Name", "suspended");
  guest = await fx.createCustomer(admin, { label: "guest customer" });

  const legacyRow = await admin.query(
    `INSERT INTO public.customers(phone,full_name,phone_normalized,phone_normalized_state)
     VALUES ($1,'Legacy Customer',NULL,'unsupported') RETURNING id,phone`,
    ["8 (701) 555-44-33"]
  );
  legacy = { id: legacyRow.rows[0].id, phone: legacyRow.rows[0].phone, name: "Legacy Customer" };

  await addOrder(registered, { status: "completed", totalMinor: 1000, placedAt: "2026-12-01T10:00:00.000Z", reference: "reg-completed-1" });
  await addOrder(registered, { status: "completed", totalMinor: 2500, placedAt: "2026-12-02T10:00:00.000Z", reference: "reg-completed-2" });
  await addOrder(registered, { status: "cancelled", totalMinor: 900, placedAt: "2026-12-03T10:00:00.000Z", reference: "reg-cancelled" });
  await addOrder(registered, { status: "pending", totalMinor: 700, placedAt: "2026-12-04T10:00:00.000Z", reference: "reg-pending" });
  await addOrder(guest, { status: "completed", totalMinor: 500, placedAt: "2026-12-05T10:00:00.000Z", reference: "guest-completed" });
});

after(async () => {
  try {
    if (app) await app.stop();
    if (admin) await fx.resetTestFixtures(admin);
  } finally {
    if (admin) await admin.end().catch(() => {});
  }
});

test("admin customer list and card aggregate orders without row fanout", async () => {
  const client = await loginAs(owner);
  const list = await client.request("/api/admin/customers?limit=100&offset=0");
  assert.equal(list.status, 200, JSON.stringify(list.body));
  assert.ok(list.body.total >= 4);
  const registeredRow = list.body.customers.find((customer) => customer.id === registered.id);
  assert.ok(registeredRow);
  assert.equal(registeredRow.type, "registered");
  assert.equal(registeredRow.accountStatus, "active");
  assert.equal(registeredRow.name, "Registered Display Name");
  assert.equal(registeredRow.ordersCount, 4);
  assert.equal(registeredRow.completedOrdersCount, 2);
  assert.equal(registeredRow.totalSpentMinor, 3500);
  assert.equal(registeredRow.lastOrderAt, "2026-12-04T10:00:00.000Z");
  const suspendedRow = list.body.customers.find((customer) => customer.id === suspended.id);
  assert.equal(suspendedRow.type, "registered");
  assert.equal(suspendedRow.accountStatus, "suspended");
  const guestRow = list.body.customers.find((customer) => customer.id === guest.id);
  assert.equal(guestRow.type, "guest");
  assert.equal(guestRow.accountStatus, null);
  assert.equal(guestRow.ordersCount, 1);
  assert.equal(guestRow.totalSpentMinor, 500);

  const detail = await client.request(`/api/admin/customers/${registered.id}`);
  assert.equal(detail.status, 200, JSON.stringify(detail.body));
  assert.equal(detail.body.customer.totalSpentMinor, 3500);
  assert.equal(detail.body.orderPagination.total, 4);
  assert.equal(detail.body.orders.length, 4);
  assert.deepEqual(detail.body.orders.map((order) => order.status), ["pending", "cancelled", "completed", "completed"]);
  assert.equal(detail.body.orders.every((order) => order.number.startsWith("CU-")), true);

  const paged = await client.request(`/api/admin/customers/${registered.id}?ordersLimit=2&ordersOffset=0`);
  assert.equal(paged.status, 200);
  assert.equal(paged.body.orders.length, 2);
  assert.equal(paged.body.orderPagination.total, 4);
  assert.equal(paged.body.orderPagination.hasMore, true);
  const secondPage = await client.request(`/api/admin/customers/${registered.id}?ordersLimit=2&ordersOffset=2`);
  assert.equal(secondPage.body.orders.length, 2);
  assert.equal(secondPage.body.orderPagination.hasMore, false);

  const raw = JSON.stringify(list.body) + JSON.stringify(detail.body);
  for (const forbidden of ["password_hash", "passwordHash", "failed_login_count", "customer_sessions", "code_hash", "ticket_hash", "session_token"]) {
    assert.equal(raw.includes(forbidden), false, forbidden);
  }
});

test("admin customer search covers names and full/partial normalized and legacy phones", async () => {
  const client = await loginAs(owner);
  const byName = await client.request("/api/admin/customers?query=registered%20display");
  assert.equal(byName.status, 200);
  assert.equal(byName.body.customers.some((customer) => customer.id === registered.id), true);

  const numericNameCustomer = await fx.createCustomer(admin, { label: "Numeric 2 Name" });
  const byNameWithDigit = await client.request("/api/admin/customers?query=" + encodeURIComponent("numeric 2 name"));
  assert.equal(byNameWithDigit.status, 200);
  assert.equal(byNameWithDigit.body.customers.some((customer) => customer.id === numericNameCustomer.id), true);
  assert.equal(byNameWithDigit.body.customers.some((customer) => customer.id === guest.id), false);

  const normalized = "+7" + registered.phone.slice(1);
  const byFullPhone = await client.request("/api/admin/customers?query=" + encodeURIComponent(normalized));
  assert.equal(byFullPhone.status, 200);
  assert.equal(byFullPhone.body.customers.some((customer) => customer.id === registered.id), true);

  const suffix = registered.phone.slice(-7);
  const byPartialPhone = await client.request("/api/admin/customers?query=" + encodeURIComponent(suffix));
  assert.equal(byPartialPhone.status, 200);
  assert.equal(byPartialPhone.body.customers.some((customer) => customer.id === registered.id), true);

  const legacyDigits = "7015554433";
  const byLegacy = await client.request("/api/admin/customers?query=" + encodeURIComponent(legacyDigits));
  assert.equal(byLegacy.status, 200);
  assert.equal(byLegacy.body.customers.some((customer) => customer.id === legacy.id), true);
  const byLegacyFullNormalized = await client.request("/api/admin/customers?query=" + encodeURIComponent("+7 (701) 555-44-33"));
  assert.equal(byLegacyFullNormalized.status, 200);
  assert.equal(byLegacyFullNormalized.body.customers.some((customer) => customer.id === legacy.id), true);

  const page = await client.request("/api/admin/customers?limit=1&offset=0");
  assert.equal(page.status, 200);
  assert.equal(page.body.customers.length, 1);
  assert.equal(page.body.limit, 1);
  assert.equal(page.body.offset, 0);
  assert.equal(page.body.hasMore, true);
  const second = await client.request("/api/admin/customers?limit=1&offset=1");
  assert.equal(second.status, 200);
  assert.equal(second.body.customers.length, 1);
  assert.notEqual(second.body.customers[0].id, page.body.customers[0].id);
});

test("admin customer endpoints require customers.read and report missing customers", async () => {
  const anonymous = new TestHttpClient(app.base);
  assert.equal((await anonymous.request("/api/admin/customers")).status, 401);

  const catalogClient = await loginAs(catalogRole);
  assert.equal((await catalogClient.request("/api/admin/customers")).status, 403);
  assert.equal((await catalogClient.request(`/api/admin/customers/${registered.id}`)).status, 403);

  const ownerClient = await loginAs(owner);
  assert.equal((await ownerClient.request("/api/admin/customers/" + crypto.randomUUID())).status, 404);
});
