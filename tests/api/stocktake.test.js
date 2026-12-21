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
let manager2;
let support;
let catalogUser;
let managerStore2;
let category;
let activeProduct;
let draftProduct;
let archivedProduct;
let unconfiguredProduct;
let store2Id;
let store2Product;
let store2LegacyId;
let otherStoreCategoryId;

async function loginAs(user) {
  const client = new TestHttpClient(app.base);
  const result = await client.login(user.email, user.password);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  return client;
}

function writeHeaders(client) {
  return {
    ...client.csrfHeaders(),
    "X-Requested-With": "nissomarket-admin"
  };
}

async function createStocktake(client, body) {
  return client.request("/api/admin/stocktakes", {
    method: "POST",
    headers: writeHeaders(client),
    body
  });
}

async function patchItem(client, stocktakeId, itemId, actualOnHand, version) {
  const expectedVersion = version === undefined
    ? (await admin.query("SELECT version FROM public.stocktake_items WHERE id=$1", [itemId])).rows[0].version
    : version;
  return client.request(
    "/api/admin/stocktakes/" + encodeURIComponent(stocktakeId) + "/items/" + encodeURIComponent(itemId),
    {
      method: "PATCH",
      headers: writeHeaders(client),
      body: { actualOnHand, version: expectedVersion }
    }
  );
}

async function cancelStocktake(client, stocktakeId) {
  return client.request(
    "/api/admin/stocktakes/" + encodeURIComponent(stocktakeId) + "/cancel",
    { method: "POST", headers: writeHeaders(client) }
  );
}

async function stocktakeByProduct(stocktake, product) {
  return stocktake.items.find((item) => item.productId === product.legacyId);
}

