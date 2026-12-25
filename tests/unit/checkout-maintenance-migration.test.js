"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const MIGRATIONS = path.resolve(__dirname, "../../migrations");
const NEW_VERSION = "20261221110000";
const PUBLISHED_PHASE_41_8 = [
  "20261221120000",
  "20261221130000",
  "20261221140000",
  "20261221150000"
];

function version(file) {
  return file.split("__")[0];
}

function sha256(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

test("checkout maintenance migration is ordered after 53 and before the published 54-57 migrations", () => {
  const files = fs.readdirSync(MIGRATIONS)
    .filter((file) => file.endsWith(".sql") && !file.endsWith(".down.sql"))
    .sort();
  const versions = files.map(version);
  const at53 = versions.indexOf("20261220220000");
  assert.ok(at53 >= 0, "migration 53 must exist");
  assert.equal(versions[at53 + 1], NEW_VERSION);
  assert.equal(versions[at53 + 2], PUBLISHED_PHASE_41_8[0]);
  for (const published of PUBLISHED_PHASE_41_8) {
    assert.ok(versions.includes(published), `published migration ${published} must still exist`);
  }
  assert.ok(NEW_VERSION < PUBLISHED_PHASE_41_8[0]);
});

test("checkout maintenance migration uses the existing auth context, DB order guard and only the stores settings default alteration", () => {
  const file = path.join(MIGRATIONS, `${NEW_VERSION}__checkout_maintenance_mode.sql`);
  const sql = fs.readFileSync(file, "utf8");
  for (const needle of [
    "SECURITY DEFINER",
    "public.app_set_store_checkout_enabled",
    "public.app_guard_checkout_enabled_before_order",
    "CREATE TRIGGER orders_checkout_maintenance_guard",
    "settings.write",
    "pg_advisory_xact_lock",
    "pg_advisory_xact_lock_shared",
    "LOCK TABLE public.stores",
    "LOCK TABLE public.orders",
    "checkout_mode.updated",
    "checkout_mode.migration_paused",
    "checkout_enabled",
    "GRANT EXECUTE ON FUNCTION public.app_set_store_checkout_enabled",
    "GRANT EXECUTE ON FUNCTION public.app_guard_checkout_enabled_before_order"
  ]) {
    assert.ok(sql.includes(needle), `missing ${needle}`);
  }
  assert.doesNotMatch(sql, /CREATE\s+TABLE|CREATE\s+SCHEMA|ADD\s+COLUMN|DROP\s+COLUMN|ADD\s+CONSTRAINT/i);
  const alters = [...sql.matchAll(/ALTER\s+TABLE[^;]+;/gi)].map((match) => match[0]);
  assert.equal(alters.length, 1, "only the stores.settings default alteration is allowed");
  assert.match(alters[0], /ALTER\s+TABLE\s+public\.stores\s+ALTER\s+COLUMN\s+settings\s+SET\s+DEFAULT/i);
});

test("migration checksums include the new migration and the published 54-57 checksums", () => {
  const manifest = fs.readFileSync(path.join(MIGRATIONS, "SHA256SUMS.txt"), "utf8").trim().split("\n");
  const entries = new Map(manifest.map((line) => {
    const match = line.match(/^([0-9a-f]{64})\s+(.+)$/);
    assert.ok(match, `bad checksum line: ${line}`);
    return [match[2], match[1]];
  }));
  for (const file of fs.readdirSync(MIGRATIONS).filter((name) => name.endsWith(".sql"))) {
    assert.equal(entries.get(file), sha256(path.join(MIGRATIONS, file)), `checksum mismatch for ${file}`);
  }
  for (const published of PUBLISHED_PHASE_41_8) {
    assert.ok([...entries.keys()].some((name) => name.startsWith(`${published}__`)));
  }
});

test("strict checkout guard migration remains present and preserves the function security contract", () => {
  const file = "20261224100000__strict_checkout_enabled_guard.sql";
  const files = fs.readdirSync(MIGRATIONS)
    .filter((name) => name.endsWith(".sql") && !name.endsWith(".down.sql"))
    .sort();
  assert.ok(files.includes(file), "strict checkout guard migration must remain present");
  assert.ok(files.indexOf(file) < files.indexOf("20261224160000__pending_order_expiry.sql"), "strict checkout guard must precede pending-order-expiry");

  const sql = fs.readFileSync(path.join(MIGRATIONS, file), "utf8");
  const dml = sql.replace(/--.*$/gm, "");
  for (const needle of [
    "SECURITY DEFINER",
    "SET search_path = pg_catalog, pg_temp",
    "pg_advisory_xact_lock_shared",
    "jsonb_typeof(v_settings -> 'checkout_enabled') IS DISTINCT FROM 'boolean'",
    "(v_settings ->> 'checkout_enabled') IS DISTINCT FROM 'true'",
    "RAISE EXCEPTION 'CHECKOUT_PAUSED' USING ERRCODE = 'P0001'",
    "ALTER FUNCTION public.app_guard_checkout_enabled_before_order() OWNER TO nissomarket_owner",
    "REVOKE ALL ON FUNCTION public.app_guard_checkout_enabled_before_order() FROM PUBLIC",
    "GRANT EXECUTE ON FUNCTION public.app_guard_checkout_enabled_before_order()",
    "TO nissomarket_catalog, nissomarket_app"
  ]) {
    assert.ok(sql.includes(needle), `missing ${needle}`);
  }
  assert.doesNotMatch(dml, /CREATE\s+TRIGGER|DROP\s+TRIGGER|ALTER\s+TABLE|CREATE\s+TABLE|DROP\s+FUNCTION/i);
  assert.doesNotMatch(dml, /\b(UPDATE|DELETE|INSERT)\b/i, "strict guard migration must not change data");
});
