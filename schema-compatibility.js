"use strict";

const EXPECTED_SCHEMA = Object.freeze({
  version: "20261224160000",
  migrationCount: 62,
  checksum: "890de0fa2e0589d4ba7a2266bb4b142bdd9afa142271939ccc18c4d0dfe7cc47"
});

class SchemaCompatibilityError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "SchemaCompatibilityError";
    this.code = code;
    this.status = 503;
    this.details = details;
    if (details && details.cause) this.cause = details.cause;
  }
}

function invalidState(message, details) {
  return new SchemaCompatibilityError("SCHEMA_STATE_INVALID", message, details);
}

function validateSchemaState(row, expected = EXPECTED_SCHEMA) {
  if (!row || typeof row !== "object") {
    throw invalidState("Schema compatibility check returned no state");
  }
  const count = Number(row.migration_count);
  const latest = row.latest_version == null ? "" : String(row.latest_version).trim();
  const checksum = row.latest_checksum == null ? "" : String(row.latest_checksum).trim();
  if (!Number.isInteger(count) || count < 0 || !latest || row.all_success !== true) {
    throw invalidState("Schema migration state is incomplete or invalid", {
      migrationCount: row.migration_count,
      latestVersion: row.latest_version,
      allSuccess: row.all_success
    });
  }
  if (latest !== expected.version) {
    throw new SchemaCompatibilityError(
      "SCHEMA_VERSION_MISMATCH",
      `Expected schema version ${expected.version}, got ${latest}`,
      { expectedVersion: expected.version, actualVersion: latest, migrationCount: count }
    );
  }
  if (count !== expected.migrationCount) {
    throw new SchemaCompatibilityError(
      "SCHEMA_MIGRATION_COUNT_MISMATCH",
      `Expected ${expected.migrationCount} applied migrations, got ${count}`,
      { expectedCount: expected.migrationCount, actualCount: count, version: latest }
    );
  }
  if (!checksum) {
    throw invalidState("Schema migration checksum is missing", { version: latest });
  }
  if (checksum !== expected.checksum) {
    throw new SchemaCompatibilityError(
      "SCHEMA_CHECKSUM_MISMATCH",
      `Migration ${expected.version} checksum does not match the supported backend`,
      { expectedChecksum: expected.checksum, actualChecksum: checksum, version: latest }
    );
  }
  return {
    compatible: true,
    version: latest,
    migrationCount: count,
    checksum
  };
}

async function assertCompatibleSchema(readState, expected = EXPECTED_SCHEMA) {
  let row;
  try {
    row = await readState();
  } catch (cause) {
    throw new SchemaCompatibilityError(
      "SCHEMA_CHECK_FAILED",
      "Schema compatibility check could not read schema_migrations",
      { cause }
    );
  }
  return validateSchemaState(row, expected);
}

module.exports = {
  EXPECTED_SCHEMA,
  SchemaCompatibilityError,
  validateSchemaState,
  assertCompatibleSchema
};
