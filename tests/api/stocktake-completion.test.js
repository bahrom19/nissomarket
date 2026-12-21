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

async function loginAs(user) {
  const client = new TestHttpClient(app.base);
  const result = await client.login(user.email, user.password);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  return client;
}

function writeHeaders(client, idempotencyKey) {
  return {
    ...client.csrfHeaders(),
    "X-Requested-With": "nissomarket-admin",
    ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {})
  };
}

async function createProduct(name, onHand = 10, reserved = 2, safetyStock = 1) {
  const product = await fx.createProduct(admin, { categoryId: category.id, name, priceMinor: 15000 });
  const variantId = (await admin.query(
    "SELECT id FROM public.product_variants WHERE store_id=$1 AND product_id=$2 AND variant_key='default'",
    [fx.STORE_ID, product.id]
  )).rows[0].id;
  await admin.query(
    "INSERT INTO public.store_inventory(store_id,variant_id,on_hand,reserved,safety_stock) VALUES ($1,$2,$3,$4,$5)",
    [fx.STORE_ID, variantId, onHand, reserved, safetyStock]
  );
  return { product, variantId };
}

function stocktakeByProduct(stocktake, product) {
  return stocktake.items.find((item) => item.productId === product.legacyId);
}

async function createStocktake(client, productIds, body = {}) {
  const result = await client.request("/api/admin/stocktakes", {
    method: "POST",
    headers: writeHeaders(client),
    body: { scope: "selected", productIds, ...body }
  });
  assert.equal(result.status, 201, JSON.stringify(result.body));
  return result.body.stocktake;
}

async function patchItem(client, stocktakeId, itemId, actualOnHand, version) {
  const expectedVersion = version === undefined
    ? (await admin.query("SELECT version FROM public.stocktake_items WHERE id=$1", [itemId])).rows[0].version
    : version;
  return client.request(
    "/api/admin/stocktakes/" + encodeURIComponent(stocktakeId) + "/items/" + encodeURIComponent(itemId),
    { method: "PATCH", headers: writeHeaders(client), body: { actualOnHand, version: expectedVersion } }
  );
}

async function setActuals(client, stocktake, productValues) {
  for (const [product, actual] of productValues.entries()) {
    const item = stocktakeByProduct(stocktake, product);
    assert.ok(item);
    const result = await patchItem(client, stocktake.id, item.id, String(actual));
    assert.equal(result.status, 200, JSON.stringify(result.body));
  }
}

async function completeStocktake(client, stocktakeId) {
  return client.request(
    "/api/admin/stocktakes/" + encodeURIComponent(stocktakeId) + "/complete",
    { method: "POST", headers: writeHeaders(client) }
  );
}

async function cancelStocktake(client, stocktakeId) {
  return client.request(
    "/api/admin/stocktakes/" + encodeURIComponent(stocktakeId) + "/cancel",
    { method: "POST", headers: writeHeaders(client) }
  );
}

async function manualOperation(client, product, key, body) {
  return client.request(
    "/api/admin/products/" + encodeURIComponent(product.legacyId) + "/inventory/operations",
    { method: "POST", headers: writeHeaders(client, key), body }
  );
}

async function inventoryState(variantId) {
  return (await admin.query(
    "SELECT on_hand, reserved, safety_stock, version FROM public.store_inventory WHERE store_id=$1 AND variant_id=$2",
    [fx.STORE_ID, variantId]
  )).rows[0];
}

async function stocktakeItems(stocktakeId) {
  return (await admin.query(
    `SELECT id, variant_id, baseline_on_hand, baseline_version, actual_on_hand,
            applied_delta, adjustment_movement_id, applied_at
       FROM public.stocktake_items
      WHERE stocktake_id=$1 AND store_id=$2
      ORDER BY variant_id, id`,
    [stocktakeId, fx.STORE_ID]
  )).rows;
}

async function stocktakeMovementCount(stocktakeId) {
  return (await admin.query(
    "SELECT count(*)::int AS n FROM public.inventory_movements WHERE store_id=$1 AND idempotency_key LIKE $2",
    [fx.STORE_ID, "stocktake:" + stocktakeId + ":%"]
  )).rows[0].n;
}

