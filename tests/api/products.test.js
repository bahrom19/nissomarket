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
let manager;
let support;
let category;
let product;

async function loginAs(user) {
  const client = new TestHttpClient(app.base);
  const result = await client.login(user.email, user.password);
  assert.equal(result.status, 200);
  return client;
}

async function deleteApiProduct(id, internalId) {
  await admin.query("DELETE FROM public.product_images WHERE product_id=$1", [internalId]);
  await admin.query("DELETE FROM public.product_variants WHERE product_id=$1", [internalId]);
  await admin.query("DELETE FROM public.product_translations WHERE product_id=$1", [internalId]);
  await admin.query("DELETE FROM public.products WHERE id=$1", [internalId]);
}

before(async () => {
  admin = await openAdminClient();
  await fx.resetTestFixtures(admin);
  app = await startApp();
  owner = await fx.createUser(admin, { superAdmin: true, label: "api-owner" });
  manager = await fx.createUser(admin, { role: "manager", label: "api-manager" });
  support = await fx.createUser(admin, { role: "support", label: "api-support" });
  category = await fx.createCategory(admin, "api");
  product = await fx.createProduct(admin, { categoryId: category.id, name: "Synthetic public catalog product" });
});

after(async () => {
  try {
    if (app) await app.stop();
    if (admin) await fx.resetTestFixtures(admin);
  } finally {
    if (admin) await admin.end().catch(() => {});
  }
});

test("public catalog is returned without authentication", async () => {
  const client = new TestHttpClient(app.base);
  const result = await client.request("/api/products");
  assert.equal(result.status, 200);
  assert.ok(Array.isArray(result.body.products));
  assert.ok(result.body.products.some((p) => p.id === product.legacyId));
});

test("public catalog exposes filled KZ translations without fabricating missing ones", async () => {
  const client = new TestHttpClient(app.base);
  const result = await client.request("/api/products");
  assert.equal(result.status, 200);
  const item = result.body.products.find((entry) => entry.id === product.legacyId);
  assert.ok(item, "fixture product is public");
  assert.equal(item.name, "Synthetic public catalog product");
  assert.equal(item.description, "Synthetic test description for Synthetic public catalog product");
  assert.equal(item.nameKz, "Synthetic public catalog product (KK)");
  assert.equal(item.descriptionKz, "Synthetic KZ test description for Synthetic public catalog product");

  const withoutKz = await fx.createProduct(admin, {
    categoryId: category.id,
    name: "Synthetic product without KZ translation"
  });
  try {
    await admin.query("DELETE FROM public.product_translations WHERE product_id=$1 AND locale='kk'", [withoutKz.id]);
    const missingResult = await client.request("/api/products");
    const missing = missingResult.body.products.find((entry) => entry.id === withoutKz.legacyId);
    assert.ok(missing, "product without KZ translation remains public in RU");
    assert.equal(missing.name, "Synthetic product without KZ translation");
    assert.equal(missing.nameKz, "");
    assert.equal(missing.descriptionKz, "");
  } finally {
    await deleteApiProduct(withoutKz.legacyId, withoutKz.id);
  }
});

test("admin product listing is unauthorized without a session", async () => {
  const client = new TestHttpClient(app.base);
  const result = await client.request("/api/admin/products");
  assert.equal(result.status, 401);
});

test("admin product listing enforces read permission", async () => {
  const ownerClient = await loginAs(owner);
  const managerClient = await loginAs(manager);
  const supportClient = await loginAs(support);
  assert.equal((await ownerClient.request("/api/admin/products")).status, 200);
  assert.equal((await managerClient.request("/api/admin/products")).status, 200);
  assert.equal((await supportClient.request("/api/admin/products")).status, 403);
});

