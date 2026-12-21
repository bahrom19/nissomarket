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
let manager;
let support;
let catalogUser;
let managerStore2;
let category;
let store2Id;
let kztActive;
let kztDraft;
let usdArchived;
let usdActive;
let unconfiguredActive;
let unconfiguredDraft;
let nonDefaultProduct;
let store2Product;

async function loginAs(user) {
  const client = new TestHttpClient(app.base);
  const result = await client.login(user.email, user.password);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  return client;
}

async function createInventoryProduct(name, { onHand = 10, reserved = 2, safetyStock = 1, priceMinor = 10000, currency = "KZT", status = "active", compareAt = null } = {}) {
  const product = await fx.createProduct(admin, { categoryId: category.id, name, priceMinor });
  const variantId = (await admin.query(
    "SELECT id FROM public.product_variants WHERE store_id=$1 AND product_id=$2 AND variant_key='default'",
    [fx.STORE_ID, product.id]
  )).rows[0].id;
  await admin.query(
    "INSERT INTO public.store_inventory(store_id,variant_id,on_hand,reserved,safety_stock) VALUES ($1,$2,$3,$4,$5)",
    [fx.STORE_ID, variantId, onHand, reserved, safetyStock]
  );
  await admin.query(
    "UPDATE public.products SET status=$3, currency=$4, base_price_minor=$5, compare_at_price_minor=$6 WHERE id=$1 AND store_id=$2",
    [product.id, fx.STORE_ID, status, currency, priceMinor, compareAt]
  );
  return { ...product, variantId, status, currency, priceMinor };
}

async function snapshot() {
  const inventory = await admin.query(
    "SELECT count(*)::int AS n, coalesce(sum(on_hand),0) AS on_hand, coalesce(sum(reserved),0) AS reserved, coalesce(sum(version),0) AS version FROM public.store_inventory WHERE store_id=$1",
    [fx.STORE_ID]
  );
  const movements = await admin.query(
    "SELECT count(*)::int AS n, coalesce(sum(on_hand_delta),0) AS on_hand, coalesce(sum(reserved_delta),0) AS reserved FROM public.inventory_movements WHERE store_id=$1",
    [fx.STORE_ID]
  );
  const stocktakes = await admin.query("SELECT count(*)::int AS n FROM public.stocktakes WHERE store_id=$1", [fx.STORE_ID]);
  const audits = await admin.query("SELECT count(*)::int AS n FROM public.audit_logs WHERE store_id=$1", [fx.STORE_ID]);
  return {
    inventory: inventory.rows[0],
    movements: movements.rows[0],
    stocktakes: stocktakes.rows[0].n,
    audits: audits.rows[0].n
  };
}

