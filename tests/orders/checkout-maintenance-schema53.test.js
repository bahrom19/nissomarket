"use strict";

const { before, after, test } = require("node:test");
const assert = require("node:assert/strict");

const { startApp } = require("../support/app-server");
const { openAdminClient } = require("../support/test-db");
const { TestHttpClient } = require("../support/http");
const fx = require("../support/fixtures");

const FUNCTION = "public.app_set_store_checkout_enabled(uuid, uuid, boolean, text)";
let app;
let admin;
let owner;
let originalSettings;
let granted = true;

async function revoke() {
  await admin.query(`REVOKE EXECUTE ON FUNCTION ${FUNCTION} FROM nissomarket_auth`);
  granted = false;
}

async function grant() {
  await admin.query(`GRANT EXECUTE ON FUNCTION ${FUNCTION} TO nissomarket_auth`);
  granted = true;
}

before(async () => {
  admin = await openAdminClient();
  await fx.resetTestFixtures(admin);
  const stored = await admin.query("SELECT settings FROM public.stores WHERE id=$1", [fx.STORE_ID]);
  originalSettings = stored.rows[0].settings;
  await admin.query("UPDATE public.stores SET settings = settings - 'checkout_enabled' WHERE id=$1", [fx.STORE_ID]);
  await revoke();
  app = await startApp({ buyerAccessMode: "guest" });
  owner = await fx.createUser(admin, { role: "owner", label: "checkout-old-schema-owner" });
});

after(async () => {
  try {
    if (app) await app.stop();
    if (admin) {
      if (!granted) await grant();
      await admin.query("UPDATE public.stores SET settings=$2 WHERE id=$1", [fx.STORE_ID, originalSettings]);
      await fx.resetTestFixtures(admin);
    }
  } finally {
    if (admin) await admin.end().catch(() => {});
  }
});

test("app starts and admin API stays safe while the checkout migration function is unavailable", async () => {
  const health = await fetch(`${app.base}/api/health/ready`);
  assert.equal(health.status, 200);
  const login = new TestHttpClient(app.base);
  assert.equal((await login.login(owner.email, owner.password)).status, 200);

  const state = await login.request("/api/admin/settings/checkout");
  assert.equal(state.status, 200);
  assert.equal(state.body.checkoutEnabled, false);

  const denied = await login.request("/api/admin/settings/checkout", {
    method: "PUT",
    headers: login.csrfHeaders(),
    body: { enabled: false }
  });
  assert.equal(denied.status, 503, JSON.stringify(denied.body));
  assert.equal(denied.body.code, "CHECKOUT_MAINTENANCE_MIGRATION_REQUIRED");
  const stored = await admin.query("SELECT settings->>'checkout_enabled' AS enabled FROM public.stores WHERE id=$1", [fx.STORE_ID]);
  assert.equal(stored.rows[0].enabled, null);
});
