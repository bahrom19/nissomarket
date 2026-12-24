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
let category;
let product;
let foreignProduct;
let defaultVariantId;
let altVariantId;
let inactiveVariantId;
let nullPriceVariantId;

async function createVariant({ variantKey, sizeLabel, unitLabel, priceMinor, isActive = true }) {
  const id = crypto.randomUUID();
  await admin.query(
    `INSERT INTO public.product_variants(
       id, store_id, product_id, variant_key, size_label, sku, price_minor,
       compare_at_price_minor, unit_label, is_default, is_active
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,NULL,$8,false,$9)`,
    [
      id, fx.STORE_ID, product.id, variantKey, sizeLabel,
      `SKU-${variantKey}-${crypto.randomUUID()}`, priceMinor, unitLabel, isActive
    ]
  );
  return id;
}

async function resetVariantPrices() {
  await admin.query("UPDATE public.product_variants SET price_minor=12345, is_active=true WHERE id=$1", [defaultVariantId]);
  await admin.query("UPDATE public.product_variants SET price_minor=20000, is_active=true WHERE id=$1", [altVariantId]);
  await admin.query("UPDATE public.product_variants SET price_minor=25000, is_active=false WHERE id=$1", [inactiveVariantId]);
}

async function createCart() {
  const client = new TestHttpClient(app.base);
  const response = await client.request("/api/cart", { method: "POST", body: {} });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return { client, cartToken: response.body.cartToken };
}

async function addVariant(client, cartToken, variantId, quantity = 1, productLegacyId = product.legacyId) {
  return client.request("/api/cart/items", {
    method: "POST",
    headers: { "X-Cart-Token": cartToken },
    body: { productId: productLegacyId, variantId, quantity }
  });
}

async function getCart(client, cartToken) {
  const response = await client.request("/api/cart", { headers: { "X-Cart-Token": cartToken } });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body.cart;
}

function itemFor(cart, variantId) {
  return cart.items.find((item) => item.variantId === variantId);
}


async function createForeignStoreSelection() {
  const storeId = crypto.randomUUID();
  const categoryId = crypto.randomUUID();
  const productId = crypto.randomUUID();
  const variantId = crypto.randomUUID();
  const suffix = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
  const legacyId = `foreign-cart-product-${suffix}`;
  await admin.query(
    `INSERT INTO public.stores(id, code, name, city, address)
     VALUES ($1,$2,$3,'Satpayev','Foreign test address')`,
    [storeId, `foreign-cart-store-${suffix}`, `Foreign cart store ${suffix}`]
  );
  await admin.query(
    `INSERT INTO public.categories(id, store_id, code, sort_order, is_active)
     VALUES ($1,$2,$3,0,true)`,
    [categoryId, storeId, `foreign-cart-category-${suffix}`]
  );
  await admin.query(
    `INSERT INTO public.products(id, store_id, category_id, legacy_id, status, sale_unit, package_label,
       base_price_minor, currency, metadata)
     VALUES ($1,$2,$3,$4,'active','piece','1 кг',31000,'KZT','{}'::jsonb)`,
    [productId, storeId, categoryId, legacyId]
  );
  await admin.query(
    `INSERT INTO public.product_variants(id, store_id, product_id, variant_key, size_label, sku,
       price_minor, compare_at_price_minor, unit_label, is_default, is_active)
     VALUES ($1,$2,$3,'default','1 кг',$4,31000,NULL,'1 кг',true,true)`,
    [variantId, storeId, productId, `FOREIGN-${suffix}`]
  );
  return {
    legacyId,
    variantId,
    cleanup: async () => {
      await admin.query("DELETE FROM public.product_variants WHERE id=$1", [variantId]);
      await admin.query("DELETE FROM public.products WHERE id=$1", [productId]);
      await admin.query("DELETE FROM public.categories WHERE id=$1", [categoryId]);
      await admin.query("DELETE FROM public.stores WHERE id=$1", [storeId]);
    }
  };
}