async function createInventoryProduct(name, onHand, reserved, safetyStock) {
  const product = await fx.createProduct(admin, {
    categoryId: category.id,
    name,
    priceMinor: 15000
  });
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

async function inventorySnapshot() {
  const inventory = await admin.query(
    "SELECT variant_id, on_hand, reserved, safety_stock, version FROM public.store_inventory ORDER BY variant_id"
  );
  const movements = await admin.query("SELECT count(*)::int AS n FROM public.inventory_movements");
  return { inventory: inventory.rows, movements: movements.rows[0].n };
}

before(async () => {
  admin = await openAdminClient();
  await fx.resetTestFixtures(admin);
  app = await startApp();
  manager = await fx.createUser(admin, { role: "manager", label: "stocktake-manager" });
  manager2 = await fx.createUser(admin, { role: "manager", label: "stocktake-manager-two" });
  support = await fx.createUser(admin, { role: "support", label: "stocktake-support" });
  catalogUser = await fx.createUser(admin, { role: "catalog", label: "stocktake-catalog" });
  managerStore2 = await fx.createUser(admin, { role: "manager", label: "stocktake-store2-manager" });
  category = await fx.createCategory(admin, "stocktake");

  const activeFixture = await createInventoryProduct("Synthetic stocktake active", 12.345, 2.1, 1.2);
  activeProduct = activeFixture.product;
  draftProduct = (await createInventoryProduct("Synthetic stocktake draft", 7, 1, 2)).product;
  archivedProduct = (await createInventoryProduct("Synthetic stocktake archived", 4, 0, 0)).product;
  await admin.query("UPDATE public.products SET status='draft' WHERE id=$1", [draftProduct.id]);
  await admin.query("UPDATE public.products SET status='archived' WHERE id=$1", [archivedProduct.id]);
  unconfiguredProduct = await fx.createProduct(admin, {
    categoryId: category.id,
    name: "Synthetic stocktake unconfigured",
    priceMinor: 15000
  });

  store2Id = crypto.randomUUID();
  otherStoreCategoryId = crypto.randomUUID();
  await admin.query(
    "INSERT INTO public.stores(id, code, name, city, address) VALUES ($1,$2,$3,'Satpayev','Synthetic address')",
    [store2Id, "stocktake-store2-" + crypto.randomUUID().slice(0, 8), "Stocktake other store"]
  );
  await admin.query(
    "INSERT INTO public.categories(id, store_id, code, sort_order, is_active) VALUES ($1,$2,$3,0,true)",
    [otherStoreCategoryId, store2Id, "stocktake-store2"]
  );
  const roleId = (await admin.query("SELECT id FROM public.roles WHERE code='manager'")).rows[0].id;
  await admin.query("DELETE FROM public.user_store_roles WHERE user_id=$1", [managerStore2.id]);
  await admin.query(
    "INSERT INTO public.user_store_roles(user_id, store_id, role_id) VALUES ($1,$2,$3)",
    [managerStore2.id, store2Id, roleId]
  );

  store2LegacyId = "stocktake-store2-product-" + crypto.randomUUID();
  const product2 = await admin.query(
    `INSERT INTO public.products(id, store_id, category_id, legacy_id, status, sale_unit, package_label,
       base_price_minor, currency, metadata)
     VALUES ($1,$2,$3,$4,'active','piece','1 кг',15000,'KZT','{}'::jsonb)
     RETURNING id`,
    [crypto.randomUUID(), store2Id, otherStoreCategoryId, store2LegacyId]
  );
  store2Product = { id: product2.rows[0].id, legacyId: store2LegacyId };
  const variant2 = await admin.query(
    `INSERT INTO public.product_variants(store_id, product_id, variant_key, size_label, sku, price_minor,
       unit_label, is_default, is_active)
     VALUES ($1,$2,'default','1 кг',$3,15000,'1 кг',true,true)
     RETURNING id`,
    [store2Id, store2Product.id, "LEGACY-" + store2LegacyId]
  );
  await admin.query(
    "INSERT INTO public.store_inventory(store_id,variant_id,on_hand,reserved,safety_stock) VALUES ($1,$2,5,1,1)",
    [store2Id, variant2.rows[0].id]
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

test("scope all snapshots configured active, draft and archived products and reports unconfigured skips", async () => {
  const client = await loginAs(manager);
  const result = await createStocktake(client, { scope: "all", note: "All store stock" });
  assert.equal(result.status, 201, JSON.stringify(result.body));
  const stocktake = result.body.stocktake;
  assert.equal(stocktake.status, "open");
  assert.equal(stocktake.scope, "all");
  assert.equal(stocktake.note, "All store stock");
  assert.equal(stocktake.createdBy, manager.id);
  assert.equal(stocktake.itemsCount, 3);
  assert.equal(stocktake.countedCount, 0);
  assert.equal(result.body.skipped.length, 1);
  assert.equal(result.body.skipped[0].productId, unconfiguredProduct.legacyId);
  assert.equal(result.body.skipped[0].reason, "INVENTORY_NOT_CONFIGURED");

  const activeItem = await stocktakeByProduct(stocktake, activeProduct);
  assert.ok(activeItem);
  assert.equal(activeItem.baselineOnHand, 12.345);
  assert.equal(activeItem.baselineVersion, 0);
  assert.equal(activeItem.baselineReserved, 2.1);
  assert.equal(activeItem.baselineSafetyStock, 1.2);
  assert.equal(activeItem.actualOnHand, null);
  assert.equal(activeItem.productName, "Synthetic stocktake active");
  assert.match(activeItem.productNameKz, /KK/);
  assert.ok(await stocktakeByProduct(stocktake, draftProduct));
  assert.ok(await stocktakeByProduct(stocktake, archivedProduct));

  const detail = await client.request("/api/admin/stocktakes/" + stocktake.id);
  assert.equal(detail.status, 200, JSON.stringify(detail.body));
  assert.equal(detail.body.stocktake.items.length, 3);
  const list = await client.request("/api/admin/stocktakes");
  assert.equal(list.status, 200);
  assert.ok(list.body.stocktakes.some((entry) => entry.id === stocktake.id && entry.itemsCount === 3));
  assert.equal(await admin.query(
    "SELECT count(*)::int AS n FROM public.inventory_movements WHERE store_id=$1",
    [fx.STORE_ID]
  ).then((r) => r.rows[0].n), 0);

  const cancelled = await cancelStocktake(client, stocktake.id);
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
  assert.equal(cancelled.body.stocktake.status, "cancelled");
  assert.equal(cancelled.body.stocktake.cancelledBy, manager.id);
  assert.ok(cancelled.body.stocktake.cancelledAt);
});

test("scope selected deduplicates products, ignores body store/actor and returns only eligible items", async () => {
  const client = await loginAs(manager);
  const result = await createStocktake(client, {
    scope: "selected",
    productIds: [activeProduct.legacyId, activeProduct.legacyId, draftProduct.legacyId, unconfiguredProduct.legacyId],
    note: "Selected count",
    storeId: store2Id,
    actorId: managerStore2.id
  });
  assert.equal(result.status, 201, JSON.stringify(result.body));
  const stocktake = result.body.stocktake;
  assert.equal(stocktake.itemsCount, 2);
  assert.equal(stocktake.createdBy, manager.id);
  assert.equal(result.body.skipped.length, 1);
  assert.equal(result.body.skipped[0].productId, unconfiguredProduct.legacyId);
  assert.equal(result.body.skipped[0].reason, "INVENTORY_NOT_CONFIGURED");
  assert.equal(stocktake.items.filter((item) => item.productId === activeProduct.legacyId).length, 1);
  const draftItem = await stocktakeByProduct(stocktake, draftProduct);
  assert.equal(draftItem.baselineOnHand, 7);
  assert.equal(draftItem.baselineReserved, 1);
  assert.equal(draftItem.baselineSafetyStock, 2);
  await cancelStocktake(client, stocktake.id);
});

test("empty selection, unconfigured-only selection, foreign product and invalid scope are rejected", async () => {
  const client = await loginAs(manager);
  const beforeCount = (await admin.query(
    "SELECT count(*)::int AS n FROM public.stocktakes WHERE store_id=$1",
    [fx.STORE_ID]
  )).rows[0].n;
  const empty = await createStocktake(client, { scope: "selected", productIds: [] });
  assert.equal(empty.status, 400, JSON.stringify(empty.body));
  assert.equal(empty.body.code, "STOCKTAKE_EMPTY");
  const unconfigured = await createStocktake(client, { scope: "selected", productIds: [unconfiguredProduct.legacyId] });
  assert.equal(unconfigured.status, 400, JSON.stringify(unconfigured.body));
  assert.equal(unconfigured.body.code, "STOCKTAKE_EMPTY");
  const foreign = await createStocktake(client, { scope: "selected", productIds: [store2LegacyId] });
  assert.equal(foreign.status, 404, JSON.stringify(foreign.body));
  assert.equal(foreign.body.code, "STOCKTAKE_PRODUCT_NOT_FOUND");
  const invalidScope = await createStocktake(client, { scope: "partial" });
  assert.equal(invalidScope.status, 400);
  assert.equal(invalidScope.body.code, "INVALID_SCOPE");
  assert.equal((await admin.query(
    "SELECT count(*)::int AS n FROM public.stocktakes WHERE store_id=$1",
    [fx.STORE_ID]
  )).rows[0].n, beforeCount);
});

test("saving actualOnHand records the actor/time but never changes inventory", async () => {
  const client = await loginAs(manager);
  const created = await createStocktake(client, { scope: "selected", productIds: [activeProduct.legacyId] });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const stocktake = created.body.stocktake;
  const item = stocktake.items[0];
  const before = await inventorySnapshot();
  const saved = await patchItem(client, stocktake.id, item.id, "15.5");
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.item.actualOnHand, 15.5);
  assert.equal(saved.body.item.countedBy, manager.id);
  assert.ok(saved.body.item.countedAt);
  assert.equal(saved.body.stocktake.countedCount, 1);
  const after = await inventorySnapshot();
  assert.deepEqual(after, before);
  const invalid = await patchItem(client, stocktake.id, item.id, -1);
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.code, "INVALID_ACTUAL_ON_HAND");
  await cancelStocktake(client, stocktake.id);
});

test("item version increments, stale versions conflict and concurrent saves have one winner", async () => {
  const clientA = await loginAs(manager);
  const clientB = await loginAs(manager2);
  const created = await createStocktake(clientA, { scope: "selected", productIds: [activeProduct.legacyId] });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const stocktake = created.body.stocktake;
  const item = stocktake.items[0];
  assert.equal(item.version, 0);

  const directMissing = await clientA.request(
    "/api/admin/stocktakes/" + stocktake.id + "/items/" + item.id,
    { method: "PATCH", headers: writeHeaders(clientA), body: { actualOnHand: "4" } }
  );
  assert.equal(directMissing.status, 400, JSON.stringify(directMissing.body));
  assert.equal(directMissing.body.code, "INVALID_STOCKTAKE_ITEM_VERSION");

  const first = await patchItem(clientA, stocktake.id, item.id, "15.5", 0);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.item.version, 1);
  assert.equal(first.body.item.actualOnHand, 15.5);
  assert.equal(first.body.stocktake.items.find((entry) => entry.id === item.id).version, 1);
  const firstSnapshot = (await admin.query(
    "SELECT actual_on_hand, counted_by, counted_at, version FROM public.stocktake_items WHERE id=$1",
    [item.id]
  )).rows[0];

  const stale = await patchItem(clientA, stocktake.id, item.id, "99", 0);
  assert.equal(stale.status, 409, JSON.stringify(stale.body));
  assert.equal(stale.body.code, "STOCKTAKE_ITEM_VERSION_CONFLICT");
  assert.deepEqual(stale.body.details, {
    itemId: item.id,
    variantId: item.variantId,
    expectedVersion: 0,
    currentVersion: 1,
    currentActualOnHand: 15.5
  });
  const afterConflict = (await admin.query(
    "SELECT actual_on_hand, counted_by, counted_at, version FROM public.stocktake_items WHERE id=$1",
    [item.id]
  )).rows[0];
  assert.deepEqual(afterConflict, firstSnapshot);

  const sameValue = await patchItem(clientA, stocktake.id, item.id, "15.5", 1);
  assert.equal(sameValue.status, 200, JSON.stringify(sameValue.body));
  assert.equal(sameValue.body.item.version, 2);
  const beforeRace = (await admin.query(
    "SELECT actual_on_hand, counted_by, counted_at, version FROM public.stocktake_items WHERE id=$1",
    [item.id]
  )).rows[0];

  const [raceA, raceB] = await Promise.all([
    patchItem(clientA, stocktake.id, item.id, "7.25", 2),
    patchItem(clientB, stocktake.id, item.id, "8", 2)
  ]);
  assert.equal([raceA.status, raceB.status].sort().join(","), "200,409");
  const winner = raceA.status === 200 ? raceA : raceB;
  const loser = raceA.status === 409 ? raceA : raceB;
  assert.equal(winner.body.item.version, 3);
  assert.equal(loser.body.code, "STOCKTAKE_ITEM_VERSION_CONFLICT");
  const winnerValue = winner.body.item.actualOnHand;
  const afterRace = (await admin.query(
    "SELECT actual_on_hand, counted_by, counted_at, version FROM public.stocktake_items WHERE id=$1",
    [item.id]
  )).rows[0];
  assert.equal(Number(afterRace.actual_on_hand), winnerValue);
  assert.equal(afterRace.version, 3);
  assert.equal(loser.body.details.currentVersion, 3);
  assert.equal(loser.body.details.currentActualOnHand, winnerValue);
  assert.notEqual(Number(afterRace.actual_on_hand), Number(beforeRace.actual_on_hand));
  assert.equal((await admin.query(
    "SELECT count(*)::int AS n FROM public.inventory_movements WHERE store_id=$1",
    [fx.STORE_ID]
  )).rows[0].n, 0);
  assert.equal((await patchItem(clientB, stocktake.id, item.id, "55", 2)).status, 409);
  await cancelStocktake(clientA, stocktake.id);
});

test("permissions, store isolation and direct-write grants are enforced", async () => {
  const managerClient = await loginAs(manager);
  const catalogClient = await loginAs(catalogUser);
  const supportClient = await loginAs(support);
  const managerStore2Client = await loginAs(managerStore2);

  const created = await createStocktake(managerClient, { scope: "selected", productIds: [activeProduct.legacyId] });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const store1Stocktake = created.body.stocktake;
  const item = store1Stocktake.items[0];

  const catalogList = await catalogClient.request("/api/admin/stocktakes");
  assert.equal(catalogList.status, 200);
  const catalogDetail = await catalogClient.request("/api/admin/stocktakes/" + store1Stocktake.id);
  assert.equal(catalogDetail.status, 200);
  const catalogCreate = await createStocktake(catalogClient, { scope: "all" });
  assert.equal(catalogCreate.status, 403);
  const catalogPatch = await patchItem(catalogClient, store1Stocktake.id, item.id, 3);
  assert.equal(catalogPatch.status, 403);
  const catalogCancel = await cancelStocktake(catalogClient, store1Stocktake.id);
  assert.equal(catalogCancel.status, 403);
  const supportList = await supportClient.request("/api/admin/stocktakes");
  assert.equal(supportList.status, 403);

  const store2Created = await createStocktake(managerStore2Client, { scope: "all" });
  assert.equal(store2Created.status, 201, JSON.stringify(store2Created.body));
  const store2Stocktake = store2Created.body.stocktake;
  const store2Item = store2Stocktake.items[0];
  const isolateList = await managerClient.request("/api/admin/stocktakes");
  assert.equal(isolateList.body.stocktakes.some((entry) => entry.id === store2Stocktake.id), false);
  const isolateDetail = await managerClient.request("/api/admin/stocktakes/" + store2Stocktake.id);
  assert.equal(isolateDetail.status, 404);
  const isolatePatch = await patchItem(managerClient, store2Stocktake.id, store2Item.id, 2);
  assert.equal(isolatePatch.status, 404);
  const isolateCancel = await cancelStocktake(managerClient, store2Stocktake.id);
  assert.equal(isolateCancel.status, 404);

  const grants = await admin.query(`
    SELECT table_name, privilege_type
      FROM information_schema.role_table_grants
     WHERE grantee='nissomarket_catalog'
       AND table_name IN ('stocktakes','stocktake_items')
       AND privilege_type IN ('INSERT','UPDATE','DELETE','TRUNCATE')
     ORDER BY table_name, privilege_type
  `);
  assert.deepEqual(grants.rows, []);
  const selects = await admin.query(`
    SELECT count(*)::int AS n
      FROM information_schema.role_table_grants
     WHERE grantee='nissomarket_catalog'
       AND table_name IN ('stocktakes','stocktake_items')
       AND privilege_type='SELECT'
  `);
  assert.equal(selects.rows[0].n, 2);

  await cancelStocktake(managerStore2Client, store2Stocktake.id);
  await cancelStocktake(managerClient, store1Stocktake.id);
});

test("closed documents reject item editing and repeated cancellation", async () => {
  const client = await loginAs(manager);
  const created = await createStocktake(client, { scope: "selected", productIds: [draftProduct.legacyId] });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const stocktake = created.body.stocktake;
  const item = stocktake.items[0];
  const saved = await patchItem(client, stocktake.id, item.id, "9");
  assert.equal(saved.status, 200);
  const cancelled = await cancelStocktake(client, stocktake.id);
  assert.equal(cancelled.status, 200);
  const editClosed = await patchItem(client, stocktake.id, item.id, "10");
  assert.equal(editClosed.status, 409, JSON.stringify(editClosed.body));
  assert.equal(editClosed.body.code, "STOCKTAKE_CLOSED");
  const cancelClosed = await cancelStocktake(client, stocktake.id);
  assert.equal(cancelClosed.status, 409);
  assert.equal(cancelClosed.body.code, "STOCKTAKE_CLOSED");
});

test("two concurrent creations allow exactly one open stocktake", async () => {
  const [clientA, clientB] = await Promise.all([loginAs(manager), loginAs(manager)]);
  const [a, b] = await Promise.all([
    createStocktake(clientA, { scope: "all" }),
    createStocktake(clientB, { scope: "selected", productIds: [activeProduct.legacyId] })
  ]);
  assert.equal([a.status, b.status].sort().join(","), "201,409");
  const open = a.status === 201 ? a : b;
  const conflict = a.status === 409 ? a : b;
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.code, "STOCKTAKE_ALREADY_OPEN");
  assert.equal((await admin.query(
    "SELECT count(*)::int AS n FROM public.stocktakes WHERE store_id=$1 AND status='open'",
    [fx.STORE_ID]
  )).rows[0].n, 1);
  const openClient = a.status === 201 ? clientA : clientB;
  await cancelStocktake(openClient, open.body.stocktake.id);
});

