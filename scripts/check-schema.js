#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const { dbSslFromEnv, safeMessage } = require("../db-resilience");
const {
  EXPECTED_SCHEMA,
  assertCompatibleSchema,
  validateSchemaState
} = require("../schema-compatibility");

const DEFAULT_QUERY_TIMEOUT_MS = 5000;
const SCHEMA_STATE_QUERY = `
  SELECT
    (SELECT count(*)::int FROM public.schema_migrations) AS migration_count,
    (SELECT max(version) FROM public.schema_migrations) AS latest_version,
    (SELECT checksum_sha256 FROM public.schema_migrations WHERE version = $1) AS latest_checksum,
    (SELECT bool_and(success) FROM public.schema_migrations) AS all_success
`;

function connectionConfig(env = process.env) {
  const host = env.CATALOG_DB_HOST;
  const database = env.CATALOG_DB_NAME;
  const user = env.CATALOG_DB_USER;
  if (!host || !database || !user) return null;
  return {
    host,
    port: Number(env.CATALOG_DB_PORT || 5432),
    database,
    user,
    password: env.CATALOG_DB_PASSWORD || undefined,
    ssl: dbSslFromEnv("CATALOG_DB"),
    connectionTimeoutMillis: Number(env.CATALOG_DB_CONNECT_TIMEOUT_MS || 5000),
    application_name: "nissomarket-schema-check",
    options: "-c role=" + (env.CATALOG_DB_ROLE || "nissomarket_catalog")
  };
}

async function readSchemaState(client, expectedVersion, timeoutMs = DEFAULT_QUERY_TIMEOUT_MS) {
  await client.query("BEGIN READ ONLY");
  try {
    const result = await client.query({
      text: SCHEMA_STATE_QUERY,
      values: [expectedVersion],
      query_timeout: Math.max(1, Number(timeoutMs) || DEFAULT_QUERY_TIMEOUT_MS)
    });
    await client.query("ROLLBACK");
    return result.rows[0] || null;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // Preserve the original error; transaction cleanup is best-effort.
    }
    throw error;
  }
}

async function checkDatabaseSchema(options = {}) {
  const env = options.env || process.env;
  const expected = options.expected || EXPECTED_SCHEMA;
  const config = connectionConfig(env);
  if (!config) {
    throw Object.assign(
      new Error("CATALOG_DB_HOST, CATALOG_DB_NAME and CATALOG_DB_USER are required"),
      { code: "SCHEMA_CHECK_NOT_CONFIGURED" }
    );
  }

  const clientFactory = options.clientFactory || ((value) => {
    const { Client } = require("pg");
    return new Client(value);
  });
  const client = clientFactory(config);
  await client.connect();
  try {
    return await assertCompatibleSchema(
      () => readSchemaState(client, expected.version, options.queryTimeoutMs),
      expected
    );
  } finally {
    await client.end();
  }
}

function loadStateFile(filePath) {
  const raw = fs.readFileSync(filePath, "utf8").trim();
  if (!raw) throw new Error("Schema state file is empty");
  return JSON.parse(raw);
}

function parseCliArgs(argv) {
  if (argv.length === 0) return { mode: "database" };
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) {
    return { mode: "help" };
  }
  if (argv.length === 2 && argv[0] === "--state-file") {
    return { mode: "state", state: loadStateFile(argv[1]) };
  }
  if (argv.length === 2 && argv[0] === "--state-json") {
    return { mode: "state", state: JSON.parse(argv[1]) };
  }
  throw new Error("Usage: check-schema.js [--state-file PATH | --state-json JSON]");
}

async function main(argv = process.argv.slice(2)) {
  try {
    const args = parseCliArgs(argv);
    if (args.mode === "help") {
      console.log("Usage: check-schema.js [--state-file PATH | --state-json JSON]");
      return 0;
    }
    const result = args.mode === "state"
      ? validateSchemaState(args.state, EXPECTED_SCHEMA)
      : await checkDatabaseSchema();
    console.log(
      `SCHEMA_COMPATIBLE version=${result.version} migrations=${result.migrationCount} checksum=${result.checksum}`
    );
    return 0;
  } catch (error) {
    console.error(`${error.code || "SCHEMA_CHECK_FAILED"}: ${safeMessage(error)}`);
    return 1;
  }
}

if (require.main === module) {
  main().then((code) => {
    process.exitCode = code;
  });
}

module.exports = {
  SCHEMA_STATE_QUERY,
  connectionConfig,
  readSchemaState,
  checkDatabaseSchema,
  parseCliArgs,
  main
};
