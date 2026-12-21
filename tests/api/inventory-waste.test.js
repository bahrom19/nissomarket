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

function idempotencyKey(prefix = "phase343") {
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

async function inventoryRequest(client, product, key, { operation = "waste", quantity = 1, reason, expectedVersion, withIdempotency = true } = {}) {
  const body = { operation, quantity };
  if (reason !== undefined) body.reason = reason;
  if (expectedVersion !== undefined) body.expectedVersion = expectedVersion;
  return client.request(
    "/api/admin/products/" + encodeURIComponent(product.legacyId) + "/inventory/operations",
    {
      method: "POST",
      headers: operationHeaders(client, key, withIdempotency),
      body
    }
  );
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
  manager = await fx.createUser(admin, { role: "manager", label: "waste-manager" });
  support = await fx.createUser(admin, { role: "support", label: "waste-support" });
  catalogUser = await fx.createUser(admin, { role: "catalog", label: "waste-catalog" });
  category = await fx.createCategory(admin, "waste");

  otherStoreId = crypto.randomUUID();
  const otherCategoryId = crypto.randomUUID();
  const otherProductId = crypto.randomUUID();
  otherProductLegacyId = "phase343-other-" + crypto.randomUUID();
  await admin.query(
    "INSERT INTO public.stores(id, code, name, city, address) VALUES ($1,$2,$3,'Satpayev','Synthetic address')",
    [otherStoreId, "phase343-store-" + crypto.randomUUID().slice(0, 8), "Synthetic waste store"]
  );
  await admin.query(
    "INSERT INTO public.categories(id, store_id, code, sort_order, is_active) VALUES ($1,$2,'phase343-other',0,true)",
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

test("waste decreases on_hand, increments version and preserves reserved/safety", async () => {
  const { product, variantId } = await createInventoryProduct("Waste configured", { onHand: 10, reserved: 3, safetyStock: 2 });
  const client = await loginAs(manager);
  const first = await inventoryRequest(client, product, idempotencyKey(), {
    quantity: 2,
    reason: "Damaged goods",
    expectedVersion: 0
  });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.replayed, false);
  assert.equal(first.body.inventory.onHand, 8);
  assert.equal(first.body.inventory.reserved, 3);
  assert.equal(first.body.inventory.safetyStock, 2);
  assert.equal(first.body.inventory.available, 3);
  assert.equal(first.body.inventory.inventoryVersion, 1);
  assert.equal(first.body.movement.movementType, "waste");
  assert.equal(first.body.movement.onHandDelta, -2);
  assert.equal(first.body.movement.reservedDelta, 0);
  assert.equal(first.body.movement.reason, "Damaged goods");
  assert.equal(first.body.movement.actorUserId, manager.id);
  assert.deepEqual(await inventoryState(variantId), { on_hand: "8.000", reserved: "3.000", safety_stock: "2.000", version: 1 });
  const movement = await admin.query(
    `SELECT movement_type, on_hand_delta, reserved_delta, reason, request_hash
       FROM public.inventory_movements WHERE store_id=$1 AND variant_id=$2`,
    [fx.STORE_ID, variantId]
  );
  assert.equal(movement.rows[0].movement_type, "waste");
  assert.equal(Number(movement.rows[0].on_hand_delta), -2);
  assert.equal(Number(movement.rows[0].reserved_delta), 0);
  assert.equal(movement.rows[0].reason, "Damaged goods");
  assert.match(movement.rows[0].request_hash, /^[0-9a-f]{64}$/);

  const second = await inventoryRequest(client, product, idempotencyKey(), {
    quantity: 1,
    reason: "Second write-off",
    expectedVersion: 1
  });
  assert.equal(second.status, 200, JSON.stringify(second.body));
  assert.equal(second.body.inventory.onHand, 7);
  assert.equal(second.body.inventory.inventoryVersion, 2);
  assert.equal(await movementCount(variantId), 2);
});

test("waste validates reason, quantity and missing inventory without changing stock", async () => {
  const { product, variantId } = await createInventoryProduct("Waste validation", { onHand: 10, reserved: 2, safetyStock: 1 });
  const missing = await createInventoryProduct("Waste missing inventory");
  const client = await loginAs(manager);

  const noReason = await inventoryRequest(client, product, idempotencyKey(), { quantity: 1, reason: "   " });
  assert.equal(noReason.status, 400, JSON.stringify(noReason.body));
  assert.equal(noReason.body.code, "REASON_REQUIRED");
  const omittedReason = await inventoryRequest(client, product, idempotencyKey(), { quantity: 1 });
  assert.equal(omittedReason.status, 400);
  assert.equal(omittedReason.body.code, "REASON_REQUIRED");
  const zero = await inventoryRequest(client, product, idempotencyKey(), { quantity: 0, reason: "Zero" });
  assert.equal(zero.status, 400);
  assert.equal(zero.body.code, "INVALID_QUANTITY");
  const negative = await inventoryRequest(client, product, idempotencyKey(), { quantity: -1, reason: "Negative" });
  assert.equal(negative.status, 400);
  assert.equal(negative.body.code, "INVALID_QUANTITY");

  const missingRow = await inventoryRequest(client, missing.product, idempotencyKey(), { quantity: 1, reason: "No inventory row" });
  assert.equal(missingRow.status, 404, JSON.stringify(missingRow.body));
  assert.equal(missingRow.body.code, "INVENTORY_NOT_FOUND");
  assert.equal((await admin.query(
    "SELECT count(*)::int AS n FROM public.store_inventory WHERE store_id=$1 AND variant_id=$2",
    [fx.STORE_ID, missing.variantId]
  )).rows[0].n, 0);
  assert.equal(await movementCount(missing.variantId), 0);

  const unsupported = await inventoryRequest(client, product, idempotencyKey(), { operation: "allocation", quantity: 1, reason: "Not supported" });
  assert.equal(unsupported.status, 400);
  assert.equal(unsupported.body.code, "INVALID_OPERATION");

  assert.deepEqual(await inventoryState(variantId), { on_hand: "10.000", reserved: "2.000", safety_stock: "1.000", version: 0 });
  assert.equal(await movementCount(variantId), 0);
});

test("waste cannot go below reserved and keeps safety stock", async () => {
  const { product, variantId } = await createInventoryProduct("Waste reserved limit", { onHand: 5, reserved: 3, safetyStock: 2 });
  const client = await loginAs(manager);

  const tooMuch = await inventoryRequest(client, product, idempotencyKey(), { quantity: 3, reason: "Too much", expectedVersion: 0 });
  assert.equal(tooMuch.status, 409, JSON.stringify(tooMuch.body));
  assert.equal(tooMuch.body.code, "INSUFFICIENT_STOCK");
  assert.deepEqual(await inventoryState(variantId), { on_hand: "5.000", reserved: "3.000", safety_stock: "2.000", version: 0 });
  assert.equal(await movementCount(variantId), 0);

  const exactlyReserved = await inventoryRequest(client, product, idempotencyKey(), { quantity: 2, reason: "Leave reserved", expectedVersion: 0 });
  assert.equal(exactlyReserved.status, 200, JSON.stringify(exactlyReserved.body));
  assert.equal(exactlyReserved.body.inventory.onHand, 3);
  assert.equal(exactlyReserved.body.inventory.reserved, 3);
  assert.equal(exactlyReserved.body.inventory.safetyStock, 2);
  assert.equal(exactlyReserved.body.inventory.available, -2);
  assert.equal(exactlyReserved.body.inventory.inventoryVersion, 1);
  assert.deepEqual(await inventoryState(variantId), { on_hand: "3.000", reserved: "3.000", safety_stock: "2.000", version: 1 });
});

test("expectedVersion conflict makes no waste and does not consume the idempotency key", async () => {
  const { product, variantId } = await createInventoryProduct("Waste version", { onHand: 10, reserved: 2, safetyStock: 1 });
  const client = await loginAs(manager);
  const key = idempotencyKey("waste-version");
  const conflict = await inventoryRequest(client, product, key, { quantity: 2, reason: "Stale", expectedVersion: 99 });
  assert.equal(conflict.status, 409, JSON.stringify(conflict.body));
  assert.equal(conflict.body.code, "INVENTORY_VERSION_CONFLICT");
  assert.deepEqual(await inventoryState(variantId), { on_hand: "10.000", reserved: "2.000", safety_stock: "1.000", version: 0 });
  assert.equal(await movementCount(variantId), 0);
  assert.equal((await admin.query(
    "SELECT count(*)::int AS n FROM public.idempotency_keys WHERE store_id=$1 AND scope='inventory' AND key=$2",
    [fx.STORE_ID, key]
  )).rows[0].n, 0);

  const retry = await inventoryRequest(client, product, key, { quantity: 2, reason: "Stale", expectedVersion: 0 });
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  assert.equal(retry.body.inventory.onHand, 8);
});

test("waste idempotency replays the original result and rejects a different payload", async () => {
  const { product, variantId } = await createInventoryProduct("Waste idempotent", { onHand: 10 });
  const client = await loginAs(manager);
  const key = idempotencyKey("waste-replay");
  const first = await inventoryRequest(client, product, key, { quantity: 2, reason: "Original waste", expectedVersion: 0 });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.inventory.onHand, 8);
  const firstMovementId = first.body.movement.id;

  const later = await inventoryRequest(client, product, idempotencyKey(), { quantity: 1, reason: "Later waste", expectedVersion: 1 });
  assert.equal(later.status, 200, JSON.stringify(later.body));
  assert.equal(later.body.inventory.onHand, 7);

  const replay = await inventoryRequest(client, product, key, { quantity: 2, reason: "Original waste", expectedVersion: 0 });
  assert.equal(replay.status, 200, JSON.stringify(replay.body));
  assert.equal(replay.body.replayed, true);
  assert.equal(replay.body.movement.id, firstMovementId);
  assert.equal(replay.body.inventory.onHand, 8);
  assert.equal(replay.body.inventory.inventoryVersion, 1);
  assert.deepEqual(await inventoryState(variantId), { on_hand: "7.000", reserved: "0.000", safety_stock: "0.000", version: 2 });

  const conflict = await inventoryRequest(client, product, key, { quantity: 3, reason: "Original waste", expectedVersion: 0 });
  assert.equal(conflict.status, 409, JSON.stringify(conflict.body));
  assert.equal(conflict.body.code, "IDEMPOTENCY_KEY_CONFLICT");
  assert.equal(await movementCount(variantId), 2);
});

test("concurrent waste applies at most one stock change", async () => {
  const { product, variantId } = await createInventoryProduct("Waste concurrent", { onHand: 10, reserved: 2, safetyStock: 1 });
  const client = await loginAs(manager);
  const [a, b] = await Promise.all([
    inventoryRequest(client, product, idempotencyKey("waste-concurrent-a"), { quantity: 6, reason: "Concurrent A" }),
    inventoryRequest(client, product, idempotencyKey("waste-concurrent-b"), { quantity: 6, reason: "Concurrent B" })
  ]);
  assert.deepEqual([a.status, b.status].sort(), [200, 409]);
  const conflict = a.status === 409 ? a : b;
  assert.equal(conflict.body.code, "INSUFFICIENT_STOCK");
  assert.deepEqual(await inventoryState(variantId), { on_hand: "4.000", reserved: "2.000", safety_stock: "1.000", version: 1 });
  assert.equal(await movementCount(variantId), 1);
});

test("waste requires inventory.adjust and only the current store", async () => {
  const { product } = await createInventoryProduct("Waste permissions", { onHand: 10 });
  const managerClient = await loginAs(manager);
  const supportClient = await loginAs(support);
  const catalogClient = await loginAs(catalogUser);

  const supportResult = await inventoryRequest(supportClient, product, idempotencyKey(), { quantity: 1, reason: "No permission" });
  assert.equal(supportResult.status, 403);
  const catalogResult = await inventoryRequest(catalogClient, product, idempotencyKey(), { quantity: 1, reason: "Read only" });
  assert.equal(catalogResult.status, 403);
  const noKey = await inventoryRequest(managerClient, product, "", { quantity: 1, reason: "No key", withIdempotency: false });
  assert.equal(noKey.status, 400);
  assert.equal(noKey.body.code, "INVALID_IDEMPOTENCY_KEY");

  const foreign = await managerClient.request(
    "/api/admin/products/" + encodeURIComponent(otherProductLegacyId) + "/inventory/operations",
    {
      method: "POST",
      headers: operationHeaders(managerClient, idempotencyKey()),
      body: { operation: "waste", quantity: 1, reason: "Foreign store" }
    }
  );
  assert.equal(foreign.status, 404);
  const foreignMovements = await admin.query(
    "SELECT count(*)::int AS n FROM public.inventory_movements WHERE store_id=$1 AND reason='Foreign store'",
    [otherStoreId]
  );
  assert.equal(foreignMovements.rows[0].n, 0);
});

test("waste rollback on movement and inventory write failure", async () => {
  const client = await loginAs(manager);

  const movementProduct = await createInventoryProduct("Waste rollback movement", { onHand: 10, reserved: 2, safetyStock: 1 });
  const movementKey = "phase343-force-waste-movement-failure";
  await admin.query(`
    CREATE OR REPLACE FUNCTION public.phase343_fail_waste_movement()
    RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.idempotency_key = 'phase343-force-waste-movement-failure' THEN
        RAISE EXCEPTION 'SYNTHETIC_WASTE_MOVEMENT_FAILURE';
      END IF;
      RETURN NEW;
    END $$;
  `);
  await admin.query("DROP TRIGGER IF EXISTS phase343_fail_waste_movement_trigger ON public.inventory_movements");
  await admin.query(
    "CREATE TRIGGER phase343_fail_waste_movement_trigger BEFORE INSERT ON public.inventory_movements FOR EACH ROW EXECUTE FUNCTION public.phase343_fail_waste_movement()"
  );
  try {
    const failed = await inventoryRequest(client, movementProduct.product, movementKey, { quantity: 2, reason: "Movement failure", expectedVersion: 0 });
    assert.equal(failed.status, 500, JSON.stringify(failed.body));
    assert.deepEqual(await inventoryState(movementProduct.variantId), { on_hand: "10.000", reserved: "2.000", safety_stock: "1.000", version: 0 });
    assert.equal(await movementCount(movementProduct.variantId), 0);
    assert.equal((await admin.query(
      "SELECT count(*)::int AS n FROM public.idempotency_keys WHERE store_id=$1 AND scope='inventory' AND key=$2",
      [fx.STORE_ID, movementKey]
    )).rows[0].n, 0);
  } finally {
    await admin.query("DROP TRIGGER IF EXISTS phase343_fail_waste_movement_trigger ON public.inventory_movements");
    await admin.query("DROP FUNCTION IF EXISTS public.phase343_fail_waste_movement()");
  }

  const inventoryProduct = await createInventoryProduct("Waste rollback inventory", { onHand: 10, reserved: 2, safetyStock: 1 });
  const inventoryKey = idempotencyKey("waste-inventory-failure");
  await admin.query(`
    CREATE OR REPLACE FUNCTION public.phase343_fail_waste_inventory_update()
    RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF OLD.variant_id = '${inventoryProduct.variantId}'::uuid THEN
        RAISE EXCEPTION 'SYNTHETIC_WASTE_INVENTORY_UPDATE_FAILURE';
      END IF;
      RETURN NEW;
    END $$;
  `);
  await admin.query("DROP TRIGGER IF EXISTS phase343_fail_waste_inventory_update_trigger ON public.store_inventory");
  await admin.query(
    "CREATE TRIGGER phase343_fail_waste_inventory_update_trigger BEFORE UPDATE ON public.store_inventory FOR EACH ROW EXECUTE FUNCTION public.phase343_fail_waste_inventory_update()"
  );
  try {
    const failed = await inventoryRequest(client, inventoryProduct.product, inventoryKey, { quantity: 2, reason: "Inventory failure", expectedVersion: 0 });
    assert.equal(failed.status, 500, JSON.stringify(failed.body));
    assert.deepEqual(await inventoryState(inventoryProduct.variantId), { on_hand: "10.000", reserved: "2.000", safety_stock: "1.000", version: 0 });
    assert.equal(await movementCount(inventoryProduct.variantId), 0);
    assert.equal((await admin.query(
      "SELECT count(*)::int AS n FROM public.idempotency_keys WHERE store_id=$1 AND scope='inventory' AND key=$2",
      [fx.STORE_ID, inventoryKey]
    )).rows[0].n, 0);
  } finally {
    await admin.query("DROP TRIGGER IF EXISTS phase343_fail_waste_inventory_update_trigger ON public.store_inventory");
    await admin.query("DROP FUNCTION IF EXISTS public.phase343_fail_waste_inventory_update()");
  }
});

test("receipt behavior remains available after adding waste", async () => {
  const { product, variantId } = await createInventoryProduct("Receipt regression after waste", { onHand: 3, reserved: 1, safetyStock: 1 });
  const client = await loginAs(manager);
  const waste = await inventoryRequest(client, product, idempotencyKey("waste-before-receipt"), { quantity: 1, reason: "Write off first" });
  assert.equal(waste.status, 200, JSON.stringify(waste.body));
  assert.equal(waste.body.inventory.onHand, 2);
  const receipt = await inventoryRequest(client, product, idempotencyKey("receipt-after-waste"), {
    operation: "receipt",
    quantity: 4,
    expectedVersion: 1
  });
  assert.equal(receipt.status, 200, JSON.stringify(receipt.body));
  assert.equal(receipt.body.inventory.onHand, 6);
  assert.equal(receipt.body.inventory.reserved, 1);
  assert.equal(receipt.body.inventory.safetyStock, 1);
  assert.equal(receipt.body.inventory.inventoryVersion, 2);
  assert.equal(receipt.body.movement.movementType, "receipt");
  assert.equal(receipt.body.movement.reason, null);
  assert.equal(await movementCount(variantId), 2);
});
