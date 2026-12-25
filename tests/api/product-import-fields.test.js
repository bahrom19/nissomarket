"use strict";

const { before, after, test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

const { startApp } = require("../support/app-server");
const { openAdminClient } = require("../support/test-db");
const { TestHttpClient } = require("../support/http");
const fx = require("../support/fixtures");

let app;
let admin;
let owner;
let category;

function adminMutation(client, body = {}) {
  return { ...client.csrfHeaders(), "X-Requested-With": "nissomarket-admin", body };
}

async function loginAs(user) {
  const client = new TestHttpClient(app.base);
  const result = await client.login(user.email, user.password);
  assert.equal(result.status, 200);
  return client;
}

async function deleteProduct(legacyId) {
  const product = (await admin.query("SELECT id FROM public.products WHERE legacy_id=$1", [legacyId])).rows[0];
  if (!product) return;
  await admin.query("DELETE FROM public.product_images WHERE product_id=$1", [product.id]);
  await admin.query("DELETE FROM public.product_variants WHERE product_id=$1", [product.id]);
  await admin.query("DELETE FROM public.product_translations WHERE product_id=$1", [product.id]);
  await admin.query("DELETE FROM public.products WHERE id=$1", [product.id]);
}

before(async () => {
  admin = await openAdminClient();
  await fx.resetTestFixtures(admin);
  app = await startApp();
  owner = await fx.createUser(admin, { superAdmin: true, label: "import-fields-owner" });
  category = await fx.createCategory(admin, "import-fields");
});

after(async () => {
  try {
    if (app) await app.stop();
    if (admin) await fx.resetTestFixtures(admin);
  } finally {
    if (admin) await admin.end().catch(() => {});
  }
});

test("admin product API stores raw GTIN and exact purchase cost on the default variant only", async () => {
  const client = await loginAs(owner);
  const legacyId = "import-fields-" + crypto.randomUUID();
  const created = await client.request("/api/admin/products", {
    method: "POST",
    headers: adminMutation(client),
    body: {
      id: legacyId,
      name: "Import fields product",
      category: category.code,
      unit: "",
      saleUnit: "piece",
      price: "100.00",
      oldPrice: "",
      gtin: "000123",
      costPrice: "1.15",
      badge: "",
      description: "",
      details: [],
      status: "draft"
    }
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  try {
    const row = (await admin.query(
      `SELECT p.id, p.status, p.base_price_minor, p.compare_at_price_minor,
              v.gtin, v.cost_price_minor, v.unit_label
         FROM public.products p
         JOIN public.product_variants v ON v.product_id=p.id AND v.is_default
        WHERE p.legacy_id=$1`,
      [legacyId]
    )).rows[0];
    assert.equal(row.status, "draft");
    assert.equal(Number(row.base_price_minor), 10000);
    assert.equal(row.compare_at_price_minor, null);
    assert.equal(row.gtin, "000123");
    assert.equal(Number(row.cost_price_minor), 115);
    assert.equal(row.unit_label, "шт");

    const listed = await client.request("/api/admin/products");
    assert.equal(listed.status, 200);
    const adminProduct = listed.body.products.find((item) => item.id === legacyId);
    assert.equal(adminProduct.costPrice, 1.15);
    assert.equal(adminProduct.gtin, "000123");
    assert.equal(adminProduct.variants.find((variant) => variant.is_default).cost_price_minor, 115);

    // The public read path must never expose purchase cost.
    const active = await client.request("/api/admin/products/" + encodeURIComponent(legacyId), {
      method: "PUT",
      headers: adminMutation(client),
      body: {
        name: "Import fields product",
        category: category.code,
        unit: "",
        saleUnit: "piece",
        price: "100.00",
        oldPrice: "",
        badge: "",
        description: "",
        details: [],
        status: "active"
      }
    });
    assert.equal(active.status, 200, JSON.stringify(active.body));
    const publicClient = new TestHttpClient(app.base);
    const publicList = await publicClient.request("/api/products");
    assert.equal(publicList.status, 200);
    const publicProduct = publicList.body.products.find((item) => item.id === legacyId);
    assert.ok(publicProduct);
    assert.equal(Object.prototype.hasOwnProperty.call(publicProduct, "costPrice"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(publicProduct, "cost_price_minor"), false);
    assert.equal(publicProduct.variants.every((variant) => !("cost_price_minor" in variant)), true);

    // Omitting the new fields preserves the stored default-variant values.
    const preserved = (await admin.query(
      "SELECT gtin, cost_price_minor FROM public.product_variants WHERE product_id=$1 AND is_default",
      [row.id]
    )).rows[0];
    assert.equal(preserved.gtin, "000123");
    assert.equal(Number(preserved.cost_price_minor), 115);
  } finally {
    await deleteProduct(legacyId);
  }
});

test("admin variant API stores GTIN and purchase cost and preserves them on update", async () => {
  const client = await loginAs(owner);
  const legacyId = "import-variant-" + crypto.randomUUID();
  const created = await client.request("/api/admin/products", {
    method: "POST",
    headers: adminMutation(client),
    body: {
      id: legacyId,
      name: "Import variant product",
      category: category.code,
      unit: "",
      saleUnit: "piece",
      price: "100.00",
      oldPrice: "",
      gtin: "000123",
      costPrice: "1.15",
      status: "draft"
    }
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  try {
    const base = "/api/admin/products/" + encodeURIComponent(legacyId) + "/variants";
    const variant = await client.request(base, {
      method: "POST",
      headers: adminMutation(client),
      body: {
        variant_key: "import-pack",
        sku: "IMPORT-" + crypto.randomUUID(),
        size_label: "1 шт",
        unit_label: "упаковка",
        price_minor: 20000,
        compare_at_price_minor: null,
        gtin: "000999",
        cost_price_minor: 150,
        is_active: true,
        is_default: false
      }
    });
    assert.equal(variant.status, 201, JSON.stringify(variant.body));
    assert.equal(variant.body.variant.gtin, "000999");
    assert.equal(variant.body.variant.cost_price_minor, 150);

    const updated = await client.request(base + "/" + encodeURIComponent(variant.body.variant.id), {
      method: "PATCH",
      headers: adminMutation(client),
      body: { gtin: "000888", cost_price_minor: 250 }
    });
    assert.equal(updated.status, 200, JSON.stringify(updated.body));
    assert.equal(updated.body.variant.gtin, "000888");
    assert.equal(updated.body.variant.cost_price_minor, 250);

    const row = (await admin.query(
      "SELECT gtin, cost_price_minor FROM public.product_variants WHERE id=$1",
      [variant.body.variant.id]
    )).rows[0];
    assert.equal(row.gtin, "000888");
    assert.equal(Number(row.cost_price_minor), 250);
  } finally {
    await deleteProduct(legacyId);
  }
});