before(async () => {
  admin = await openAdminClient();
  await fx.resetTestFixtures(admin);
  app = await startApp();
  category = await fx.createCategory(admin, "cart-variants");
  product = await fx.createProduct(admin, {
    categoryId: category.id,
    name: "Cart variant product",
    priceMinor: 12345
  });
  defaultVariantId = product.defaultVariantId;
  altVariantId = await createVariant({
    variantKey: "alt",
    sizeLabel: "1 л",
    unitLabel: "бутылка",
    priceMinor: 20000
  });
  inactiveVariantId = await createVariant({
    variantKey: "inactive",
    sizeLabel: "2 л",
    unitLabel: "бутылка",
    priceMinor: 25000,
    isActive: false
  });
  nullPriceVariantId = await createVariant({
    variantKey: "null-price",
    sizeLabel: "3 л",
    unitLabel: "бутылка",
    priceMinor: null
  });
  foreignProduct = await fx.createProduct(admin, {
    categoryId: category.id,
    name: "Foreign cart variant product",
    priceMinor: 30000
  });
});

after(async () => {
  try {
    if (app) await app.stop();
    if (admin) await fx.resetTestFixtures(admin);
  } finally {
    if (admin) await admin.end().catch(() => {});
  }
});

test("adds two variants of one product as separate lines with selected variant fields", async () => {
  await resetVariantPrices();
  const { client, cartToken } = await createCart();

  const first = await addVariant(client, cartToken, defaultVariantId, 1);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const second = await addVariant(client, cartToken, altVariantId, 2);
  assert.equal(second.status, 200, JSON.stringify(second.body));

  const cart = second.body.cart;
  assert.equal(cart.items.length, 2);
  assert.equal(cart.subtotalMinor, 12345 + 2 * 20000);

  const defaultItem = itemFor(cart, defaultVariantId);
  const altItem = itemFor(cart, altVariantId);
  assert.ok(defaultItem);
  assert.ok(altItem);
  assert.equal(defaultItem.productId, product.legacyId);
  assert.equal(altItem.productId, product.legacyId);
  assert.equal(defaultItem.variantId, defaultVariantId);
  assert.equal(altItem.variantId, altVariantId);
  assert.equal(defaultItem.quantity, 1);
  assert.equal(altItem.quantity, 2);
  assert.equal(defaultItem.unitPriceMinor, 12345);
  assert.equal(altItem.unitPriceMinor, 20000);
  assert.equal(altItem.variantKey, "alt");
  assert.equal(altItem.sizeLabel, "1 л");
  assert.equal(altItem.unitLabel, "бутылка");
  assert.equal(altItem.packageLabel, "1 л");
  assert.match(altItem.sku, /^SKU-alt-/);
  assert.equal(altItem.priceChanged, false);

  const fetched = await getCart(client, cartToken);
  assert.equal(fetched.items.length, 2);
  assert.equal(itemFor(fetched, defaultVariantId).quantity, 1);
  assert.equal(itemFor(fetched, altVariantId).quantity, 2);
});

test("repeated add increments quantity and preserves the original price snapshot", async () => {
  await resetVariantPrices();
  const { client, cartToken } = await createCart();
  const first = await addVariant(client, cartToken, defaultVariantId, 1);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const originalPrice = itemFor(first.body.cart, defaultVariantId).unitPriceMinor;

  await admin.query("UPDATE public.product_variants SET price_minor=15000 WHERE id=$1", [defaultVariantId]);
  const repeated = await addVariant(client, cartToken, defaultVariantId, 2);
  assert.equal(repeated.status, 200, JSON.stringify(repeated.body));
  const item = itemFor(repeated.body.cart, defaultVariantId);
  assert.equal(item.quantity, 3);
  assert.equal(item.unitPriceMinor, originalPrice);
  assert.equal(item.priceChanged, true);
});

