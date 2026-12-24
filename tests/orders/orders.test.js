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
let manager;
let support;
let category;
let product;
let customer;
const createdOrderIds = [];
const createdCartTokens = [];

async function loginAs(user) {
  const client = new TestHttpClient(app.base);
  const result = await client.login(user.email, user.password);
  assert.equal(result.status, 200);
  return client;
}

async function cartWithProduct(productLegacyId, quantity = 1) {
  const client = new TestHttpClient(app.base);
  const cart = await client.request("/api/cart", { method: "POST", body: {} });
  assert.equal(cart.status, 201);
  const cartToken = cart.body.cartToken;
  createdCartTokens.push(cartToken);
  const variant = await admin.query(
    `SELECT v.id FROM public.product_variants v
       JOIN public.products p ON p.id=v.product_id AND p.store_id=v.store_id
      WHERE p.legacy_id=$1 AND v.is_default LIMIT 1`,
    [productLegacyId]
  );
  assert.ok(variant.rows[0], "cart fixture must have a default variant");
  const added = await client.request("/api/cart/items", {
    method: "POST",
    headers: { "X-Cart-Token": cartToken },
    body: { productId: productLegacyId, variantId: variant.rows[0].id, quantity }
  });
  assert.equal(added.status, 200, JSON.stringify(added.body));
  return { client, cartToken };
}

function orderBody(overrides = {}) {
  return {
    customer: {
      name: customer.name,
      phone: customer.phone,
      address: "Synthetic test address, Satpayev",
      method: "delivery",
      payment: "QR",
      comment: "synthetic test order"
    },
    deliveryDate: "2099-01-01",
    deliveryWindowStart: "2099-01-01T04:00:00.000Z",
    deliveryWindowEnd: "2099-01-01T06:00:00.000Z",
    ...overrides
  };
}

function sensitiveOrderValues(info) {
  const order = info.order;
  return {
    name: order.customer.name,
    phone: order.customer.phone,
    address: order.customer.address,
    comment: order.customer.comment,
    orderNumber: order.number,
    total: String(order.totalMinor),
    token: info.accessToken,
    items: order.items.map((item) => item.name)
  };
}

function assertNoOrderLeak(result, info) {
  assert.equal(result.status, 404);
  assert.ok(!result.body || !result.body.order, "order object must not be returned");
  const values = sensitiveOrderValues(info);
  for (const [label, value] of Object.entries(values)) {
    if (Array.isArray(value)) {
      for (const item of value) assert.equal(result.text.includes(String(item)), false, `${label} leaked`);
    } else if (value !== null && value !== undefined) {
      assert.equal(result.text.includes(String(value)), false, `${label} leaked`);
    }
  }
}

before(async () => {
  admin = await openAdminClient();
  await fx.resetTestFixtures(admin);
  app = await startApp();
  owner = await fx.createUser(admin, { superAdmin: true, label: "orders-owner" });
  manager = await fx.createUser(admin, { role: "manager", label: "orders-manager" });
  support = await fx.createUser(admin, { role: "support", label: "orders-support" });
  category = await fx.createCategory(admin, "orders");
  product = await fx.createProduct(admin, { categoryId: category.id, name: "Synthetic orders test product" });
  await fx.ensureProductInventory(admin, product, { onHand: 1000000 });
  customer = await fx.createCustomer(admin, { label: "orders customer" });
});

after(async () => {
  try {
    if (app) await app.stop();
    if (admin) await fx.resetTestFixtures(admin);
  } finally {
    if (admin) await admin.end().catch(() => {});
  }
});

test("cart create/add/get works", async () => {
  const { client, cartToken } = await cartWithProduct(product.legacyId, 2);
  const cart = await client.request("/api/cart", { headers: { "X-Cart-Token": cartToken } });
  assert.equal(cart.status, 200);
  assert.equal(cart.body.cart.items.length, 1);
  assert.equal(cart.body.cart.items[0].quantity, 2);
});

