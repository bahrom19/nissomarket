"use strict";

/*
 * Product-only import of the reviewed Nissomarket clean catalog.
 *
 * The manifest is produced by scripts/catalog-xlsx-to-json.py. This command
 * writes only products/product_translations/default variants via productService:
 * status=draft, no images and no inventory. It is idempotent by importKey ->
 * products.legacy_id.
 */
const fs = require("node:fs");
const path = require("node:path");
const productService = require("../product-service");
const { validateManifest } = require("./catalog-import-lib");

const DEFAULT_STORE_ID = "00000000-0000-0000-0000-000000000001";
const EXPECTED_COUNT = 1096;

function parseArgs(argv) {
  const args = { mode: null, manifest: "", storeId: process.env.STORE_ID || DEFAULT_STORE_ID };
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (value === "--dry-run" || value === "--apply") {
      if (args.mode) throw new Error("Use exactly one of --dry-run or --apply");
      args.mode = value === "--dry-run" ? "dry-run" : "apply";
    } else if (value === "--manifest") {
      args.manifest = argv[++index] || "";
    } else if (value === "--store-id") {
      args.storeId = argv[++index] || "";
    } else if (value === "--help" || value === "-h") {
      args.help = true;
    } else {
      throw new Error(`Unknown argument: ${value}`);
    }
  }
  return args;
}

function printHelp() {
  console.log([
    "Usage:",
    "  node scripts/import-clean-catalog.js --manifest <file>.json --dry-run",
    "  node scripts/import-clean-catalog.js --manifest <file>.json --apply",
    "",
    "Environment: CATALOG_DB_HOST, CATALOG_DB_PORT, CATALOG_DB_NAME, CATALOG_DB_USER,",
    "             CATALOG_DB_PASSWORD, CATALOG_DB_ROLE; STORE_ID is optional."
  ].join("\n"));
}

async function run(args) {
  if (!args.manifest) throw new Error("--manifest is required");
  const manifest = JSON.parse(fs.readFileSync(path.resolve(args.manifest), "utf8"));
  if (!args.storeId) throw new Error("Store ID is required");

  await productService.ping();
  const allCategories = await productService.listAdminCategories(args.storeId);
  const categories = allCategories.filter((category) => category.isActive).map((category) => category.code);
  if (!categories.length) throw new Error("No active categories found for store");

  const validation = validateManifest(manifest, {
    expectedCount: EXPECTED_COUNT,
    excludedCount: 15,
    categories
  });

  if (!validation.ok) {
    return {
      mode: args.mode,
      ok: false,
      validation,
      note: "No database writes were performed."
    };
  }

  const existingProducts = await productService.listAdmin(args.storeId);
  const existingIds = new Set(existingProducts.map((product) => product.id));
  const plannedCreate = manifest.items.filter((item) => !existingIds.has(item.importKey)).length;
  const plannedUpdate = manifest.items.length - plannedCreate;

  const baseReport = {
    mode: args.mode,
    ok: true,
    manifest: {
      source: manifest.source || null,
      items: manifest.items.length,
      excluded: Array.isArray(manifest.excluded) ? manifest.excluded.length : 0,
      categories: categories.length
    },
    validation: {
      errors: 0,
      warnings: validation.warnings
    },
    existing: {
      productsInStore: existingProducts.length,
      matchingImportKeys: manifest.items.length - plannedCreate
    },
    planned: {
      create: plannedCreate,
      update: plannedUpdate,
      products: manifest.items.length,
      images: 0,
      inventoryRows: 0
    }
  };

  if (args.mode === "dry-run") {
    return { ...baseReport, note: "Dry-run complete. No database writes were performed." };
  }

  let created = 0;
  let updated = 0;
  for (const item of manifest.items) {
    const wasPresent = existingIds.has(item.importKey);
    await productService.upsert(args.storeId, {
      id: item.importKey,
      name: item.name,
      nameKz: item.nameKz || "",
      category: item.category,
      saleUnit: item.saleUnit,
      price: item.price,
      costPrice: item.costPrice,
      gtin: item.gtin,
      status: "draft"
    });
    if (wasPresent) updated += 1;
    else created += 1;
  }

  return {
    ...baseReport,
    applied: {
      created,
      updated,
      products: created + updated,
      images: 0,
      inventoryRows: 0
    },
    note: "Product-only import complete. Images and inventory were not written."
  };
}

(async () => {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
    if (args.help) {
      printHelp();
      return;
    }
    if (!args.mode) throw new Error("Choose --dry-run or --apply");
    const report = await run(args);
    console.log(JSON.stringify(report, null, 2));
    if (!report.ok) process.exitCode = 1;
  } catch (error) {
    console.error(JSON.stringify({
      ok: false,
      error: String(error && error.message || error).slice(0, 400)
    }, null, 2));
    process.exitCode = 1;
  } finally {
    await productService.close().catch(() => {});
  }
})();
