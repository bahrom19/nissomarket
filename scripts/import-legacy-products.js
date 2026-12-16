"use strict";

/*
 * Idempotent legacy product import into the isolated PostgreSQL product catalog.
 * Reads legacy JSON/images read-only, copies images, verifies SHA256.
 * No source mutation, no real orders, no external storage.
 */
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const productService = require("../product-service");

const ROOT = path.join(__dirname, "..");
const LEGACY = process.env.LEGACY_PRODUCTS || "";
const LEGACY_ROOT = process.env.LEGACY_ROOT || "";
if (!LEGACY || !LEGACY_ROOT) throw new Error("LEGACY_PRODUCTS and LEGACY_ROOT are required; no implicit local snapshot path is used");
const STORE_ID = process.env.STORE_ID || "00000000-0000-0000-0000-000000000001";

function hash(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function copyImage(relative) {
  if (!/^assets\/img\/[a-zA-Z0-9._-]+$/.test(relative)) {
    throw new Error("UNSAFE_IMAGE_PATH: " + relative);
  }
  const source = path.join(LEGACY_ROOT, relative);
  const target = path.join(ROOT, relative);
  if (!fs.existsSync(source)) throw new Error("MISSING_IMAGE: " + relative);
  const sourceHash = hash(source);
  if (!fs.existsSync(target)) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(source, target);
  }
  const targetHash = hash(target);
  if (sourceHash !== targetHash) throw new Error("IMAGE_HASH_MISMATCH: " + relative);
  return sourceHash;
}

(async () => {
  const products = JSON.parse(fs.readFileSync(LEGACY, "utf8"));
  if (!Array.isArray(products)) throw new Error("LEGACY_PRODUCTS_NOT_ARRAY");
  const report = { total: products.length, imported: 0, updated: 0, skipped: 0, images: 0, image_checks: [], errors: [] };
  try {
    for (const product of products) {
      try {
        if (!product || typeof product.id !== "string" || !product.id) throw new Error("MISSING_ID");
        if (!product.name || !product.category || !Number.isFinite(Number(product.price))) throw new Error("INVALID_PRODUCT_FIELDS");
        const imageHash = copyImage(product.image);
        report.images += 1;
        const exists = await productService.listAdmin(STORE_ID);
        const wasPresent = exists.some((item) => item.id === product.id);
        await productService.upsert(STORE_ID, {
          id: product.id,
          name: product.name,
          category: product.category,
          price: product.price,
          oldPrice: product.oldPrice == null ? null : product.oldPrice,
          badge: product.badge || "",
          image: product.image,
          color: product.color || "",
          description: product.description || "",
          details: Array.isArray(product.details) ? product.details : [],
          status: "active"
        });
        if (wasPresent) report.updated += 1; else report.imported += 1;
        report.image_checks.push({ id: product.id, image_sha256: imageHash });
      } catch (error) {
        report.skipped += 1;
        report.errors.push({ id: product && product.id || null, error: String(error.message).slice(0, 160) });
      }
    }
    console.log(JSON.stringify(report, null, 2));
    if (report.skipped) process.exitCode = 1;
  } finally {
    await productService.close();
  }
})().catch((error) => {
  console.error(JSON.stringify({ event: "legacy_import_failed", error: String(error.message).slice(0, 160) }));
  process.exitCode = 1;
});
