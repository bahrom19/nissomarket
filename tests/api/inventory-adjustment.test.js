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
let category;
let otherStoreId;
let otherProductLegacyId;

async function loginAs(user) {
  const client = new TestHttpClient(app.base);
  const result = await client.login(user.email, user.password);
  assert.equal(result.status, 200);
  return client;
}

function idempotencyKey(prefix = "phase344") {
  return prefix + "-" + crypto.randomUUID();
}

function operationHeaders(client, key, withIdempotency = true) {
  return {
    ...client.csrfHeaders(),
    "X-Requested-With": "nissomarket-admin",
    ...(withIdempotency ? { "Idempotency-Key": key } : {})
  };
}

async function createInventoryProduct(name, { onHand = null, reserved = 0, safetyStock = 0 } = {}) {
  const product = await fx.createProduct(admin, { categoryId: category.id, name, priceMinor: 15000 });
  const variant = await admin.query(
    "SELECT id FROM public.product_variants WHERE store_id=$1 AND product_id=$2 AND variant_key='default'",
    [fx.STORE_ID, product.id]
  );
  const variantId = variant.rows[0].id;
  if (onHand !== null) {
    await admin.query(
      "INSERT INTO public.store_inventory(store_id, variant_id, on_hand, reserved, safety_stock) VALUES ($1,$2,$3,$4,$5)",
      [fx.STORE_ID, variantId, onHand, reserved, safetyStock]
    );
  }
  return { product, variantId };
}

async function operation(client, product, key, body, withIdempotency = true) {
  return client.request(
    "/api/admin/products/" + encodeURIComponent(product.legacyId) + "/inventory/operations",
    {
      method: "POST",
      headers: operationHeaders(client, key, withIdempotency),
      body
    }
  );
}

async function adjustment(client, product, key, { actualOnHand, reason, expectedVersion, withIdempotency = true }) {
  const body = { operation: "adjustment" };
  if (actualOnHand !== undefined) body.actualOnHand = actualOnHand;
  if (reason !== undefined) body.reason = reason;
  if (expectedVersion !== undefined) body.expectedVersion = expectedVersion;
  return operation(client, product, key, body, withIdempotency);
}

async function inventoryState(variantId) {
  return (await admin.query(
    `SELECT on_hand, reserved, safety_stock, version
       FROM public.store_inventory WHERE store_id=$1 AND variant_id=$2`,
    [fx.STORE_ID, variantId]
  )).rows[0] || null;
}

async function movementCount(variantId) {
  return (await admin.query(
    "SELECT count(*)::int AS n FROM public.inventory_movements WHERE store_id=$1 AND variant_id=$2",
    [fx.STORE_ID, variantId]
  )).rows[0].n;
}

before(async () => {
  admin = await openAdminClient();
  await fx.resetTestFixtures(admin);
  app = await startApp();
  manager = await fx.createUser(admin, { role: "manager", label: "adjustment-manager" });
  support = await fx.createUser(admin, { role: "support", label: "adjustment-support" });
  catalogUser = await fx.createUser(admin, { role: "catalog", label: "adjustment-catalog" });
  category = await fx.createCategory(admin, "adjustment");

  otherStoreId = crypto.randomUUID();
  const otherCategoryId = crypto.randomUUID();
  const otherProductId = crypto.randomUUID();
  otherProductLegacyId = "phase344-other-" + crypto.randomUUID();
  await admin.query(
    "INSERT INTO public.stores(id, code, name, city, address) VALUES ($1,$2,$3,'Satpayev','Synthetic address')",
    [otherStoreId, "phase344-store-" + crypto.randomUUID().slice(0, 8), "Synthetic adjustment store"]
  );
  await admin.query(
    "INSERT INTO public.categories(id, store_id, code, sort_order, is_active) VALUES ($1,$2,'phase344-other',0,true)",
    [otherCategoryId, otherStoreId]
  );
  await admin.query(
    `INSERT INTO public.products(id, store_id, category_id, legacy_id, status, sale_unit, package_label,
       base_price_minor, currency, metadata)
     VALUES ($1,$2,$3,$4,'active','piece','1 кг',10000,'KZT','{}'::jsonb)`,
    [otherProductId, otherStoreId, otherCategoryId, otherProductLegacyId]
  );
  await admin.query(
    `INSERT INTO public.product_variants(store_id, product_id, variant_key, size_label, sku, price_minor,
       unit_label, is_default, is_active)
     VALUES ($1,$2,'default','1 кг',$3,10000,'1 кг',true,true)`,
    [otherStoreId, otherProductId, "LEGACY-" + otherProductLegacyId]
  );
});