test("updates quantity of one variant without touching the other or its snapshot price", async () => {
  await resetVariantPrices();
  const { client, cartToken } = await createCart();
  assert.equal((await addVariant(client, cartToken, defaultVariantId, 1)).status, 200);
  assert.equal((await addVariant(client, cartToken, altVariantId, 2)).status, 200);

  await admin.query("UPDATE public.product_variants SET price_minor=15000 WHERE id=$1", [defaultVariantId]);
  const updated = await client.request("/api/cart/items/" + encodeURIComponent(defaultVariantId), {
    method: "PATCH",
    headers: { "X-Cart-Token": cartToken },
    body: { quantity: 4 }
  });
  assert.equal(updated.status, 200, JSON.stringify(updated.body));
  const defaultItem = itemFor(updated.body.cart, defaultVariantId);
  const altItem = itemFor(updated.body.cart, altVariantId);
  assert.equal(defaultItem.quantity, 4);
  assert.equal(defaultItem.unitPriceMinor, 12345);
  assert.equal(altItem.quantity, 2);
});

test("removes only the addressed variant", async () => {
  await resetVariantPrices();
  const { client, cartToken } = await createCart();
  assert.equal((await addVariant(client, cartToken, defaultVariantId, 1)).status, 200);
  assert.equal((await addVariant(client, cartToken, altVariantId, 2)).status, 200);

  const removed = await client.request("/api/cart/items/" + encodeURIComponent(altVariantId), {
    method: "DELETE",
    headers: { "X-Cart-Token": cartToken }
  });
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.equal(removed.body.cart.items.length, 1);
  assert.equal(removed.body.cart.items[0].variantId, defaultVariantId);
  assert.equal(removed.body.cart.items[0].quantity, 1);
});

test("replaceCart accepts multiple variants of one product", async () => {
  await resetVariantPrices();
  const { client, cartToken } = await createCart();
  const replaced = await client.request("/api/cart", {
    method: "PUT",
    headers: { "X-Cart-Token": cartToken },
    body: {
      baseVersion: 0,
      items: [
        { productId: product.legacyId, variantId: defaultVariantId, quantity: 3 },
        { productId: product.legacyId, variantId: altVariantId, quantity: 2 }
      ]
    }
  });
  assert.equal(replaced.status, 200, JSON.stringify(replaced.body));
  assert.equal(replaced.body.cart.items.length, 2);
  assert.equal(replaced.body.cart.version, 1);
  assert.equal(itemFor(replaced.body.cart, defaultVariantId).quantity, 3);
  assert.equal(itemFor(replaced.body.cart, altVariantId).quantity, 2);
  assert.equal(replaced.body.cart.subtotalMinor, 3 * 12345 + 2 * 20000);
});

test("cart version increments on add, quantity, delete and replace but not on failed mutation", async () => {
  await resetVariantPrices();
  const { client, cartToken } = await createCart();
  const initial = await getCart(client, cartToken);
  assert.equal(initial.version, 0);

  const added = await addVariant(client, cartToken, altVariantId, 1);
  assert.equal(added.status, 200, JSON.stringify(added.body));
  assert.equal(added.body.cart.version, 1);

  const patched = await client.request(`/api/cart/items/${altVariantId}`, {
    method: "PATCH",
    headers: { "X-Cart-Token": cartToken },
    body: { quantity: 2 }
  });
  assert.equal(patched.status, 200, JSON.stringify(patched.body));
  assert.equal(patched.body.cart.version, 2);

  const removed = await client.request(`/api/cart/items/${altVariantId}`, {
    method: "DELETE",
    headers: { "X-Cart-Token": cartToken }
  });
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.equal(removed.body.cart.version, 3);

  const replaced = await client.request("/api/cart", {
    method: "PUT",
    headers: { "X-Cart-Token": cartToken },
    body: { baseVersion: 3, items: [{ productId: product.legacyId, variantId: altVariantId, quantity: 1 }] }
  });
  assert.equal(replaced.status, 200, JSON.stringify(replaced.body));
  assert.equal(replaced.body.cart.version, 4);

  const failed = await addVariant(client, cartToken, inactiveVariantId, 1);
  assert.equal(failed.status, 409, JSON.stringify(failed.body));
  assert.equal((await getCart(client, cartToken)).version, 4);
});

