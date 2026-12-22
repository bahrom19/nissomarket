"use strict";

/*
 * Idempotent legacy product import into the isolated PostgreSQL product catalog.
 * Reads legacy JSON/images read-only, copies images, verifies SHA256.
 * No source mutation, no real orders, no external storage.
 */
const fs = require("node:fs");
const path = require("node:path");
const productService = require("../product-service");
const { runLegacyImport } = require("./legacy-product-import");

const ROOT = path.join(__dirname, "..");
const LEGACY = process.env.LEGACY_PRODUCTS || "";
const LEGACY_ROOT = process.env.LEGACY_ROOT || "";
if (!LEGACY || !LEGACY_ROOT) throw new Error("LEGACY_PRODUCTS and LEGACY_ROOT are required; no implicit local snapshot path is used");
const STORE_ID = process.env.STORE_ID || "00000000-0000-0000-0000-000000000001";


(async () => {
  const products = JSON.parse(fs.readFileSync(LEGACY, "utf8"));
  if (!Array.isArray(products)) throw new Error("LEGACY_PRODUCTS_NOT_ARRAY");
  try {
    const results = await runLegacyImport({
      products,
      legacyRoot: LEGACY_ROOT,
      targetRoot: ROOT,
      productService,
      storeId: STORE_ID
    });
    const report = { total: products.length, imported: 0, updated: 0, skipped: 0, images: 0, image_checks: [], errors: [] };
    for (const result of results) {
      report.images += 1;
      if (result.wasPresent) report.updated += 1; else report.imported += 1;
      report.image_checks.push({ id: result.id, image_sha256: result.imageHash });
    }
    console.log(JSON.stringify(report, null, 2));
  } catch (error) {
    let event = "legacy_import_commit_failed";
    if (error && error.stage === "preflight") event = "legacy_import_preflight_failed";
    else if (error && error.stage === "prepare") event = "legacy_import_prepare_failed";
    const details = {
      event,
      total: products.length,
      error: String(error && error.message || error).slice(0, 160)
    };
    if (error && error.stage === "preflight") details.errors = error.preflightErrors || [];
    else details.cleanup_errors = error && Array.isArray(error.cleanupErrors) ? error.cleanupErrors : [];
    console.log(JSON.stringify(details, null, 2));
    process.exitCode = 1;
  } finally {
    await productService.close();
  }
})().catch((error) => {
  console.error(JSON.stringify({ event: "legacy_import_failed", error: String(error.message).slice(0, 160) }));
  process.exitCode = 1;
});
