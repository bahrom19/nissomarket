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

function idempotencyKey(prefix = "phase342") {
  return prefix + "-" + crypto.randomUUID();
}

function receiptHeaders(client, key, withIdempotency = true) {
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

async function receipt(client, product, key, { quantity = 1, reason, expectedVersion, operation = "receipt", withIdempotency = true } = {}) {
  const body = { operation, quantity };
  if (reason !== undefined) body.reason = reason;
  if (expectedVersion !== undefined) body.expectedVersion = expectedVersion;
  return client.request(
    "/api/admin/products/" + encodeURIComponent(product.legacyId) + "/inventory/operations",
    {
      method: "POST",
      headers: receiptHeaders(client, key, withIdempotency),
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

before(async () => {
  admin = await openAdminClient();
  await fx.resetTestFixtures(admin);
  app = await startApp();
  manager = await fx.createUser(admin, { role: "manager", label: "receipt-manager" });
  support = await fx.createUser(admin, { role: "support", label: "receipt-support" });
  catalogUser = await fx.createUser(admin, { role: "catalog", label: "receipt-catalog" });
  category = await fx.createCategory(admin, "receipt");

  otherStoreId = crypto.randomUUID();
  const otherCategoryId = crypto.randomUUID();
  const otherProductId = crypto.randomUUID();
  otherProductLegacyId = "phase342-other-" + crypto.randomUUID();
  await admin.query(
    "INSERT INTO public.stores(id, code, name, city, address) VALUES ($1,$2,$3,'Satpayev','Synthetic address')",
    [otherStoreId, "phase342-store-" + crypto.randomUUID().slice(0, 8), "Synthetic receipt store"]
  );
  await admin.query(
    "INSERT INTO public.categories(id, store_id, code, sort_order, is_active) VALUES ($1,$2,$3,0,true)",
    [otherCategoryId, otherStoreId, "phase342-other-cat"]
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

test("receipt increments configured inventory, keeps reserved/safety, writes one movement", async () => {
  const { product, variantId } = await createInventoryProduct("Receipt configured", { onHand: 10, reserved: 3, safetyStock: 2 });
  const client = await loginAs(manager);
  const first = await receipt(client, product, idempotencyKey(), {
    quantity: 5,
    reason: "Supplier delivery",
    expectedVersion: 0
  });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.replayed, false);
  assert.equal(first.body.inventory.onHand, 15);
  assert.equal(first.body.inventory.reserved, 3);
  assert.equal(first.body.inventory.safetyStock, 2);
  assert.equal(first.body.inventory.available, 10);
  assert.equal(first.body.inventory.inventoryVersion, 1);
  assert.equal(first.body.movement.movementType, "receipt");
  assert.equal(first.body.movement.onHandDelta, 5);
  assert.equal(first.body.movement.reservedDelta, 0);
  assert.equal(first.body.movement.reason, "Supplier delivery");
  assert.equal(first.body.movement.actorUserId, manager.id);

  const stateAfterFirst = await inventoryState(variantId);
  assert.deepEqual(stateAfterFirst, { on_hand: "15.000", reserved: "3.000", safety_stock: "2.000", version: 1 });
  const movement = await admin.query(
    `SELECT movement_type, on_hand_delta, reserved_delta, reason, actor_user_id, idempotency_key, request_hash
       FROM public.inventory_movements WHERE store_id=$1 AND variant_id=$2`,
    [fx.STORE_ID, variantId]
  );
  assert.equal(movement.rowCount, 1);
  assert.equal(movement.rows[0].movement_type, "receipt");
  assert.equal(Number(movement.rows[0].on_hand_delta), 5);
  assert.equal(Number(movement.rows[0].reserved_delta), 0);
  assert.equal(movement.rows[0].reason, "Supplier delivery");
  assert.equal(movement.rows[0].actor_user_id, manager.id);
  assert.match(movement.rows[0].request_hash, /^[0-9a-f]{64}$/);

  const second = await receipt(client, product, idempotencyKey(), {
    quantity: 2,
    reason: "Second delivery",
    expectedVersion: 1
  });
  assert.equal(second.status, 200, JSON.stringify(second.body));
  assert.equal(second.body.inventory.onHand, 17);
  assert.equal(second.body.inventory.reserved, 3);
  assert.equal(second.body.inventory.safetyStock, 2);
  assert.equal(second.body.inventory.available, 12);
  assert.equal(second.body.inventory.inventoryVersion, 2);
  const stateAfterSecond = await inventoryState(variantId);
  assert.deepEqual(stateAfterSecond, { on_hand: "17.000", reserved: "3.000", safety_stock: "2.000", version: 2 });
  const movementCount = await admin.query(
    "SELECT count(*)::int AS n FROM public.inventory_movements WHERE store_id=$1 AND variant_id=$2",
    [fx.STORE_ID, variantId]
  );
  assert.equal(movementCount.rows[0].n, 2);
});

test("first receipt creates an unconfigured inventory row and exposes inventoryVersion", async () => {
  const { product, variantId } = await createInventoryProduct("Receipt unconfigured");
  const client = await loginAs(manager);
  const beforeList = await client.request("/api/admin/products");
  assert.equal(beforeList.status, 200);
  const beforeItem = beforeList.body.products.find((item) => item.id === product.legacyId);
  assert.equal(beforeItem.inventoryConfigured, false);
  assert.equal(beforeItem.inventoryVersion, null);
  assert.equal(beforeList.body.inventoryAdjustAccess, true);

  const result = await receipt(client, product, idempotencyKey(), { quantity: 7, reason: "Opening receipt" });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.inventory.inventoryConfigured, true);
  assert.equal(result.body.inventory.onHand, 7);
  assert.equal(result.body.inventory.reserved, 0);
  assert.equal(result.body.inventory.safetyStock, 0);
  assert.equal(result.body.inventory.available, 7);
  assert.equal(result.body.inventory.inventoryVersion, 1);
  assert.equal(result.body.movement.onHandDelta, 7);

  const state = await inventoryState(variantId);
  assert.deepEqual(state, { on_hand: "7.000", reserved: "0.000", safety_stock: "0.000", version: 1 });
  const listing = await client.request("/api/admin/products");
  const item = listing.body.products.find((entry) => entry.id === product.legacyId);
  assert.equal(item.inventoryConfigured, true);
  assert.equal(item.inventoryVersion, 1);
  assert.equal(item.onHand, 7);
});

test("same idempotency key and payload replays the previous result; different payload conflicts", async () => {
  const { product, variantId } = await createInventoryProduct("Receipt idempotent", { onHand: 10 });
  const client = await loginAs(manager);
  const key = idempotencyKey("replay");
  const first = await receipt(client, product, key, {
    quantity: 4,
    reason: "Original receipt",
    expectedVersion: 0
  });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.inventory.onHand, 14);
  assert.equal(first.body.inventory.inventoryVersion, 1);
  const firstMovementId = first.body.movement.id;

  const later = await receipt(client, product, idempotencyKey(), {
    quantity: 6,
    reason: "Later receipt",
    expectedVersion: 1
  });
  assert.equal(later.status, 200, JSON.stringify(later.body));
  assert.equal(later.body.inventory.onHand, 20);
  assert.equal(later.body.inventory.inventoryVersion, 2);

  const replay = await receipt(client, product, key, {
    quantity: 4,
    reason: "Original receipt",
    expectedVersion: 0
  });
  assert.equal(replay.status, 200, JSON.stringify(replay.body));
  assert.equal(replay.body.replayed, true);
  assert.equal(replay.body.movement.id, firstMovementId);
  assert.equal(replay.body.inventory.onHand, 14);
  assert.equal(replay.body.inventory.inventoryVersion, 1);
  assert.equal((await inventoryState(variantId)).on_hand, "20.000");

  const conflict = await receipt(client, product, key, {
    quantity: 5,
    reason: "Original receipt",
    expectedVersion: 0
  });
  assert.equal(conflict.status, 409, JSON.stringify(conflict.body));
  assert.equal(conflict.body.code, "IDEMPOTENCY_KEY_CONFLICT");
  assert.equal((await inventoryState(variantId)).on_hand, "20.000");
  const movementCount = await admin.query(
    "SELECT count(*)::int AS n FROM public.inventory_movements WHERE store_id=$1 AND variant_id=$2",
    [fx.STORE_ID, variantId]
  );
  assert.equal(movementCount.rows[0].n, 2);
});

test("expectedVersion conflict makes no receipt and does not reserve the idempotency key", async () => {
  const { product, variantId } = await createInventoryProduct("Receipt version", { onHand: 10, reserved: 2, safetyStock: 1 });
  const client = await loginAs(manager);
  const key = idempotencyKey("version");
  const conflict = await receipt(client, product, key, { quantity: 3, reason: "Stale preview", expectedVersion: 99 });
  assert.equal(conflict.status, 409, JSON.stringify(conflict.body));
  assert.equal(conflict.body.code, "INVENTORY_VERSION_CONFLICT");
  assert.deepEqual(await inventoryState(variantId), { on_hand: "10.000", reserved: "2.000", safety_stock: "1.000", version: 0 });
  assert.equal((await admin.query(
    "SELECT count(*)::int AS n FROM public.inventory_movements WHERE store_id=$1 AND variant_id=$2",
    [fx.STORE_ID, variantId]
  )).rows[0].n, 0);
  assert.equal((await admin.query(
    "SELECT count(*)::int AS n FROM public.idempotency_keys WHERE store_id=$1 AND scope='inventory' AND key=$2",
    [fx.STORE_ID, key]
  )).rows[0].n, 0);

  const retry = await receipt(client, product, key, { quantity: 3, reason: "Stale preview", expectedVersion: 0 });
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  assert.equal(retry.body.inventory.onHand, 13);
});

test("two simultaneous first receipts serialize through the missing-row path", async () => {
  const { product, variantId } = await createInventoryProduct("Receipt concurrent");
  const [clientA, clientB] = await Promise.all([loginAs(manager), loginAs(manager)]);
  const [a, b] = await Promise.all([
    receipt(clientA, product, idempotencyKey("concurrent-a"), { quantity: 3 }),
    receipt(clientB, product, idempotencyKey("concurrent-b"), { quantity: 4 })
  ]);
  assert.equal(a.status, 200, JSON.stringify(a.body));
  assert.equal(b.status, 200, JSON.stringify(b.body));
  assert.equal(a.body.replayed, false);
  assert.equal(b.body.replayed, false);
  const state = await inventoryState(variantId);
  assert.equal(state.on_hand, "7.000");
  assert.equal(state.version, 2);
  assert.equal((await admin.query(
    "SELECT count(*)::int AS n FROM public.store_inventory WHERE store_id=$1 AND variant_id=$2",
    [fx.STORE_ID, variantId]
  )).rows[0].n, 1);
  assert.equal((await admin.query(
    "SELECT count(*)::int AS n FROM public.inventory_movements WHERE store_id=$1 AND variant_id=$2",
    [fx.STORE_ID, variantId]
  )).rows[0].n, 2);
});

test("receipt requires inventory.adjust, a valid key/quantity and only the current store", async () => {
  const { product } = await createInventoryProduct("Receipt permissions", { onHand: 10 });
  const managerClient = await loginAs(manager);
  const supportClient = await loginAs(support);
  const catalogClient = await loginAs(catalogUser);

  const supportResult = await receipt(supportClient, product, idempotencyKey(), { quantity: 1 });
  assert.equal(supportResult.status, 403);
  assert.equal(supportResult.body.code, "FORBIDDEN");
  const catalogResult = await receipt(catalogClient, product, idempotencyKey(), { quantity: 1 });
  assert.equal(catalogResult.status, 403);
  assert.equal(catalogResult.body.code, "FORBIDDEN");

  const noKey = await receipt(managerClient, product, "", { quantity: 1, withIdempotency: false });
  assert.equal(noKey.status, 400);
  assert.equal(noKey.body.code, "INVALID_IDEMPOTENCY_KEY");
  const zero = await receipt(managerClient, product, idempotencyKey(), { quantity: 0 });
  assert.equal(zero.status, 400);
  assert.equal(zero.body.code, "INVALID_QUANTITY");
  const negative = await receipt(managerClient, product, idempotencyKey(), { quantity: -2 });
  assert.equal(negative.status, 400);
  const unsupported = await receipt(managerClient, product, idempotencyKey(), { quantity: 1, operation: "allocation" });
  assert.equal(unsupported.status, 400);
  assert.equal(unsupported.body.code, "INVALID_OPERATION");

  const foreign = await managerClient.request(
    "/api/admin/products/" + encodeURIComponent(otherProductLegacyId) + "/inventory/operations",
    {
      method: "POST",
      headers: receiptHeaders(managerClient, idempotencyKey()),
      body: { operation: "receipt", quantity: 1 }
    }
  );
  assert.equal(foreign.status, 404);
  const foreignCount = await admin.query(
    "SELECT count(*)::int AS n FROM public.inventory_movements WHERE store_id=$1 AND variant_id IN (SELECT id FROM public.product_variants WHERE product_id IN (SELECT id FROM public.products WHERE legacy_id=$2))",
    [otherStoreId, otherProductLegacyId]
  );
  assert.equal(foreignCount.rows[0].n, 0);

  const listing = await catalogClient.request("/api/admin/products");
  assert.equal(listing.status, 200);
  assert.equal(listing.body.inventoryAccess, true);
  assert.equal(listing.body.inventoryAdjustAccess, false);
  const managerListing = await managerClient.request("/api/admin/products");
  assert.equal(managerListing.body.inventoryAdjustAccess, true);
});

test("catalog role has no direct inventory write grants", async () => {
  const grants = await admin.query(
    `SELECT table_name, privilege_type
       FROM information_schema.role_table_grants
      WHERE grantee = 'nissomarket_catalog'
        AND table_name IN ('store_inventory', 'inventory_movements')
        AND privilege_type IN ('INSERT', 'UPDATE', 'DELETE', 'TRUNCATE')
      ORDER BY table_name, privilege_type`
  );
  assert.deepEqual(grants.rows, []);
  const execute = await admin.query(
    "SELECT has_function_privilege('nissomarket_catalog', 'public.app_apply_inventory_operation(uuid,uuid,text,numeric,text,uuid,text,integer)', 'EXECUTE') AS ok"
  );
  assert.equal(execute.rows[0].ok, true);
});

test("rollback on movement write failure and inventory update failure", async () => {
  const client = await loginAs(manager);

  const movementProduct = await createInventoryProduct("Receipt rollback movement", { onHand: 10, reserved: 2, safetyStock: 1 });
  const movementKey = "phase342-force-movement-failure";
  await admin.query(`
    CREATE OR REPLACE FUNCTION public.phase342_fail_movement()
    RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.idempotency_key = 'phase342-force-movement-failure' THEN
        RAISE EXCEPTION 'SYNTHETIC_MOVEMENT_FAILURE';
      END IF;
      RETURN NEW;
    END $$;
  `);
  await admin.query("DROP TRIGGER IF EXISTS phase342_fail_movement_trigger ON public.inventory_movements");
  await admin.query(
    "CREATE TRIGGER phase342_fail_movement_trigger BEFORE INSERT ON public.inventory_movements FOR EACH ROW EXECUTE FUNCTION public.phase342_fail_movement()"
  );
  try {
    const failed = await receipt(client, movementProduct.product, movementKey, { quantity: 5, expectedVersion: 0 });
    assert.equal(failed.status, 500, JSON.stringify(failed.body));
    assert.deepEqual(await inventoryState(movementProduct.variantId), { on_hand: "10.000", reserved: "2.000", safety_stock: "1.000", version: 0 });
    assert.equal((await admin.query(
      "SELECT count(*)::int AS n FROM public.inventory_movements WHERE store_id=$1 AND variant_id=$2",
      [fx.STORE_ID, movementProduct.variantId]
    )).rows[0].n, 0);
    assert.equal((await admin.query(
      "SELECT count(*)::int AS n FROM public.idempotency_keys WHERE store_id=$1 AND scope='inventory' AND key=$2",
      [fx.STORE_ID, movementKey]
    )).rows[0].n, 0);
  } finally {
    await admin.query("DROP TRIGGER IF EXISTS phase342_fail_movement_trigger ON public.inventory_movements");
    await admin.query("DROP FUNCTION IF EXISTS public.phase342_fail_movement()");
  }

  const inventoryProduct = await createInventoryProduct("Receipt rollback inventory", { onHand: 10, reserved: 2, safetyStock: 1 });
  const inventoryKey = idempotencyKey("inventory-failure");
  await admin.query(`
    CREATE OR REPLACE FUNCTION public.phase342_fail_inventory_update()
    RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF OLD.variant_id = '${inventoryProduct.variantId}'::uuid THEN
        RAISE EXCEPTION 'SYNTHETIC_INVENTORY_UPDATE_FAILURE';
      END IF;
      RETURN NEW;
    END $$;
  `);
  await admin.query("DROP TRIGGER IF EXISTS phase342_fail_inventory_update_trigger ON public.store_inventory");
  await admin.query(
    "CREATE TRIGGER phase342_fail_inventory_update_trigger BEFORE UPDATE ON public.store_inventory FOR EACH ROW EXECUTE FUNCTION public.phase342_fail_inventory_update()"
  );
  try {
    const failed = await receipt(client, inventoryProduct.product, inventoryKey, { quantity: 4, expectedVersion: 0 });
    assert.equal(failed.status, 500, JSON.stringify(failed.body));
    assert.deepEqual(await inventoryState(inventoryProduct.variantId), { on_hand: "10.000", reserved: "2.000", safety_stock: "1.000", version: 0 });
    assert.equal((await admin.query(
      "SELECT count(*)::int AS n FROM public.inventory_movements WHERE store_id=$1 AND variant_id=$2",
      [fx.STORE_ID, inventoryProduct.variantId]
    )).rows[0].n, 0);
    assert.equal((await admin.query(
      "SELECT count(*)::int AS n FROM public.idempotency_keys WHERE store_id=$1 AND scope='inventory' AND key=$2",
      [fx.STORE_ID, inventoryKey]
    )).rows[0].n, 0);
  } finally {
    await admin.query("DROP TRIGGER IF EXISTS phase342_fail_inventory_update_trigger ON public.store_inventory");
    await admin.query("DROP FUNCTION IF EXISTS public.phase342_fail_inventory_update()");
  }
});
