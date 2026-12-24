"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const REPO_ROOT = path.resolve(__dirname, "../..");
const RUNNER = path.join(REPO_ROOT, "scripts/migrate.sh");
const PACKAGER = path.join(REPO_ROOT, "scripts/package-migration-runner.sh");

const VALID_MIGRATIONS = [
  ["20261211170000__test_alpha.sql", "CREATE TABLE test_alpha (id integer);\n"],
  ["20261211170100__test_beta.sql", "CREATE TABLE test_beta (id integer);\n"],
  ["20261211170200__test_gamma.sql", "CREATE TABLE test_gamma (id integer);\n"]
];

const SERVICE_FILES = [
  "._20261211170000__test_alpha.sql",
  "._20261211170100__test_beta.sql",
  "._not_a_migration.sql",
  ".DS_Store"
];

test("migration archive packaging and runner ignore AppleDouble service files", () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "nissomarket-migration-hardening-"));
  try {
    const sourceRoot = path.join(temp, "source");
    const sourceMigrations = path.join(sourceRoot, "migrations");
    fs.mkdirSync(path.join(sourceRoot, "scripts"), { recursive: true });
    fs.mkdirSync(sourceMigrations, { recursive: true });
    fs.mkdirSync(path.join(sourceMigrations, "__MACOSX"), { recursive: true });
    fs.copyFileSync(RUNNER, path.join(sourceRoot, "scripts", "migrate.sh"));
    for (const [name, sql] of VALID_MIGRATIONS) {
      fs.writeFileSync(path.join(sourceMigrations, name), sql);
    }
    for (const name of SERVICE_FILES) {
      fs.writeFileSync(path.join(sourceMigrations, name), "THIS IS APPLE DOUBLE DATA, NOT SQL\n");
    }
    fs.writeFileSync(path.join(sourceMigrations, "__MACOSX", "._20261211170000__test_alpha.sql"), "not sql\n");

    const archive = path.join(temp, "runner.tar");
    const pack = spawnSync("bash", [PACKAGER, archive], {
      env: { ...process.env, SOURCE_ROOT: sourceRoot },
      encoding: "utf8"
    });
    assert.equal(pack.status, 0, pack.stderr);
    const packList = spawnSync("tar", ["-tf", archive], { encoding: "utf8" });
    assert.equal(packList.status, 0, packList.stderr);
    const packEntries = packList.stdout.split("\n").filter(Boolean);
    assert.ok(packEntries.includes("scripts/migrate.sh"));
    assert.ok(!packEntries.some((entry) => entry.split("/").some((part) => part.startsWith("."))), packEntries.join("\n"));
    assert.ok(!packEntries.some((entry) => entry.includes("__MACOSX")), packEntries.join("\n"));
    const packagedSql = packEntries.filter((entry) => /^migrations\/[0-9]{14}__[^/]+\.sql$/.test(entry));
    assert.deepEqual(packagedSql.sort(), VALID_MIGRATIONS.map(([name]) => `migrations/${name}`).sort());

    const sourceSql = spawnSync("find", [sourceMigrations, "-maxdepth", "1", "-type", "f", "-name", "*.sql"], { encoding: "utf8" });
    assert.equal(sourceSql.status, 0, sourceSql.stderr);
    assert.equal(sourceSql.stdout.split("\n").filter(Boolean).length, VALID_MIGRATIONS.length + SERVICE_FILES.filter((name) => name.endsWith(".sql")).length);

    const extractRoot = path.join(temp, "extracted");
    fs.mkdirSync(extractRoot);
    const extract = spawnSync("tar", ["-xf", archive, "-C", extractRoot], { encoding: "utf8" });
    assert.equal(extract.status, 0, extract.stderr);
    const extractedMigrations = path.join(extractRoot, "migrations");
    for (const name of SERVICE_FILES) {
      fs.writeFileSync(path.join(extractedMigrations, name), "THIS IS APPLE DOUBLE DATA, NOT SQL\n");
    }

    const fakeBin = path.join(temp, "bin");
    fs.mkdirSync(fakeBin);
    const fakePsql = path.join(fakeBin, "psql");
    fs.writeFileSync(fakePsql, [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      "while [ \"$#\" -gt 0 ]; do",
      "  if [ \"$1\" = \"-f\" ]; then",
      "    shift",
      "    cp \"$1\" \"$CAPTURE_FILE\"",
      "    exit 0",
      "  fi",
      "  shift",
      "done",
      "exit 0",
      ""
    ].join("\n"));
    fs.chmodSync(fakePsql, 0o755);

    const generated = path.join(temp, "generated-migration-script.sql");
    const run = spawnSync("bash", [path.join(extractRoot, "scripts", "migrate.sh")], {
      env: {
        ...process.env,
        PATH: `${fakeBin}:${process.env.PATH || ""}`,
        PGHOST: "unused",
        PGPORT: "1",
        PGUSER: "unused",
        PGDATABASE: "unused",
        CAPTURE_FILE: generated
      },
      encoding: "utf8"
    });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /Migrations: 3/);
    assert.doesNotMatch(run.stderr, /Unrecognized migration filename/);

    const generatedSql = fs.readFileSync(generated, "utf8");
    assert.doesNotMatch(generatedSql, /\._/);
    assert.doesNotMatch(generatedSql, /__MACOSX/);
    for (const [name] of VALID_MIGRATIONS) {
      assert.match(generatedSql, new RegExp(`==\\s*${name.split("__")[0]}\\s*==`));
    }
    const ledgerInserts = (generatedSql.match(/INSERT INTO public\.schema_migrations\(version, name, checksum_sha256\)/g) || []).length;
    assert.equal(ledgerInserts, VALID_MIGRATIONS.length);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});
