"use strict";

const { before, after, test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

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

async function insertProductImage(productId, storageKey, sortOrder, isPrimary, alt) {
  await admin.query(
    `INSERT INTO public.product_images(product_id, storage_key, alt_text, mime_type, byte_size, checksum_sha256, sort_order, is_primary)
     VALUES ($1,$2,$3,'image/jpeg',1,$4,$5,$6)`,
    [productId, storageKey, alt, crypto.createHash("sha256").update(storageKey).digest("hex"), sortOrder, isPrimary]
  );
}

function adminMutation(client, body = {}) {
  return { ...client.csrfHeaders(), "X-Requested-With": "nissomarket-admin" };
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
  const listed = result.body.products.find((p) => p.id === product.legacyId);
  assert.ok(listed);
  assert.equal(listed.saleUnit, "piece");
  assert.equal(listed.unitLabel, "1 кг");
  assert.equal(listed.color, "1 кг");
});

test("public catalog exposes ordered image gallery and categoryKz", async () => {
  const galleryProduct = await fx.createProduct(admin, {
    categoryId: category.id,
    name: "Synthetic gallery product",
    priceMinor: 10000
  });
  try {
    await insertProductImage(galleryProduct.id, "assets/img/milk.jpg", 0, false, "Milk");
    await insertProductImage(galleryProduct.id, "assets/img/eggs.jpg", 2, true, "Eggs");
    await insertProductImage(galleryProduct.id, "assets/img/juice.jpg", 1, false, "Juice");
    const client = new TestHttpClient(app.base);
    const result = await client.request("/api/products");
    assert.equal(result.status, 200);
    const item = result.body.products.find((entry) => entry.id === galleryProduct.legacyId);
    assert.ok(item, "gallery product is public");
    assert.deepEqual(item.images.map((image) => image.url), [
      "assets/img/eggs.jpg",
      "assets/img/milk.jpg",
      "assets/img/juice.jpg"
    ]);
    assert.equal(item.images[0].isPrimary, true);
    assert.equal(item.images[0].alt, "Eggs");
    assert.equal(item.image, "assets/img/eggs.jpg");
    const categoryKz = (await admin.query(
      "SELECT name FROM public.category_translations WHERE category_id=$1 AND locale='kk'",
      [category.id]
    )).rows[0].name;
    assert.equal(item.categoryKz, categoryKz);
  } finally {
    await deleteApiProduct(galleryProduct.legacyId, galleryProduct.id);
  }
});

test("categoryKz falls back to the RU category when KZ translation is missing", async () => {
  const fallbackCategory = await fx.createCategory(admin, "kz-fallback");
  const categoryRu = (await admin.query(
    "SELECT name FROM public.category_translations WHERE category_id=$1 AND locale='ru'",
    [fallbackCategory.id]
  )).rows[0].name;
  await admin.query(
    "DELETE FROM public.category_translations WHERE category_id=$1 AND locale='kk'",
    [fallbackCategory.id]
  );
  const fallbackProduct = await fx.createProduct(admin, {
    categoryId: fallbackCategory.id,
    name: "Synthetic category fallback product",
    priceMinor: 10000
  });
  try {
    const client = new TestHttpClient(app.base);
    const result = await client.request("/api/products");
    const item = result.body.products.find((entry) => entry.id === fallbackProduct.legacyId);
    assert.ok(item, "fallback product is public");
    assert.equal(item.category, categoryRu);
    assert.equal(item.categoryKz, categoryRu);
  } finally {
    await deleteApiProduct(fallbackProduct.legacyId, fallbackProduct.id);
    await fx.deleteCategory(admin, fallbackCategory.id);
  }
});

test("public product image gallery can be created atomically with a new product", async () => {
  const client = await loginAs(manager);
  const id = fx.uid("test-api-gallery-create");
  const body = {
    id,
    name: "Synthetic API gallery product",
    category: category.code,
    price: 780,
    image: "assets/img/eggs.jpg",
    images: ["assets/img/eggs.jpg", "assets/img/juice.jpg", "assets/img/milk.jpg"],
    saleUnit: "package"
  };
  let created = null;
  try {
    const response = await client.request("/api/admin/products", {
      method: "POST",
      headers: adminMutation(client, body),
      body
    });
    assert.equal(response.status, 201, JSON.stringify(response.body));
    created = response.body.product;
    const adminItem = response.body.products.find((item) => item.id === id);
    assert.ok(adminItem);
    assert.deepEqual(adminItem.images.map((image) => image.url), [
      "assets/img/eggs.jpg",
      "assets/img/juice.jpg",
      "assets/img/milk.jpg"
    ]);
    assert.equal(adminItem.image, "assets/img/eggs.jpg");
    const publicItem = (await new TestHttpClient(app.base).request("/api/products")).body.products.find((item) => item.id === id);
    assert.ok(publicItem);
    assert.equal(publicItem.images.length, 3);
    assert.equal(publicItem.images[0].isPrimary, true);
  } finally {
    if (created) await deleteApiProduct(id, created.internalId);
  }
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
  assert.deepEqual(item.detailsKz, []);

  await admin.query(
    "UPDATE public.product_translations SET details=$1::jsonb WHERE product_id=$2 AND locale='kk'",
    [JSON.stringify(["Synthetic KZ detail"]), product.id]
  );
  const withDetails = await client.request("/api/products");
  const detailed = withDetails.body.products.find((entry) => entry.id === product.legacyId);
  assert.deepEqual(detailed.detailsKz, ["Synthetic KZ detail"]);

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
    assert.deepEqual(missing.detailsKz, []);
  } finally {
    await deleteApiProduct(withoutKz.legacyId, withoutKz.id);
  }
});