after(async () => {
  try {
    if (app) await app.stop();
    if (admin) {
      await fx.resetTestFixtures(admin);
      if (otherStoreId) await admin.query("DELETE FROM public.stores WHERE id=$1", [otherStoreId]);
    }
  } finally {
    if (admin) await admin.end().catch(() => {});
  }
});

test("adjustment increases and decreases stock while preserving reserved and safety stock", async () => {
  const { product, variantId } = await createInventoryProduct("Adjustment increase/decrease", { onHand: 5, reserved: 2, safetyStock: 1 });
  const client = await loginAs(manager);

  const increase = await adjustment(client, product, idempotencyKey(), {
    actualOnHand: 8,
    reason: "Stocktake increase",
    expectedVersion: 0
  });
  assert.equal(increase.status, 200, JSON.stringify(increase.body));
  assert.equal(increase.body.replayed, false);
  assert.equal(increase.body.inventory.onHand, 8);
  assert.equal(increase.body.inventory.reserved, 2);
  assert.equal(increase.body.inventory.safetyStock, 1);
  assert.equal(increase.body.inventory.available, 5);
  assert.equal(increase.body.inventory.inventoryVersion, 1);
  assert.equal(increase.body.movement.movementType, "adjustment");
  assert.equal(increase.body.movement.onHandDelta, 3);
  assert.equal(increase.body.movement.reservedDelta, 0);
  assert.equal(increase.body.movement.reason, "Stocktake increase");
  assert.deepEqual(await inventoryState(variantId), { on_hand: "8.000", reserved: "2.000", safety_stock: "1.000", version: 1 });

  const decrease = await adjustment(client, product, idempotencyKey(), {
    actualOnHand: 6,
    reason: "Stocktake decrease",
    expectedVersion: 1
  });
  assert.equal(decrease.status, 200, JSON.stringify(decrease.body));
  assert.equal(decrease.body.inventory.onHand, 6);
  assert.equal(decrease.body.inventory.reserved, 2);
  assert.equal(decrease.body.inventory.safetyStock, 1);
  assert.equal(decrease.body.inventory.available, 3);
  assert.equal(decrease.body.inventory.inventoryVersion, 2);
  assert.equal(decrease.body.movement.movementType, "adjustment");
  assert.equal(decrease.body.movement.onHandDelta, -2);
  assert.equal(decrease.body.movement.reason, "Stocktake decrease");
  assert.deepEqual(await inventoryState(variantId), { on_hand: "6.000", reserved: "2.000", safety_stock: "1.000", version: 2 });
  assert.equal(await movementCount(variantId), 2);
});

test("adjustment requires a non-empty reason", async () => {
  const { product, variantId } = await createInventoryProduct("Adjustment reason", { onHand: 5, reserved: 2 });
  const client = await loginAs(manager);
  const whitespace = await adjustment(client, product, idempotencyKey(), { actualOnHand: 7, reason: "   ", expectedVersion: 0 });
  assert.equal(whitespace.status, 400, JSON.stringify(whitespace.body));
  assert.equal(whitespace.body.code, "REASON_REQUIRED");
  const omitted = await adjustment(client, product, idempotencyKey(), { actualOnHand: 7, expectedVersion: 0 });
  assert.equal(omitted.status, 400);
  assert.equal(omitted.body.code, "REASON_REQUIRED");
  assert.deepEqual(await inventoryState(variantId), { on_hand: "5.000", reserved: "2.000", safety_stock: "0.000", version: 0 });
  assert.equal(await movementCount(variantId), 0);
});

