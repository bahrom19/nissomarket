"use strict";

const { before, after, test } = require("node:test");
const assert = require("node:assert/strict");

const { startApp } = require("../support/app-server");
const { openAdminClient } = require("../support/test-db");
const { TestHttpClient } = require("../support/http");
const fx = require("../support/fixtures");

let app;
let admin;
let owner;
let manager;
let support;
let category;

async function loginAs(user) {
  const client = new TestHttpClient(app.base);
  const result = await client.login(user.email, user.password);
  assert.equal(result.status, 200);
  return client;
}

function adminMutation(client, body = {}) {
  return { ...client.csrfHeaders(), "X-Requested-With": "nissomarket-admin", body };
}

async function makeProduct(label) {
  const product = await fx.createProduct(admin, {
    categoryId: category.id,
    name: `Variant contract ${label}`,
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

function variantBody(product, overrides = {}) {
  const key = fx.uid("variant");
  return {
    variant_key: key,
    sku: `SKU-${key}`,
    size_label: "500 г",
    unit_label: "упаковка",
    price_minor: 15000,
    compare_at_price_minor: 18000,
    is_active: true,
    is_default: false,
    ...overrides
  };
}

async function createVariant(client, product, overrides = {}) {
  return client.request("/api/admin/products/" + encodeURIComponent(product.legacyId) + "/variants", {
    method: "POST",
    headers: adminMutation(client),
    body: variantBody(product, overrides)
  });
}

function productFormBody(product, overrides = {}) {
  return {
    name: product.name,
    category: category.code,
    unit: "1 шт",
    saleUnit: "piece",
    price: 123.45,
    oldPrice: "",
    badge: "",
    description: "Variant contract product",
    details: [],
    image: "",
    status: "active",
    homeSections: [],
    homeOrder: null,
    ...overrides
  };
}

before(async () => {
  admin = await openAdminClient();
  await fx.resetTestFixtures(admin);
  app = await startApp();
  owner = await fx.createUser(admin, { superAdmin: true, label: "variant-api-owner" });
  manager = await fx.createUser(admin, { role: "manager", label: "variant-api-manager" });
  support = await fx.createUser(admin, { role: "support", label: "variant-api-support" });
  category = await fx.createCategory(admin, "variant-api");
});

after(async () => {
  try {
    if (app) await app.stop();
    if (admin) await fx.resetTestFixtures(admin);
  } finally {
    if (admin) await admin.end().catch(() => {});
  }
});

test("admin variant CRUD lists, creates, updates and deactivates non-default variants", async () => {
  const client = await loginAs(manager);
  const product = await makeProduct("CRUD");
  const basePath = "/api/admin/products/" + encodeURIComponent(product.legacyId) + "/variants";

  const initial = await client.request(basePath);
  assert.equal(initial.status, 200, JSON.stringify(initial.body));
  assert.equal(initial.body.variants.length, 1);
  assert.equal(initial.body.variants[0].is_default, true);
  assert.equal(initial.body.variants[0].unit_label, "шт");

  const adminList = await client.request("/api/admin/products");
  assert.equal(adminList.status, 200);
  const listedProduct = adminList.body.products.find((entry) => entry.id === product.legacyId);
  assert.ok(listedProduct);
  assert.equal(listedProduct.variants.length, 1);

  const created = await createVariant(client, product);
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.variant.variant_key.startsWith("variant-"), true);
  assert.equal(created.body.variant.is_default, false);
  assert.equal(created.body.variant.price_minor, 15000);
  assert.equal(created.body.variants.length, 2);

  const variantId = created.body.variant.id;
  const updated = await client.request(basePath + "/" + variantId, {
    method: "PATCH",
    headers: adminMutation(client),
    body: { sku: `SKU-UPDATED-${variantId}`, size_label: "1 кг", unit_label: "кг", price_minor: 17000, compare_at_price_minor: 19000 }
  });
  assert.equal(updated.status, 200, JSON.stringify(updated.body));
  assert.equal(updated.body.variant.price_minor, 17000);
  assert.equal(updated.body.variant.unit_label, "кг");
  assert.equal(updated.body.variant.size_label, "1 кг");

  const deactivated = await client.request(basePath + "/" + variantId, {
    method: "DELETE",
    headers: adminMutation(client)
  });
  assert.equal(deactivated.status, 200, JSON.stringify(deactivated.body));
  assert.equal(deactivated.body.variant.is_active, false);
  assert.equal(deactivated.body.variants.length, 2);

  const defaultDeactivate = await client.request(basePath + "/" + created.body.variants.find((v) => v.is_default).id, {
    method: "DELETE",
    headers: adminMutation(client)
  });
  assert.equal(defaultDeactivate.status, 409);
});

test("variant SKU and key are unique and prices and ownership are validated", async () => {
  const client = await loginAs(manager);
  const first = await makeProduct("Validation A");
  const second = await makeProduct("Validation B");
  const base = "/api/admin/products/" + encodeURIComponent(first.legacyId) + "/variants";

  const good = await createVariant(client, first);
  assert.equal(good.status, 201, JSON.stringify(good.body));
  const variant = good.body.variant;

  const duplicateKey = await createVariant(client, first, {
    variant_key: variant.variant_key,
    sku: `SKU-OTHER-${fx.uid("sku")}`
  });
  assert.equal(duplicateKey.status, 409, JSON.stringify(duplicateKey.body));
  assert.equal(duplicateKey.body.code, "VARIANT_KEY_CONFLICT");

  const duplicateSku = await client.request(
    "/api/admin/products/" + encodeURIComponent(second.legacyId) + "/variants",
    {
      method: "POST",
      headers: adminMutation(client),
      body: variantBody(second, { sku: variant.sku })
    }
  );
  assert.equal(duplicateSku.status, 409, JSON.stringify(duplicateSku.body));
  assert.equal(duplicateSku.body.code, "SKU_CONFLICT");

  const negativePrice = await client.request(base, {
    method: "POST",
    headers: adminMutation(client),
    body: variantBody(first, { price_minor: -1 })
  });
  assert.equal(negativePrice.status, 400);

  const badCompare = await client.request(base, {
    method: "POST",
    headers: adminMutation(client),
    body: variantBody(first, { price_minor: 20000, compare_at_price_minor: 19000 })
  });
  assert.equal(badCompare.status, 400);

  const missingPrice = await client.request(base, {
    method: "POST",
    headers: adminMutation(client),
    body: (() => {
      const body = variantBody(first);
      delete body.price_minor;
      return body;
    })()
  });
  assert.equal(missingPrice.status, 400);

  const wrongProduct = await client.request(
    "/api/admin/products/" + encodeURIComponent(second.legacyId) + "/variants/" + variant.id,
    { method: "PATCH", headers: adminMutation(client), body: { price_minor: 16000 } }
  );
  assert.equal(wrongProduct.status, 404);
  assert.equal(wrongProduct.body.code, "VARIANT_NOT_FOUND");
});

test("default switching is atomic, product fields stay in sync and the default cannot be deactivated", async () => {
  const client = await loginAs(manager);
  const product = await makeProduct("Default");
  const base = "/api/admin/products/" + encodeURIComponent(product.legacyId) + "/variants";
  const original = (await client.request(base)).body.variants[0];

  const firstAlt = await createVariant(client, product, { price_minor: 20000, compare_at_price_minor: null, size_label: "1 л", unit_label: "л" });
  const secondAlt = await createVariant(client, product, { price_minor: 25000, compare_at_price_minor: null, size_label: "2 л", unit_label: "л" });
  assert.equal(firstAlt.status, 201);
  assert.equal(secondAlt.status, 201);
  const firstAltId = firstAlt.body.variant.id;
  const secondAltId = secondAlt.body.variant.id;

  const beforeDelete = await client.request(base + "/" + original.id, { method: "DELETE", headers: adminMutation(client) });
  assert.equal(beforeDelete.status, 409);
  const beforeInactive = await client.request(base + "/" + original.id, {
    method: "PATCH", headers: adminMutation(client), body: { is_active: false }
  });
  assert.equal(beforeInactive.status, 409);
  const beforeUnset = await client.request(base + "/" + original.id, {
    method: "PATCH", headers: adminMutation(client), body: { is_default: false }
  });
  assert.equal(beforeUnset.status, 409);

  const inactive = await createVariant(client, product, { is_active: false, price_minor: 30000, compare_at_price_minor: null });
  assert.equal(inactive.status, 201);
  const inactiveDefault = await client.request(base + "/" + inactive.body.variant.id, {
    method: "PATCH", headers: adminMutation(client), body: { is_default: true }
  });
  assert.equal(inactiveDefault.status, 400);

  const [firstSwitch, secondSwitch] = await Promise.all([
    client.request(base + "/" + firstAltId, {
      method: "PATCH", headers: adminMutation(client), body: { is_default: true, is_active: true }
    }),
    client.request(base + "/" + secondAltId, {
      method: "PATCH", headers: adminMutation(client), body: { is_default: true, is_active: true }
    })
  ]);
  assert.equal(firstSwitch.status, 200, JSON.stringify(firstSwitch.body));
  assert.equal(secondSwitch.status, 200, JSON.stringify(secondSwitch.body));

  const defaults = (await admin.query(
    "SELECT v.id, v.price_minor, v.size_label, v.unit_label FROM public.product_variants v WHERE v.product_id=$1 AND v.is_default",
    [product.id]
  )).rows;
  assert.equal(defaults.length, 1);
  const defaultVariant = defaults[0];
  const productRow = (await admin.query(
    "SELECT base_price_minor, compare_at_price_minor, package_label, sale_unit FROM public.products WHERE id=$1",
    [product.id]
  )).rows[0];
  assert.equal(productRow.base_price_minor, defaultVariant.price_minor);
  assert.equal(productRow.package_label, defaultVariant.size_label);
  assert.equal(defaultVariant.id === firstAltId || defaultVariant.id === secondAltId, true);

  const deactivateDefault = await client.request(base + "/" + defaultVariant.id, {
    method: "DELETE", headers: adminMutation(client)
  });
  assert.equal(deactivateDefault.status, 409);
  const deactivateOriginal = await client.request(base + "/" + original.id, {
    method: "DELETE", headers: adminMutation(client)
  });
  assert.equal(deactivateOriginal.status, 200);
  assert.equal(deactivateOriginal.body.variant.is_active, false);
});

test("product form updates the current default variant and preserves non-default variants", async () => {
  const client = await loginAs(manager);
  const product = await makeProduct("Preservation");
  const base = "/api/admin/products/" + encodeURIComponent(product.legacyId) + "/variants";
  const alt = await createVariant(client, product, { price_minor: 20000, compare_at_price_minor: null, size_label: "1 л", unit_label: "л" });
  assert.equal(alt.status, 201);
  const altId = alt.body.variant.id;

  const switchDefault = await client.request(base + "/" + altId, {
    method: "PATCH", headers: adminMutation(client), body: { is_default: true }
  });
  assert.equal(switchDefault.status, 200, JSON.stringify(switchDefault.body));
  const oldDefault = (await admin.query(
    "SELECT id, sku, price_minor, size_label, unit_label FROM public.product_variants WHERE product_id=$1 AND variant_key='default'",
    [product.id]
  )).rows[0];

  const saved = await client.request("/api/admin/products/" + encodeURIComponent(product.legacyId), {
    method: "PUT",
    headers: adminMutation(client),
    body: productFormBody(product, {
      name: product.name + " updated",
      unit: "1 л",
      saleUnit: "litre",
      unitLabel: "л",
      price: 210
    })
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const variants = (await admin.query(
    "SELECT id, variant_key, sku, price_minor, size_label, unit_label, is_default FROM public.product_variants WHERE product_id=$1 ORDER BY variant_key",
    [product.id]
  )).rows;
  assert.equal(variants.length, 2);
  const updatedDefault = variants.find((variant) => variant.id === altId);
  const preservedDefault = variants.find((variant) => variant.id === oldDefault.id);
  assert.equal(updatedDefault.is_default, true);
  assert.equal(updatedDefault.price_minor, "21000");
  assert.equal(updatedDefault.size_label, "1 л");
  assert.equal(updatedDefault.unit_label, "л");
  assert.equal(preservedDefault.is_default, false);
  assert.equal(preservedDefault.price_minor, oldDefault.price_minor);
  assert.equal(preservedDefault.size_label, oldDefault.size_label);
  assert.equal(preservedDefault.unit_label, oldDefault.unit_label);
  assert.equal(preservedDefault.sku, oldDefault.sku);
});

test("variant routes require authentication and products.write", async () => {
  const product = await makeProduct("Auth");
  const base = "/api/admin/products/" + encodeURIComponent(product.legacyId) + "/variants";

  assert.equal((await new TestHttpClient(app.base).request(base)).status, 401);
  assert.equal((await new TestHttpClient(app.base).request(base, { method: "POST", body: variantBody(product) })).status, 401);

  const supportClient = await loginAs(support);
  const denied = await supportClient.request(base, {
    method: "POST",
    headers: adminMutation(supportClient),
    body: variantBody(product)
  });
  assert.equal(denied.status, 403);
});

test("single-default products remain compatible with the variant contract", async () => {
  const product = await makeProduct("Regression");
  const client = await loginAs(manager);
  const result = await client.request("/api/admin/products/" + encodeURIComponent(product.legacyId) + "/variants");
  assert.equal(result.status, 200);
  assert.equal(result.body.variants.length, 1);
  assert.equal(result.body.variants[0].is_default, true);
  assert.equal(result.body.variants[0].is_active, true);

  const publicProduct = await new TestHttpClient(app.base).request("/api/products");
  const item = publicProduct.body.products.find((entry) => entry.id === product.legacyId);
  assert.ok(item);
  assert.equal(item.price, 123.45);
  assert.equal(item.unitLabel, "шт");
  assert.equal(item.color, "1 шт");
});

test("creating a variant as default atomically replaces the previous default", async () => {
  const client = await loginAs(manager);
  const product = await makeProduct("CreateDefault");
  const base = "/api/admin/products/" + encodeURIComponent(product.legacyId) + "/variants";
  const original = (await client.request(base)).body.variants[0];

  const created = await createVariant(client, product, {
    is_default: true,
    is_active: true,
    price_minor: 30000,
    compare_at_price_minor: null,
    size_label: "2 л",
    unit_label: "л"
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.variant.is_default, true);
  assert.equal(created.body.variants.filter((variant) => variant.is_default).length, 1);

  const defaults = (await admin.query(
    "SELECT id, price_minor, size_label, unit_label FROM public.product_variants WHERE product_id=$1 AND is_default",
    [product.id]
  )).rows;
  assert.equal(defaults.length, 1);
  assert.equal(defaults[0].id, created.body.variant.id);
  const previous = (await admin.query(
    "SELECT is_default FROM public.product_variants WHERE id=$1",
    [original.id]
  )).rows[0];
  assert.equal(previous.is_default, false);
  const productRow = (await admin.query(
    "SELECT base_price_minor, package_label, sale_unit FROM public.products WHERE id=$1",
    [product.id]
  )).rows[0];
  assert.equal(Number(productRow.base_price_minor), 30000);
  assert.equal(productRow.package_label, "2 л");
  assert.equal(productRow.sale_unit, "litre");
});