before(async () => {
  admin = await openAdminClient();
  await fx.resetTestFixtures(admin);
  app = await startApp();
  manager = await fx.createUser(admin, { role: "manager", label: "analytics-manager" });
  support = await fx.createUser(admin, { role: "support", label: "analytics-support" });
  catalogUser = await fx.createUser(admin, { role: "catalog", label: "analytics-catalog" });
  managerStore2 = await fx.createUser(admin, { role: "manager", label: "analytics-store2" });
  category = await fx.createCategory(admin, "analytics");

  kztActive = await createInventoryProduct("Analytics KZT active", {
    onHand: 10, reserved: 2, safetyStock: 3, priceMinor: 10000, currency: "KZT", status: "active", compareAt: 999900
  });
  kztDraft = await createInventoryProduct("Analytics KZT draft", {
    onHand: 2, reserved: 1, safetyStock: 2, priceMinor: 0, currency: "KZT", status: "draft"
  });
  usdArchived = await createInventoryProduct("Analytics USD archived", {
    onHand: 0, reserved: 0, safetyStock: 0, priceMinor: 5000, currency: "USD", status: "archived"
  });
  usdActive = await createInventoryProduct("Analytics USD active", {
    onHand: 5, reserved: 0, safetyStock: 0, priceMinor: 2000, currency: "USD", status: "active"
  });
  unconfiguredActive = await fx.createProduct(admin, {
    categoryId: category.id, name: "Analytics unconfigured active", priceMinor: 1000
  });
  unconfiguredDraft = await fx.createProduct(admin, {
    categoryId: category.id, name: "Analytics unconfigured draft", priceMinor: 0
  });
  await admin.query("UPDATE public.products SET status='draft' WHERE id=$1", [unconfiguredDraft.id]);

  nonDefaultProduct = await fx.createProduct(admin, {
    categoryId: category.id, name: "Analytics non-default inventory", priceMinor: 3000
  });
  const altVariant = await admin.query(
    `INSERT INTO public.product_variants(store_id, product_id, variant_key, size_label, sku, price_minor, unit_label, is_default, is_active)
     VALUES ($1,$2,'alt','alt',$3,3000,'default',false,true) RETURNING id`,
    [fx.STORE_ID, nonDefaultProduct.id, "ANALYTICS-ALT-" + crypto.randomUUID()]
  );
  await admin.query(
    "INSERT INTO public.store_inventory(store_id,variant_id,on_hand,reserved,safety_stock) VALUES ($1,$2,4,0,0)",
    [fx.STORE_ID, altVariant.rows[0].id]
  );

  const movementTypes = [
    ["receipt", 1, 0, null],
    ["allocation", 0, 1, null],
    ["reservation", 0, 1, null],
    ["reservation_release", 0, -1, null],
    ["sale", -1, 0, null],
    ["return", 1, 0, null],
    ["adjustment", 1, 0, "test adjustment"],
    ["transfer_in", 1, 0, null],
    ["transfer_out", -1, 0, null],
    ["waste", -1, 0, "test waste"],
    ["stocktake", 1, 0, null]
  ];
  for (let index = 0; index < movementTypes.length; index += 1) {
    const [type, onHand, reserved, reason] = movementTypes[index];
    await admin.query(
      `INSERT INTO public.inventory_movements(store_id, variant_id, movement_type, on_hand_delta, reserved_delta, reason, created_at)
       VALUES ($1,$2,$3,$4,$5,$6, now() - (($7)::int * interval '1 second'))`,
      [fx.STORE_ID, kztActive.variantId, type, onHand, reserved, reason, index + 1]
    );
  }
  await admin.query(
    `INSERT INTO public.inventory_movements(store_id, variant_id, movement_type, on_hand_delta, reserved_delta, reason, created_at)
     SELECT $1, $2, 'receipt', 1, 0, 'bulk ' || series, now() - ((1000 + series)::int * interval '1 second')
       FROM generate_series(1, 120) AS series`,
    [fx.STORE_ID, kztActive.variantId]
  );

  store2Id = crypto.randomUUID();
  await admin.query(
    "INSERT INTO public.stores(id, code, name, city, address) VALUES ($1,$2,$3,'Satpayev','Synthetic address')",
    [store2Id, "analytics-store2-" + crypto.randomUUID().slice(0, 8), "Analytics store 2"]
  );
  const roleId = (await admin.query("SELECT id FROM public.roles WHERE code='manager'")).rows[0].id;
  await admin.query("DELETE FROM public.user_store_roles WHERE user_id=$1", [managerStore2.id]);
  await admin.query("INSERT INTO public.user_store_roles(user_id, store_id, role_id) VALUES ($1,$2,$3)", [managerStore2.id, store2Id, roleId]);
  const store2Category = crypto.randomUUID();
  await admin.query(
    "INSERT INTO public.categories(id, store_id, code, sort_order, is_active) VALUES ($1,$2,$3,0,true)",
    [store2Category, store2Id, "analytics-store2"]
  );
  const legacyId = "analytics-store2-product-" + crypto.randomUUID();
  const stored = await admin.query(
    `INSERT INTO public.products(id, store_id, category_id, legacy_id, status, sale_unit, package_label,
       base_price_minor, currency, metadata)
     VALUES ($1,$2,$3,$4,'active','piece','1 кг',50000,'KZT','{}'::jsonb) RETURNING id`,
    [crypto.randomUUID(), store2Id, store2Category, legacyId]
  );
  const store2Variant = await admin.query(
    `INSERT INTO public.product_variants(store_id, product_id, variant_key, size_label, sku, price_minor, unit_label, is_default, is_active)
     VALUES ($1,$2,'default','1 кг',$3,50000,'1 кг',true,true) RETURNING id`,
    [store2Id, stored.rows[0].id, "LEGACY-" + legacyId]
  );
  await admin.query(
    "INSERT INTO public.store_inventory(store_id,variant_id,on_hand,reserved,safety_stock) VALUES ($1,$2,100,0,0)",
    [store2Id, store2Variant.rows[0].id]
  );
  await admin.query(
    "INSERT INTO public.inventory_movements(store_id, variant_id, movement_type, on_hand_delta, reserved_delta, reason, created_at) VALUES ($1,$2,'receipt',5,0,'store2 receipt',now())",
    [store2Id, store2Variant.rows[0].id]
  );
  store2Product = { id: stored.rows[0].id, legacyId, variantId: store2Variant.rows[0].id };
});

after(async () => {
  try {
    if (app) await app.stop();
    if (admin) {
      await fx.resetTestFixtures(admin);
      if (store2Id) await admin.query("DELETE FROM public.stores WHERE id=$1", [store2Id]);
    }
  } finally {
    if (admin) await admin.end().catch(() => {});
  }
});