test("order creation calculates totals, stores item snapshot and returns an access token", async () => {
  const info = await fx.createOrderViaApi(new TestHttpClient(app.base), admin, { product, customer });
  assert.equal(info.response.status, 201, JSON.stringify(info.response.body));
  assert.ok(info.order, "order response present");
  assert.ok(info.accessToken, "access token present");
  createdOrderIds.push(info.order.id);
  createdCartTokens.push(info.cartToken);
  assert.equal(info.order.totalMinor, info.totalMinor);
  assert.equal(info.order.subtotalMinor, info.subtotalMinor);
  assert.equal(info.order.deliveryMinor, info.deliveryMinor);
  assert.equal(info.order.itemCount, 1);
  assert.equal(info.order.customer.phone, customer.phone);
  assert.equal(info.order.deliveryDate, "2099-01-01");
  assert.equal(info.order.deliveryWindowStart, "2099-01-01T04:00:00.000Z");
  assert.equal(info.order.deliveryWindowEnd, "2099-01-01T06:00:00.000Z");
  assert.equal(info.order.items[0].quantity, 1);
  assert.match(info.order.number, /^NS-\d{8}-\d{6}$/);
});

test("order creation is idempotent for the same key and rejects a conflicting request", async () => {
  const { client, cartToken } = await cartWithProduct(product.legacyId, 1);
  const key = fx.uid("idem");
  createdCartTokens.push(cartToken);
  const settings = (await admin.query("SELECT settings FROM public.stores WHERE id=$1", [fx.STORE_ID])).rows[0].settings || {};
  const subtotal = Number(product.priceMinor);
  const delivery = subtotal >= Number(settings.free_delivery_from_minor || 0) ? 0 : Number(settings.delivery_fee_minor || 0);
  const body = orderBody({ expectedTotalMinor: subtotal + delivery });
  const first = await client.request("/api/orders", {
    method: "POST",
    headers: { "X-Cart-Token": cartToken, "Idempotency-Key": key },
    body
  });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  createdOrderIds.push(first.body.order.id);
  const replay = await client.request("/api/orders", {
    method: "POST",
    headers: { "X-Cart-Token": cartToken, "Idempotency-Key": key },
    body
  });
  assert.equal(replay.status, 201);
  assert.equal(replay.body.replayed, true);
  assert.equal(replay.body.order.id, first.body.order.id);
  const conflict = await client.request("/api/orders", {
    method: "POST",
    headers: { "X-Cart-Token": cartToken, "Idempotency-Key": key },
    body: orderBody({ customer: { ...body.customer, name: "Different name" }, expectedTotalMinor: subtotal + delivery })
  });
  assert.equal(conflict.status, 409);
  const slotConflict = await client.request("/api/orders", {
    method: "POST",
    headers: { "X-Cart-Token": cartToken, "Idempotency-Key": key },
    body: orderBody({
      deliveryDate: "2099-01-02",
      deliveryWindowStart: "2099-01-02T04:00:00.000Z",
      deliveryWindowEnd: "2099-01-02T06:00:00.000Z",
      expectedTotalMinor: subtotal + delivery
    })
  });
  assert.equal(slotConflict.status, 409);
});

test("invalid order requests are rejected", async () => {
  const { client, cartToken } = await cartWithProduct(product.legacyId, 1);
  const noKey = await client.request("/api/orders", { method: "POST", headers: { "X-Cart-Token": cartToken }, body: orderBody({ expectedTotalMinor: product.priceMinor }) });
  assert.equal(noKey.status, 400);
  const badPhone = await client.request("/api/orders", {
    method: "POST",
    headers: { "X-Cart-Token": cartToken, "Idempotency-Key": fx.uid("bad-phone") },
    body: orderBody({ customer: { ...orderBody().customer, phone: "123" } })
  });
  assert.equal(badPhone.status, 400);

  const emptyClient = new TestHttpClient(app.base);
  const emptyCart = await emptyClient.request("/api/cart", { method: "POST", body: {} });
  assert.equal(emptyCart.status, 201);
  createdCartTokens.push(emptyCart.body.cartToken);
  const empty = await emptyClient.request("/api/orders", {
    method: "POST",
    headers: { "X-Cart-Token": emptyCart.body.cartToken, "Idempotency-Key": fx.uid("empty") },
    body: orderBody({ expectedTotalMinor: 0 })
  });
  assert.equal(empty.status, 400);

  const client2 = new TestHttpClient(app.base);
  const cart2 = await client2.request("/api/cart", { method: "POST", body: {} });
  createdCartTokens.push(cart2.body.cartToken);
  const missingProduct = await client2.request("/api/cart/items", {
    method: "POST",
    headers: { "X-Cart-Token": cart2.body.cartToken },
    body: { productId: "not-a-product", variantId: product.defaultVariantId, quantity: 1 }
  });
  assert.equal(missingProduct.status, 404);
});