test("replaceCart rejects a duplicate variant_id and leaves the cart unchanged", async () => {
  await resetVariantPrices();
  const { client, cartToken } = await createCart();
  assert.equal((await addVariant(client, cartToken, defaultVariantId, 1)).status, 200);

  const replaced = await client.request("/api/cart", {
    method: "PUT",
    headers: { "X-Cart-Token": cartToken },
    body: {
      items: [
        { productId: product.legacyId, variantId: altVariantId, quantity: 1 },
        { productId: product.legacyId, variantId: altVariantId, quantity: 2 }
      ]
    }
  });
  assert.equal(replaced.status, 400, JSON.stringify(replaced.body));
  assert.equal(replaced.body.code, "VARIANT_DUPLICATE");

  const cart = await getCart(client, cartToken);
  assert.equal(cart.items.length, 1);
  assert.equal(cart.items[0].variantId, defaultVariantId);
  assert.equal(cart.items[0].quantity, 1);
});

test("rejects missing, unknown, inactive, foreign, mismatched and unpriced variants", async () => {
  await resetVariantPrices();
  const { client, cartToken } = await createCart();

  const missing = await client.request("/api/cart/items", {
    method: "POST",
    headers: { "X-Cart-Token": cartToken },
    body: { productId: product.legacyId, quantity: 1 }
  });
  assert.equal(missing.status, 400, JSON.stringify(missing.body));
  assert.equal(missing.body.code, "VARIANT_REQUIRED");

  const missingReplace = await client.request("/api/cart", {
    method: "PUT",
    headers: { "X-Cart-Token": cartToken },
    body: { items: [{ productId: product.legacyId, quantity: 1 }] }
  });
  assert.equal(missingReplace.status, 400, JSON.stringify(missingReplace.body));
  assert.equal(missingReplace.body.code, "VARIANT_REQUIRED");

  const unknown = await addVariant(client, cartToken, crypto.randomUUID(), 1);
  assert.equal(unknown.status, 404, JSON.stringify(unknown.body));

  const inactive = await addVariant(client, cartToken, inactiveVariantId, 1);
  assert.equal(inactive.status, 409, JSON.stringify(inactive.body));
  assert.equal(inactive.body.code, "VARIANT_INACTIVE");

  const foreign = await addVariant(client, cartToken, foreignProduct.defaultVariantId, 1);
  assert.equal(foreign.status, 404, JSON.stringify(foreign.body));

  const mismatched = await addVariant(
    client, cartToken, altVariantId, 1, foreignProduct.legacyId
  );
  assert.equal(mismatched.status, 404, JSON.stringify(mismatched.body));

  const unpriced = await addVariant(client, cartToken, nullPriceVariantId, 1);
  assert.equal(unpriced.status, 409, JSON.stringify(unpriced.body));
  assert.equal(unpriced.body.code, "VARIANT_PRICE_MISSING");

  const cart = await getCart(client, cartToken);
  assert.equal(cart.items.length, 0);
});

