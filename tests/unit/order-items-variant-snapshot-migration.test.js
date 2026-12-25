"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const MIGRATIONS = path.resolve(__dirname, "../../migrations");
const FILE = "20261223100000__cart_items_variant_schema.sql";
const RETIRED_FILE = "20261223110000__order_items_variant_snapshot.sql";

function sha256(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

test("order snapshot SQL is folded into the atomic migration and checksummed", () => {
  const files = fs.readdirSync(MIGRATIONS)
    .filter((name) => name.endsWith(".sql") && !name.endsWith(".down.sql"))
    .sort();
  const later = files.filter((name) => name > FILE);
  assert.deepEqual(later, ["20261224100000__strict_checkout_enabled_guard.sql", "20261224160000__pending_order_expiry.sql", "20261225180000__variant_gtin_cost.sql"], "only the reviewed migrations may follow the atomic variant migration");
  assert.equal(files.includes(RETIRED_FILE), false, "former Migration 61 must not remain separate");
  const manifest = fs.readFileSync(path.join(MIGRATIONS, "SHA256SUMS.txt"), "utf8");
  assert.ok(manifest.includes(`${sha256(path.join(MIGRATIONS, FILE))}  ${FILE}`));
});

test("order snapshot section checks history before adding the composite FK", () => {
  const sql = fs.readFileSync(path.join(MIGRATIONS, FILE), "utf8");
  const marker = "-- Former Migration 61 (Phase 42.7.6B)";
  const sectionIndex = sql.indexOf(marker);
  assert.ok(sectionIndex >= 0, "former Migration 61 section must be embedded");
  const section = sql.slice(sectionIndex);
  const dml = section.replace(/--.*$/gm, "");
  for (const needle of [
    "PRODUCT_VARIANTS_COMPOSITE_UNIQUE_MISSING",
    "ORDER_ITEMS_VARIANT_PRODUCT_MISMATCH",
    "ADD COLUMN size_label text",
    "ADD COLUMN package_label text",
    "order_items_variant_same_product",
    "FOREIGN KEY (variant_id, product_id, store_id)",
    "REFERENCES public.product_variants(id, product_id, store_id)"
  ]) {
    assert.ok(section.includes(needle), `missing ${needle}`);
  }
  assert.doesNotMatch(dml, /\b(UPDATE|INSERT)\b|\bDELETE\s+FROM\b/i, "historical order items must not be rewritten");
  assert.doesNotMatch(dml, /^\s*(BEGIN|COMMIT)\s*;/mi);
  const preflight = section.indexOf("ORDER_ITEMS_VARIANT_PRODUCT_MISMATCH");
  const alter = section.indexOf("ALTER TABLE public.order_items");
  assert.ok(preflight >= 0 && preflight < alter, "preflight must run before DDL");
});
