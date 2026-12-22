"use strict";

const { before, after, test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

const { startApp } = require("../support/app-server");
const { openAdminClient } = require("../support/test-db");
const { TestHttpClient } = require("../support/http");
const fx = require("../support/fixtures");
const inventoryService = require("../../inventory-service");

const HEADER = inventoryService.INITIAL_STOCK_COLUMNS.join(",");

let app;
let admin;
let owner;
let manager;
let catalogUser;
let support;
let category;
let ownerClient;
let catalogClient;
let supportClient;
let foreignStoreId;
let foreignProduct;

function adminMutation(client) {
  return { ...client.csrfHeaders(), "X-Requested-With": "nissomarket-admin" };
}

function escapeCsv(value) {
  const raw = value === null || value === undefined ? "" : String(value);
  return /[",\r\n]/.test(raw) ? '"' + raw.replace(/"/g, '""') + '"' : raw;
}

function csv(rows, header = HEADER) {
  return [header, ...rows.map((row) => row.map(escapeCsv).join(","))].join("\n") + "\n";
}

async function issueDetails(product, storeId = fx.STORE_ID) {
  const result = await admin.query(
    `SELECT v.id AS variant_id, v.sku, p.legacy_id,
            pt.name AS product_name, ct.name AS category_name
       FROM public.product_variants v
       JOIN public.products p ON p.id=v.product_id AND p.store_id=v.store_id
       JOIN public.product_translations pt
         ON pt.product_id=p.id AND pt.store_id=p.store_id AND pt.locale='ru'
       JOIN public.categories c ON c.id=p.category_id AND c.store_id=p.store_id
       JOIN public.category_translations ct
         ON ct.category_id=c.id AND ct.store_id=c.store_id AND ct.locale='ru'
      WHERE p.id=$1 AND p.store_id=$2
      ORDER BY v.is_default DESC, v.id
      LIMIT 1`,
    [product.id, storeId]
  );
  assert.ok(result.rows[0], "product details for test");
  return result.rows[0];
}

function importRow(details, { quantity = "1", safety = "0", reason = "Начальный остаток", overrides = {} } = {}) {
  return [
    overrides.variant_id ?? details.variant_id,
    overrides.sku ?? details.sku,
    overrides.product_id ?? details.legacy_id,
    overrides.product_name ?? details.product_name,
    overrides.category ?? details.category_name,
    quantity,
    safety,
    reason
  ];
}

async function makeCategory(label) {
  return fx.createCategory(admin, label + "-" + fx.uid("cat"));
}

async function makeProduct(label, categoryId = category.id) {
  return fx.createProduct(admin, {
    categoryId,
    name: label + " " + fx.uid("product"),
    priceMinor: 15000
  });
}

async function makeSecondDefault(product) {
  const result = await admin.query(
    `INSERT INTO public.product_variants(
       store_id, product_id, variant_key, size_label, sku, price_minor,
       compare_at_price_minor, unit_label, is_default, is_active
     ) VALUES ($1,$2,'second','1 кг',$3,15000,NULL,'1 кг',true,true)
     RETURNING id`,
    [fx.STORE_ID, product.id, "LEGACY-SECOND-" + product.legacyId]
  );
  return result.rows[0].id;
}

async function createForeignProduct() {
  const storeId = crypto.randomUUID();
  const categoryId = crypto.randomUUID();
  const productId = crypto.randomUUID();
  const legacyId = "foreign-product-" + crypto.randomUUID();
  const sku = "FOREIGN-" + crypto.randomUUID();
  await admin.query(
    `INSERT INTO public.stores(id, code, name, city, address, currency, locale_default, settings)
     VALUES ($1,$2,'Foreign store','Satpayev','Foreign address','KZT','ru','{}'::jsonb)`,
    [storeId, "foreign-" + crypto.randomUUID()]
  );
  await admin.query(
    "INSERT INTO public.categories(id, store_id, code, sort_order, is_active) VALUES ($1,$2,$3,0,true)",
    [categoryId, storeId, "foreign-cat-" + crypto.randomUUID()]
  );
  for (const locale of ["ru", "kk"]) {
    await admin.query(
      "INSERT INTO public.category_translations(category_id, store_id, locale, name, slug) VALUES ($1,$2,$3,$4,$5)",
      [categoryId, storeId, locale, "Foreign category " + locale, "foreign-" + locale + "-" + crypto.randomUUID()]
    );
  }
  await admin.query(
    `INSERT INTO public.products(
       id, store_id, category_id, legacy_id, status, sale_unit, package_label,
       base_price_minor, currency, metadata
     ) VALUES ($1,$2,$3,$4,'active','piece','1 кг',15000,'KZT','{}'::jsonb)`,
    [productId, storeId, categoryId, legacyId]
  );
  for (const locale of ["ru", "kk"]) {
    await admin.query(
      "INSERT INTO public.product_translations(product_id, store_id, locale, name, slug, description, details) VALUES ($1,$2,$3,$4,$5,$6,'[]'::jsonb)",
      [productId, storeId, locale, "Foreign product " + locale, legacyId, "Foreign product"]
    );
  }
  await admin.query(
    `INSERT INTO public.product_variants(
       store_id, product_id, variant_key, size_label, sku, price_minor,
       compare_at_price_minor, unit_label, is_default, is_active
     ) VALUES ($1,$2,'default','1 кг',$3,15000,NULL,'1 кг',true,true)`,
    [storeId, productId, sku]
  );
  foreignStoreId = storeId;
  return { id: productId, legacyId, storeId, sku };
}

async function preview(client, csvText) {
  return client.request("/api/admin/inventory/initial-stock/preview", {
    method: "POST",
    headers: adminMutation(client),
    body: { csv: csvText }
  });
}

async function apply(client, payload) {
  return client.request("/api/admin/inventory/initial-stock/apply", {
    method: "POST",
    headers: adminMutation(client),
    body: payload
  });
}

async function inventory(variantId, storeId = fx.STORE_ID) {
  return (await admin.query(
    "SELECT on_hand, reserved, safety_stock, version FROM public.store_inventory WHERE store_id=$1 AND variant_id=$2",
    [storeId, variantId]
  )).rows[0] || null;
}

async function movementsForBatch(batchId) {
  return (await admin.query(
    `SELECT movement_type, on_hand_delta, reserved_delta, reference_type, reference_id,
            actor_user_id, reason, idempotency_key
       FROM public.inventory_movements
      WHERE reference_type='inventory_import' AND reference_id=$1
      ORDER BY id`,
    [batchId]
  )).rows;
}

before(async () => {
  admin = await openAdminClient();
  await fx.resetTestFixtures(admin);
  app = await startApp();
  owner = await fx.createUser(admin, { superAdmin: true, label: "initial-stock-owner" });
  manager = await fx.createUser(admin, { role: "manager", label: "initial-stock-manager" });
  catalogUser = await fx.createUser(admin, { role: "catalog", label: "initial-stock-catalog" });
  support = await fx.createUser(admin, { role: "support", label: "initial-stock-support" });
  category = await makeCategory("initial-stock");
  ownerClient = new TestHttpClient(app.base);
  catalogClient = new TestHttpClient(app.base);
  supportClient = new TestHttpClient(app.base);
  assert.equal((await ownerClient.login(owner.email, owner.password)).status, 200);
  assert.equal((await catalogClient.login(catalogUser.email, catalogUser.password)).status, 200);
  assert.equal((await supportClient.login(support.email, support.password)).status, 200);
  foreignProduct = await createForeignProduct();
});

after(async () => {
  try {
    if (app) await app.stop();
    if (admin) {
      await fx.resetTestFixtures(admin);
      if (foreignStoreId) await admin.query("DELETE FROM public.stores WHERE id=$1", [foreignStoreId]).catch(() => {});
    }
  } finally {
    if (admin) await admin.end().catch(() => {});
  }
});

test("export contains only eligible products of the selected store and reports default-variant problems", async () => {
  const eligible = await makeProduct("Export eligible");
  const configured = await makeProduct("Export configured");
  await fx.ensureProductInventory(admin, configured, { onHand: 7 });
  const draft = await makeProduct("Export draft");
  await admin.query("UPDATE public.products SET status='draft' WHERE id=$1", [draft.id]);
  const inactiveCategory = await makeCategory("Export inactive category");
  await admin.query("UPDATE public.categories SET is_active=false WHERE id=$1", [inactiveCategory.id]);
  const inactiveCategoryProduct = await makeProduct("Export inactive category product", inactiveCategory.id);
  const noDefault = await makeProduct("Export no default");
  await admin.query("UPDATE public.product_variants SET is_default=false WHERE product_id=$1", [noDefault.id]);
  const inactiveVariant = await makeProduct("Export inactive variant");
  await admin.query("UPDATE public.product_variants SET is_active=false WHERE product_id=$1 AND is_default", [inactiveVariant.id]);

  const response = await ownerClient.request("/api/admin/inventory/initial-stock/export");
  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.equal(response.body.canImport, true);
  assert.equal(response.body.csv.replace(/^\uFEFF/, "").split(/\r?\n/)[0], HEADER);
  const parsed = inventoryService.parseInitialStockCsv(response.body.csv);
  assert.deepEqual(parsed.fatalErrors, []);
  const eligibleDetails = await issueDetails(eligible);
  const exportedVariants = parsed.rows.map((row) => row.variantId);
  assert.ok(exportedVariants.includes(eligibleDetails.variant_id));
  for (const product of [configured, inactiveCategoryProduct, noDefault, inactiveVariant, draft]) {
    assert.equal(exportedVariants.includes((await issueDetails(product)).variant_id), false);
  }
  assert.equal(exportedVariants.includes((await issueDetails(foreignProduct, foreignStoreId)).variant_id), false);
  assert.equal(parsed.rows.length, response.body.summary.eligible);
  assert.ok(response.body.problems.some((problem) => problem.reasons.includes("DEFAULT_VARIANT_MISSING")));
  assert.ok(response.body.problems.some((problem) => problem.reasons.includes("DEFAULT_VARIANT_INACTIVE")));
  assert.ok(response.body.problems.some((problem) => problem.reasons.includes("CATEGORY_INACTIVE")));
  assert.ok(response.body.problems.some((problem) => problem.reasons.includes("INVENTORY_ALREADY_CONFIGURED")));
  const exported = parsed.rows.find((row) => row.variantId === eligibleDetails.variant_id);
  assert.ok(exported);
  assert.equal(exported.initialOnHand, undefined);
  assert.equal(exported.safetyStock, 0);
  assert.equal(exported.reason, "Начальный остаток");

  const catalogExport = await catalogClient.request("/api/admin/inventory/initial-stock/export");
  assert.equal(catalogExport.status, 200);
  assert.equal(catalogExport.body.canImport, false);
  const supportExport = await supportClient.request("/api/admin/inventory/initial-stock/export");
  assert.equal(supportExport.status, 403);
});

test("export and preview treat an ambiguous default variant defensively", async () => {
  const product = await makeProduct("Ambiguous default");
  const details = await issueDetails(product);
  let secondVariantId = null;
  try {
    await admin.query("DROP INDEX public.product_variants_one_default");
    secondVariantId = await makeSecondDefault(product);
    const report = await ownerClient.request("/api/admin/inventory/initial-stock/export");
    assert.equal(report.status, 200);
    assert.ok(report.body.problems.some((problem) =>
      problem.productId === details.legacy_id && problem.reasons.includes("DEFAULT_VARIANT_AMBIGUOUS")
    ));
    const exported = inventoryService.parseInitialStockCsv(report.body.csv);
    assert.equal(exported.rows.some((row) => row.variantId === details.variant_id), false);
    const checked = await preview(ownerClient, csv([importRow(details, { quantity: "1" })]));
    assert.equal(checked.status, 200);
    assert.equal(checked.body.canApply, false);
    assert.ok(checked.body.errors.some((error) => error.code === "DEFAULT_VARIANT_AMBIGUOUS"));
  } finally {
    if (secondVariantId) await admin.query("UPDATE public.product_variants SET is_default=false WHERE id=$1", [secondVariantId]).catch(() => {});
    await admin.query("CREATE UNIQUE INDEX IF NOT EXISTS product_variants_one_default ON public.product_variants (product_id) WHERE is_default").catch(() => {});
  }
});

test("preview and apply import positive and zero opening balances with a replayable batch", async () => {
  const positive = await makeProduct("Import positive");
  const zero = await makeProduct("Import zero");
  const positiveDetails = await issueDetails(positive);
  const zeroDetails = await issueDetails(zero);
  const csvText = csv([importRow(positiveDetails, { quantity: "5" }), importRow(zeroDetails, { quantity: "0" })]);
  const checked = await preview(ownerClient, csvText);
  assert.equal(checked.status, 200, JSON.stringify(checked.body));
  assert.equal(checked.body.validCount, 2);
  assert.equal(checked.body.errorCount, 0);
  assert.equal(checked.body.canApply, true);
  assert.ok(checked.body.previewToken);
  const applied = await apply(ownerClient, {
    batchId: checked.body.batchId,
    previewToken: checked.body.previewToken,
    csv: csvText
  });
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  assert.equal(applied.body.importedCount, 2);
  assert.equal(applied.body.replayed, false);
  const positiveInventory = await inventory(positiveDetails.variant_id);
  const zeroInventory = await inventory(zeroDetails.variant_id);
  assert.equal(Number(positiveInventory.on_hand), 5);
  assert.equal(Number(positiveInventory.reserved), 0);
  assert.equal(Number(positiveInventory.safety_stock), 0);
  assert.equal(Number(zeroInventory.on_hand), 0);
  assert.equal(Number(zeroInventory.reserved), 0);
  assert.equal(Number(zeroInventory.safety_stock), 0);
  const movements = await movementsForBatch(checked.body.batchId);
  assert.equal(movements.length, 2);
  assert.equal(movements.every((movement) => movement.movement_type === "receipt"), true);
  assert.equal(movements.every((movement) => movement.actor_user_id === owner.id), true);
  assert.equal(movements.every((movement) => movement.reason === "Начальный остаток"), true);
  assert.equal(movements.every((movement) => movement.reference_type === "inventory_import"), true);
  assert.ok(movements.some((movement) => Number(movement.on_hand_delta) === 0));
  const beforeReplay = await admin.query("SELECT count(*)::int AS n FROM public.inventory_movements WHERE reference_id=$1", [checked.body.batchId]);
  const replay = await apply(ownerClient, {
    batchId: checked.body.batchId,
    previewToken: checked.body.previewToken,
    csv: csvText
  });
  assert.equal(replay.status, 200, JSON.stringify(replay.body));
  assert.equal(replay.body.replayed, true);
  const afterReplay = await admin.query("SELECT count(*)::int AS n FROM public.inventory_movements WHERE reference_id=$1", [checked.body.batchId]);
  assert.equal(afterReplay.rows[0].n, beforeReplay.rows[0].n);
  assert.equal(Number((await inventory(positiveDetails.variant_id)).on_hand), 5);
});

test("preview rejects negative, malformed, unsafe and incomplete quantities without writing stock", async () => {
  const products = [];
  for (let i = 0; i < 5; i += 1) products.push(await makeProduct("Invalid row " + i));
  const details = await Promise.all(products.map((product) => issueDetails(product)));
  const rows = [
    importRow(details[0], { quantity: "-1" }),
    importRow(details[1], { quantity: "abc" }),
    importRow(details[2], { quantity: "1.2345" }),
    importRow(details[3], { quantity: "1", safety: "5" }),
    importRow(details[4], { quantity: "1", reason: "" })
  ];
  const checked = await preview(ownerClient, csv(rows));
  assert.equal(checked.status, 200);
  assert.equal(checked.body.validCount, 0);
  assert.equal(checked.body.errorCount, 5);
  assert.equal(checked.body.canApply, false);
  assert.equal(checked.body.previewToken, null);
  const codes = new Set(checked.body.errors.map((error) => error.code));
  assert.ok(codes.has("INVALID_INITIAL_ON_HAND"));
  assert.ok(codes.has("INVALID_SAFETY_STOCK"));
  assert.ok(codes.has("REASON_REQUIRED"));
  assert.equal(checked.body.errors.every((error) => Number.isInteger(error.line) && error.line >= 2), true);
  const count = await admin.query("SELECT count(*)::int AS n FROM public.store_inventory WHERE variant_id=ANY($1::uuid[])", [details.map((item) => item.variant_id)]);
  assert.equal(count.rows[0].n, 0);
});

test("preview rejects duplicates and malformed CSV structure", async () => {
  const product = await makeProduct("Duplicate row");
  const details = await issueDetails(product);
  const duplicateCsv = csv([
    importRow(details, { quantity: "1" }),
    importRow(details, { quantity: "2" })
  ]);
  const duplicated = await preview(ownerClient, duplicateCsv);
  assert.equal(duplicated.status, 200);
  assert.equal(duplicated.body.validCount, 1);
  assert.equal(duplicated.body.errorCount, 1);
  assert.equal(duplicated.body.canApply, false);
  assert.ok(duplicated.body.errors.some((error) => error.code === "DUPLICATE_VARIANT" && error.line === 3));

  const missingHeader = await preview(ownerClient, "variant_id,sku,product_id\nx,y,z\n");
  assert.equal(missingHeader.status, 200);
  assert.equal(missingHeader.body.canApply, false);
  assert.ok(missingHeader.body.fatalErrors.some((error) => error.code === "CSV_COLUMNS_MISSING"));
  const unknownHeader = await preview(ownerClient, "variant_id,sku,product_id,product_name,category,initial_on_hand,safety_stock,reason,reserved\n");
  assert.equal(unknownHeader.status, 200);
  assert.equal(unknownHeader.body.canApply, false);
  assert.ok(unknownHeader.body.fatalErrors.some((error) => error.code === "CSV_COLUMNS_UNKNOWN"));
});

test("preview rejects foreign store, inactive records, default-variant anomalies and existing inventory", async () => {
  const inactiveProduct = await makeProduct("Inactive product");
  await admin.query("UPDATE public.products SET status='archived' WHERE id=$1", [inactiveProduct.id]);
  const category = await makeCategory("Inactive category");
  await admin.query("UPDATE public.categories SET is_active=false WHERE id=$1", [category.id]);
  const inactiveCategoryProduct = await makeProduct("Inactive category product", category.id);
  const inactiveVariant = await makeProduct("Inactive variant");
  await admin.query("UPDATE public.product_variants SET is_active=false WHERE product_id=$1 AND is_default", [inactiveVariant.id]);
  const missingDefault = await makeProduct("Missing default");
  await admin.query("UPDATE public.product_variants SET is_default=false WHERE product_id=$1", [missingDefault.id]);
  const configured = await makeProduct("Existing inventory");
  await fx.ensureProductInventory(admin, configured, { onHand: 9 });
  const products = [inactiveProduct, inactiveCategoryProduct, inactiveVariant, missingDefault, configured];
  const details = await Promise.all(products.map((product) => issueDetails(product)));
  const rows = [
    importRow(await issueDetails(foreignProduct, foreignStoreId)),
    ...details.map((item) => importRow(item, { quantity: "1" }))
  ];
  const checked = await preview(ownerClient, csv(rows));
  assert.equal(checked.status, 200);
  assert.equal(checked.body.validCount, 0);
  assert.equal(checked.body.canApply, false);
  const codes = new Set(checked.body.errors.map((error) => error.code));
  assert.ok(codes.has("VARIANT_FOREIGN_STORE"));
  assert.ok(codes.has("PRODUCT_INACTIVE"));
  assert.ok(codes.has("CATEGORY_INACTIVE"));
  assert.ok(codes.has("VARIANT_INACTIVE"));
  assert.ok(codes.has("DEFAULT_VARIANT_MISSING"));
  assert.ok(codes.has("INVENTORY_ALREADY_CONFIGURED"));
  assert.equal(Number((await inventory(details[4].variant_id)).on_hand), 9);
});

test("apply rechecks inventory and rolls back the whole batch when one row became configured", async () => {
  const first = await makeProduct("Rollback first");
  const second = await makeProduct("Rollback second");
  const firstDetails = await issueDetails(first);
  const secondDetails = await issueDetails(second);
  const csvText = csv([importRow(firstDetails, { quantity: "3" }), importRow(secondDetails, { quantity: "4" })]);
  const checked = await preview(ownerClient, csvText);
  assert.equal(checked.body.canApply, true);
  await fx.ensureProductInventory(admin, first, { onHand: 8, overwrite: true });
  const result = await apply(ownerClient, {
    batchId: checked.body.batchId,
    previewToken: checked.body.previewToken,
    csv: csvText
  });
  assert.equal(result.status, 409, JSON.stringify(result.body));
  assert.equal(Number((await inventory(firstDetails.variant_id)).on_hand), 8);
  assert.equal(await inventory(secondDetails.variant_id), null);
  const movements = await movementsForBatch(checked.body.batchId);
  assert.equal(movements.length, 0);
});

test("two concurrent batches cannot create the same opening balance twice", async () => {
  const product = await makeProduct("Concurrent initial stock");
  const details = await issueDetails(product);
  const csvText = csv([importRow(details, { quantity: "2" })]);
  const firstPreview = await preview(ownerClient, csvText);
  const secondPreview = await preview(ownerClient, csvText);
  assert.equal(firstPreview.body.canApply, true);
  assert.equal(secondPreview.body.canApply, true);
  const firstApply = apply(ownerClient, {
    batchId: firstPreview.body.batchId,
    previewToken: firstPreview.body.previewToken,
    csv: csvText
  });
  const secondApply = apply(ownerClient, {
    batchId: secondPreview.body.batchId,
    previewToken: secondPreview.body.previewToken,
    csv: csvText
  });
  const [one, two] = await Promise.all([firstApply, secondApply]);
  assert.deepEqual([one.status, two.status].sort(), [200, 409], JSON.stringify([one.body, two.body]));
  const rows = await admin.query("SELECT count(*)::int AS n FROM public.store_inventory WHERE variant_id=$1", [details.variant_id]);
  assert.equal(rows.rows[0].n, 1);
  assert.equal((await movementsForBatch(firstPreview.body.batchId)).length + (await movementsForBatch(secondPreview.body.batchId)).length, 1);
});

test("apply requires a successful preview of the same file", async () => {
  const product = await makeProduct("Preview requirement");
  const details = await issueDetails(product);
  const original = csv([importRow(details, { quantity: "2" })]);
  const noPreview = await apply(ownerClient, { batchId: crypto.randomUUID(), previewToken: "not-a-token", csv: original });
  assert.equal(noPreview.status, 409, JSON.stringify(noPreview.body));
  const checked = await preview(ownerClient, original);
  const changed = csv([importRow(details, { quantity: "3" })]);
  const changedResult = await apply(ownerClient, {
    batchId: checked.body.batchId,
    previewToken: checked.body.previewToken,
    csv: changed
  });
  assert.equal(changedResult.status, 409, JSON.stringify(changedResult.body));
  assert.equal(await inventory(details.variant_id), null);
  const applied = await apply(ownerClient, {
    batchId: checked.body.batchId,
    previewToken: checked.body.previewToken,
    csv: original
  });
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
});

test("initial-stock endpoints enforce authentication, CSRF, permissions and manager access", async () => {
  const product = await makeProduct("Permissions");
  const details = await issueDetails(product);
  const csvText = csv([importRow(details, { quantity: "1" })]);
  const anonymous = new TestHttpClient(app.base);
  const unauth = await anonymous.request("/api/admin/inventory/initial-stock/preview", {
    method: "POST",
    headers: { "X-Requested-With": "nissomarket-admin" },
    body: { csv: csvText }
  });
  assert.equal(unauth.status, 401);
  const noCsrf = await ownerClient.request("/api/admin/inventory/initial-stock/preview", {
    method: "POST",
    headers: { "X-Requested-With": "nissomarket-admin" },
    body: { csv: csvText }
  });
  assert.equal(noCsrf.status, 403);
  const noHeader = await ownerClient.request("/api/admin/inventory/initial-stock/preview", {
    method: "POST",
    headers: ownerClient.csrfHeaders(),
    body: { csv: csvText }
  });
  assert.equal(noHeader.status, 403);
  const catalogPreview = await preview(catalogClient, csvText);
  assert.equal(catalogPreview.status, 403);
  const managerClient = new TestHttpClient(app.base);
  assert.equal((await managerClient.login(manager.email, manager.password)).status, 200);
  const managerPreview = await preview(managerClient, csvText);
  assert.equal(managerPreview.status, 200);
  const managerApply = await apply(managerClient, {
    batchId: managerPreview.body.batchId,
    previewToken: managerPreview.body.previewToken,
    csv: csvText
  });
  assert.equal(managerApply.status, 200, JSON.stringify(managerApply.body));
});
