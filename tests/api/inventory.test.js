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
let reader;
let category;
let configured;
let unconfigured;
let configuredVariantId;
let unconfiguredVariantId;
let readerRoleId;

async function loginAs(user) {
  const client = new TestHttpClient(app.base);
  const result = await client.login(user.email, user.password);
  assert.equal(result.status, 200);
  return client;
}

before(async () => {
  admin = await openAdminClient();
  await fx.resetTestFixtures(admin);
  app = await startApp();
  owner = await fx.createUser(admin, { superAdmin: true, label: "inventory-owner" });
  manager = await fx.createUser(admin, { role: "manager", label: "inventory-manager" });
  support = await fx.createUser(admin, { role: "support", label: "inventory-support" });
  category = await fx.createCategory(admin, "inventory");
  configured = await fx.createProduct(admin, { categoryId: category.id, name: "Synthetic configured inventory", priceMinor: 12000 });
  unconfigured = await fx.createProduct(admin, { categoryId: category.id, name: "Synthetic unconfigured inventory", priceMinor: 13000 });

  const configuredVariant = await admin.query(
    "SELECT id FROM public.product_variants WHERE product_id=$1 AND variant_key='default'",
    [configured.id]
  );
  const unconfiguredVariant = await admin.query(
    "SELECT id FROM public.product_variants WHERE product_id=$1 AND variant_key='default'",
    [unconfigured.id]
  );
  configuredVariantId = configuredVariant.rows[0].id;
  unconfiguredVariantId = unconfiguredVariant.rows[0].id;

  await admin.query(
    "INSERT INTO public.store_inventory(store_id, variant_id, on_hand, reserved, safety_stock) VALUES ($1,$2,$3,$4,$5)",
    [fx.STORE_ID, configuredVariantId, 12.345, 2.1, 1.2]
  );
  await admin.query(
    `INSERT INTO public.inventory_movements(store_id, variant_id, movement_type, on_hand_delta, reserved_delta,
       reason, actor_user_id, idempotency_key, created_at)
     VALUES ($1,$2,'receipt',$3,0,$4,$5,$6,now() - interval '2 minutes')`,
    [fx.STORE_ID, configuredVariantId, 12.345, "Synthetic receipt", owner.id, "phase332-" + crypto.randomUUID()]
  );
  await admin.query(
    `INSERT INTO public.inventory_movements(store_id, variant_id, movement_type, on_hand_delta, reserved_delta,
       reason, actor_user_id, idempotency_key, created_at)
     VALUES ($1,$2,'reservation',0,$3,$4,$5,$6,now() - interval '1 minute')`,
    [fx.STORE_ID, configuredVariantId, 2.1, "Synthetic reservation", owner.id, "phase332-" + crypto.randomUUID()]
  );

  const roleCode = "phase332-product-reader-" + crypto.randomUUID().slice(0, 8);
  readerRoleId = (await admin.query(
    "INSERT INTO public.roles(code, name, is_system) VALUES ($1,$2,false) RETURNING id",
    [roleCode, "Synthetic product reader without inventory"]
  )).rows[0].id;
  await admin.query(
    "INSERT INTO public.role_permissions(role_id, permission_id) SELECT $1, id FROM public.permissions WHERE code='products.read'",
    [readerRoleId]
  );
  reader = await fx.createUser(admin, { role: roleCode, label: "inventory-reader" });
});

after(async () => {
  try {
    if (app) await app.stop();
    if (admin) {
      await fx.resetTestFixtures(admin);
      if (readerRoleId) {
        await admin.query("DELETE FROM public.role_permissions WHERE role_id=$1", [readerRoleId]);
        await admin.query("DELETE FROM public.roles WHERE id=$1", [readerRoleId]);
      }
    }
  } finally {
    if (admin) await admin.end().catch(() => {});
  }
});

