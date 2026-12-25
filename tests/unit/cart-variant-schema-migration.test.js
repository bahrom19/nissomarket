"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const MIGRATIONS = path.resolve(__dirname, "../../migrations");
const VERSION = "20261223100000";
const FILE = `${VERSION}__cart_items_variant_schema.sql`;

function sha256(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function migrationFiles() {
  return fs.readdirSync(MIGRATIONS)
    .filter((name) => name.endsWith(".sql") && !name.endsWith(".down.sql"))
    .sort();
}

test("cart variant schema migration is present and checksummed", () => {
  const files = migrationFiles();
  assert.ok(files.includes(FILE), "the atomic variant migration must remain present");
  assert.equal(files.includes("20261223110000__order_items_variant_snapshot.sql"), false, "former Migration 61 must not remain separate");
  const later = files.filter((name) => name > FILE);
  assert.deepEqual(later, ["20261224100000__strict_checkout_enabled_guard.sql", "20261224160000__pending_order_expiry.sql", "20261225180000__variant_gtin_cost.sql"], "only the reviewed migrations may follow the atomic variant migration");
  assert.ok(files.includes("20261222100000__product_unit_metadata.sql"));

  const manifest = fs.readFileSync(path.join(MIGRATIONS, "SHA256SUMS.txt"), "utf8");
  assert.ok(manifest.includes(`${sha256(path.join(MIGRATIONS, FILE))}  ${FILE}`));
});

test("cart variant schema migration expands cart identity without filtering converted or expired carts", () => {
  const sql = fs.readFileSync(path.join(MIGRATIONS, FILE), "utf8");
  const dml = sql.replace(/--.*$/gm, "");

  for (const needle of [
    "product_variants_id_product_store_key",
    "UNIQUE (id, product_id, store_id)",
    "ADD COLUMN variant_id uuid",
    "SET variant_id = v.id",
    "v.product_id = ci.product_id",
    "v.store_id = ci.store_id",
    "v.is_default = true",
    "ALTER COLUMN variant_id SET NOT NULL",
    "FOREIGN KEY (variant_id, product_id, store_id)",
    "REFERENCES public.product_variants(id, product_id, store_id)",
    "DROP CONSTRAINT cart_items_pkey",
    "PRIMARY KEY (cart_id, variant_id)",
    "CREATE INDEX IF NOT EXISTS cart_items_variant_idx",
    "CART_ITEMS_DEFAULT_VARIANT_MISSING",
    "CART_ITEMS_VARIANT_DUPLICATE",
    "CART_ITEMS_BACKFILL_SNAPSHOT_CHANGED",
    "CART_ITEMS_VARIANT_LINK_INVALID",
    "CART_ITEMS_PK_UNEXPECTED",
    "CREATE TEMP TABLE cart_items_variant_preflight_before ON COMMIT DROP",
    "Former Migration 61 (Phase 42.7.6B)",
    "PRODUCT_VARIANTS_COMPOSITE_UNIQUE_MISSING",
    "ORDER_ITEMS_VARIANT_PRODUCT_MISMATCH",
    "ADD COLUMN size_label text",
    "ADD COLUMN package_label text",
    "order_items_variant_same_product",
    "GRANT SELECT ON TABLE public.schema_migrations TO nissomarket_catalog"
  ]) {
    assert.ok(sql.includes(needle), `missing ${needle}`);
  }

  // The migration is wrapped by scripts/migrate.sh; it must not manage its own transaction.
  assert.doesNotMatch(dml, /^\s*(BEGIN|COMMIT)\s*;/mi);
  assert.doesNotMatch(dml, /\bDELETE\s+FROM\b/i, "cart rows must not be deleted");

  // Converted carts and expired carts must be included in the default-variant backfill.
  assert.doesNotMatch(dml, /expires_at/i);
  assert.doesNotMatch(dml, /carts?\.status|status\s*=\s*'active'/i);

  // All pre-backfill and destructive-DDL guards must precede the PK replacement.
  const dropIndex = sql.indexOf("DROP CONSTRAINT cart_items_pkey");
  for (const marker of [
    "CART_ITEMS_BACKFILL_SNAPSHOT_CHANGED",
    "CART_ITEMS_DEFAULT_VARIANT_MISSING",
    "CART_ITEMS_VARIANT_DUPLICATE",
    "CART_ITEMS_VARIANT_LINK_INVALID",
    "CART_ITEMS_PK_UNEXPECTED"
  ]) {
    assert.ok(sql.indexOf(marker) >= 0 && sql.indexOf(marker) < dropIndex,
      `${marker} must run before the destructive PK replacement`);
  }
});