async function stocktakeMovements(stocktakeId) {
  return (await admin.query(
    `SELECT movement_type, on_hand_delta, reason, idempotency_key
       FROM public.inventory_movements
      WHERE store_id=$1 AND idempotency_key LIKE $2
      ORDER BY idempotency_key`,
    [fx.STORE_ID, "stocktake:" + stocktakeId + ":%"]
  )).rows;
}

before(async () => {
  admin = await openAdminClient();
  await fx.resetTestFixtures(admin);
  app = await startApp();
  manager = await fx.createUser(admin, { role: "manager", label: "stocktake-complete-manager" });
  support = await fx.createUser(admin, { role: "support", label: "stocktake-complete-support" });
  catalogUser = await fx.createUser(admin, { role: "catalog", label: "stocktake-complete-catalog" });
  managerStore2 = await fx.createUser(admin, { role: "manager", label: "stocktake-complete-store2" });
  category = await fx.createCategory(admin, "stocktake-complete");
  store2Id = crypto.randomUUID();
  await admin.query(
    "INSERT INTO public.stores(id, code, name, city, address) VALUES ($1,$2,$3,'Satpayev','Synthetic address')",
    [store2Id, "stocktake-complete-store2-" + crypto.randomUUID().slice(0, 8), "Stocktake complete store 2"]
  );
  const roleId = (await admin.query("SELECT id FROM public.roles WHERE code='manager'")).rows[0].id;
  await admin.query("DELETE FROM public.user_store_roles WHERE user_id=$1", [managerStore2.id]);
  await admin.query(
    "INSERT INTO public.user_store_roles(user_id, store_id, role_id) VALUES ($1,$2,$3)",
    [managerStore2.id, store2Id, roleId]
  );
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

test("completion applies adjustments atomically, skips zero differences, records results and replays", async () => {
  const client = await loginAs(manager);
  const a = await createProduct("Complete A");
  const b = await createProduct("Complete B", 5, 1, 0);
  const c = await createProduct("Complete C", 7, 2, 1);
  const stocktake = await createStocktake(client, [a.product.legacyId, b.product.legacyId, c.product.legacyId]);
  await setActuals(client, stocktake, new Map([
    [a.product, 12],
    [b.product, 5],
    [c.product, 3]
  ]));

  const completed = await completeStocktake(client, stocktake.id);
  assert.equal(completed.status, 200, JSON.stringify(completed.body));
  assert.equal(completed.body.result.status, "completed");
  assert.equal(completed.body.result.replayed, false);
  assert.equal(completed.body.result.itemsCount, 3);
  assert.equal(completed.body.result.appliedCount, 2);
  assert.equal(completed.body.result.unchangedCount, 1);
  assert.equal(completed.body.result.totalDelta, -2);
  assert.equal(completed.body.result.totalAbsoluteDelta, 6);
  assert.equal(completed.body.stocktake.status, "completed");
  assert.equal(completed.body.stocktake.completedBy, manager.id);
  assert.ok(completed.body.stocktake.completedAt);
  assert.ok(completed.body.stocktake.completionResult);

  const itemA = stocktakeByProduct(completed.body.stocktake, a.product);
  const itemB = stocktakeByProduct(completed.body.stocktake, b.product);
  const itemC = stocktakeByProduct(completed.body.stocktake, c.product);
  assert.equal(itemA.appliedDelta, 2);
  assert.ok(itemA.adjustmentMovementId);
  assert.ok(itemA.appliedAt);
  assert.equal(itemB.appliedDelta, 0);
  assert.equal(itemB.adjustmentMovementId, null);
  assert.ok(itemB.appliedAt);
  assert.equal(itemC.appliedDelta, -4);
  assert.ok(itemC.adjustmentMovementId);

  assert.deepEqual(await inventoryState(a.variantId), { on_hand: "12.000", reserved: "2.000", safety_stock: "1.000", version: 1 });
  assert.deepEqual(await inventoryState(b.variantId), { on_hand: "5.000", reserved: "1.000", safety_stock: "0.000", version: 0 });
  assert.deepEqual(await inventoryState(c.variantId), { on_hand: "3.000", reserved: "2.000", safety_stock: "1.000", version: 1 });
  const movements = await stocktakeMovements(stocktake.id);
  assert.equal(movements.length, 2);
  assert.ok(movements.every((movement) => movement.movement_type === "adjustment"));
  assert.deepEqual(movements.map((movement) => Number(movement.on_hand_delta)).sort((x, y) => x - y), [-4, 2]);
  assert.ok(movements.every((movement) => movement.reason.includes(stocktake.id)));

  const repeat = await completeStocktake(client, stocktake.id);
  assert.equal(repeat.status, 200, JSON.stringify(repeat.body));
  assert.equal(repeat.body.result.replayed, true);
  assert.equal(await stocktakeMovementCount(stocktake.id), 2);
  assert.deepEqual(await inventoryState(a.variantId), { on_hand: "12.000", reserved: "2.000", safety_stock: "1.000", version: 1 });
  const editClosed = await patchItem(client, stocktake.id, itemA.id, 15);
  assert.equal(editClosed.status, 409);
  assert.equal(editClosed.body.code, "STOCKTAKE_CLOSED");
  const cancelClosed = await cancelStocktake(client, stocktake.id);
  assert.equal(cancelClosed.status, 409);
  assert.equal(cancelClosed.body.code, "STOCKTAKE_CLOSED");
});

test("incomplete stocktake is rejected without any adjustment", async () => {
  const client = await loginAs(manager);
  const a = await createProduct("Incomplete A");
  const b = await createProduct("Incomplete B", 5, 1, 0);
  const stocktake = await createStocktake(client, [a.product.legacyId, b.product.legacyId]);
  const itemA = stocktakeByProduct(stocktake, a.product);
  assert.equal((await patchItem(client, stocktake.id, itemA.id, "12")).status, 200);

  const completed = await completeStocktake(client, stocktake.id);
  assert.equal(completed.status, 409, JSON.stringify(completed.body));
  assert.equal(completed.body.code, "STOCKTAKE_INCOMPLETE");
  assert.ok(completed.body.details && Array.isArray(completed.body.details.uncounted));
  assert.ok(completed.body.details.uncounted.some((item) => item.variantId === b.variantId));
  assert.equal(await stocktakeMovementCount(stocktake.id), 0);
  assert.deepEqual(await inventoryState(a.variantId), { on_hand: "10.000", reserved: "2.000", safety_stock: "1.000", version: 0 });
  assert.deepEqual(await inventoryState(b.variantId), { on_hand: "5.000", reserved: "1.000", safety_stock: "0.000", version: 0 });
  const stillOpen = await admin.query("SELECT status FROM public.stocktakes WHERE id=$1", [stocktake.id]);
  assert.equal(stillOpen.rows[0].status, "open");
  await cancelStocktake(client, stocktake.id);
});

test("one stale position blocks all adjustments and returns baseline/current details", async () => {
  const client = await loginAs(manager);
  const a = await createProduct("Conflict A");
  const b = await createProduct("Conflict B", 5, 1, 0);
  const stocktake = await createStocktake(client, [a.product.legacyId, b.product.legacyId]);
  await setActuals(client, stocktake, new Map([[a.product, 8], [b.product, 6]]));

  const manual = await manualOperation(client, a.product, "conflict-manual-" + crypto.randomUUID(), {
    operation: "receipt", quantity: 1, reason: "Manual change during stocktake", expectedVersion: 0
  });
  assert.equal(manual.status, 200, JSON.stringify(manual.body));
  assert.equal((await inventoryState(a.variantId)).on_hand, "11.000");

  const completed = await completeStocktake(client, stocktake.id);
  assert.equal(completed.status, 409, JSON.stringify(completed.body));
  assert.equal(completed.body.code, "STOCKTAKE_VERSION_CONFLICT");
  assert.ok(completed.body.details && Array.isArray(completed.body.details.conflicts));
  assert.equal(completed.body.details.conflicts.length, 1);
  assert.equal(completed.body.details.conflicts[0].variantId, a.variantId);
  assert.equal(completed.body.details.conflicts[0].baselineVersion, 0);
  assert.equal(completed.body.details.conflicts[0].currentVersion, 1);
  assert.equal(completed.body.details.conflicts[0].baselineOnHand, 10);
  assert.equal(completed.body.details.conflicts[0].currentOnHand, 11);
  assert.equal(await stocktakeMovementCount(stocktake.id), 0);
  assert.deepEqual(await inventoryState(a.variantId), { on_hand: "11.000", reserved: "2.000", safety_stock: "1.000", version: 1 });
  assert.deepEqual(await inventoryState(b.variantId), { on_hand: "5.000", reserved: "1.000", safety_stock: "0.000", version: 0 });
  const stillOpen = await admin.query("SELECT status FROM public.stocktakes WHERE id=$1", [stocktake.id]);
  assert.equal(stillOpen.rows[0].status, "open");
  await cancelStocktake(client, stocktake.id);
});

test("actual below current reserved blocks completion", async () => {
  const client = await loginAs(manager);
  const a = await createProduct("Reserved block", 10, 4, 1);
  const stocktake = await createStocktake(client, [a.product.legacyId]);
  await setActuals(client, stocktake, new Map([[a.product, 3]]));
  const completed = await completeStocktake(client, stocktake.id);
  assert.equal(completed.status, 409, JSON.stringify(completed.body));
  assert.equal(completed.body.code, "STOCKTAKE_BELOW_RESERVED");
  assert.ok(completed.body.details && completed.body.details.positions.length === 1);
  assert.equal(completed.body.details.positions[0].actualOnHand, 3);
  assert.equal(completed.body.details.positions[0].currentReserved, 4);
  assert.equal(await stocktakeMovementCount(stocktake.id), 0);
  assert.deepEqual(await inventoryState(a.variantId), { on_hand: "10.000", reserved: "4.000", safety_stock: "1.000", version: 0 });
  await cancelStocktake(client, stocktake.id);
});

test("two parallel completions return the same saved result and create no duplicate movements", async () => {
  const [clientA, clientB] = await Promise.all([loginAs(manager), loginAs(manager)]);
  const a = await createProduct("Parallel complete A");
  const b = await createProduct("Parallel complete B", 5, 1, 0);
  const stocktake = await createStocktake(clientA, [a.product.legacyId, b.product.legacyId]);
  await setActuals(clientA, stocktake, new Map([[a.product, 12], [b.product, 7]]));

  const [first, second] = await Promise.all([
    completeStocktake(clientA, stocktake.id),
    completeStocktake(clientB, stocktake.id)
  ]);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(second.status, 200, JSON.stringify(second.body));
  assert.deepEqual([first.body.result.replayed, second.body.result.replayed].sort(), [false, true]);
  assert.equal(first.body.result.stocktakeId, stocktake.id);
  assert.equal(second.body.result.stocktakeId, stocktake.id);
  assert.equal(await stocktakeMovementCount(stocktake.id), 2);
  assert.deepEqual(await inventoryState(a.variantId), { on_hand: "12.000", reserved: "2.000", safety_stock: "1.000", version: 1 });
  assert.deepEqual(await inventoryState(b.variantId), { on_hand: "7.000", reserved: "1.000", safety_stock: "0.000", version: 1 });
});

test("completion racing receipt, waste or adjustment preserves one consistent outcome", async () => {
  const client = await loginAs(manager);
  const scenarios = [
    { operation: "receipt", body: { operation: "receipt", quantity: 2, reason: "Concurrent receipt", expectedVersion: 0 }, manualResult: 12 },
    { operation: "waste", body: { operation: "waste", quantity: 2, reason: "Concurrent waste", expectedVersion: 0 }, manualResult: 8 },
    { operation: "adjustment", body: { operation: "adjustment", actualOnHand: 9, reason: "Concurrent adjustment", expectedVersion: 0 }, manualResult: 9 }
  ];
  for (const scenario of scenarios) {
    const fixture = await createProduct("Race " + scenario.operation);
    const stocktake = await createStocktake(client, [fixture.product.legacyId]);
    await setActuals(client, stocktake, new Map([[fixture.product, 8]]));
    const [completed, manual] = await Promise.all([
      completeStocktake(client, stocktake.id),
      manualOperation(client, fixture.product, "race-" + scenario.operation + "-" + crypto.randomUUID(), scenario.body)
    ]);
    assert.deepEqual([completed.status, manual.status].sort(), [200, 409]);
    const stocktakeWon = completed.status === 200;
    const current = await inventoryState(fixture.variantId);
    assert.equal(current.version, 1);
    assert.equal(await stocktakeMovementCount(stocktake.id), stocktakeWon ? 1 : 0);
    assert.equal(Number(current.on_hand), stocktakeWon ? 8 : scenario.manualResult);
    if (stocktakeWon) {
      assert.equal(manual.body.code, "INVENTORY_VERSION_CONFLICT");
    } else {
      assert.equal(completed.body.code, "STOCKTAKE_VERSION_CONFLICT");
      const cancelled = await cancelStocktake(client, stocktake.id);
      assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
    }
    const finalStatus = await admin.query("SELECT status FROM public.stocktakes WHERE id=$1", [stocktake.id]);
    assert.equal(finalStatus.rows[0].status, stocktakeWon ? "completed" : "cancelled");
  }
});

test("cancel or item patch racing completion never edits a completed document", async () => {
  const clientA = await loginAs(manager);
  const clientB = await loginAs(manager);

  const cancelProduct = await createProduct("Race cancel");
  const cancelStocktakeDoc = await createStocktake(clientA, [cancelProduct.product.legacyId]);
  await setActuals(clientA, cancelStocktakeDoc, new Map([[cancelProduct.product, 8]]));
  const [completeResult, cancelResult] = await Promise.all([
    completeStocktake(clientA, cancelStocktakeDoc.id),
    cancelStocktake(clientB, cancelStocktakeDoc.id)
  ]);
  assert.equal([completeResult.status, cancelResult.status].sort().join(","), "200,409");
  const cancelWon = cancelResult.status === 200;
  const cancelState = await admin.query("SELECT status FROM public.stocktakes WHERE id=$1", [cancelStocktakeDoc.id]);
  assert.equal(cancelState.rows[0].status, cancelWon ? "cancelled" : "completed");
  assert.equal(await stocktakeMovementCount(cancelStocktakeDoc.id), cancelWon ? 0 : 1);
  if (cancelWon) {
    assert.equal(completeResult.body.code, "STOCKTAKE_ALREADY_CANCELLED");
    assert.deepEqual(await inventoryState(cancelProduct.variantId), { on_hand: "10.000", reserved: "2.000", safety_stock: "1.000", version: 0 });
  } else {
    assert.equal(cancelResult.body.code, "STOCKTAKE_CLOSED");
    assert.deepEqual(await inventoryState(cancelProduct.variantId), { on_hand: "8.000", reserved: "2.000", safety_stock: "1.000", version: 1 });
  }

  const patchProduct = await createProduct("Race patch");
  const patchStocktakeDoc = await createStocktake(clientA, [patchProduct.product.legacyId]);
  await setActuals(clientA, patchStocktakeDoc, new Map([[patchProduct.product, 8]]));
  const patchItemId = patchStocktakeDoc.items[0].id;
  const [completePatch, patchResult] = await Promise.all([
    completeStocktake(clientA, patchStocktakeDoc.id),
    patchItem(clientB, patchStocktakeDoc.id, patchItemId, "7")
  ]);
  assert.equal(completePatch.status, 200, JSON.stringify(completePatch.body));
  assert.equal(await stocktakeMovementCount(patchStocktakeDoc.id), 1);
  const patchStocktakeState = await admin.query("SELECT status FROM public.stocktakes WHERE id=$1", [patchStocktakeDoc.id]);
  assert.equal(patchStocktakeState.rows[0].status, "completed");
  if (patchResult.status === 409) {
    assert.equal(patchResult.body.code, "STOCKTAKE_CLOSED");
    assert.deepEqual(await inventoryState(patchProduct.variantId), { on_hand: "8.000", reserved: "2.000", safety_stock: "1.000", version: 1 });
  } else {
    assert.equal(patchResult.status, 200, JSON.stringify(patchResult.body));
    assert.equal(patchResult.body.item.actualOnHand, 7);
    assert.deepEqual(await inventoryState(patchProduct.variantId), { on_hand: "7.000", reserved: "2.000", safety_stock: "1.000", version: 1 });
  }
});

test("failure on the last item rolls back all prior stocktake adjustments", async () => {
  const client = await loginAs(manager);
  const a = await createProduct("Rollback last A");
  const b = await createProduct("Rollback last B", 5, 1, 0);
  const stocktake = await createStocktake(client, [a.product.legacyId, b.product.legacyId]);
  await setActuals(client, stocktake, new Map([[a.product, 12], [b.product, 7]]));
  const items = await stocktakeItems(stocktake.id);
  const lastItem = items[items.length - 1];
  const failingKey = "stocktake:" + stocktake.id + ":" + lastItem.id;
  await admin.query(`
    CREATE OR REPLACE FUNCTION public.phase353_fail_last_stocktake_movement()
    RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.idempotency_key = '${failingKey}' THEN
        RAISE EXCEPTION 'SYNTHETIC_STOCKTAKE_LAST_ITEM_FAILURE';
      END IF;
      RETURN NEW;
    END $$;
  `);
  await admin.query("DROP TRIGGER IF EXISTS phase353_fail_last_stocktake_movement_trigger ON public.inventory_movements");
  await admin.query(
    "CREATE TRIGGER phase353_fail_last_stocktake_movement_trigger BEFORE INSERT ON public.inventory_movements FOR EACH ROW EXECUTE FUNCTION public.phase353_fail_last_stocktake_movement()"
  );
  try {
    const failed = await completeStocktake(client, stocktake.id);
    assert.equal(failed.status, 500, JSON.stringify(failed.body));
    assert.equal(await stocktakeMovementCount(stocktake.id), 0);
    assert.deepEqual(await inventoryState(a.variantId), { on_hand: "10.000", reserved: "2.000", safety_stock: "1.000", version: 0 });
    assert.deepEqual(await inventoryState(b.variantId), { on_hand: "5.000", reserved: "1.000", safety_stock: "0.000", version: 0 });
    const currentItems = await stocktakeItems(stocktake.id);
    assert.ok(currentItems.every((item) => item.applied_delta === null));
    assert.ok(currentItems.every((item) => item.adjustment_movement_id === null));
    assert.ok(currentItems.every((item) => item.applied_at === null));
    const status = await admin.query("SELECT status, completed_at FROM public.stocktakes WHERE id=$1", [stocktake.id]);
    assert.equal(status.rows[0].status, "open");
    assert.equal(status.rows[0].completed_at, null);
  } finally {
    await admin.query("DROP TRIGGER IF EXISTS phase353_fail_last_stocktake_movement_trigger ON public.inventory_movements");
    await admin.query("DROP FUNCTION IF EXISTS public.phase353_fail_last_stocktake_movement()");
  }
  await cancelStocktake(client, stocktake.id);
});

test("completion enforces permissions, store isolation and cancelled/not-found states", async () => {
  const managerClient = await loginAs(manager);
  const catalogClient = await loginAs(catalogUser);
  const supportClient = await loginAs(support);
  const store2Client = await loginAs(managerStore2);
  const product = await createProduct("Permissions complete");
  const stocktake = await createStocktake(managerClient, [product.product.legacyId]);
  await setActuals(managerClient, stocktake, new Map([[product.product, 12]]));

  const catalogResult = await completeStocktake(catalogClient, stocktake.id);
  assert.equal(catalogResult.status, 403);
  const supportResult = await completeStocktake(supportClient, stocktake.id);
  assert.equal(supportResult.status, 403);
  const foreignResult = await completeStocktake(store2Client, stocktake.id);
  assert.equal(foreignResult.status, 404);
  const notFound = await completeStocktake(managerClient, crypto.randomUUID());
  assert.equal(notFound.status, 404);
  assert.equal(notFound.body.code, "STOCKTAKE_NOT_FOUND");

  const cancelled = await cancelStocktake(managerClient, stocktake.id);
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
  const completeCancelled = await completeStocktake(managerClient, stocktake.id);
  assert.equal(completeCancelled.status, 409);
  assert.equal(completeCancelled.body.code, "STOCKTAKE_ALREADY_CANCELLED");
  assert.equal(await stocktakeMovementCount(stocktake.id), 0);
  assert.deepEqual(await inventoryState(product.variantId), { on_hand: "10.000", reserved: "2.000", safety_stock: "1.000", version: 0 });
});