test("stocktake create, actual input and cancellation never create movements or alter stock", async () => {
  const client = await loginAs(manager);
  const before = await inventorySnapshot();
  const created = await createStocktake(client, { scope: "selected", productIds: [activeProduct.legacyId] });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const stocktake = created.body.stocktake;
  const saved = await patchItem(client, stocktake.id, stocktake.items[0].id, "20");
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const cancelled = await cancelStocktake(client, stocktake.id);
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
  assert.deepEqual(await inventorySnapshot(), before);
});


test("stocktake write functions are restricted SECURITY DEFINER functions", async () => {
  const funcs = await admin.query(`
    SELECT p.proname,
           pg_get_userbyid(p.proowner) AS owner,
           p.prosecdef AS security_definer,
           p.proconfig AS config
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public'
       AND p.proname IN ('app_create_stocktake','app_set_stocktake_item_actual','app_cancel_stocktake','app_complete_stocktake')
     ORDER BY p.proname
  `);
  assert.equal(funcs.rowCount, 4);
  for (const row of funcs.rows) {
    assert.equal(row.owner, "nissomarket_owner");
    assert.equal(row.security_definer, true);
    assert.ok(Array.isArray(row.config) && row.config.includes("search_path=pg_catalog, pg_temp"));
  }
  const privileges = await admin.query(`
    SELECT has_function_privilege('nissomarket_catalog','public.app_create_stocktake(uuid,uuid,text,text[],text)','EXECUTE') AS create_catalog,
           has_function_privilege('nissomarket_catalog','public.app_set_stocktake_item_actual(uuid,uuid,uuid,numeric,uuid,integer)','EXECUTE') AS item_catalog,
           has_function_privilege('nissomarket_catalog','public.app_cancel_stocktake(uuid,uuid,uuid)','EXECUTE') AS cancel_catalog,
           has_function_privilege('nissomarket_catalog','public.app_complete_stocktake(uuid,uuid,uuid)','EXECUTE') AS complete_catalog,
           has_function_privilege('nissomarket_app','public.app_create_stocktake(uuid,uuid,text,text[],text)','EXECUTE') AS create_app,
           has_function_privilege('nissomarket_auth_login','public.app_create_stocktake(uuid,uuid,text,text[],text)','EXECUTE') AS create_auth,
           to_regprocedure('public.app_set_stocktake_item_actual(uuid,uuid,uuid,numeric,uuid)') IS NULL AS old_item_absent,
           to_regprocedure('public.app_set_stocktake_item_actual(uuid,uuid,uuid,numeric,uuid,integer)') IS NOT NULL AS new_item_present
  `);
  assert.deepEqual(privileges.rows[0], {
    create_catalog: true,
    item_catalog: true,
    cancel_catalog: true,
    complete_catalog: true,
    create_app: false,
    create_auth: false,
    old_item_absent: true,
    new_item_present: true
  });
  const publicExecute = await admin.query(`
    SELECT count(*)::int AS n
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace,
           aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
     WHERE n.nspname = 'public'
       AND p.proname IN ('app_create_stocktake','app_set_stocktake_item_actual','app_cancel_stocktake','app_complete_stocktake')
       AND a.grantee = 0
       AND a.privilege_type = 'EXECUTE'
  `);
  assert.equal(publicExecute.rows[0].n, 0);
});