test("rejects zero, over-limit and combined-over-limit quantities atomically", async () => {
  await resetVariantPrices();
  const { client, cartToken } = await createCart();

  const zero = await addVariant(client, cartToken, defaultVariantId, 0);
  assert.equal(zero.status, 400, JSON.stringify(zero.body));
  const over = await addVariant(client, cartToken, defaultVariantId, 100);
  assert.equal(over.status, 400, JSON.stringify(over.body));

  const max = await addVariant(client, cartToken, defaultVariantId, 99);
  assert.equal(max.status, 200, JSON.stringify(max.body));
  const combined = await addVariant(client, cartToken, defaultVariantId, 1);
  assert.equal(combined.status, 400, JSON.stringify(combined.body));
  assert.equal(combined.body.code, "QUANTITY_LIMIT");

  const cart = await getCart(client, cartToken);
  assert.equal(cart.items.length, 1);
  assert.equal(cart.items[0].quantity, 99);
});

test("rejects a variant from another store", async () => {
  await resetVariantPrices();
  const foreign = await createForeignStoreSelection();
  try {
    const { client, cartToken } = await createCart();
    const response = await addVariant(client, cartToken, foreign.variantId, 1, foreign.legacyId);
    assert.equal(response.status, 404, JSON.stringify(response.body));
    const cart = await getCart(client, cartToken);
    assert.equal(cart.items.length, 0);
  } finally {
    await foreign.cleanup();
  }
});

test("failed replace validation rolls back the whole cart update", async () => {
  await resetVariantPrices();
  const { client, cartToken } = await createCart();
  assert.equal((await addVariant(client, cartToken, defaultVariantId, 1)).status, 200);

  const replaced = await client.request("/api/cart", {
    method: "PUT",
    headers: { "X-Cart-Token": cartToken },
    body: {
      items: [
        { productId: product.legacyId, variantId: altVariantId, quantity: 2 },
        { productId: product.legacyId, variantId: inactiveVariantId, quantity: 1 }
      ]
    }
  });
  assert.equal(replaced.status, 409, JSON.stringify(replaced.body));
  assert.equal(replaced.body.code, "VARIANT_INACTIVE");

  const cart = await getCart(client, cartToken);
  assert.equal(cart.items.length, 1);
  assert.equal(cart.items[0].variantId, defaultVariantId);
  assert.equal(cart.items[0].quantity, 1);
});

test("cart contract gate rejects missing, legacy and unknown versions without cart side effects", async () => {
  await resetVariantPrices();
  const { client, cartToken } = await createCart();
  const added = await addVariant(client, cartToken, altVariantId, 2);
  assert.equal(added.status, 200, JSON.stringify(added.body));
  const beforeCart = await getCart(client, cartToken);
  const beforeCounts = (await admin.query(
    `SELECT (SELECT count(*)::int FROM public.carts) AS carts,
            (SELECT count(*)::int FROM public.cart_items) AS cart_items`
  )).rows[0];
  assert.equal(beforeCart.items.some((item) => item.variantId === defaultVariantId), false);

  const oldClient = new TestHttpClient(app.base);
  const cartHeaders = { "X-Cart-Token": cartToken };
  const attempts = [
    ["GET", "/api/cart", cartHeaders, undefined],
    ["PUT", "/api/cart", cartHeaders, { items: [], baseVersion: beforeCart.version }],
    ["DELETE", "/api/cart", cartHeaders, undefined],
    ["POST", "/api/cart/items", cartHeaders, { productId: product.legacyId, quantity: 1 }],
    ["POST", "/api/cart/items", cartHeaders, { productId: product.legacyId, variantId: defaultVariantId, quantity: 1 }],
    ["PATCH", "/api/cart/items/" + encodeURIComponent(altVariantId), cartHeaders, { quantity: 9 }],
    ["DELETE", "/api/cart/items/" + encodeURIComponent(altVariantId), cartHeaders, undefined]
  ];
  for (const [method, path, headers, body] of attempts) {
    const response = await oldClient.request(path, { method, headers, body, cartContract: false });
    assert.equal(response.status, 426, `${method} ${path}: ${JSON.stringify(response.body)}`);
    assert.equal(response.body.code, "CART_CONTRACT_REQUIRED");
    assert.equal(response.body.supportedContractVersion, "2");
    assert.match(response.headers.get("vary") || "", /X-Cart-Contract-Version/i);
    assert.equal(response.headers.get("cache-control"), "no-store");
  }

  const oldCreate = await oldClient.request("/api/cart", { method: "POST", body: {}, cartContract: false });
  assert.equal(oldCreate.status, 426, JSON.stringify(oldCreate.body));
  assert.equal(oldCreate.body.code, "CART_CONTRACT_REQUIRED");

  const unsupportedGet = await oldClient.request("/api/cart", {
    headers: { ...cartHeaders, "X-Cart-Contract-Version": "1" },
    cartContract: false
  });
  assert.equal(unsupportedGet.status, 426, JSON.stringify(unsupportedGet.body));
  assert.equal(unsupportedGet.body.code, "CART_CONTRACT_UNSUPPORTED");
  assert.equal(unsupportedGet.body.supportedContractVersion, "2");

  const unsupportedAdd = await oldClient.request("/api/cart/items", {
    method: "POST",
    headers: { ...cartHeaders, "X-Cart-Contract-Version": "999" },
    body: { productId: product.legacyId, variantId: defaultVariantId, quantity: 1 },
    cartContract: false
  });
  assert.equal(unsupportedAdd.status, 426, JSON.stringify(unsupportedAdd.body));
  assert.equal(unsupportedAdd.body.code, "CART_CONTRACT_UNSUPPORTED");

  const afterCart = await getCart(client, cartToken);
  const afterCounts = (await admin.query(
    `SELECT (SELECT count(*)::int FROM public.carts) AS carts,
            (SELECT count(*)::int FROM public.cart_items) AS cart_items`
  )).rows[0];
  assert.deepEqual(afterCounts, beforeCounts);
  assert.deepEqual(afterCart, beforeCart);
  assert.equal(afterCart.items.some((item) => item.variantId === defaultVariantId), false);
});