test("adjustment accepts zero, rejects negative/missing actualOnHand and missing inventory", async () => {
  const zero = await createInventoryProduct("Adjustment zero", { onHand: 2, reserved: 0 });
  const missing = await createInventoryProduct("Adjustment missing inventory");
  const client = await loginAs(manager);

  const zeroResult = await adjustment(client, zero.product, idempotencyKey(), { actualOnHand: 0, reason: "Zero stock", expectedVersion: 0 });
  assert.equal(zeroResult.status, 200, JSON.stringify(zeroResult.body));
  assert.equal(zeroResult.body.inventory.onHand, 0);
  assert.equal(zeroResult.body.inventory.inventoryVersion, 1);
  assert.equal(zeroResult.body.movement.onHandDelta, -2);
  assert.deepEqual(await inventoryState(zero.variantId), { on_hand: "0.000", reserved: "0.000", safety_stock: "0.000", version: 1 });

  const negative = await adjustment(client, zero.product, idempotencyKey(), { actualOnHand: -1, reason: "Negative", expectedVersion: 1 });
  assert.equal(negative.status, 400);
  assert.equal(negative.body.code, "INVALID_ACTUAL_ON_HAND");
  const missingActual = await adjustment(client, zero.product, idempotencyKey(), { reason: "No actual", expectedVersion: 1 });
  assert.equal(missingActual.status, 400);
  assert.equal(missingActual.body.code, "INVALID_ACTUAL_ON_HAND");
  const highPrecision = await adjustment(client, zero.product, idempotencyKey(), { actualOnHand: "1.2345", reason: "Precision", expectedVersion: 1 });
  assert.equal(highPrecision.status, 400);
  assert.equal(highPrecision.body.code, "INVALID_ACTUAL_ON_HAND");

  const noInventory = await adjustment(client, missing.product, idempotencyKey(), { actualOnHand: 3, reason: "No row", expectedVersion: 0 });
  assert.equal(noInventory.status, 404, JSON.stringify(noInventory.body));
  assert.equal(noInventory.body.code, "INVENTORY_NOT_FOUND");
  assert.equal((await admin.query(
    "SELECT count(*)::int AS n FROM public.store_inventory WHERE store_id=$1 AND variant_id=$2",
    [fx.STORE_ID, missing.variantId]
  )).rows[0].n, 0);
  assert.equal(await movementCount(missing.variantId), 0);
});

test("adjustment cannot go below reserved, including an allowed boundary", async () => {
  const { product, variantId } = await createInventoryProduct("Adjustment reserved", { onHand: 10, reserved: 4, safetyStock: 2 });
  const client = await loginAs(manager);
  const below = await adjustment(client, product, idempotencyKey(), { actualOnHand: 3, reason: "Below reserve", expectedVersion: 0 });
  assert.equal(below.status, 409, JSON.stringify(below.body));
  assert.equal(below.body.code, "INVENTORY_BELOW_RESERVED");
  assert.deepEqual(await inventoryState(variantId), { on_hand: "10.000", reserved: "4.000", safety_stock: "2.000", version: 0 });
  assert.equal(await movementCount(variantId), 0);

  const boundary = await adjustment(client, product, idempotencyKey(), { actualOnHand: 4, reason: "At reserve", expectedVersion: 0 });
  assert.equal(boundary.status, 200, JSON.stringify(boundary.body));
  assert.equal(boundary.body.inventory.onHand, 4);
  assert.equal(boundary.body.inventory.reserved, 4);
  assert.equal(boundary.body.inventory.safetyStock, 2);
  assert.equal(boundary.body.inventory.available, -2);
});