test("price changes require explicit confirmation and recompute the total", async () => {
  const { client, cartToken } = await cartWithProduct(product.legacyId, 1);
  const oldPrice = Number(product.priceMinor);
  const settings = (await admin.query("SELECT settings FROM public.stores WHERE id=$1", [fx.STORE_ID])).rows[0].settings || {};
  const oldDelivery = oldPrice >= Number(settings.free_delivery_from_minor || 0) ? 0 : Number(settings.delivery_fee_minor || 0);
  const newPrice = oldPrice + 100;
  await admin.query("UPDATE public.products SET base_price_minor=$1 WHERE id=$2", [newPrice, product.id]);
  await admin.query("UPDATE public.product_variants SET price_minor=$1 WHERE product_id=$2 AND variant_key='default'", [newPrice, product.id]);
  try {
    const key = fx.uid("price-change");
    const current = await client.request("/api/orders", {
      method: "POST",
      headers: { "X-Cart-Token": cartToken, "Idempotency-Key": key },
      body: orderBody({ expectedTotalMinor: oldPrice + oldDelivery })
    });
    assert.equal(current.status, 409);
    assert.equal(current.body.code, "PRICE_CHANGED");
    const newDelivery = newPrice >= Number(settings.free_delivery_from_minor || 0) ? 0 : Number(settings.delivery_fee_minor || 0);
    const accepted = await client.request("/api/orders", {
      method: "POST",
      headers: { "X-Cart-Token": cartToken, "Idempotency-Key": key },
      body: orderBody({ confirmPrice: true, expectedTotalMinor: newPrice + newDelivery })
    });
    assert.equal(accepted.status, 201, JSON.stringify(accepted.body));
    assert.equal(accepted.body.order.totalMinor, newPrice + newDelivery);
    createdOrderIds.push(accepted.body.order.id);
  } finally {
    await admin.query("UPDATE public.products SET base_price_minor=$1 WHERE id=$2", [oldPrice, product.id]);
    await admin.query("UPDATE public.product_variants SET price_minor=$1 WHERE product_id=$2 AND variant_key='default'", [oldPrice, product.id]);
  }
});

test("public order lookup rejects absent, empty, blank, wrong and random tokens without PII", async () => {
  const info = await fx.createOrderViaApi(new TestHttpClient(app.base), admin, { product, customer });
  createdOrderIds.push(info.order.id);
  createdCartTokens.push(info.cartToken);
  const anonymous = new TestHttpClient(app.base);
  const path = `/api/orders/${info.order.id}`;
  const attempts = [
    ["absent", undefined],
    ["empty", ""],
    ["blank", "   "],
    ["wrong", "wrong-token"],
    ["random", crypto.randomBytes(24).toString("base64url")]
  ];
  for (const [label, value] of attempts) {
    const result = value === undefined
      ? await anonymous.request(path)
      : await anonymous.request(path, { headers: { "X-Order-Token": value } });
    assertNoOrderLeak(result, info);
    if (label !== "random") assert.equal(result.body.error, "Заказ не найден", label);
  }
  const queryToken = await anonymous.request(`${path}?x-order-token=${encodeURIComponent(info.accessToken)}`);
  assertNoOrderLeak(queryToken, info);

  const existing = await anonymous.request(path);
  const missing = await anonymous.request(`/api/orders/${crypto.randomUUID()}`);
  assertNoOrderLeak(existing, info);
  assertNoOrderLeak(missing, info);
  assert.equal(existing.body.error, missing.body.error);
  assert.equal(existing.body.request_id === undefined, false);

  const wrong = await anonymous.request(path, { headers: { "X-Order-Token": "wrong-token" } });
  const missingWrong = await anonymous.request(`/api/orders/${crypto.randomUUID()}`, { headers: { "X-Order-Token": "wrong-token" } });
  assertNoOrderLeak(wrong, info);
  assertNoOrderLeak(missingWrong, info);
  assert.equal(wrong.body.error, missingWrong.body.error);
  assert.equal(wrong.body.request_id === undefined, false);

  const invalidId = await anonymous.request("/api/orders/not-a-uuid");
  assertNoOrderLeak(invalidId, info);
  const invalidWithToken = await anonymous.request("/api/orders/not-a-uuid", { headers: { "X-Order-Token": "wrong-token" } });
  assertNoOrderLeak(invalidWithToken, info);
});

