"use strict";

/* Phase 19 idempotent staging-product import with side-effect-free dry run.
   Uses only the explicit staging dataset; never imports orders, users, tests,
   uploads or regression fixtures. */
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const PRODUCTS_FILE = process.env.STAGING_PRODUCTS_FILE || "";
const MANIFEST_FILE = process.env.STAGING_MANIFEST_FILE || "";
const IMAGE_ROOT = process.env.STAGING_IMAGE_ROOT || "";
const DRY_RUN = process.env.STAGING_DRY_RUN === "1" || process.argv.includes("--dry-run");
const STORE_ID = process.env.STORE_ID || "00000000-0000-0000-0000-000000000001";

function sha(file) { return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex"); }
function fail(message) { console.error(JSON.stringify({ ok: false, error: message })); process.exit(1); }
if (!PRODUCTS_FILE) fail("STAGING_PRODUCTS_FILE is required");
if (!IMAGE_ROOT) fail("STAGING_IMAGE_ROOT is required");
if (!fs.existsSync(PRODUCTS_FILE)) fail("staging products file missing");
const products = JSON.parse(fs.readFileSync(PRODUCTS_FILE, "utf8"));
if (!Array.isArray(products)) fail("staging products must be an array");
const ids = new Set();
const rows = [];
for (const p of products) {
  if (!p || typeof p.id !== "string" || !p.id) fail("product missing id");
  if (ids.has(p.id)) fail("duplicate staging product id: " + p.id);
  ids.add(p.id);
  if (!p.name || !p.category || !Number.isFinite(Number(p.price))) fail("invalid staging product: " + p.id);
  if (!/^assets\/img\/[A-Za-z0-9._-]+$/.test(p.image || "")) fail("unsafe image path: " + p.id);
  const imageFile = path.join(IMAGE_ROOT, p.image);
  if (!fs.existsSync(imageFile)) fail("missing staging image: " + p.image);
  rows.push({ id: p.id, image: p.image, image_sha256: sha(imageFile) });
}
let manifest = null;
if (MANIFEST_FILE) {
  manifest = JSON.parse(fs.readFileSync(MANIFEST_FILE, "utf8"));
  if (manifest.kind !== "nissomarket-staging-product-dataset") fail("invalid staging manifest kind");
  if (manifest.product_count !== products.length) fail("staging manifest product count mismatch");
  if (manifest.images.length !== products.length) fail("staging manifest image count mismatch");
  const byId = new Map(manifest.images.map((x) => [x.product_id, x]));
  for (const row of rows) {
    const m = byId.get(row.id); if (!m) fail("image manifest missing product: " + row.id);
    if (m.sha256 !== row.image_sha256) fail("image hash mismatch: " + row.id);
  }
}
const report = { ok: true, mode: DRY_RUN ? "dry-run" : "import", products: products.length, images: rows.length, orders: 0, testFixtures: 0, images_verified: rows.map((x) => ({ id: x.id, image: x.image, sha256: x.image_sha256 })) };
if (DRY_RUN) { console.log(JSON.stringify(report, null, 2)); process.exit(0); }
if (!process.env.CATALOG_DB_HOST || !process.env.CATALOG_DB_NAME || !process.env.CATALOG_DB_USER) fail("catalog DB configuration is required for import");
const productService = require("../product-service");
(async () => {
  try {
    const existing = await productService.listAdmin(STORE_ID);
    const existingIds = new Set(existing.map((x) => x.id));
    let inserted = 0, updated = 0;
    for (const p of products) {
      await productService.upsert(STORE_ID, {
        id: p.id, name: p.name, category: p.category, price: p.price,
        oldPrice: p.oldPrice == null ? null : p.oldPrice, badge: p.badge || "",
        image: p.image, color: p.color || "", saleUnit: p.saleUnit, unitLabel: p.unitLabel,
        description: p.description || "",
        details: Array.isArray(p.details) ? p.details : [], status: "active"
      });
      if (existingIds.has(p.id)) updated += 1; else inserted += 1;
    }
    console.log(JSON.stringify({ ...report, inserted, updated, store_id: STORE_ID }, null, 2));
  } finally { await productService.close(); }
})().catch((e) => { console.error(JSON.stringify({ ok: false, error: String(e.message || e).slice(0, 200) })); process.exit(1); });