test("adjustment rejects no-op and does not consume its idempotency key", async () => {
  const { product, variantId } = await createInventoryProduct("Adjustment no-op", { onHand: 10, reserved: 2 });
  const client = await loginAs(manager);
  const key = idempotencyKey("adjustment-noop");
  const noChange = await adjustment(client, product, key, { actualOnHand: 10, reason: "No change", expectedVersion: 0 });
  assert.equal(noChange.status, 400, JSON.stringify(noChange.body));
  assert.equal(noChange.body.code, "NO_STOCK_CHANGE");
  assert.deepEqual(await inventoryState(variantId), { on_hand: "10.000", reserved: "2.000", safety_stock: "0.000", version: 0 });
  assert.equal(await movementCount(variantId), 0);
  assert.equal((await admin.query(
    "SELECT count(*)::int AS n FROM public.idempotency_keys WHERE store_id=$1 AND scope='inventory' AND key=$2",
    [fx.STORE_ID, key]
  )).rows[0].n, 0);

  const retry = await adjustment(client, product, key, { actualOnHand: 9, reason: "No change", expectedVersion: 0 });
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  assert.equal(retry.body.inventory.onHand, 9);
});

test("adjustment requires expectedVersion and rejects stale versions", async () => {
  const { product, variantId } = await createInventoryProduct("Adjustment version", { onHand: 10, reserved: 2 });
  const client = await loginAs(manager);
  const required = await adjustment(client, product, idempotencyKey(), { actualOnHand: 8, reason: "Missing version" });
  assert.equal(required.status, 400, JSON.stringify(required.body));
  assert.equal(required.body.code, "EXPECTED_VERSION_REQUIRED");
  const conflict = await adjustment(client, product, idempotencyKey(), { actualOnHand: 8, reason: "Stale version", expectedVersion: 99 });
  assert.equal(conflict.status, 409, JSON.stringify(conflict.body));
  assert.equal(conflict.body.code, "INVENTORY_VERSION_CONFLICT");
  assert.deepEqual(await inventoryState(variantId), { on_hand: "10.000", reserved: "2.000", safety_stock: "0.000", version: 0 });
  assert.equal(await movementCount(variantId), 0);
});

test("two parallel adjustments with the same expectedVersion apply once", async () => {
  const { product, variantId } = await createInventoryProduct("Adjustment concurrent", { onHand: 10, reserved: 2, safetyStock: 1 });
  const client = await loginAs(manager);
  const [a, b] = await Promise.all([
    adjustment(client, product, idempotencyKey("adjustment-concurrent-a"), { actualOnHand: 8, reason: "Concurrent A", expectedVersion: 0 }),
    adjustment(client, product, idempotencyKey("adjustment-concurrent-b"), { actualOnHand: 12, reason: "Concurrent B", expectedVersion: 0 })
  ]);
  assert.deepEqual([a.status, b.status].sort(), [200, 409]);
  const conflict = a.status === 409 ? a : b;
  assert.equal(conflict.body.code, "INVENTORY_VERSION_CONFLICT");
  const state = await inventoryState(variantId);
  assert.equal(state.version, 1);
  assert.ok(state.on_hand === "8.000" || state.on_hand === "12.000");
  assert.equal(await movementCount(variantId), 1);
});

