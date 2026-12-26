"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const {
  EXPECTED_SCHEMA,
  validateSchemaState
} = require("../../schema-compatibility");
const {
  SCHEMA_STATE_QUERY,
  connectionConfig,
  readSchemaState,
  checkDatabaseSchema
} = require("../../scripts/check-schema");

const scriptPath = path.join(__dirname, "..", "..", "scripts", "check-schema.js");

const validState = Object.freeze({
  migration_count: EXPECTED_SCHEMA.migrationCount,
  latest_version: EXPECTED_SCHEMA.version,
  latest_checksum: EXPECTED_SCHEMA.checksum,
  all_success: true
});

test("state JSON succeeds with the expected schema", () => {
  const run = spawnSync(process.execPath, [scriptPath, "--state-json", JSON.stringify(validState)], {
    encoding: "utf8"
  });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /SCHEMA_COMPATIBLE version=20261225180000 migrations=63/);
});

test("state file mode rejects a schema version mismatch", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nissomarket-schema-"));
  const file = path.join(dir, "state.json");
  try {
    fs.writeFileSync(file, JSON.stringify({ ...validState, latest_version: "20261224160000" }));
    const run = spawnSync(process.execPath, [scriptPath, "--state-file", file], { encoding: "utf8" });
    assert.equal(run.status, 1);
    assert.match(run.stderr, /SCHEMA_VERSION_MISMATCH/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("state checks reject a checksum mismatch", () => {
  const run = spawnSync(process.execPath, [
    scriptPath,
    "--state-json",
    JSON.stringify({ ...validState, latest_checksum: "0".repeat(64) })
  ], { encoding: "utf8" });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /SCHEMA_CHECKSUM_MISMATCH/);
});

test("schema state reads happen inside an explicit read-only transaction", async () => {
  const queries = [];
  const client = {
    async query(arg) {
      queries.push(arg);
      if (typeof arg === "string") return { rows: [] };
      if (arg.text !== SCHEMA_STATE_QUERY) throw new Error("unexpected query");
      return { rows: [validState] };
    }
  };
  const row = await readSchemaState(client, EXPECTED_SCHEMA.version);
  assert.deepEqual(row, validState);
  assert.equal(queries[0], "BEGIN READ ONLY");
  assert.equal(queries[1].text, SCHEMA_STATE_QUERY);
  assert.deepEqual(queries[1].values, [EXPECTED_SCHEMA.version]);
  assert.equal(queries[2], "ROLLBACK");
  assert.equal(validateSchemaState(row).compatible, true);
});

test("database mode validates through the same read-only state query", async () => {
  const queries = [];
  let ended = false;
  const fakeClient = {
    async connect() {},
    async query(arg) {
      queries.push(arg);
      if (typeof arg === "string") return { rows: [] };
      if (arg.text !== SCHEMA_STATE_QUERY) throw new Error("unexpected query");
      return { rows: [validState] };
    },
    async end() { ended = true; }
  };
  const result = await checkDatabaseSchema({
    env: {
      CATALOG_DB_HOST: "127.0.0.1",
      CATALOG_DB_NAME: "nissomarket_test",
      CATALOG_DB_USER: "nissomarket_catalog_login",
      CATALOG_DB_PORT: "55470",
      CATALOG_DB_ROLE: "nissomarket_catalog"
    },
    clientFactory: () => fakeClient
  });
  assert.equal(result.compatible, true);
  assert.equal(result.version, EXPECTED_SCHEMA.version);
  assert.equal(queries[0], "BEGIN READ ONLY");
  assert.equal(queries[queries.length - 1], "ROLLBACK");
  assert.equal(ended, true);
});

test("database mode fails clearly when catalog DB configuration is absent", async () => {
  await assert.rejects(
    () => checkDatabaseSchema({ env: {}, clientFactory: () => { throw new Error("must not connect"); } }),
    (error) => error.code === "SCHEMA_CHECK_NOT_CONFIGURED"
  );
  assert.equal(connectionConfig({}), null);
});