test("admin product listing exposes read-only inventory fields when permitted", async () => {
  const client = await loginAs(manager);
  const result = await client.request("/api/admin/products");
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.inventoryAccess, true);
  assert.equal(result.body.inventoryAdjustAccess, true);
  const configuredItem = result.body.products.find((item) => item.id === configured.legacyId);
  assert.ok(configuredItem);
  assert.equal(configuredItem.variantId, configuredVariantId);
  assert.equal(configuredItem.inventoryConfigured, true);
  assert.equal(configuredItem.onHand, 12.345);
  assert.equal(configuredItem.reserved, 2.1);
  assert.equal(configuredItem.safetyStock, 1.2);
  assert.equal(configuredItem.available, 9.045);
  assert.equal(configuredItem.inventoryVersion, 0);

  const unconfiguredItem = result.body.products.find((item) => item.id === unconfigured.legacyId);
  assert.ok(unconfiguredItem);
  assert.equal(unconfiguredItem.variantId, unconfiguredVariantId);
  assert.equal(unconfiguredItem.inventoryConfigured, false);
  assert.equal(unconfiguredItem.onHand, null);
  assert.equal(unconfiguredItem.reserved, null);
  assert.equal(unconfiguredItem.safetyStock, null);
  assert.equal(unconfiguredItem.available, null);
  assert.equal(unconfiguredItem.inventoryVersion, null);

  const autoCreated = await admin.query(
    "SELECT count(*)::int AS n FROM public.store_inventory WHERE store_id=$1 AND variant_id=$2",
    [fx.STORE_ID, unconfiguredVariantId]
  );
  assert.equal(autoCreated.rows[0].n, 0);
});

test("admin product reader without inventory.read does not receive inventory fields", async () => {
  const client = await loginAs(reader);
  const result = await client.request("/api/admin/products");
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.inventoryAccess, false);
  assert.equal(result.body.inventoryAdjustAccess, false);
  const item = result.body.products.find((product) => product.id === configured.legacyId);
  assert.ok(item);
  assert.equal(Object.prototype.hasOwnProperty.call(item, "inventoryConfigured"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(item, "onHand"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(item, "available"), false);

  const history = await client.request("/api/admin/inventory/movements?variantId=" + encodeURIComponent(configuredVariantId));
  assert.equal(history.status, 403);
  const supportHistory = await (await loginAs(support)).request("/api/admin/inventory/movements?variantId=" + encodeURIComponent(configuredVariantId));
  assert.equal(supportHistory.status, 403);
});

test("inventory movement history is store-scoped, variant-filtered and limited", async () => {
  const client = await loginAs(manager);
  const newest = await client.request(
    "/api/admin/inventory/movements?variantId=" + encodeURIComponent(configuredVariantId) + "&limit=1"
  );
  assert.equal(newest.status, 200, JSON.stringify(newest.body));
  assert.equal(newest.body.variantId, configuredVariantId);
  assert.equal(newest.body.limit, 1);
  assert.equal(newest.body.movements.length, 1);
  assert.equal(newest.body.movements[0].movementType, "reservation");
  assert.equal(newest.body.movements[0].reservedDelta, 2.1);
  assert.equal(newest.body.movements[0].reason, "Synthetic reservation");

  const all = await client.request(
    "/api/admin/inventory/movements?variantId=" + encodeURIComponent(configuredVariantId) + "&limit=50"
  );
  assert.equal(all.status, 200);
  assert.deepEqual(all.body.movements.map((movement) => movement.movementType), ["reservation", "receipt"]);
  assert.equal(all.body.movements[1].onHandDelta, 12.345);

  const empty = await client.request(
    "/api/admin/inventory/movements?variantId=" + encodeURIComponent(unconfiguredVariantId)
  );
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.body.movements, []);
  const stillMissing = await admin.query(
    "SELECT count(*)::int AS n FROM public.store_inventory WHERE store_id=$1 AND variant_id=$2",
    [fx.STORE_ID, unconfiguredVariantId]
  );
  assert.equal(stillMissing.rows[0].n, 0);

  assert.equal((await client.request("/api/admin/inventory/movements")).status, 400);
  assert.equal((await client.request("/api/admin/inventory/movements?variantId=bad-uuid")).status, 400);
  assert.equal((await client.request("/api/admin/inventory/movements?variantId=" + encodeURIComponent(configuredVariantId) + "&limit=0")).status, 400);
  assert.equal((await client.request("/api/admin/inventory/movements?variantId=" + encodeURIComponent(configuredVariantId) + "&limit=101")).status, 400);
  assert.equal((await client.request("/api/admin/inventory/movements?variantId=" + crypto.randomUUID())).status, 404);
});
