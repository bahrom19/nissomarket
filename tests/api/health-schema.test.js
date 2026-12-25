"use strict";

const { before, after, test } = require("node:test");
const assert = require("node:assert/strict");

const { startApp } = require("../support/app-server");
const { openAdminClient } = require("../support/test-db");
const fx = require("../support/fixtures");

const UNKNOWN_VERSION = "99999999999999";
let app;
let admin;

before(async () => {
  admin = await openAdminClient();
  await fx.resetTestFixtures(admin);
  app = await startApp();
});

after(async () => {
  try {
    if (admin) {
      await admin.query("DELETE FROM public.schema_migrations WHERE version=$1", [UNKNOWN_VERSION]).catch(() => {});
      await fx.resetTestFixtures(admin);
    }
    if (app) await app.stop();
  } finally {
    if (admin) await admin.end().catch(() => {});
  }
});

test("health live and ready include the schema compatibility state on schema 62", async () => {
  const live = await fetch(app.base + "/api/health/live");
  assert.equal(live.status, 200);
  const ready = await fetch(app.base + "/api/health/ready");
  assert.equal(ready.status, 200);
  const body = await ready.json();
  assert.equal(body.ok, true);
  assert.equal(body.checks.schema, true);

  const full = await fetch(app.base + "/api/health");
  assert.equal(full.status, 200);
  const fullBody = await full.json();
  assert.equal(fullBody.checks.schema, true);
});

test("health becomes not-ready when schema compatibility cannot be verified", async () => {
  let inserted = false;
  try {
    await admin.query(
      `INSERT INTO public.schema_migrations(version, name, checksum_sha256, success)
       VALUES ($1, 'phase-42-7-18-unknown-version', $2, true)`,
      [UNKNOWN_VERSION, "f".repeat(64)]
    );
    inserted = true;

    const failed = await fetch(app.base + "/api/health/ready");
    assert.equal(failed.status, 503);
    const failedBody = await failed.json();
    assert.equal(failedBody.ok, false);
    assert.equal(failedBody.checks.schema, false);
    assert.equal(failedBody.checks.catalog, true);

    const live = await fetch(app.base + "/api/health/live");
    assert.equal(live.status, 200);
  } finally {
    if (inserted) {
      await admin.query("DELETE FROM public.schema_migrations WHERE version=$1", [UNKNOWN_VERSION]);
    }
  }

  await new Promise((resolve) => setTimeout(resolve, 1100));
  const recovered = await fetch(app.base + "/api/health/ready");
  assert.equal(recovered.status, 200);
  const recoveredBody = await recovered.json();
  assert.equal(recoveredBody.checks.schema, true);
});
