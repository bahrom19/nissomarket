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
let product;
const createdCategories = [];
const createdProducts = [];

async function loginAs(user) {
  const client = new TestHttpClient(app.base);
  const result = await client.login(user.email, user.password);
  assert.equal(result.status, 200);
  return client;
}

async function adminRequest(client, path, method, body) {
  return client.request(path, {
    method,
    headers: { ...client.csrfHeaders(), "X-Requested-With": "nissomarket-admin" },
    body
  });
}

before(async () => {
  admin = await openAdminClient();
  await fx.resetTestFixtures(admin);
  app = await startApp();
  owner = await fx.createUser(admin, { superAdmin: true, label: "api-categories-owner" });
  manager = await fx.createUser(admin, { role: "manager", label: "api-categories-manager" });
  support = await fx.createUser(admin, { role: "support", label: "api-categories-support" });
  category = await fx.createCategory(admin, "api-categories");
  category.name = (await admin.query(
    "SELECT name FROM public.category_translations WHERE category_id=$1 AND locale='ru'",
    [category.id]
  )).rows[0].name;
  product = await fx.createProduct(admin, {
    categoryId: category.id,
    name: "Synthetic category API product"
  });
  createdProducts.push(product);
});

after(async () => {
  try {
    if (app) await app.stop();
    if (admin) await fx.resetTestFixtures(admin);
  } finally {
    if (admin) await admin.end().catch(() => {});
  }
});

test("public categories are ordered and include active product counts", async () => {
  const result = await new TestHttpClient(app.base).request("/api/categories");
  assert.equal(result.status, 200);
  const item = result.body.categories.find((entry) => entry.id === category.id);
  assert.ok(item, "category is public");
  assert.equal(item.name, category.name);
  assert.equal(item.showOnHome, true);
  assert.equal(item.activeProducts, 1);
});

test("category management enforces read/write permissions", async () => {
  const ownerClient = await loginAs(owner);
  const supportClient = await loginAs(support);
  assert.equal((await ownerClient.request("/api/admin/categories")).status, 200);
  assert.equal((await supportClient.request("/api/admin/categories")).status, 403);
  const name = fx.uid("test-category-forbidden");
  const denied = await adminRequest(supportClient, "/api/admin/categories", "POST", {
    name: `Forbidden ${name}`, sortOrder: 90, showOnHome: true, isActive: true
  });
  assert.equal(denied.status, 403);
});

test("category create, rename, order and visibility preserve product links", async () => {
  const client = await loginAs(manager);
  const name = `Синтетическая категория ${fx.uid("home")}`;
  const created = await adminRequest(client, "/api/admin/categories", "POST", {
    name, sortOrder: 17, showOnHome: false, isActive: true
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const newCategory = created.body.category;
  assert.equal(newCategory.name, name);
  assert.equal(newCategory.showOnHome, false);
  assert.equal(newCategory.isActive, true);
  assert.equal(newCategory.activeProducts, 0);
  createdCategories.push({ id: newCategory.id, code: newCategory.code });

  const newProduct = await fx.createProduct(admin, {
    categoryId: newCategory.id,
    name: `Synthetic category product ${fx.uid("link")}`
  });
  createdProducts.push(newProduct);
  let publicProducts = await new TestHttpClient(app.base).request("/api/products");
  let linked = publicProducts.body.products.find((item) => item.id === newProduct.legacyId);
  assert.ok(linked, "product linked to new category is public");
  assert.equal(linked.category, name);

  const renamed = await adminRequest(client, "/api/admin/categories/" + newCategory.id, "PATCH", {
    name: name + " переименована",
    sortOrder: 1,
    showOnHome: true,
    isActive: true
  });
  assert.equal(renamed.status, 200, JSON.stringify(renamed.body));
  assert.equal(renamed.body.category.name, name + " переименована");
  assert.equal(renamed.body.category.sortOrder, 1);
  assert.equal(renamed.body.category.activeProducts, 1);

  publicProducts = await new TestHttpClient(app.base).request("/api/products");
  linked = publicProducts.body.products.find((item) => item.id === newProduct.legacyId);
  assert.ok(linked, "product relation survives rename");
  assert.equal(linked.category, name + " переименована");

  const publicCategories = await new TestHttpClient(app.base).request("/api/categories");
  const renamedPublic = publicCategories.body.categories.find((item) => item.id === newCategory.id);
  assert.ok(renamedPublic, "category remains public while active");
  assert.equal(renamedPublic.showOnHome, true);

  const hiddenFromHome = await adminRequest(client, "/api/admin/categories/" + newCategory.id, "PATCH", {
    showOnHome: false
  });
  assert.equal(hiddenFromHome.status, 200);
  const hiddenPublic = (await new TestHttpClient(app.base).request("/api/categories")).body.categories
    .find((item) => item.id === newCategory.id);
  assert.ok(hiddenPublic, "show_on_home=false does not hide category from catalog");
  assert.equal(hiddenPublic.showOnHome, false);

  const deactivated = await adminRequest(client, "/api/admin/categories/" + newCategory.id, "PATCH", {
    isActive: false
  });
  assert.equal(deactivated.status, 200);
  const afterDeactivate = await new TestHttpClient(app.base).request("/api/categories");
  assert.equal(afterDeactivate.body.categories.some((item) => item.id === newCategory.id), false);
  const productsAfterDeactivate = await new TestHttpClient(app.base).request("/api/products");
  assert.equal(productsAfterDeactivate.body.products.some((item) => item.id === newProduct.legacyId), false);
  const adminCategories = await client.request("/api/admin/categories");
  assert.equal(adminCategories.body.categories.find((item) => item.id === newCategory.id).isActive, false);

  const reactivated = await adminRequest(client, "/api/admin/categories/" + newCategory.id, "PATCH", {
    isActive: true
  });
  assert.equal(reactivated.status, 200);
  const productsAfterReactivate = await new TestHttpClient(app.base).request("/api/products");
  assert.ok(productsAfterReactivate.body.products.some((item) => item.id === newProduct.legacyId));
});

test("category names must be unique and invalid payloads are rejected", async () => {
  const client = await loginAs(owner);
  const duplicate = await adminRequest(client, "/api/admin/categories", "POST", {
    name: category.name,
    sortOrder: 18,
    showOnHome: true,
    isActive: true
  });
  assert.equal(duplicate.status, 409);
  const invalid = await adminRequest(client, "/api/admin/categories", "POST", {
    name: "   ",
    sortOrder: 18
  });
  assert.equal(invalid.status, 400);
});
