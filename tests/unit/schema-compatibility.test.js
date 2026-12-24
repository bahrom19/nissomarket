"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");

const {
  EXPECTED_SCHEMA,
  assertCompatibleSchema,
  validateSchemaState
} = require("../../schema-compatibility");

function state(overrides = {}) {
  return {
    migration_count: EXPECTED_SCHEMA.migrationCount,
    latest_version: EXPECTED_SCHEMA.version,
    latest_checksum: EXPECTED_SCHEMA.checksum,
    all_success: true,
    ...overrides
  };
}

test("schema 61 with the strict checkout guard migration row is compatible", () => {
  const result = validateSchemaState(state());
  assert.deepEqual(result, {
    compatible: true,
    version: EXPECTED_SCHEMA.version,
    migrationCount: EXPECTED_SCHEMA.migrationCount,
    checksum: EXPECTED_SCHEMA.checksum
  });
});

test("schema 59 and schema 60 are rejected", () => {
  for (const [version, count] of [
    ["20261222100000", 59],
    ["20261223100000", 60]
  ]) {
    assert.throws(
      () => validateSchemaState(state({
        migration_count: count,
        latest_version: version
      })),
      (error) => error.code === "SCHEMA_VERSION_MISMATCH"
    );
  }
});

test("an unknown migration version is rejected", () => {
  assert.throws(
    () => validateSchemaState(state({
      latest_version: "20991231235959"
    })),
    (error) => error.code === "SCHEMA_VERSION_MISMATCH"
  );
});

test("a malformed or missing schema migration state is rejected", () => {
  assert.throws(() => validateSchemaState(null), (error) => error.code === "SCHEMA_STATE_INVALID");
  assert.throws(
    () => validateSchemaState(state({ migration_count: 61, latest_version: "", latest_checksum: "" })),
    (error) => error.code === "SCHEMA_STATE_INVALID"
  );
  assert.throws(
    () => validateSchemaState(state({ all_success: false })),
    (error) => error.code === "SCHEMA_STATE_INVALID"
  );
});

test("a different checksum for the expected version is rejected", () => {
  assert.throws(
    () => validateSchemaState(state({ latest_checksum: "0".repeat(64) })),
    (error) => error.code === "SCHEMA_CHECKSUM_MISMATCH"
  );
});

test("an extra or missing migration count is rejected", () => {
  assert.throws(
    () => validateSchemaState(state({ migration_count: 62 })),
    (error) => error.code === "SCHEMA_MIGRATION_COUNT_MISMATCH"
  );
});

test("database read failure is fail-closed", async () => {
  await assert.rejects(
    assertCompatibleSchema(async () => {
      throw Object.assign(new Error("database unavailable"), { code: "ECONNREFUSED" });
    }),
    (error) => error.code === "SCHEMA_CHECK_FAILED"
  );
});

test("a malformed compatibility query result is fail-closed", async () => {
  await assert.rejects(
    assertCompatibleSchema(async () => ({ migration_count: 61 })),
    (error) => error.code === "SCHEMA_STATE_INVALID"
  );
});

test("normal startup state resolves", async () => {
  const result = await assertCompatibleSchema(async () => state());
  assert.equal(result.compatible, true);
  assert.equal(result.version, EXPECTED_SCHEMA.version);
});