test("supported cart contract version allows every cart API operation", async () => {
  await resetVariantPrices();
  const { client, cartToken } = await createCart();
  const cartHeaders = { "X-Cart-Token": cartToken };
  const added = await addVariant(client, cartToken, altVariantId, 1);
  assert.equal(added.status, 200, JSON.stringify(added.body));

  const read = await getCart(client, cartToken);
  assert.equal(read.items.some((item) => item.variantId === altVariantId), true);

  const patched = await client.request("/api/cart/items/" + encodeURIComponent(altVariantId), {
    method: "PATCH",
    headers: cartHeaders,
    body: { quantity: 2 }
  });
  assert.equal(patched.status, 200, JSON.stringify(patched.body));
  assert.equal(patched.body.cart.items.find((item) => item.variantId === altVariantId).quantity, 2);

  const replaced = await client.request("/api/cart", {
    method: "PUT",
    headers: cartHeaders,
    body: {
      items: [{ productId: product.legacyId, variantId: defaultVariantId, quantity: 1 }],
      baseVersion: patched.body.cart.version
    }
  });
  assert.equal(replaced.status, 200, JSON.stringify(replaced.body));
  assert.equal(replaced.body.cart.items.some((item) => item.variantId === defaultVariantId), true);

  const removed = await client.request("/api/cart/items/" + encodeURIComponent(defaultVariantId), {
    method: "DELETE",
    headers: cartHeaders
  });
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.equal(removed.body.cart.items.length, 0);

  const cleared = await client.request("/api/cart", { method: "DELETE", headers: cartHeaders });
  assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
  assert.deepEqual(cleared.body.cart.items, []);
});

test("cart contract gate does not cover catalog or checkout APIs", async () => {
  const client = new TestHttpClient(app.base);
  const products = await client.request("/api/products");
  assert.equal(products.status, 200, JSON.stringify(products.body));
  const order = await client.request("/api/orders", { method: "POST", body: {} });
  assert.notEqual(order.status, 426, JSON.stringify(order.body));
});
