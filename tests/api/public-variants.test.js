"use strict";

const { before, after, test } = require("node:test");
const assert = require("node:assert/strict");

const { startApp } = require("../support/app-server");
const { openAdminClient } = require("../support/test-db");
const { TestHttpClient } = require("../support/http");
const fx = require("../support/fixtures");

let app;
let admin;
let manager;
let category;

async function loginAs(user) {
  const client = new TestHttpClient(app.base);
  const result = await client.login(user.email, user.password);
  assert.equal(result.status, 200);
  return client;
}

function adminMutation(client) {
  return { ...client.csrfHeaders(), "X-Requested-With": "nissomarket-admin" };
}

async function makeProduct(label) {
  const product = await fx.createProduct(admin, {
    categoryId: category.id,
    name: `Public variant ${label}`,
    priceMinor: 12345
  });
  await admin.query(
    "UPDATE public.product_variants SET unit_label='шт', size_label='1 шт' WHERE product_id=$1 AND is_default",
    [product.id]
  );
  await admin.query(
    "UPDATE public.products SET package_label='1 шт', sale_unit='piece' WHERE id=$1",
    [product.id]
  );
  return product;
}

async function createVariant(client, product, overrides = {}) {
  const key = fx.uid("public-variant");
  return client.request("/api/admin/products/" + encodeURIComponent(product.legacyId) + "/variants", {
    method: "POST",
    headers: adminMutation(client),
    body: {
      variant_key: key,
      sku: `SKU-${key}`,
      size_label: "500 г",
      unit_label: "упаковка",
      price_minor: 15000,
      compare_at_price_minor: 18000,
      is_active: true,
      is_default: false,
      ...overrides
    }
  });
}

async function productResponse(product) {
  const response = await new TestHttpClient(app.base).request("/api/products");
  assert.equal(response.status, 200);
  return response.body.products.find((entry) => entry.id === product.legacyId);
}

before(async () => {
  admin = await openAdminClient();
  await fx.resetTestFixtures(admin);
  app = await startApp();
  manager = await fx.createUser(admin, { role: "manager", label: "public-variant-manager" });
  category = await fx.createCategory(admin, "public-variant");
});

after(async () => {
  try {
    if (app) await app.stop();
    if (admin) await fx.resetTestFixtures(admin);
  } finally {
    if (admin) await admin.end().catch(() => {});
  }
});

test("default-only products keep legacy fields and expose one camelCase public variant", async () => {
  const product = await makeProduct("Single");
  const item = await productResponse(product);
  assert.ok(item);
  assert.equal(item.price, 123.45);
  assert.equal(item.oldPrice, null);
  assert.equal(item.color, "1 шт");
  assert.equal(item.saleUnit, "piece");
  assert.equal(item.unitLabel, "шт");
  assert.deepEqual(item.sizes, []);
  assert.equal(Array.isArray(item.variants), true);
  assert.equal(item.variants.length, 1);
  const variant = item.variants[0];
  assert.deepEqual(Object.keys(variant).sort(), [
    "id", "isDefault", "oldPrice", "price", "sizeLabel", "sku", "unitLabel", "variantKey"
  ]);
  assert.equal(variant.isDefault, true);
  assert.equal(variant.variantKey, "default");
  assert.equal(variant.sizeLabel, "1 шт");
  assert.equal(variant.unitLabel, "шт");
  assert.equal(variant.price, 123.45);
  assert.equal(variant.oldPrice, null);
});