test("manager can create a product with image, while support cannot", async () => {
  const managerClient = await loginAs(manager);
  const supportClient = await loginAs(support);
  const id = fx.uid("test-api-create");
  const body = {
    id,
    name: "Synthetic API created product",
    category: category.code,
    price: 432,
    oldPrice: 500,
    image: "assets/img/tomatoes.jpg",
    description: "Synthetic product created via API"
  };
  const forbidden = await supportClient.request("/api/admin/products", {
    method: "POST",
    headers: { ...supportClient.csrfHeaders(), "X-Requested-With": "nissomarket-admin" },
    body
  });
  assert.equal(forbidden.status, 403);
  const created = await managerClient.request("/api/admin/products", {
    method: "POST",
    headers: { ...managerClient.csrfHeaders(), "X-Requested-With": "nissomarket-admin" },
    body
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.product.id, id);
  await deleteApiProduct(id, created.body.product.internalId);
});

test("home page placement is stored in metadata without dropping other keys", async () => {
  const client = await loginAs(manager);
  const id = fx.uid("test-api-home-sections");
  const base = {
    id,
    name: "Synthetic home placement product",
    category: category.code,
    price: 545,
    oldPrice: 600,
    image: "assets/img/tomatoes.jpg",
    description: "Synthetic home placement test"
  };
  const created = await client.request("/api/admin/products", {
    method: "POST",
    headers: { ...client.csrfHeaders(), "X-Requested-With": "nissomarket-admin" },
    body: { ...base, homeSections: ["superprice", "popular"], homeOrder: 12 }
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const internalId = created.body.product.internalId;
  let metadata = (await admin.query("SELECT metadata FROM public.products WHERE id=$1", [internalId])).rows[0].metadata;
  assert.deepEqual(metadata.homeSections, ["superprice", "popular"]);
  assert.equal(metadata.homeOrder, 12);

  await admin.query(
    "UPDATE public.products SET metadata = metadata || '{\"otherKey\":\"keep-me\"}'::jsonb WHERE id=$1",
    [internalId]
  );
  const updated = await client.request("/api/admin/products/" + encodeURIComponent(id), {
    method: "PUT",
    headers: { ...client.csrfHeaders(), "X-Requested-With": "nissomarket-admin" },
    body: { ...base, homeSections: ["new", "new"], homeOrder: 4 }
  });
  assert.equal(updated.status, 200, JSON.stringify(updated.body));
  metadata = (await admin.query("SELECT metadata FROM public.products WHERE id=$1", [internalId])).rows[0].metadata;
  assert.deepEqual(metadata.homeSections, ["new"]);
  assert.equal(metadata.homeOrder, 4);
  assert.equal(metadata.otherKey, "keep-me");

  const emptied = await client.request("/api/admin/products/" + encodeURIComponent(id), {
    method: "PUT",
    headers: { ...client.csrfHeaders(), "X-Requested-With": "nissomarket-admin" },
    body: { ...base, homeSections: [], homeOrder: null }
  });
  assert.equal(emptied.status, 200, JSON.stringify(emptied.body));
  metadata = (await admin.query("SELECT metadata FROM public.products WHERE id=$1", [internalId])).rows[0].metadata;
  assert.deepEqual(metadata.homeSections, []);
  assert.equal(Object.prototype.hasOwnProperty.call(metadata, "homeOrder"), false);
  assert.equal(metadata.otherKey, "keep-me");

  const publicList = await new TestHttpClient(app.base).request("/api/products");
  const publicProduct = publicList.body.products.find((item) => item.id === id);
  assert.ok(publicProduct, "product is present in public API");
  assert.deepEqual(publicProduct.homeSections, []);
  assert.equal(publicProduct.homeOrder, null);

  const withoutHomeFields = await client.request("/api/admin/products/" + encodeURIComponent(id), {
    method: "PUT",
    headers: { ...client.csrfHeaders(), "X-Requested-With": "nissomarket-admin" },
    body: base
  });
  assert.equal(withoutHomeFields.status, 200, JSON.stringify(withoutHomeFields.body));
  metadata = (await admin.query("SELECT metadata FROM public.products WHERE id=$1", [internalId])).rows[0].metadata;
  assert.deepEqual(metadata.homeSections, []);
  assert.equal(metadata.otherKey, "keep-me");

  await deleteApiProduct(id, internalId);
});

test("product input validation rejects malformed values and traversal", async () => {
  const client = await loginAs(manager);
  const base = { id: fx.uid("test-api-invalid"), name: "Synthetic invalid product", category: category.code, price: 100, image: "assets/img/tomatoes.jpg" };
  const cases = [
    { name: "missing name", body: { ...base, name: "" }, expected: 400 },
    { name: "negative price", body: { ...base, price: -1 }, expected: 400 },
    { name: "missing category", body: { ...base, category: "not-a-category" }, expected: 400 },
    { name: "path traversal", body: { ...base, image: "../../server.js" }, expected: 400 },
    { name: "remote image URL", body: { ...base, image: "https://example.invalid/image.jpg" }, expected: 400 },
    { name: "invalid home section", body: { ...base, homeSections: ["not-a-section"] }, expected: 400 },
    { name: "negative home order", body: { ...base, homeOrder: -1 }, expected: 400 }
  ];
  for (const entry of cases) {
    const result = await client.request("/api/admin/products", {
      method: "POST",
      headers: { ...client.csrfHeaders(), "X-Requested-With": "nissomarket-admin" },
      body: entry.body
    });
    assert.equal(result.status, entry.expected, `${entry.name}: ${JSON.stringify(result.body)}`);
  }
});

test("unknown or injection-like product identifiers are not found", async () => {
  const client = await loginAs(manager);
  const result = await client.request("/api/admin/products/'%20OR%201=1--", {
    method: "DELETE",
    headers: { ...client.csrfHeaders(), "X-Requested-With": "nissomarket-admin" }
  });
  assert.equal(result.status, 404);
});

test("invalid JSON is rejected without a server error", async () => {
  const client = await loginAs(manager);
  const result = await client.request("/api/admin/products", {
    method: "POST",
    headers: { ...client.csrfHeaders(), "X-Requested-With": "nissomarket-admin", "Content-Type": "application/json" },
    body: "{"
  });
  assert.equal(result.status, 400);
});
