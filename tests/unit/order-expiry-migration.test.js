"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const MIGRATIONS = path.resolve(__dirname, "../../migrations");
const FILE = "20261224160000__pending_order_expiry.sql";
const VERSION = "20261224160000";
const TARGET_ORDER_ID = "1fa481d7-516b-404b-806d-f706b0f2f654";

function sha256(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

test("pending-order-expiry migration is present and checksummed", () => {
  const files = fs.readdirSync(MIGRATIONS)
    .filter((name) => name.endsWith(".sql") && !name.endsWith(".down.sql"))
    .sort();
  assert.ok(files.includes(FILE), "the expiration migration must remain present");
  assert.ok(files.includes("20261224100000__strict_checkout_enabled_guard.sql"));

  const manifest = fs.readFileSync(path.join(MIGRATIONS, "SHA256SUMS.txt"), "utf8");
  assert.ok(manifest.includes(`${sha256(path.join(MIGRATIONS, FILE))}  ${FILE}`));

  const expected = require("../../schema-compatibility").EXPECTED_SCHEMA;
  const latest = files.at(-1);
  assert.equal(expected.version, latest.replace(/__.*$/, ""));
  assert.equal(expected.migrationCount, files.length);
  assert.equal(expected.checksum, sha256(path.join(MIGRATIONS, latest)));
});

test("expiration migration defines the constrained system principal and safe transition guards", () => {
  const sql = fs.readFileSync(path.join(MIGRATIONS, FILE), "utf8");
  const dml = sql.replace(/--.*$/gm, "");

  for (const needle of [
    "SECURITY DEFINER",
    "SET search_path = pg_catalog, pg_temp",
    "order_expiry_worker",
    "orders.update",
    "inventory.adjust",
    "permission_id NOT IN (v_permission, v_inventory_permission)",
    "is_super_admin",
    "false",
    "app_seed_order_expiry_system_actor",
    "app_expire_stale_orders",
    "pg_try_advisory_xact_lock",
    "hashtext('nissomarket:pending-order-expiry')",
    "FOR UPDATE",
    "app_transition_order",
    "payment_method = 'cash'",
    "payment_method IN ('remote', 'qr')",
    "interval '60 minutes'",
    "interval '30 minutes'",
    "payment_status IN ('unpaid', 'pending')",
    "p_cutoff timestamptz DEFAULT NULL",
    "o.placed_at > p_cutoff",
    "v_order.placed_at <= p_cutoff",
    "'authorized', 'paid', 'partially_paid'",
    "GRANT EXECUTE ON FUNCTION public.app_expire_stale_orders(integer, timestamptz, timestamptz) TO nissomarket_auth",
    "REVOKE ALL ON FUNCTION public.app_expire_stale_orders(integer, timestamptz, timestamptz) FROM PUBLIC"
  ]) {
    assert.ok(sql.includes(needle), `missing ${needle}`);
  }

  assert.match(sql, /WHERE o\.status = 'pending'[\s\S]*FOR UPDATE[\s\S]*app_transition_order/);
  assert.equal(sql.includes(TARGET_ORDER_ID), false, "the Staging audit order must not be hard-coded");
  assert.doesNotMatch(dml, /^\s*(BEGIN|COMMIT)\s*;/mi);
  assert.doesNotMatch(dml, /CREATE\s+TABLE|CREATE\s+TRIGGER|CREATE\s+EXTENSION|CREATE\s+SCHEMA/i);
  assert.doesNotMatch(dml, /UPDATE\s+public\.orders|DELETE\s+FROM\s+public\.orders/i, "migration must not rewrite existing orders");
});