test("public API returns all active variants, default first, inactive hidden and per-variant prices", async () => {
  const client = await loginAs(manager);
  const product = await makeProduct("Multiple");
  const original = (await client.request(
    "/api/admin/products/" + encodeURIComponent(product.legacyId) + "/variants"
  )).body.variants[0];
  const altA = await createVariant(client, product, {
    price_minor: 20000,
    compare_at_price_minor: 25000,
    size_label: "1 л",
    unit_label: "л"
  });
  const altB = await createVariant(client, product, {
    price_minor: 15000,
    compare_at_price_minor: 16000,
    size_label: "500 г",
    unit_label: "упаковка"
  });
  const inactive = await createVariant(client, product, {
    price_minor: 30000,
    compare_at_price_minor: null,
    is_active: false
  });
  assert.equal(altA.status, 201, JSON.stringify(altA.body));
  assert.equal(altB.status, 201, JSON.stringify(altB.body));
  assert.equal(inactive.status, 201, JSON.stringify(inactive.body));

  const switched = await client.request(
    "/api/admin/products/" + encodeURIComponent(product.legacyId) + "/variants/" + altA.body.variant.id,
    { method: "PATCH", headers: adminMutation(client), body: { is_default: true } }
  );
  assert.equal(switched.status, 200, JSON.stringify(switched.body));

  const item = await productResponse(product);
  assert.ok(item);
  assert.equal(item.variants.length, 3);
  assert.equal(item.variants[0].id, altA.body.variant.id);
  assert.equal(item.variants[0].isDefault, true);
  assert.deepEqual(item.variants.map((variant) => variant.id), [
    altA.body.variant.id,
    original.id,
    altB.body.variant.id
  ]);
  assert.equal(item.variants.some((variant) => variant.id === inactive.body.variant.id), false);
  assert.equal(item.variants.every((variant) => !("is_active" in variant)), true);
  assert.equal(item.variants.every((variant) => !("variant_key" in variant)), true);

  const byId = new Map(item.variants.map((variant) => [variant.id, variant]));
  assert.equal(byId.get(altA.body.variant.id).price, 200);
  assert.equal(byId.get(altA.body.variant.id).oldPrice, 250);
  assert.equal(byId.get(altA.body.variant.id).sizeLabel, "1 л");
  assert.equal(byId.get(altA.body.variant.id).unitLabel, "л");
  assert.equal(byId.get(original.id).price, 123.45);
  assert.equal(byId.get(altB.body.variant.id).price, 150);
  assert.equal(byId.get(altB.body.variant.id).oldPrice, 160);

  assert.equal(item.price, 200);
  assert.equal(item.oldPrice, 250);
  assert.equal(item.color, "1 л");
  assert.equal(item.saleUnit, "litre");
  assert.equal(item.unitLabel, "л");
  assert.deepEqual(item.sizes, []);
});

test("no active default is handled without substituting a random active variant", async () => {
  const client = await loginAs(manager);
  const noDefaultProduct = await makeProduct("NoDefault");
  const noDefaultAlt = await createVariant(client, noDefaultProduct, {
    price_minor: 20000,
    compare_at_price_minor: null,
    size_label: "1 л",
    unit_label: "л"
  });
  assert.equal(noDefaultAlt.status, 201, JSON.stringify(noDefaultAlt.body));
  await admin.query(
    "UPDATE public.product_variants SET is_default=false WHERE product_id=$1",
    [noDefaultProduct.id]
  );

  let item = await productResponse(noDefaultProduct);
  assert.ok(item);
  assert.equal(item.variants.length, 2);
  assert.equal(item.variants.every((variant) => variant.isDefault === false), true);
  assert.equal(item.unitLabel, "");

  const inactiveDefaultProduct = await makeProduct("InactiveDefault");
  const alt = await createVariant(client, inactiveDefaultProduct, {
    price_minor: 18000,
    compare_at_price_minor: null,
    size_label: "1 л",
    unit_label: "л"
  });
  assert.equal(alt.status, 201, JSON.stringify(alt.body));
  await admin.query(
    "UPDATE public.product_variants SET is_active=false WHERE product_id=$1 AND is_default",
    [inactiveDefaultProduct.id]
  );

  item = await productResponse(inactiveDefaultProduct);
  assert.ok(item);
  assert.equal(item.variants.length, 1);
  assert.equal(item.variants[0].id, alt.body.variant.id);
  assert.equal(item.variants[0].isDefault, false);
  assert.equal(item.unitLabel, "");
});

test("KZ product payload remains unchanged and missing KZ fallback stays safe", async () => {
  const product = await makeProduct("KZ");
  let item = await productResponse(product);
  assert.ok(item);
  assert.equal(item.nameKz, `${product.name} (KK)`);
  assert.equal(item.descriptionKz, `Synthetic KZ test description for ${product.name}`);
  assert.equal(item.variants.length, 1);

  await admin.query(
    "DELETE FROM public.product_translations WHERE product_id=$1 AND locale='kk'",
    [product.id]
  );
  item = await productResponse(product);
  assert.ok(item);
  assert.equal(item.name, product.name);
  assert.equal(item.nameKz, "");
  assert.equal(item.descriptionKz, "");
  assert.deepEqual(item.detailsKz, []);
  assert.equal(item.variants.length, 1);
});