test("correct token still returns order data and admin order details remain authorized", async () => {
  const info = await fx.createOrderViaApi(new TestHttpClient(app.base), admin, { product, customer });
  createdOrderIds.push(info.order.id);
  createdCartTokens.push(info.cartToken);
  const anonymous = new TestHttpClient(app.base);
  const correct = await anonymous.request(`/api/orders/${info.order.id}`, {
    headers: { "X-Order-Token": info.accessToken }
  });
  assert.equal(correct.status, 200, JSON.stringify(correct.body));
  assert.equal(correct.body.order.id, info.order.id);
  assert.equal(correct.body.order.customer.phone, customer.phone);
  assert.equal(correct.body.order.items[0].name, product.name);

  const unauthenticatedAdmin = await anonymous.request(`/api/admin/orders/${info.order.id}`);
  assert.equal(unauthenticatedAdmin.status, 401);
  assert.equal(unauthenticatedAdmin.text.includes(customer.phone), false);
  const unauthenticatedRevoke = await anonymous.request(`/api/admin/orders/${info.order.id}/revoke-token`, { method: "POST" });
  assert.equal(unauthenticatedRevoke.status, 401);
  assert.equal(unauthenticatedRevoke.text.includes(customer.phone), false);

  const ownerClient = await loginAs(owner);
  const list = await ownerClient.request("/api/admin/orders");
  assert.equal(list.status, 200);
  assert.ok(list.body.orders.some((order) => order.id === info.order.id));
  const detail = await ownerClient.request(`/api/admin/orders/${info.order.id}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.body.order.id, info.order.id);
  const supportClient = await loginAs(support);
  assert.equal((await supportClient.request(`/api/admin/orders/${info.order.id}`)).status, 200);

  assert.equal(app.output().includes(info.accessToken), false, "order token must not be logged");
  assert.equal(app.output().includes(customer.phone), false, "customer phone must not be logged");
});

test("a token for one order cannot authorize another order", async () => {
  const first = await fx.createOrderViaApi(new TestHttpClient(app.base), admin, { product, customer });
  const second = await fx.createOrderViaApi(new TestHttpClient(app.base), admin, { product, customer });
  createdOrderIds.push(first.order.id, second.order.id);
  createdCartTokens.push(first.cartToken, second.cartToken);
  const anonymous = new TestHttpClient(app.base);
  const crossed = await anonymous.request(`/api/orders/${second.order.id}`, {
    headers: { "X-Order-Token": first.accessToken }
  });
  assertNoOrderLeak(crossed, second);
});

test("expired and revoked order tokens are rejected", async () => {
  const info = await fx.createOrderViaApi(new TestHttpClient(app.base), admin, { product, customer });
  createdOrderIds.push(info.order.id);
  createdCartTokens.push(info.cartToken);
  const anonymous = new TestHttpClient(app.base);
  const path = `/api/orders/${info.order.id}`;
  assert.equal((await anonymous.request(path, { headers: { "X-Order-Token": info.accessToken } })).status, 200);

  await admin.query("UPDATE public.orders SET public_token_expires_at=now() - interval '1 day' WHERE id=$1", [info.order.id]);
  assertNoOrderLeak(await anonymous.request(path, { headers: { "X-Order-Token": info.accessToken } }), info);

  await admin.query("UPDATE public.orders SET public_token_expires_at=now() + interval '1 day', public_token_revoked_at=now() WHERE id=$1", [info.order.id]);
  assertNoOrderLeak(await anonymous.request(path, { headers: { "X-Order-Token": info.accessToken } }), info);
});

test("cart and checkout input validation rejects SQL-injection-like identifiers", async () => {
  const client = new TestHttpClient(app.base);
  const cart = await client.request("/api/cart", { method: "POST", body: {} });
  createdCartTokens.push(cart.body.cartToken);
  const result = await client.request("/api/cart/items", {
    method: "POST",
    headers: { "X-Cart-Token": cart.body.cartToken },
    body: { productId: "' OR 1=1 --", variantId: product.defaultVariantId, quantity: 1 }
  });
  assert.equal(result.status, 404);
});


test("guest checkout persists all three payment methods", async () => {
  for (const [label, code] of [["Наличные", "cash"], ["Удалённая оплата", "remote"], ["QR", "qr"]]) {
    const { client, cartToken } = await cartWithProduct(product.legacyId, 1);
    const response = await client.request("/api/orders", {
      method: "POST",
      headers: { "X-Cart-Token": cartToken, "Idempotency-Key": fx.uid("guest-payment-" + code) },
      body: {
        customer: {
          name: customer.name,
          phone: customer.phone,
          method: "pickup",
          payment: label,
          comment: "guest payment method " + code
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

test("delivery slot endpoint returns approved windows and hides past dates", async () => {
  const client = new TestHttpClient(app.base);
  const future = await client.request("/api/delivery-slots?date=2099-01-01");
  assert.equal(future.status, 200);
  assert.deepEqual(future.body.slots.map((slot) => slot.label), [
    "09:00–11:00", "11:00–13:00", "13:00–15:00",
    "15:00–17:00", "17:00–19:00", "19:00–21:00"
  ]);
  const past = await client.request("/api/delivery-slots?date=2020-01-01");
  assert.equal(past.status, 200);
  assert.equal(past.body.slots.length, 0);
  const invalid = await client.request("/api/delivery-slots?date=not-a-date");
  assert.equal(invalid.status, 400);
});

test("delivery requires an approved scheduled window and pickup does not", async () => {
  const pastCart = await cartWithProduct(product.legacyId, 1);
  const past = await pastCart.client.request("/api/orders", {
    method: "POST",
    headers: { "X-Cart-Token": pastCart.cartToken, "Idempotency-Key": fx.uid("delivery-past") },
    body: orderBody({
      deliveryDate: "2020-01-01",
      deliveryWindowStart: "2020-01-01T04:00:00.000Z",
      deliveryWindowEnd: "2020-01-01T06:00:00.000Z"
    })
  });
  assert.equal(past.status, 400, JSON.stringify(past.body));

  const outOfHoursCart = await cartWithProduct(product.legacyId, 1);
  const outOfHours = await outOfHoursCart.client.request("/api/orders", {
    method: "POST",
    headers: { "X-Cart-Token": outOfHoursCart.cartToken, "Idempotency-Key": fx.uid("delivery-hours") },
    body: orderBody({
      deliveryDate: "2099-01-01",
      deliveryWindowStart: "2099-01-01T01:00:00.000Z",
      deliveryWindowEnd: "2099-01-01T03:00:00.000Z"
    })
  });
  assert.equal(outOfHours.status, 400, JSON.stringify(outOfHours.body));

  const pickupCart = await cartWithProduct(product.legacyId, 1);
  const pickup = await pickupCart.client.request("/api/orders", {
    method: "POST",
    headers: { "X-Cart-Token": pickupCart.cartToken, "Idempotency-Key": fx.uid("delivery-pickup-no-window") },
    body: orderBody({
      customer: { ...orderBody().customer, method: "pickup", address: "" },
      deliveryDate: "",
      deliveryWindowStart: "",
      deliveryWindowEnd: "",
      expectedTotalMinor: product.priceMinor
    })
  });
  assert.equal(pickup.status, 201, JSON.stringify(pickup.body));
});

test("delivery accepts Satpayev, rejects other cities and leaves pickup unchanged", async () => {
  const city = "Сатпаев";
  const satpayevCart = await cartWithProduct(product.legacyId, 1);
  const accepted = await satpayevCart.client.request("/api/orders", {
    method: "POST",
    headers: { "X-Cart-Token": satpayevCart.cartToken, "Idempotency-Key": fx.uid("delivery-zone") },
    body: orderBody({
      customer: {
        ...orderBody().customer,
        city,
        address: "мкр. 4, дом 1",
        method: "delivery"
      },
      expectedTotalMinor: product.priceMinor + 99000
    })
  });
  assert.equal(accepted.status, 201, JSON.stringify(accepted.body));

  const otherCart = await cartWithProduct(product.legacyId, 1);
  const rejected = await otherCart.client.request("/api/orders", {
    method: "POST",
    headers: { "X-Cart-Token": otherCart.cartToken, "Idempotency-Key": fx.uid("delivery-zone-other") },
    body: orderBody({
      customer: {
        ...orderBody().customer,
        city: "Алматы",
        address: "Абая, 1",
        method: "delivery"
      }
    })
  });
  assert.equal(rejected.status, 400, JSON.stringify(rejected.body));
  assert.match(rejected.body.error, /Сатпаев/);

  const pickupCart = await cartWithProduct(product.legacyId, 1);
  const pickup = await pickupCart.client.request("/api/orders", {
    method: "POST",
    headers: { "X-Cart-Token": pickupCart.cartToken, "Idempotency-Key": fx.uid("delivery-zone-pickup") },
    body: orderBody({
      customer: {
        ...orderBody().customer,
        city: "Алматы",
        address: "Абая, 1",
        method: "pickup"
      },
      expectedTotalMinor: product.priceMinor
    })
  });
  assert.equal(pickup.status, 201, JSON.stringify(pickup.body));
});

test("admin order list paginates and reports totals beyond the first 200 orders", async () => {
  const prefix = "page-test-" + crypto.randomUUID();
  const bulk = await admin.query(
    `INSERT INTO public.orders(
       store_id,order_number,customer_id,fulfillment_type,locale,currency,
       subtotal_minor,discount_minor,delivery_minor,total_minor,item_count,
       customer_name,customer_phone,delivery_address,idempotency_key,
       delivery_date,delivery_window_start,delivery_window_end)
     SELECT $1, $2 || '-' || lpad(g::text,4,'0'), $3, 'delivery','ru','KZT',
            1000,0,0,1000,0,$4,$5,'{"address":"Bulk pagination address"}'::jsonb,
            $2 || '-key-' || lpad(g::text,4,'0'), DATE '2099-01-06',
            TIMESTAMP '2099-01-06 09:00' AT TIME ZONE 'Asia/Almaty',
            TIMESTAMP '2099-01-06 11:00' AT TIME ZONE 'Asia/Almaty'
       FROM generate_series(1,205) AS g
     RETURNING id`,
    [fx.STORE_ID, prefix, customer.id, customer.name, customer.phone]
  );
  const client = await loginAs(owner);
  const first = await client.request("/api/admin/orders?limit=200&offset=0");
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.orders.length, 200);
  assert.equal(first.body.limit, 200);
  assert.equal(first.body.offset, 0);
  assert.ok(first.body.total >= first.body.orders.length);
  assert.equal(first.body.hasMore, true);
  const second = await client.request("/api/admin/orders?limit=200&offset=200");
  assert.equal(second.status, 200, JSON.stringify(second.body));
  assert.equal(second.body.offset, 200);
  assert.ok(second.body.orders.length >= 5);
  assert.equal(second.body.orders.some((order) => bulk.rows.some((row) => row.id === order.id)), true);
  const firstIds = new Set(first.body.orders.map((order) => order.id));
  assert.equal(second.body.orders.some((order) => firstIds.has(order.id)), false);
});
