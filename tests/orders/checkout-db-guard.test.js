"use strict";

const { before, after, test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { Client } = require("pg");

const { startApp } = require("../support/app-server");
const { openAdminClient } = require("../support/test-db");
const { TestHttpClient } = require("../support/http");
const fx = require("../support/fixtures");

const STORE_ID = fx.STORE_ID;
let app;
let admin;
let catalog;
let owner;
let category;
let product;
let customer;

async function loginAdmin(user) {
  const client = new TestHttpClient(app.base);
  const result = await client.login(user.email, user.password);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  return client;
}

async function setCheckoutRaw(client, enabled) {
  return client.request("/api/admin/settings/checkout", {
    method: "PUT",
    headers: client.csrfHeaders(),
    body: { enabled }
  });
}

async function setCheckoutJsonRaw(value) {
  await admin.query(
    `UPDATE public.stores
        SET settings = jsonb_set(COALESCE(settings, '{}'::jsonb), '{checkout_enabled}', $2::jsonb, true)
      WHERE id=$1`,
    [STORE_ID, JSON.stringify(value)]
  );
}

async function orderCount() {
  const result = await admin.query("SELECT count(*)::int AS n FROM public.orders");
  return result.rows[0].n;
}

function directOrderSql() {
  return `INSERT INTO public.orders(
    store_id, order_number, customer_id, fulfillment_type, currency,
    subtotal_minor, total_minor, item_count, customer_name, customer_phone, idempotency_key
  ) VALUES ($1,$2,$3,'pickup','KZT',0,0,0,$4,$5,$6)`;
}

function directOrderParams() {
  return [
    STORE_ID,
    "DBGUARD-" + crypto.randomUUID(),
    customer.id,
    "Direct old-app guard test",
    customer.phone,
    "db-guard-" + crypto.randomUUID()
  ];
}

before(async () => {
  admin = await openAdminClient();
  await fx.resetTestFixtures(admin);
  await admin.query(
    "UPDATE public.stores SET settings = jsonb_set(COALESCE(settings, '{}'::jsonb), '{checkout_enabled}', 'true'::jsonb, true) WHERE id=$1",
    [STORE_ID]
  );
  app = await startApp({ buyerAccessMode: "guest" });
  owner = await fx.createUser(admin, { role: "owner", label: "db-guard-owner" });
  category = await fx.createCategory(admin, "db-guard");
  product = await fx.createProduct(admin, {
    categoryId: category.id,
    name: "Synthetic DB guard product",
    priceMinor: 1000
  });
  await fx.ensureProductInventory(admin, product, { onHand: 10 });
  customer = await fx.createCustomer(admin, { label: "db-guard customer" });
  catalog = new Client({
    connectionString: process.env.TEST_CATALOG_DATABASE_URL,
    options: "-c role=nissomarket_catalog"
  });
  await catalog.connect();
});

after(async () => {
  try {
    if (app) await app.stop();
    if (catalog) await catalog.end().catch(() => {});
    if (admin) {
      await admin.query(
        "UPDATE public.stores SET settings = jsonb_set(COALESCE(settings, '{}'::jsonb), '{checkout_enabled}', 'true'::jsonb, true) WHERE id=$1",
        [STORE_ID]
      );
      await fx.resetTestFixtures(admin);
    }
  } finally {
    if (admin) await admin.end().catch(() => {});
  }
});

test("orders INSERT has the DB-level checkout maintenance trigger", async () => {
  const trigger = await admin.query(
    `SELECT tgname
       FROM pg_trigger
      WHERE tgrelid='public.orders'::regclass
        AND tgname='orders_checkout_maintenance_guard'
        AND NOT tgisinternal`
  );
  assert.equal(trigger.rowCount, 1);
  const privilege = await admin.query(
    `SELECT has_function_privilege('nissomarket_catalog', 'public.app_guard_checkout_enabled_before_order()', 'EXECUTE') AS catalog_ok,
            has_function_privilege('nissomarket_app', 'public.app_guard_checkout_enabled_before_order()', 'EXECUTE') AS app_ok`
  );
  assert.equal(privilege.rows[0].catalog_ok, true);
  assert.equal(privilege.rows[0].app_ok, true);
  const functionState = await admin.query(
    `SELECT p.prosecdef,
            pg_get_userbyid(p.proowner) AS owner,
            p.proconfig
       FROM pg_proc p
      WHERE p.oid='public.app_guard_checkout_enabled_before_order()'::regprocedure`
  );
  assert.equal(functionState.rows[0].prosecdef, true);
  assert.equal(functionState.rows[0].owner, "nissomarket_owner");
  assert.ok((functionState.rows[0].proconfig || []).some((item) => /search_path=pg_catalog, pg_temp/.test(item)));
});

test("DB guard blocks direct old-app order inserts when checkout is false and when the key is missing", async () => {
  const ownerClient = await loginAdmin(owner);
  const paused = await setCheckoutRaw(ownerClient, false);
  assert.equal(paused.status, 200, JSON.stringify(paused.body));
  const before = await orderCount();
  await catalog.query("BEGIN");
  try {
    await assert.rejects(
      catalog.query(directOrderSql(), directOrderParams()),
      (error) => {
        assert.equal(error.code, "P0001");
        assert.equal(error.message, "CHECKOUT_PAUSED");
        return true;
      }
    );
  } finally {
    await catalog.query("ROLLBACK");
  }
  assert.equal(await orderCount(), before);

  await admin.query(
    "UPDATE public.stores SET settings = settings - 'checkout_enabled' WHERE id=$1",
    [STORE_ID]
  );
  await catalog.query("BEGIN");
  try {
    await assert.rejects(
      catalog.query(directOrderSql(), directOrderParams()),
      (error) => {
        assert.equal(error.code, "P0001");
        assert.equal(error.message, "CHECKOUT_PAUSED");
        return true;
      }
    );
  } finally {
    await catalog.query("ROLLBACK");
  }
  assert.equal(await orderCount(), before);

  const resumed = await setCheckoutRaw(ownerClient, true);
  assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
  const repaired = await admin.query("SELECT settings->>'checkout_enabled' AS enabled FROM public.stores WHERE id=$1", [STORE_ID]);
  assert.equal(repaired.rows[0].enabled, "true");
});

test("DB guard allows direct old-app inserts only for JSON boolean true and leaves no rows for every other value", async () => {
  try {
    await setCheckoutJsonRaw(true);
    const beforeAllowed = await orderCount();
    await catalog.query("BEGIN");
    try {
      const inserted = await catalog.query(directOrderSql(), directOrderParams());
      assert.equal(inserted.rowCount, 1);
    } finally {
      await catalog.query("ROLLBACK");
    }
    assert.equal(await orderCount(), beforeAllowed);

    const invalid = [
      ["boolean-false", false],
      ["string-true", "true"],
      ["number-one", 1],
      ["null", null]
    ];
    for (const [label, value] of invalid) {
      await setCheckoutJsonRaw(value);
      const before = await orderCount();
      await catalog.query("BEGIN");
      try {
        await assert.rejects(
          catalog.query(directOrderSql(), directOrderParams()),
          (error) => {
            assert.equal(error.code, "P0001", label);
            assert.equal(error.message, "CHECKOUT_PAUSED", label);
            return true;
          }
        );
      } finally {
        await catalog.query("ROLLBACK");
      }
      assert.equal(await orderCount(), before, label);
    }

    const beforeMissing = await orderCount();
    await admin.query(
      "UPDATE public.stores SET settings = settings - 'checkout_enabled' WHERE id=$1",
      [STORE_ID]
    );
    await catalog.query("BEGIN");
    try {
      await assert.rejects(
        catalog.query(directOrderSql(), directOrderParams()),
        (error) => {
          assert.equal(error.code, "P0001");
          assert.equal(error.message, "CHECKOUT_PAUSED");
          return true;
        }
      );
    } finally {
      await catalog.query("ROLLBACK");
    }
    assert.equal(await orderCount(), beforeMissing);
  } finally {
    await setCheckoutJsonRaw(true);
  }
});

test("the migration sets a deterministic true default for new stores", async () => {
  const column = await admin.query(
    `SELECT column_default FROM information_schema.columns
      WHERE table_schema='public' AND table_name='stores' AND column_name='settings'`
  );
  assert.match(column.rows[0].column_default, /checkout_enabled/);
  const code = "db-guard-store-" + crypto.randomBytes(6).toString("hex");
  const inserted = await admin.query(
    `INSERT INTO public.stores(code, name, city, address)
     VALUES ($1, 'DB Guard Store', 'Satpayev', 'Test address')
     RETURNING id, settings`,
    [code]
  );
  try {
    assert.equal(inserted.rows[0].settings.checkout_enabled, true);
  } finally {
    await admin.query("DELETE FROM public.stores WHERE id=$1", [inserted.rows[0].id]);
  }
});