test("manager uploads and manages ordered product images", async () => {
  const managerClient = await loginAs(manager);
  const supportClient = await loginAs(support);
  const galleryProduct = await fx.createProduct(admin, {
    categoryId: category.id,
    name: "Synthetic admin gallery product",
    priceMinor: 10000
  });
  const uploadedPaths = [];
  try {
    const forbidden = await supportClient.request(
      `/api/admin/products/${encodeURIComponent(galleryProduct.legacyId)}/images`,
      {
        method: "POST",
        headers: adminMutation(supportClient, { image: "assets/img/eggs.jpg" }),
        body: { image: "assets/img/eggs.jpg" }
      }
    );
    assert.equal(forbidden.status, 403);

    const imageBytes = fs.readFileSync(path.join(__dirname, "../../assets/img/eggs.jpg"));
    const upload = await managerClient.request("/api/admin/upload", {
      method: "POST",
      headers: adminMutation(managerClient, { filename: "gallery-eggs.jpg", data: "data:image/jpeg;base64," + imageBytes.toString("base64") }),
      body: { filename: "gallery-eggs.jpg", data: "data:image/jpeg;base64," + imageBytes.toString("base64") }
    });
    assert.equal(upload.status, 201, JSON.stringify(upload.body));
    assert.match(upload.body.path, /^uploads\//);
    uploadedPaths.push(upload.body.path);

    const addPath = `/api/admin/products/${encodeURIComponent(galleryProduct.legacyId)}/images`;
    const first = await managerClient.request(addPath, {
      method: "POST",
      headers: adminMutation(managerClient, { image: upload.body.path }),
      body: { image: upload.body.path }
    });
    assert.equal(first.status, 201, JSON.stringify(first.body));
    assert.equal(first.body.images.length, 1);
    assert.equal(first.body.images[0].url, upload.body.path);
    assert.equal(first.body.images[0].isPrimary, true);
    assert.equal(first.body.image, upload.body.path);

    const second = await managerClient.request(addPath, {
      method: "POST",
      headers: adminMutation(managerClient, { image: "assets/img/juice.jpg" }),
      body: { image: "assets/img/juice.jpg", alt: "Juice" }
    });
    assert.equal(second.status, 201);
    const third = await managerClient.request(addPath, {
      method: "POST",
      headers: adminMutation(managerClient, { image: "assets/img/milk.jpg" }),
      body: { image: "assets/img/milk.jpg", alt: "Milk" }
    });
    assert.equal(third.status, 201);
    assert.deepEqual(third.body.images.map((image) => image.url), [
      upload.body.path,
      "assets/img/juice.jpg",
      "assets/img/milk.jpg"
    ]);

    const juice = third.body.images.find((image) => image.url === "assets/img/juice.jpg");
    const milk = third.body.images.find((image) => image.url === "assets/img/milk.jpg");
    const uploadedImage = third.body.images.find((image) => image.url === upload.body.path);
    const primary = await managerClient.request(`${addPath}/${juice.id}/primary`, {
      method: "POST",
      headers: adminMutation(managerClient)
    });
    assert.equal(primary.status, 200, JSON.stringify(primary.body));
    assert.equal(primary.body.images[0].url, "assets/img/juice.jpg");
    assert.equal(primary.body.image, "assets/img/juice.jpg");

    const reorder = await managerClient.request(`${addPath}/reorder`, {
      method: "POST",
      headers: adminMutation(managerClient, { imageIds: [juice.id, milk.id, uploadedImage.id] }),
      body: { imageIds: [juice.id, milk.id, uploadedImage.id] }
    });
    assert.equal(reorder.status, 200, JSON.stringify(reorder.body));
    assert.deepEqual(reorder.body.images.map((image) => image.url), [
      "assets/img/juice.jpg",
      "assets/img/milk.jpg",
      upload.body.path
    ]);

    const removePrimary = await managerClient.request(`${addPath}/${juice.id}`, {
      method: "DELETE",
      headers: adminMutation(managerClient)
    });
    assert.equal(removePrimary.status, 200, JSON.stringify(removePrimary.body));
    assert.equal(removePrimary.body.images[0].url, "assets/img/milk.jpg");
    assert.equal(removePrimary.body.image, "assets/img/milk.jpg");

    const removeMilk = await managerClient.request(`${addPath}/${milk.id}`, {
      method: "DELETE",
      headers: adminMutation(managerClient)
    });
    assert.equal(removeMilk.status, 200);
    assert.equal(removeMilk.body.images[0].url, upload.body.path);
    assert.equal(removeMilk.body.images[0].isPrimary, true);

    const removeUploaded = await managerClient.request(`${addPath}/${uploadedImage.id}`, {
      method: "DELETE",
      headers: adminMutation(managerClient)
    });
    assert.equal(removeUploaded.status, 200);
    assert.deepEqual(removeUploaded.body.images, []);
    assert.equal(removeUploaded.body.image, "");
    assert.equal(fs.existsSync(path.join(app.tempDir, "storage", upload.body.path)), false);
  } finally {
    await deleteApiProduct(galleryProduct.legacyId, galleryProduct.id);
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
    description: "Synthetic product created via API",
    saleUnit: "piece"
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

test("new products without explicit IDs receive transliterated unique IDs", async () => {
  const client = await loginAs(manager);
  const created = [];
  const headers = () => ({ ...client.csrfHeaders(), "X-Requested-With": "nissomarket-admin" });
  const create = async (body) => {
    const result = await client.request("/api/admin/products", {
      method: "POST",
      headers: headers(),
      body: { saleUnit: "piece", ...body }
    });
    assert.equal(result.status, 201, JSON.stringify(result.body));
    created.push({ id: result.body.product.id, internalId: result.body.product.internalId });
    return result.body.product;
  };
  try {
    const firstRussian = await create({
      name: "Томаты «Черри»",
      category: category.code,
      price: 590,
      image: "assets/img/tomatoes.jpg",
      description: "Синтетический товар с русским названием"
    });
    assert.equal(firstRussian.id, "tomaty-cherri");
    assert.match(firstRussian.id, /^[a-z0-9-]+$/);

    const secondRussian = await create({
      name: "Томаты «Черри»",
      category: category.code,
      price: 610,
      image: "assets/img/eggs.jpg",
      description: "Второй товар с тем же названием"
    });
    assert.equal(secondRussian.id, "tomaty-cherri-2");
    assert.notEqual(secondRussian.internalId, firstRussian.internalId);

    const thirdRussian = await create({
      name: "Томаты «Черри»",
      category: category.code,
      price: 620,
      image: "assets/img/honey.jpg",
      description: "Третий товар с тем же названием"
    });
    assert.equal(thirdRussian.id, "tomaty-cherri-3");

    const kazakh = await create({
      name: "Қызанақ",
      category: category.code,
      price: 630,
      image: "assets/img/milk.jpg"
    });
    assert.equal(kazakh.id, "qyzanaq");

    const cyrillicOnly = await create({
      name: "Хлеб",
      category: category.code,
      price: 250,
      image: "assets/img/bread.jpg"
    });
    assert.equal(cyrillicOnly.id, "khleb");

    const special = await create({
      name: "  Молоко «Фермерское» — 1 л!!!  ",
      category: category.code,
      price: 720,
      image: "assets/img/coffee.jpg"
    });
    assert.equal(special.id, "moloko-fermerskoe-1-l");

    const adminList = await client.request("/api/admin/products");
    const byId = new Map(adminList.body.products.map((item) => [item.id, item]));
    assert.equal(byId.get("tomaty-cherri").price, 590);
    assert.equal(byId.get("tomaty-cherri").name, "Томаты «Черри»");
    assert.equal(byId.get("tomaty-cherri-2").price, 610);
    assert.equal(byId.get("tomaty-cherri-2").name, "Томаты «Черри»");
    assert.equal(byId.get("tomaty-cherri-3").price, 620);
  } finally {
    for (const item of created) await deleteApiProduct(item.id, item.internalId);
  }
});

test("editing a product with generated ID keeps the ID unchanged", async () => {
  const client = await loginAs(manager);
  const headers = { ...client.csrfHeaders(), "X-Requested-With": "nissomarket-admin" };
  const suffix = crypto.randomUUID().slice(0, 8);
  const initialName = `Старый товар ${suffix}`;
  let created = null;
  try {
    const response = await client.request("/api/admin/products", {
      method: "POST",
      headers,
      body: {
        name: initialName,
        category: category.code,
        price: 410,
        image: "assets/img/honey.jpg",
        description: "Товар для проверки неизменности ID",
        saleUnit: "piece"
      }
    });
    assert.equal(response.status, 201, JSON.stringify(response.body));
    created = response.body.product;
    assert.match(created.id, /^[a-z0-9-]+$/);

    const updated = await client.request("/api/admin/products/" + encodeURIComponent(created.id), {
      method: "PUT",
      headers,
      body: {
        name: "Совершенно новое название",
        category: category.code,
        price: 450,
        image: "assets/img/pasta.jpg",
        description: "Обновлённое описание"
      }
    });
    assert.equal(updated.status, 200, JSON.stringify(updated.body));
    assert.equal(updated.body.product.id, created.id);
    assert.equal(updated.body.product.internalId, created.internalId);

    const list = await client.request("/api/admin/products");
    const found = list.body.products.find((item) => item.id === created.id);
    assert.ok(found, "product remains addressable by its original generated ID");
    assert.equal(found.name, "Совершенно новое название");
    const row = (await admin.query(
      "SELECT id FROM public.products WHERE store_id=$1 AND legacy_id=$2",
      [fx.STORE_ID, created.id]
    )).rows[0];
    assert.equal(row.id, created.internalId);
  } finally {
    if (created) await deleteApiProduct(created.id, created.internalId);
  }
});

test("admin product creation supports active and draft statuses", async () => {
  const client = await loginAs(manager);
  const headers = { ...client.csrfHeaders(), "X-Requested-With": "nissomarket-admin" };
  const activeId = fx.uid("status-active");
  const draftId = fx.uid("status-draft");
  const created = [];
  try {
    const active = await client.request("/api/admin/products", {
      method: "POST",
      headers,
      body: {
        id: activeId,
        name: "Синтетический активный статус",
        category: category.code,
        price: 510,
        image: "assets/img/tomatoes.jpg",
        saleUnit: "piece"
      }
    });
    assert.equal(active.status, 201, JSON.stringify(active.body));
    created.push({ id: activeId, internalId: active.body.product.internalId });

    const draft = await client.request("/api/admin/products", {
      method: "POST",
      headers,
      body: {
        id: draftId,
        name: "Синтетический черновик статуса",
        category: category.code,
        price: 520,
        image: "assets/img/eggs.jpg",
        status: "draft",
        saleUnit: "piece"
      }
    });
    assert.equal(draft.status, 201, JSON.stringify(draft.body));
    created.push({ id: draftId, internalId: draft.body.product.internalId });

    const list = await client.request("/api/admin/products");
    const byId = new Map(list.body.products.map((item) => [item.id, item]));
    assert.equal(byId.get(activeId).status, "active");
    assert.equal(byId.get(draftId).status, "draft");

    const publicProducts = await new TestHttpClient(app.base).request("/api/products");
    assert.ok(publicProducts.body.products.some((item) => item.id === activeId));
    assert.equal(publicProducts.body.products.some((item) => item.id === draftId), false);
  } finally {
    for (const item of created) await deleteApiProduct(item.id, item.internalId);
  }
});

test("admin product updates preserve status and support archive and restore", async () => {
  const client = await loginAs(manager);
  const headers = { ...client.csrfHeaders(), "X-Requested-With": "nissomarket-admin" };
  const id = fx.uid("status-lifecycle");
  const base = {
    id,
    name: "Синтетический товар статусного цикла",
    category: category.code,
    price: 530,
    image: "assets/img/tomatoes.jpg",
    description: "Проверка сохранения статуса",
    saleUnit: "piece"
  };
  const status = async () => (await admin.query(
    "SELECT status FROM public.products WHERE store_id=$1 AND legacy_id=$2",
    [fx.STORE_ID, id]
  )).rows[0].status;
  let internalId = null;
  try {
    const created = await client.request("/api/admin/products", {
      method: "POST",
      headers,
      body: base
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    internalId = created.body.product.internalId;
    assert.equal(await status(), "active");

    const noStatusUpdate = await client.request("/api/admin/products/" + encodeURIComponent(id), {
      method: "PUT",
      headers,
      body: { ...base, name: "Обновлённое имя без статуса" }
    });
    assert.equal(noStatusUpdate.status, 200, JSON.stringify(noStatusUpdate.body));
    assert.equal(await status(), "active");

    const draft = await client.request("/api/admin/products/" + encodeURIComponent(id), {
      method: "PUT",
      headers,
      body: { ...base, status: "draft" }
    });
    assert.equal(draft.status, 200, JSON.stringify(draft.body));
    assert.equal(await status(), "draft");

    const preservedDraft = await client.request("/api/admin/products/" + encodeURIComponent(id), {
      method: "PUT",
      headers,
      body: { ...base, name: "Обновлённый черновик" }
    });
    assert.equal(preservedDraft.status, 200, JSON.stringify(preservedDraft.body));
    assert.equal(await status(), "draft");

    const archived = await client.request("/api/admin/products/" + encodeURIComponent(id), {
      method: "DELETE",
      headers
    });
    assert.equal(archived.status, 200, JSON.stringify(archived.body));
    assert.equal(await status(), "archived");

    const preservedArchived = await client.request("/api/admin/products/" + encodeURIComponent(id), {
      method: "PUT",
      headers,
      body: { ...base, name: "Обновлённый архив" }
    });
    assert.equal(preservedArchived.status, 200, JSON.stringify(preservedArchived.body));
    assert.equal(await status(), "archived");

    const restoredActive = await client.request("/api/admin/products/" + encodeURIComponent(id), {
      method: "PUT",
      headers,
      body: { ...base, status: "active" }
    });
    assert.equal(restoredActive.status, 200, JSON.stringify(restoredActive.body));
    assert.equal(await status(), "active");

    const restoredDraft = await client.request("/api/admin/products/" + encodeURIComponent(id), {
      method: "PUT",
      headers,
      body: { ...base, status: "draft" }
    });
    assert.equal(restoredDraft.status, 200, JSON.stringify(restoredDraft.body));
    assert.equal(await status(), "draft");
  } finally {
    if (internalId) await deleteApiProduct(id, internalId);
  }
});

test("admin product update rejects stale expectedUpdatedAt and keeps normal updates working", async () => {
  const client = await loginAs(manager);
  const headers = { ...client.csrfHeaders(), "X-Requested-With": "nissomarket-admin" };
  const id = fx.uid("optimistic-product");
  const base = {
    name: "Синтетический товар optimistic",
    category: category.code,
    price: 610,
    image: "assets/img/tomatoes.jpg",
    description: "Проверка optimistic concurrency",
    saleUnit: "piece"
  };
  let internalId = null;
  try {
    const created = await client.request("/api/admin/products", {
      method: "POST",
      headers,
      body: { ...base, id }
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    internalId = created.body.product.internalId;
    await admin.query("UPDATE public.products SET updated_at=now() - interval '1 minute' WHERE id=$1", [internalId]);
    const listBefore = await client.request("/api/admin/products");
    const before = listBefore.body.products.find((item) => item.id === id);
    const v1 = before.updatedAt;
    assert.ok(v1, "admin list exposes updatedAt");

    const correct = await client.request("/api/admin/products/" + encodeURIComponent(id), {
      method: "PUT",
      headers,
      body: { ...base, name: "Синтетический товар optimistic updated", price: 620, expectedUpdatedAt: v1 }
    });
    assert.equal(correct.status, 200, JSON.stringify(correct.body));

    const listAfter = await client.request("/api/admin/products");
    const after = listAfter.body.products.find((item) => item.id === id);
    const v2 = after.updatedAt;
    assert.ok(v2);
    assert.notEqual(v2, v1);

    const stale = await client.request("/api/admin/products/" + encodeURIComponent(id), {
      method: "PUT",
      headers,
      body: { ...base, name: "Stale optimistic update", price: 630, expectedUpdatedAt: v1 }
    });
    assert.equal(stale.status, 409, JSON.stringify(stale.body));
    assert.equal(stale.body.code, "PRODUCT_VERSION_CONFLICT");

    const listAfterStale = await client.request("/api/admin/products");
    const afterStale = listAfterStale.body.products.find((item) => item.id === id);
    assert.equal(afterStale.name, "Синтетический товар optimistic updated");
    assert.equal(afterStale.price, 620);
    assert.equal(afterStale.updatedAt, v2);

    const normal = await client.request("/api/admin/products/" + encodeURIComponent(id), {
      method: "PUT",
      headers,
      body: { ...base, name: "Normal update without expected version", price: 640 }
    });
    assert.equal(normal.status, 200, JSON.stringify(normal.body));
    const listAfterNormal = await client.request("/api/admin/products");
    const afterNormal = listAfterNormal.body.products.find((item) => item.id === id);
    assert.equal(afterNormal.name, "Normal update without expected version");
    assert.equal(afterNormal.price, 640);
  } finally {
    if (internalId) await deleteApiProduct(id, internalId);
  }
});

test("admin product update accepts its inactive category while new creation still requires an active category", async () => {
  const client = await loginAs(manager);
  const headers = { ...client.csrfHeaders(), "X-Requested-With": "nissomarket-admin" };
  const inactiveCategory = await fx.createCategory(admin, "inactive-status-category");
  const product = await fx.createProduct(admin, {
    categoryId: inactiveCategory.id,
    name: "Синтетический товар неактивной категории",
    priceMinor: 54000,
    image: "assets/img/milk.jpg"
  });
  let deleted = false;
  try {
    await admin.query("UPDATE public.categories SET is_active=false WHERE id=$1", [inactiveCategory.id]);
    const updated = await client.request("/api/admin/products/" + encodeURIComponent(product.legacyId), {
      method: "PUT",
      headers,
      body: {
        name: "Обновлённый товар неактивной категории",
        category: inactiveCategory.code,
        price: 550,
        image: "assets/img/milk.jpg"
      }
    });
    assert.equal(updated.status, 200, JSON.stringify(updated.body));
    const row = (await admin.query(
      "SELECT status, category_id FROM public.products WHERE id=$1",
      [product.id]
    )).rows[0];
    assert.equal(row.status, "active");
    assert.equal(row.category_id, inactiveCategory.id);

    const creation = await client.request("/api/admin/products", {
      method: "POST",
      headers,
      body: {
        name: "Новый товар неактивной категории",
        category: inactiveCategory.code,
        price: 560,
        image: "assets/img/eggs.jpg",
        saleUnit: "piece"
      }
    });
    assert.equal(creation.status, 400, JSON.stringify(creation.body));
  } finally {
    await fx.deleteProduct(admin, product.id);
    deleted = true;
    await fx.deleteCategory(admin, inactiveCategory.id);
  }
});

test("creation without an explicit ID still reports validation failures", async () => {
  const client = await loginAs(manager);
  const headers = { ...client.csrfHeaders(), "X-Requested-With": "nissomarket-admin" };
  const cases = [
    {
      name: "",
      category: category.code,
      price: 100,
      image: "assets/img/tomatoes.jpg",
      saleUnit: "piece"
    },
    {
      name: "Товар без категории",
      category: "missing-category",
      price: 100,
      image: "assets/img/tomatoes.jpg",
      saleUnit: "piece"
    },
    {
      name: "Товар без цены",
      category: category.code,
      price: "",
      image: "assets/img/tomatoes.jpg",
      saleUnit: "piece"
    }
  ];
  for (const body of cases) {
    const result = await client.request("/api/admin/products", {
      method: "POST",
      headers,
      body
    });
    assert.equal(result.status, 400, JSON.stringify(result.body));
    assert.match(String(result.body.error || ""), /./);
  }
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
    description: "Synthetic home placement test",
    saleUnit: "package"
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
  const base = { id: fx.uid("test-api-invalid"), name: "Synthetic invalid product", category: category.code, price: 100, image: "assets/img/tomatoes.jpg", saleUnit: "piece" };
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

test("product unit metadata is explicit, derived and persisted on create and update", async () => {
  const client = await loginAs(manager);
  const headers = { ...client.csrfHeaders(), "X-Requested-With": "nissomarket-admin" };
  const id = fx.uid("unit-metadata");
  let internalId = null;
  const read = async () => (await admin.query(
    `SELECT p.sale_unit, p.package_label, p.base_price_minor, v.unit_label, v.size_label
       FROM public.products p
       JOIN public.product_variants v ON v.product_id=p.id AND v.is_default
      WHERE p.store_id=$1 AND p.legacy_id=$2`,
    [fx.STORE_ID, id]
  )).rows[0];
  try {
    const created = await client.request("/api/admin/products", {
      method: "POST",
      headers,
      body: {
        id,
        name: "Synthetic unit metadata product",
        category: category.code,
        price: 900,
        unit: "1 кг",
        saleUnit: "kilogram"
      }
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    internalId = created.body.product.internalId;

    let row = await read();
    assert.deepEqual(row, {
      sale_unit: "kilogram",
      package_label: "1 кг",
      base_price_minor: "90000",
      unit_label: "кг",
      size_label: "1 кг"
    });

    const list = await client.request("/api/admin/products");
    const listed = list.body.products.find((item) => item.id === id);
    assert.ok(listed);
    assert.equal(listed.saleUnit, "kilogram");
    assert.equal(listed.unitLabel, "кг");

    const preserved = await client.request("/api/admin/products/" + encodeURIComponent(id), {
      method: "PUT",
      headers,
      body: { name: "Preserved unit metadata", category: category.code, price: 910, unit: "1 кг" }
    });
    assert.equal(preserved.status, 200, JSON.stringify(preserved.body));
    row = await read();
    assert.equal(row.sale_unit, "kilogram");
    assert.equal(row.unit_label, "кг");
    assert.equal(row.base_price_minor, "91000");

    const saleUnitOnly = await client.request("/api/admin/products/" + encodeURIComponent(id), {
      method: "PUT",
      headers,
      body: { name: "Sale unit only", category: category.code, price: 920, unit: "1 кг", saleUnit: "piece" }
    });
    assert.equal(saleUnitOnly.status, 200, JSON.stringify(saleUnitOnly.body));
    row = await read();
    assert.equal(row.sale_unit, "piece");
    assert.equal(row.unit_label, "шт");

    const both = await client.request("/api/admin/products/" + encodeURIComponent(id), {
      method: "PUT",
      headers,
      body: { name: "Explicit package", category: category.code, price: 930, unit: "1 кг", saleUnit: "package", unitLabel: "упаковка" }
    });
    assert.equal(both.status, 200, JSON.stringify(both.body));
    row = await read();
    assert.equal(row.sale_unit, "package");
    assert.equal(row.unit_label, "упаковка");
    assert.equal(row.package_label, "1 кг");
    assert.equal(row.size_label, "1 кг");
  } finally {
    if (internalId) await deleteApiProduct(id, internalId);
  }
});

test("product unit metadata rejects missing, invalid and inconsistent values", async () => {
  const client = await loginAs(manager);
  const headers = { ...client.csrfHeaders(), "X-Requested-With": "nissomarket-admin" };
  const base = { name: "Synthetic invalid unit product", category: category.code, price: 100, unit: "500 г" };
  const createCases = [
    { name: "missing sale unit", body: { ...base, id: fx.uid("unit-missing") }, expectedError: /Укажите единицу продажи/ },
    { name: "invalid sale unit", body: { ...base, id: fx.uid("unit-sale-invalid"), saleUnit: "bottle" }, expectedError: /Некорректная единица продажи/ },
    { name: "invalid unit label", body: { ...base, id: fx.uid("unit-label-invalid"), saleUnit: "piece", unitLabel: "default" }, expectedError: /Некорректная единица учёта/ },
    { name: "mismatched label", body: { ...base, id: fx.uid("unit-mismatch"), saleUnit: "piece", unitLabel: "кг" }, expectedError: /не соответствует/ }
  ];
  for (const entry of createCases) {
    const result = await client.request("/api/admin/products", {
      method: "POST",
      headers,
      body: entry.body
    });
    assert.equal(result.status, 400, `${entry.name}: ${JSON.stringify(result.body)}`);
    assert.match(String(result.body.error || ""), entry.expectedError, entry.name);
    const row = await admin.query(
      "SELECT id FROM public.products WHERE store_id=$1 AND legacy_id=$2",
      [fx.STORE_ID, entry.body.id]
    );
    assert.equal(row.rowCount, 0, `${entry.name} must not create a product`);
  }

  const id = fx.uid("unit-update-invalid");
  let internalId = null;
  try {
    const created = await client.request("/api/admin/products", {
      method: "POST",
      headers,
      body: { ...base, id, saleUnit: "package" }
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    internalId = created.body.product.internalId;

    const mismatch = await client.request("/api/admin/products/" + encodeURIComponent(id), {
      method: "PUT",
      headers,
      body: { ...base, saleUnit: "piece", unitLabel: "упаковка" }
    });
    assert.equal(mismatch.status, 400, JSON.stringify(mismatch.body));
    assert.match(String(mismatch.body.error || ""), /не соответствует/);

    const labelOnlyMismatch = await client.request("/api/admin/products/" + encodeURIComponent(id), {
      method: "PUT",
      headers,
      body: { ...base, unitLabel: "кг" }
    });
    assert.equal(labelOnlyMismatch.status, 400, JSON.stringify(labelOnlyMismatch.body));
    assert.match(String(labelOnlyMismatch.body.error || ""), /не соответствует/);

    const row = (await admin.query(
      "SELECT p.sale_unit, v.unit_label FROM public.products p JOIN public.product_variants v ON v.product_id=p.id AND v.is_default WHERE p.id=$1",
      [internalId]
    )).rows[0];
    assert.equal(row.sale_unit, "package");
    assert.equal(row.unit_label, "упаковка");
  } finally {
    if (internalId) await deleteApiProduct(id, internalId);
  }
});

test("legacy create payload without saleUnit fails with a clear error and creates nothing", async () => {
  const client = await loginAs(manager);
  const id = fx.uid("legacy-create-payload");
  const response = await client.request("/api/admin/products", {
    method: "POST",
    headers: { ...client.csrfHeaders(), "X-Requested-With": "nissomarket-admin" },
    body: {
      id,
      name: "Synthetic legacy create payload",
      category: category.code,
      price: 100,
      unit: "500 г",
      image: "assets/img/tomatoes.jpg"
    }
  });
  assert.equal(response.status, 400, JSON.stringify(response.body));
  assert.match(String(response.body.error || ""), /Укажите единицу продажи/);
  const row = await admin.query(
    "SELECT id FROM public.products WHERE store_id=$1 AND legacy_id=$2",
    [fx.STORE_ID, id]
  );
  assert.equal(row.rowCount, 0);
});

test("public product API exposes saleUnit and unitLabel alongside package color", async () => {
  const unitProduct = await fx.createProduct(admin, {
    categoryId: category.id,
    name: "Public unit contract product",
    priceMinor: 12000
  });
  await admin.query(
    "UPDATE public.products SET sale_unit='package', package_label='500 г' WHERE id=$1",
    [unitProduct.id]
  );
  await admin.query(
    "UPDATE public.product_variants SET unit_label='упаковка' WHERE product_id=$1 AND is_default",
    [unitProduct.id]
  );
  const result = await new TestHttpClient(app.base).request("/api/products");
  assert.equal(result.status, 200);
  const item = result.body.products.find((entry) => entry.id === unitProduct.legacyId);
  assert.ok(item);
  assert.equal(item.color, "500 г");
  assert.equal(item.saleUnit, "package");
  assert.equal(item.unitLabel, "упаковка");
});

test("cart payload exposes saleUnit, unitLabel and packageLabel separately", async () => {
  const unitProduct = await fx.createProduct(admin, {
    categoryId: category.id,
    name: "Cart unit contract product",
    priceMinor: 13000
  });
  await admin.query(
    "UPDATE public.products SET sale_unit='package', package_label='500 г' WHERE id=$1",
    [unitProduct.id]
  );
  await admin.query(
    "UPDATE public.product_variants SET unit_label='упаковка', size_label='500 г' WHERE product_id=$1 AND is_default",
    [unitProduct.id]
  );
  const client = new TestHttpClient(app.base);
  const cart = await client.request("/api/cart", { method: "POST", body: {} });
  assert.equal(cart.status, 201);
  const added = await client.request("/api/cart/items", {
    method: "POST",
    headers: { "X-Cart-Token": cart.body.cartToken },
    body: { productId: unitProduct.legacyId, variantId: unitProduct.defaultVariantId, quantity: 1 }
  });
  assert.equal(added.status, 200, JSON.stringify(added.body));
  const item = added.body.cart.items.find((entry) => entry.productId === unitProduct.legacyId);
  assert.ok(item);
  assert.equal(item.saleUnit, "package");
  assert.equal(item.unitLabel, "упаковка");
  assert.equal(item.packageLabel, "500 г");
});

test("new order snapshots variant.unit_label rather than size_label", async () => {
  const unitProduct = await fx.createProduct(admin, {
    categoryId: category.id,
    name: "Order unit snapshot product",
    priceMinor: 14000
  });
  await admin.query(
    "UPDATE public.products SET sale_unit='package', package_label='500 г' WHERE id=$1",
    [unitProduct.id]
  );
  await admin.query(
    "UPDATE public.product_variants SET unit_label='упаковка' WHERE product_id=$1 AND is_default",
    [unitProduct.id]
  );
  const customer = await fx.createCustomer(admin, { label: "unit-snapshot" });
  const info = await fx.createOrderViaApi(new TestHttpClient(app.base), admin, {
    product: unitProduct,
    customer,
    quantity: 1,
    payment: "cash",
    method: "pickup"
  });
  assert.equal(info.response.status, 201, JSON.stringify(info.response.body));
  assert.ok(info.order);
  assert.equal(info.order.items[0].unitLabel, "упаковка");
  const row = (await admin.query(
    "SELECT unit_label FROM public.order_items WHERE order_id=$1 LIMIT 1",
    [info.order.id]
  )).rows[0];
  assert.ok(row);
  assert.equal(row.unit_label, "упаковка");

  await admin.query(
    "UPDATE public.product_variants SET unit_label='шт' WHERE product_id=$1 AND is_default",
    [unitProduct.id]
  );
  const historical = (await admin.query(
    "SELECT unit_label FROM public.order_items WHERE order_id=$1 LIMIT 1",
    [info.order.id]
  )).rows[0];
  assert.equal(historical.unit_label, "упаковка");
});

test("admin product KZ content is created, read back and updated independently of RU", async () => {
  const client = await loginAs(manager);
  const id = fx.uid("kz-product");
  const createBody = {
    id,
    name: "KZ contract product RU",
    nameKz: "KZ contract product KZ",
    category: category.code,
    unit: "500 г",
    saleUnit: "package",
    price: 100,
    description: "RU description",
    descriptionKz: "KZ description",
    details: ["RU detail"],
    detailsKz: ["KZ detail"]
  };
  const created = await client.request("/api/admin/products", {
    method: "POST",
    headers: adminMutation(client),
    body: createBody
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const internalId = created.body.product.internalId;

  let kz = (await admin.query(
    "SELECT name, description, details FROM public.product_translations WHERE product_id=$1 AND locale='kk'",
    [internalId]
  )).rows[0];
  assert.ok(kz, "KZ translation row is created");
  assert.equal(kz.name, "KZ contract product KZ");
  assert.equal(kz.description, "KZ description");
  assert.deepEqual(kz.details, ["KZ detail"]);

  const listed = await client.request("/api/admin/products");
  const adminItem = listed.body.products.find((entry) => entry.id === id);
  assert.ok(adminItem);
  assert.equal(adminItem.nameKz, "KZ contract product KZ");
  assert.equal(adminItem.descriptionKz, "KZ description");
  assert.deepEqual(adminItem.detailsKz, ["KZ detail"]);

  // Clearing KZ inputs while editing RU must keep the stored KZ translation.
  const ruOnly = await client.request("/api/admin/products/" + encodeURIComponent(id), {
    method: "PUT",
    headers: adminMutation(client),
    body: {
      ...createBody,
      name: "KZ contract product RU updated",
      nameKz: "",
      descriptionKz: "",
      detailsKz: []
    }
  });
  assert.equal(ruOnly.status, 200, JSON.stringify(ruOnly.body));
  kz = (await admin.query(
    "SELECT name, description, details FROM public.product_translations WHERE product_id=$1 AND locale='kk'",
    [internalId]
  )).rows[0];
  assert.equal(kz.name, "KZ contract product KZ");
  assert.equal(kz.description, "KZ description");
  assert.deepEqual(kz.details, ["KZ detail"]);

  // Editing only KZ name preserves the existing KZ description and RU content.
  const kzOnly = await client.request("/api/admin/products/" + encodeURIComponent(id), {
    method: "PUT",
    headers: adminMutation(client),
    body: {
      ...createBody,
      name: "KZ contract product RU updated",
      nameKz: "KZ contract product KZ updated",
      descriptionKz: "",
      detailsKz: []
    }
  });
  assert.equal(kzOnly.status, 200, JSON.stringify(kzOnly.body));
  const productRow = (await admin.query(
    "SELECT p.id, p.legacy_id, pt.name AS name_ru, pt.description AS description_ru, pt.details AS details_ru, ptk.name AS name_kk, ptk.description AS description_kk, ptk.details AS details_kk FROM public.products p JOIN public.product_translations pt ON pt.product_id=p.id AND pt.locale='ru' JOIN public.product_translations ptk ON ptk.product_id=p.id AND ptk.locale='kk' WHERE p.id=$1",
    [internalId]
  )).rows[0];
  assert.equal(productRow.name_ru, "KZ contract product RU updated");
  assert.equal(productRow.description_ru, "RU description");
  assert.deepEqual(productRow.details_ru, ["RU detail"]);
  assert.equal(productRow.name_kk, "KZ contract product KZ updated");
  assert.equal(productRow.description_kk, "KZ description");
  assert.deepEqual(productRow.details_kk, ["KZ detail"]);
});

test("admin product create without KZ content does not fabricate a KZ translation", async () => {
  const client = await loginAs(manager);
  const id = fx.uid("ru-only-product");
  const created = await client.request("/api/admin/products", {
    method: "POST",
    headers: adminMutation(client),
    body: {
      id,
      name: "RU only contract product",
      category: category.code,
      unit: "500 г",
      saleUnit: "package",
      price: 100
    }
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const internalId = created.body.product.internalId;
  const kzCount = (await admin.query(
    "SELECT count(*)::int AS n FROM public.product_translations WHERE product_id=$1 AND locale='kk'",
    [internalId]
  )).rows[0].n;
  assert.equal(kzCount, 0);
});