test("analytics summary, low stock, valuation, movements and unconfigured products are accurate", async () => {
  const client = await loginAs(manager);
  const before = await snapshot();
  const response = await client.request("/api/admin/inventory/analytics");
  assert.equal(response.status, 200, JSON.stringify(response.body));
  const data = response.body;
  assert.ok(data.generatedAt);
  assert.deepEqual(data.summary, {
    configuredProducts: 4,
    totalOnHand: 17,
    available: 9,
    reserved: 3,
    safetyStock: 5,
    lowStockCount: 2,
    unconfiguredCount: 3
  });
  assert.equal(data.lowStock.length, 2);
  assert.deepEqual(data.lowStock.map((item) => ({ productId: item.productId, available: item.available, status: item.status })), [
    { productId: kztDraft.legacyId, available: -1, status: "draft" },
    { productId: usdArchived.legacyId, available: 0, status: "archived" }
  ]);

  assert.equal(data.retailValuation.kind, "retail_estimate");
  assert.equal(data.retailValuation.notCost, true);
  assert.equal(data.retailValuation.zeroPriceProducts, 1);
  assert.deepEqual(data.retailValuation.currencies, [
    { currency: "KZT", onHandUnits: 12, retailValueMinor: 100000, zeroPriceProducts: 1 },
    { currency: "USD", onHandUnits: 5, retailValueMinor: 10000, zeroPriceProducts: 0 }
  ]);
  assert.equal(data.retailValuation.currencies.find((entry) => entry.currency === "KZT").retailValueMinor, 100000);

  assert.equal(data.recentMovements.length, 50);
  const types = new Set(data.recentMovements.map((movement) => movement.movementType));
  for (const type of ["receipt", "allocation", "reservation", "reservation_release", "sale", "return", "adjustment", "transfer_in", "transfer_out", "waste", "stocktake"]) {
    assert.ok(types.has(type), type);
  }
  assert.ok(data.recentMovements.some((movement) => movement.reason === null));
  assert.ok(data.recentMovements.every((movement) => movement.productId !== store2Product.legacyId));

  assert.equal(data.unconfiguredProducts.length, 3);
  const unconfiguredIds = new Set(data.unconfiguredProducts.map((product) => product.productId));
  assert.ok(unconfiguredIds.has(unconfiguredActive.legacyId));
  assert.ok(unconfiguredIds.has(unconfiguredDraft.legacyId));
  assert.ok(unconfiguredIds.has(nonDefaultProduct.legacyId));
  const after = await snapshot();
  assert.deepEqual(after, before);
});

test("analytics history limit is bounded and store scoped", async () => {
  const client = await loginAs(manager);
  const defaultLimit = await client.request("/api/admin/inventory/analytics");
  assert.equal(defaultLimit.status, 200);
  assert.equal(defaultLimit.body.recentMovements.length, 50);
  const maxLimit = await client.request("/api/admin/inventory/analytics?limit=100");
  assert.equal(maxLimit.status, 200);
  assert.equal(maxLimit.body.recentMovements.length, 100);
  const invalidHigh = await client.request("/api/admin/inventory/analytics?limit=101");
  assert.equal(invalidHigh.status, 400);
  const invalidZero = await client.request("/api/admin/inventory/analytics?limit=0");
  assert.equal(invalidZero.status, 400);
  const invalidText = await client.request("/api/admin/inventory/analytics?limit=abc");
  assert.equal(invalidText.status, 400);

  const store2Client = await loginAs(managerStore2);
  const store2 = await store2Client.request("/api/admin/inventory/analytics");
  assert.equal(store2.status, 200, JSON.stringify(store2.body));
  assert.equal(store2.body.summary.configuredProducts, 1);
  assert.equal(store2.body.summary.totalOnHand, 100);
  assert.equal(store2.body.recentMovements.length, 1);
  assert.equal(store2.body.recentMovements[0].reason, "store2 receipt");
  assert.equal(store2.body.recentMovements[0].productId, store2Product.legacyId);
});

test("analytics requires inventory.read and never writes", async () => {
  const managerClient = await loginAs(manager);
  const catalogClient = await loginAs(catalogUser);
  const supportClient = await loginAs(support);
  const anonymous = new TestHttpClient(app.base);
  assert.equal((await managerClient.request("/api/admin/inventory/analytics")).status, 200);
  assert.equal((await catalogClient.request("/api/admin/inventory/analytics")).status, 200);
  assert.equal((await supportClient.request("/api/admin/inventory/analytics")).status, 403);
  assert.equal((await anonymous.request("/api/admin/inventory/analytics")).status, 401);
  const before = await snapshot();
  await catalogClient.request("/api/admin/inventory/analytics?limit=100");
  const after = await snapshot();
  assert.deepEqual(after, before);
});