test("adjustment idempotency replays the original result and rejects a different payload", async () => {
  const { product, variantId } = await createInventoryProduct("Adjustment idempotent", { onHand: 10, reserved: 2 });
  const client = await loginAs(manager);
  const key = idempotencyKey("adjustment-replay");
  const first = await adjustment(client, product, key, { actualOnHand: 12, reason: "Original adjustment", expectedVersion: 0 });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.inventory.onHand, 12);
  const firstMovementId = first.body.movement.id;

  const later = await adjustment(client, product, idempotencyKey(), { actualOnHand: 8, reason: "Later adjustment", expectedVersion: 1 });
  assert.equal(later.status, 200, JSON.stringify(later.body));
  assert.equal(later.body.inventory.onHand, 8);

  const replay = await adjustment(client, product, key, { actualOnHand: 12, reason: "Original adjustment", expectedVersion: 0 });
  assert.equal(replay.status, 200, JSON.stringify(replay.body));
  assert.equal(replay.body.replayed, true);
  assert.equal(replay.body.movement.id, firstMovementId);
  assert.equal(replay.body.inventory.onHand, 12);
  assert.equal(replay.body.inventory.inventoryVersion, 1);
  assert.deepEqual(await inventoryState(variantId), { on_hand: "8.000", reserved: "2.000", safety_stock: "0.000", version: 2 });

  const conflict = await adjustment(client, product, key, { actualOnHand: 13, reason: "Original adjustment", expectedVersion: 0 });
  assert.equal(conflict.status, 409, JSON.stringify(conflict.body));
  assert.equal(conflict.body.code, "IDEMPOTENCY_KEY_CONFLICT");
  assert.equal(await movementCount(variantId), 2);
});

test("adjustment requires inventory.adjust and current-store product", async () => {
  const { product } = await createInventoryProduct("Adjustment permissions", { onHand: 10, reserved: 2 });
  const managerClient = await loginAs(manager);
  const supportClient = await loginAs(support);
  const catalogClient = await loginAs(catalogUser);

  const supportResult = await adjustment(supportClient, product, idempotencyKey(), { actualOnHand: 8, reason: "No permission", expectedVersion: 0 });
  assert.equal(supportResult.status, 403);
  const catalogResult = await adjustment(catalogClient, product, idempotencyKey(), { actualOnHand: 8, reason: "Read only", expectedVersion: 0 });
  assert.equal(catalogResult.status, 403);
  const noKey = await adjustment(managerClient, product, "", { actualOnHand: 8, reason: "No key", expectedVersion: 0, withIdempotency: false });
  assert.equal(noKey.status, 400);
  assert.equal(noKey.body.code, "INVALID_IDEMPOTENCY_KEY");

  const foreign = await managerClient.request(
    "/api/admin/products/" + encodeURIComponent(otherProductLegacyId) + "/inventory/operations",
    {
      method: "POST",
      headers: operationHeaders(managerClient, idempotencyKey()),
      body: { operation: "adjustment", actualOnHand: 1, reason: "Foreign", expectedVersion: 0 }
    }
  );
  assert.equal(foreign.status, 404);
});

