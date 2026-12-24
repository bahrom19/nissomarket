"use strict";

const { before, after, test } = require("node:test");
const assert = require("node:assert/strict");

const { startApp } = require("../support/app-server");
const { openAdminClient } = require("../support/test-db");
const { TestHttpClient } = require("../support/http");
const fx = require("../support/fixtures");

let app;
let admin;
let originalSettings;

async function setCheckoutRaw(value) {
  if (value === null) {
    await admin.query(
      "UPDATE public.stores SET settings = settings - 'checkout_enabled' WHERE id=$1",
      [fx.STORE_ID]
    );
    return;
  }
  await admin.query(
    `UPDATE public.stores
        SET settings = jsonb_set(COALESCE(settings, '{}'::jsonb), '{checkout_enabled}', to_jsonb($2::boolean), true)
      WHERE id=$1`,
    [fx.STORE_ID, value]
  );
}

before(async () => {
  admin = await openAdminClient();
  await fx.resetTestFixtures(admin);
  const stored = await admin.query("SELECT settings FROM public.stores WHERE id=$1", [fx.STORE_ID]);
  originalSettings = stored.rows[0].settings;
  await setCheckoutRaw(false);
  app = await startApp({ buyerAccessMode: "guest" });
});

after(async () => {
  try {
    if (app) await app.stop();
    if (admin) {
      await admin.query("UPDATE public.stores SET settings=$2 WHERE id=$1", [fx.STORE_ID, originalSettings]);
      await fx.resetTestFixtures(admin);
    }
  } finally {
    if (admin) await admin.end().catch(() => {});
  }
});

test("public checkout state is anonymous, boolean-only and no-store", async () => {
  const client = new TestHttpClient(app.base);
  const response = await client.request("/api/checkout-state");
  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.deepEqual(Object.keys(response.body), ["checkoutEnabled"]);
  assert.equal(response.body.checkoutEnabled, false);
  assert.equal(typeof response.body.checkoutEnabled, "boolean");
  assert.match(response.headers.get("cache-control") || "", /no-store/i);
});

test("public checkout state follows pause and resume and fails closed without the key", async () => {
  const client = new TestHttpClient(app.base);

  await setCheckoutRaw(true);
  const enabled = await client.request("/api/checkout-state");
  assert.equal(enabled.status, 200, JSON.stringify(enabled.body));
  assert.deepEqual(enabled.body, { checkoutEnabled: true });

  await setCheckoutRaw(false);
  const paused = await client.request("/api/checkout-state");
  assert.equal(paused.status, 200, JSON.stringify(paused.body));
  assert.deepEqual(paused.body, { checkoutEnabled: false });

  await setCheckoutRaw(null);
  const missing = await client.request("/api/checkout-state");
  assert.equal(missing.status, 200, JSON.stringify(missing.body));
  assert.deepEqual(missing.body, { checkoutEnabled: false });
});