test("adjustment rollback on movement and inventory write failure", async () => {
  const client = await loginAs(manager);

  const movementProduct = await createInventoryProduct("Adjustment rollback movement", { onHand: 10, reserved: 2, safetyStock: 1 });
  const movementKey = "phase344-force-adjustment-movement-failure";
  await admin.query(`
    CREATE OR REPLACE FUNCTION public.phase344_fail_adjustment_movement()
    RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.idempotency_key = 'phase344-force-adjustment-movement-failure' THEN
        RAISE EXCEPTION 'SYNTHETIC_ADJUSTMENT_MOVEMENT_FAILURE';
      END IF;
      RETURN NEW;
    END $$;
  `);
  await admin.query("DROP TRIGGER IF EXISTS phase344_fail_adjustment_movement_trigger ON public.inventory_movements");
  await admin.query(
    "CREATE TRIGGER phase344_fail_adjustment_movement_trigger BEFORE INSERT ON public.inventory_movements FOR EACH ROW EXECUTE FUNCTION public.phase344_fail_adjustment_movement()"
  );
  try {
    const failed = await adjustment(client, movementProduct.product, movementKey, { actualOnHand: 8, reason: "Movement failure", expectedVersion: 0 });
    assert.equal(failed.status, 500, JSON.stringify(failed.body));
    assert.deepEqual(await inventoryState(movementProduct.variantId), { on_hand: "10.000", reserved: "2.000", safety_stock: "1.000", version: 0 });
    assert.equal(await movementCount(movementProduct.variantId), 0);
    assert.equal((await admin.query(
      "SELECT count(*)::int AS n FROM public.idempotency_keys WHERE store_id=$1 AND scope='inventory' AND key=$2",
      [fx.STORE_ID, movementKey]
    )).rows[0].n, 0);
  } finally {
    await admin.query("DROP TRIGGER IF EXISTS phase344_fail_adjustment_movement_trigger ON public.inventory_movements");
    await admin.query("DROP FUNCTION IF EXISTS public.phase344_fail_adjustment_movement()");
  }

  const inventoryProduct = await createInventoryProduct("Adjustment rollback inventory", { onHand: 10, reserved: 2, safetyStock: 1 });
  const inventoryKey = idempotencyKey("adjustment-inventory-failure");
  await admin.query(`
    CREATE OR REPLACE FUNCTION public.phase344_fail_adjustment_inventory_update()
    RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF OLD.variant_id = '${inventoryProduct.variantId}'::uuid THEN
        RAISE EXCEPTION 'SYNTHETIC_ADJUSTMENT_INVENTORY_UPDATE_FAILURE';
      END IF;
      RETURN NEW;
    END $$;
  `);
  await admin.query("DROP TRIGGER IF EXISTS phase344_fail_adjustment_inventory_update_trigger ON public.store_inventory");
  await admin.query(
    "CREATE TRIGGER phase344_fail_adjustment_inventory_update_trigger BEFORE UPDATE ON public.store_inventory FOR EACH ROW EXECUTE FUNCTION public.phase344_fail_adjustment_inventory_update()"
  );
  try {
    const failed = await adjustment(client, inventoryProduct.product, inventoryKey, { actualOnHand: 8, reason: "Inventory failure", expectedVersion: 0 });
    assert.equal(failed.status, 500, JSON.stringify(failed.body));
    assert.deepEqual(await inventoryState(inventoryProduct.variantId), { on_hand: "10.000", reserved: "2.000", safety_stock: "1.000", version: 0 });
    assert.equal(await movementCount(inventoryProduct.variantId), 0);
    assert.equal((await admin.query(
      "SELECT count(*)::int AS n FROM public.idempotency_keys WHERE store_id=$1 AND scope='inventory' AND key=$2",
      [fx.STORE_ID, inventoryKey]
    )).rows[0].n, 0);
  } finally {
    await admin.query("DROP TRIGGER IF EXISTS phase344_fail_adjustment_inventory_update_trigger ON public.store_inventory");
    await admin.query("DROP FUNCTION IF EXISTS public.phase344_fail_adjustment_inventory_update()");
  }
});

test("receipt and waste remain available around adjustment", async () => {
  const { product, variantId } = await createInventoryProduct("Adjustment with receipt and waste", { onHand: 10, reserved: 2, safetyStock: 1 });
  const client = await loginAs(manager);
  const receipt = await operation(client, product, idempotencyKey("receipt-before-adjustment"), {
    operation: "receipt", quantity: 2, reason: "Receipt before", expectedVersion: 0
  });
  assert.equal(receipt.status, 200, JSON.stringify(receipt.body));
  assert.equal(receipt.body.inventory.onHand, 12);
  const waste = await operation(client, product, idempotencyKey("waste-before-adjustment"), {
    operation: "waste", quantity: 1, reason: "Waste before", expectedVersion: 1
  });
  assert.equal(waste.status, 200, JSON.stringify(waste.body));
  assert.equal(waste.body.inventory.onHand, 11);
  const adjust = await adjustment(client, product, idempotencyKey("adjustment-after"), {
    actualOnHand: 9, reason: "Adjust after", expectedVersion: 2
  });
  assert.equal(adjust.status, 200, JSON.stringify(adjust.body));
  assert.equal(adjust.body.inventory.onHand, 9);
  assert.equal(adjust.body.inventory.inventoryVersion, 3);
  assert.equal(adjust.body.movement.onHandDelta, -2);
  assert.deepEqual(await inventoryState(variantId), { on_hand: "9.000", reserved: "2.000", safety_stock: "1.000", version: 3 });
});
