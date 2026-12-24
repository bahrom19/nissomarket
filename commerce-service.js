"use strict";

const crypto = require("node:crypto");
const { Pool } = require("pg");
const { attachPoolErrorHandler, dbSslFromEnv } = require("./db-resilience");
const { normalizeLegacyCheckoutPhone, customerPhoneNormalization } = require("./phone-utils");
const { lockAndFindCustomersByNormalizedPhone } = require("./customer-identity");
const { customerAuthServiceFromEnv } = require("./customer-auth");
const { isDeliveryCity, cityFromAddress } = require("./delivery-zone");
const { validateDeliverySlot } = require("./delivery-slots");

const CART_TTL_HOURS = 168;
const ORDER_TOKEN_TTL_DAYS = 30;
let pool = null;

function poolConfig() {
  const host = process.env.CATALOG_DB_HOST;
  const database = process.env.CATALOG_DB_NAME;
  const user = process.env.CATALOG_DB_USER;
  if (!host || !database || !user) return null;
  return {
    host,
    port: Number(process.env.CATALOG_DB_PORT || 5432),
    database,
    user,
    password: process.env.CATALOG_DB_PASSWORD || undefined,
    max: Number(process.env.CATALOG_DB_POOL_MAX || 10),
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: Number(process.env.CATALOG_DB_CONNECT_TIMEOUT_MS || 5000),
    ssl: dbSslFromEnv("CATALOG_DB"),
    options: "-c role=" + (process.env.CATALOG_DB_ROLE || "nissomarket_catalog")
  };
}

function getPool() {
  if (pool) return pool;
  const config = poolConfig();
  if (!config) throw Object.assign(new Error("CATALOG_DB_NOT_CONFIGURED"), { status: 503 });
  pool = new Pool(config);
  attachPoolErrorHandler(pool, "commerce");
  return pool;
}

function sha256(value) { return crypto.createHash("sha256").update(String(value), "utf8").digest("hex"); }
function randomToken() { return crypto.randomBytes(32).toString("base64url"); }
function orderSecret() {
  const value = process.env.ORDER_TOKEN_SECRET || "";
  if (value.length < 32) throw Object.assign(new Error("ORDER_TOKEN_NOT_CONFIGURED"), { status: 503 });
  return value;
}
function orderToken(orderId) {
  return crypto.createHmac("sha256", orderSecret()).update("order-access:" + orderId).digest("base64url");
}
function int(value) { const n = Number(value); return Number.isInteger(n) ? n : null; }
function text(value, max) { return String(value == null ? "" : value).replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max); }
const CART_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function cartError(message, status, code) {
  return Object.assign(new Error(message), { status, code });
}
function cartProductId(value) {
  const raw = text(value, 120);
  if (!raw) throw cartError("Некорректный товар", 400, "PRODUCT_REQUIRED");
  return raw;
}
function cartVariantId(value) {
  const raw = String(value == null ? "" : value).trim();
  if (!raw) throw cartError("Требуется вариант товара", 400, "VARIANT_REQUIRED");
  if (!CART_UUID_RE.test(raw)) throw cartError("Некорректный вариант товара", 400, "VARIANT_INVALID");
  return raw.toLowerCase();
}
function cartQuantity(value) {
  const qty = int(value);
  if (!qty || qty < 1 || qty > 99) throw cartError("Некорректное количество", 400, "QUANTITY_INVALID");
  return qty;
}
function normalizePaymentMethod(value) {
  const raw = text(value, 40).toLowerCase().replace(/ё/g, "е");
  if (raw === "cash" || raw === "наличные") return "cash";
  if (raw === "remote" || raw === "удаленная оплата") return "remote";
  if (raw === "qr") return "qr";
  return null;
}

function databaseDateOnly(value) {
  if (!value) return null;
  if (typeof value === "string") return value.slice(0, 10);
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return String(value.getFullYear()) + "-" + String(value.getMonth() + 1).padStart(2, "0") + "-" + String(value.getDate()).padStart(2, "0");
  }
  return null;
}
function publicCart(row, items, priceChanged) {
  const subtotalMinor = items.reduce((sum, item) => sum + Number(item.unit_price_minor) * Number(item.quantity), 0);
  return {
    id: row.id,
    status: row.status,
    currency: row.currency,
    version: Number(row.version || 0),
    items: items.map((item) => ({
      productId: item.legacy_id,
      variantId: item.variant_id,
      variantKey: item.variant_key || "",
      sku: item.sku || "",
      name: item.name_ru,
      image: item.image_path || "",
      quantity: Number(item.quantity),
      unitPriceMinor: Number(item.unit_price_minor),
      lineTotalMinor: Number(item.unit_price_minor) * Number(item.quantity),
      priceChanged: Number(item.unit_price_minor) !== Number(item.current_price_minor),
      saleUnit: item.sale_unit || "",
      sizeLabel: item.size_label || "",
      unitLabel: item.unit_label || "",
      packageLabel: item.package_label || ""
    })),
    subtotalMinor,
    totalMinor: subtotalMinor,
    priceChanged: priceChanged
  };
}

async function cartByToken(client, token, forUpdate = false) {
  if (!token) throw Object.assign(new Error("Корзина не найдена"), { status: 404 });
  const result = await client.query(
    "SELECT id, store_id, status, currency, expires_at, version FROM public.carts WHERE token_hash=$1 AND expires_at > now() LIMIT 1" + (forUpdate ? " FOR UPDATE" : ""),
    [sha256(token)]
  );
  if (!result.rows[0]) throw Object.assign(new Error("Корзина не найдена"), { status: 404 });
  return result.rows[0];
}

async function cartItems(client, cartId) {
  const result = await client.query(
    `SELECT ci.product_id, ci.variant_id, p.legacy_id,
            v.price_minor AS current_price_minor,
            ci.quantity, ci.unit_price_minor, pt.name AS name_ru, ptk.name AS name_kk, pi.storage_key AS image_path,
            p.sale_unit, v.unit_label, v.size_label, v.variant_key, v.sku,
            COALESCE(NULLIF(v.size_label, ''), p.package_label) AS package_label
       FROM public.cart_items ci
       JOIN public.products p ON p.id=ci.product_id AND p.store_id=ci.store_id
       JOIN public.product_variants v ON v.id=ci.variant_id AND v.product_id=ci.product_id AND v.store_id=ci.store_id
       JOIN public.product_translations pt ON pt.product_id=p.id AND pt.store_id=p.store_id AND pt.locale='ru'
       LEFT JOIN public.product_translations ptk ON ptk.product_id=p.id AND ptk.store_id=p.store_id AND ptk.locale='kk'
       LEFT JOIN public.product_images pi ON pi.product_id=p.id AND pi.is_primary
      WHERE ci.cart_id=$1 ORDER BY ci.created_at, p.legacy_id, v.variant_key, ci.variant_id`,
    [cartId]
  );
  return result.rows;
}

async function resolveCartVariant(client, cart, productLegacyId, variantId) {
  const product = await client.query(
    "SELECT id, status FROM public.products WHERE store_id=$1 AND legacy_id=$2 LIMIT 1",
    [cart.store_id, productLegacyId]
  );
  if (!product.rows[0] || product.rows[0].status !== "active") {
    throw cartError("Товар недоступен", 404, "PRODUCT_UNAVAILABLE");
  }
  const variant = await client.query(
    `SELECT id, product_id, store_id, price_minor, is_active
       FROM public.product_variants
      WHERE id=$1 AND product_id=$2 AND store_id=$3
      LIMIT 1`,
    [variantId, product.rows[0].id, cart.store_id]
  );
  if (!variant.rows[0]) throw cartError("Вариант товара недоступен", 404, "VARIANT_UNAVAILABLE");
  if (!variant.rows[0].is_active) throw cartError("Вариант товара недоступен", 409, "VARIANT_INACTIVE");
  if (variant.rows[0].price_minor == null) {
    throw cartError("Цена варианта товара недоступна", 409, "VARIANT_PRICE_MISSING");
  }
  return {
    productId: product.rows[0].id,
    variantId: variant.rows[0].id,
    priceMinor: variant.rows[0].price_minor
  };
}

function unavailableCheckoutItem(item, reason) {
  return {
    productId: item.legacy_id,
    variantId: item.variant_id,
    sku: item.sku || "",
    name: item.name_ru || item.legacy_id,
    nameKz: item.name_kk || "",
    sizeLabel: item.size_label || "",
    packageLabel: item.package_label || "",
    unitLabel: item.unit_label || "",
    quantity: Number(item.quantity),
    reason
  };
}

function priceChangedQuote(items, variantsById, subtotalMinor, deliveryMinor, totalMinor, code) {
  return {
    code,
    currentSubtotalMinor: subtotalMinor,
    currentDeliveryMinor: deliveryMinor,
    currentTotalMinor: totalMinor,
    items: items.map((item) => {
      const variant = variantsById.get(item.variant_id) || {};
      return {
        productId: item.legacy_id,
        variantId: item.variant_id,
        sku: item.sku || variant.sku || "",
        name: item.name_ru || "",
        nameKz: item.name_kk || "",
        sizeLabel: item.size_label || variant.size_label || "",
        packageLabel: item.package_label || "",
        unitLabel: item.unit_label || variant.unit_label || "",
        quantity: Number(item.quantity),
        previousUnitPriceMinor: Number(item.unit_price_minor),
        currentUnitPriceMinor: Number(variant.price_minor)
      };
    })
  };
}

async function enrichOrderUnavailableItems(client, orderId, rawItems) {
  const source = Array.isArray(rawItems) ? rawItems : [];
  const ids = [...new Set(source.map((item) => item && item.orderItemId).filter(Boolean))];
  if (!ids.length) return source;
  const rows = await client.query(
    `SELECT oi.id, oi.product_id, p.legacy_id, oi.variant_id, oi.sku, oi.name_ru, oi.name_kk,
            oi.size_label, oi.package_label, oi.unit_label, oi.quantity
       FROM public.order_items oi
       JOIN public.products p ON p.id=oi.product_id
      WHERE oi.order_id=$1 AND oi.id = ANY($2::uuid[])
      ORDER BY oi.line_no`,
    [orderId, ids]
  );
  const byId = new Map(rows.rows.map((row) => [row.id, row]));
  return source.map((item) => {
    const row = byId.get(item && item.orderItemId);
    if (!row) return item;
    return {
      ...item,
      productId: row.legacy_id,
      variantId: row.variant_id,
      sku: row.sku,
      name: row.name_ru,
      nameKz: row.name_kk || "",
      sizeLabel: row.size_label || "",
      packageLabel: row.package_label || "",
      unitLabel: row.unit_label || "",
      quantity: Number(row.quantity)
    };
  });
}

// Checkout revalidation runs inside the order transaction. FOR SHARE prevents a
// concurrent product/category/variant deactivation from committing between this
// read and order creation. It does not reserve stock; inventory integration is
// a separate concern.
async function validateCheckoutItems(client, cart, items) {
  const productIds = [...new Set(items.map((item) => item.product_id))];
  if (!productIds.length) return { unavailable: [], variantsById: new Map() };
  const products = await client.query(
    `SELECT id, store_id, status, category_id
       FROM public.products
      WHERE id = ANY($1::uuid[])
      ORDER BY id
      FOR SHARE`,
    [productIds]
  );
  const productById = new Map(products.rows.map((row) => [row.id, row]));
  const categoryIds = [...new Set(products.rows.map((row) => row.category_id).filter(Boolean))];
  const categories = categoryIds.length
    ? await client.query(
      `SELECT id, store_id, is_active
         FROM public.categories
        WHERE id = ANY($1::uuid[])
        ORDER BY id
        FOR SHARE`,
      [categoryIds]
    )
    : { rows: [] };
  const categoryById = new Map(categories.rows.map((row) => [row.id, row]));
  const variantIds = [...new Set(items.map((item) => item.variant_id))];
  const variants = await client.query(
    `SELECT id, product_id, store_id, is_active, price_minor, sku, size_label, unit_label
       FROM public.product_variants
      WHERE id = ANY($1::uuid[])
      ORDER BY id
      FOR SHARE`,
    [variantIds]
  );
  const variantsById = new Map(variants.rows.map((row) => [row.id, row]));

  const unavailable = [];
  for (const item of items) {
    const product = productById.get(item.product_id);
    if (!product || product.store_id !== cart.store_id) {
      unavailable.push(unavailableCheckoutItem(item, "PRODUCT_UNAVAILABLE"));
      continue;
    }
    if (product.status !== "active") {
      unavailable.push(unavailableCheckoutItem(item, "PRODUCT_INACTIVE"));
      continue;
    }
    const category = categoryById.get(product.category_id);
    if (!category || category.store_id !== cart.store_id || !category.is_active) {
      unavailable.push(unavailableCheckoutItem(item, "CATEGORY_INACTIVE"));
      continue;
    }
    const variant = variantsById.get(item.variant_id);
    if (!variant) {
      unavailable.push(unavailableCheckoutItem(item, "VARIANT_UNAVAILABLE"));
      continue;
    }
    if (variant.product_id !== item.product_id || variant.store_id !== cart.store_id) {
      unavailable.push(unavailableCheckoutItem(item, "VARIANT_PRODUCT_MISMATCH"));
      continue;
    }
    if (!variant.is_active) {
      unavailable.push(unavailableCheckoutItem(item, "VARIANT_INACTIVE"));
      continue;
    }
    if (variant.price_minor == null) {
      unavailable.push(unavailableCheckoutItem(item, "VARIANT_PRICE_MISSING"));
      continue;
    }
    const quantity = Number(item.quantity);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 99) {
      unavailable.push(unavailableCheckoutItem(item, "QUANTITY_INVALID"));
    }
  }
  return { unavailable, variantsById };
}
async function getCart(token) {
  const client = await getPool().connect();
  try {
    const cart = await cartByToken(client, token);
    const items = await cartItems(client, cart.id);
    return publicCart(cart, items, items.some((item) => Number(item.unit_price_minor) !== Number(item.current_price_minor)));
  } finally { client.release(); }
}

async function createCart(storeId) {
  const client = await getPool().connect();
  try {
    const token = randomToken();
    const result = await client.query(
      "INSERT INTO public.carts(store_id, token_hash, expires_at) VALUES ($1,$2,now()+interval '168 hours') RETURNING id,store_id,status,currency,expires_at,version",
      [storeId, sha256(token)]
    );
    return { cartToken: token, cart: publicCart(result.rows[0], [], false) };
  } finally { client.release(); }
}

async function mutateCart(token, fn) {
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    const cart = await cartByToken(client, token, true);
    if (cart.status !== "active") throw Object.assign(new Error("Корзина недоступна"), { status: 409 });
    const result = await fn(client, cart);
    const updated = await client.query(
      "UPDATE public.carts SET version=version+1, updated_at=now() WHERE id=$1 RETURNING version",
      [cart.id]
    );
    if (result && typeof result === "object" && result.version != null) {
      result.version = Number(updated.rows[0].version);
    }
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally { client.release(); }
}

async function addItem(token, legacyId, variantId, quantity) {
  const productLegacyId = cartProductId(legacyId);
  const selectedVariantId = cartVariantId(variantId);
  const qty = cartQuantity(quantity);
  return mutateCart(token, async (client, cart) => {
    const selected = await resolveCartVariant(client, cart, productLegacyId, selectedVariantId);
    const result = await client.query(
      `INSERT INTO public.cart_items AS ci
         (cart_id, store_id, product_id, variant_id, quantity, unit_price_minor)
       VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (cart_id, variant_id) DO UPDATE
         SET quantity = ci.quantity + EXCLUDED.quantity,
             updated_at = now()
       WHERE ci.quantity + EXCLUDED.quantity <= 99
       RETURNING quantity`,
      [cart.id, cart.store_id, selected.productId, selected.variantId, qty, selected.priceMinor]
    );
    if (!result.rowCount) throw cartError("Количество превышает лимит", 400, "QUANTITY_LIMIT");
    return getCartInClient(client, cart);
  });
}

async function getCartInClient(client, cart) {
  const items = await cartItems(client, cart.id);
  return publicCart(cart, items, items.some((item) => Number(item.unit_price_minor) !== Number(item.current_price_minor)));
}

async function updateItem(token, variantId, quantity) {
  const selectedVariantId = cartVariantId(variantId);
  const qty = cartQuantity(quantity);
  return mutateCart(token, async (client, cart) => {
    const result = await client.query(
      `UPDATE public.cart_items ci SET quantity=$3, updated_at=now()
         FROM public.product_variants v, public.products p
        WHERE ci.cart_id=$1 AND ci.variant_id=$2 AND ci.store_id=$4
          AND v.id=ci.variant_id AND v.product_id=ci.product_id AND v.store_id=ci.store_id AND v.is_active
          AND p.id=ci.product_id AND p.store_id=ci.store_id AND p.status='active'
        RETURNING ci.variant_id`,
      [cart.id, selectedVariantId, qty, cart.store_id]
    );
    if (!result.rowCount) throw cartError("Вариант товара недоступен", 404, "VARIANT_UNAVAILABLE");
    return getCartInClient(client, cart);
  });
}

async function removeItem(token, variantId) {
  const selectedVariantId = cartVariantId(variantId);
  return mutateCart(token, async (client, cart) => {
    await client.query(
      "DELETE FROM public.cart_items WHERE cart_id=$1 AND store_id=$2 AND variant_id=$3",
      [cart.id, cart.store_id, selectedVariantId]
    );
    return getCartInClient(client, cart);
  });
}

async function clearCart(token) {
  return mutateCart(token, async (client, cart) => {
    await client.query("DELETE FROM public.cart_items WHERE cart_id=$1", [cart.id]);
    return getCartInClient(client, cart);
  });
}

function requestHash(cartId, customer, method, expectedTotalMinor, cartVersion, items) {
  const canonicalItems = (Array.isArray(items) ? items : [])
    .map((item) => ({
      productId: item.product_id,
      variantId: item.variant_id,
      quantity: Number(item.quantity),
      snapshotUnitPriceMinor: Number(item.unit_price_minor),
      currentUnitPriceMinor: Number(item.current_price_minor)
    }))
    .sort((left, right) =>
      String(left.productId).localeCompare(String(right.productId)) ||
      String(left.variantId).localeCompare(String(right.variantId))
    );
  return sha256(JSON.stringify({
    cartId,
    cartVersion: Number(cartVersion || 0),
    customer,
    method,
    expectedTotalMinor: expectedTotalMinor == null ? null : Number(expectedTotalMinor),
    items: canonicalItems
  }));
}

let buyerAuthService = null;

function getBuyerAuthService() {
  if (!buyerAuthService) buyerAuthService = customerAuthServiceFromEnv();
  return buyerAuthService;
}

async function requireBuyerSession(buyerSessionToken) {
  if (typeof buyerSessionToken !== "string" || !buyerSessionToken || buyerSessionToken.length > 256) {
    throw Object.assign(new Error("Требуется вход покупателя"), { status: 401 });
  }
  const auth = getBuyerAuthService();
  if (!auth) throw Object.assign(new Error("Авторизация покупателя не настроена"), { status: 503 });
  const session = await auth.getSessionByToken(buyerSessionToken);
  if (!session) throw Object.assign(new Error("Требуется вход покупателя"), { status: 401 });
  return session;
}

async function orderByToken(client, orderId, token) {
  if (!token) throw Object.assign(new Error("Заказ не найден"), { status: 404 });
  const result = await client.query(
    `SELECT id,store_id,order_number,status,payment_status,payment_method,fulfillment_type,currency,
            subtotal_minor,discount_minor,delivery_minor,total_minor,item_count,
            delivery_date,delivery_window_start,delivery_window_end,
            customer_name,customer_phone,delivery_address,comment,placed_at,
            public_token_expires_at,public_token_revoked_at
       FROM public.orders WHERE id=$1 AND public_token_hash=$2 AND public_token_revoked_at IS NULL
         AND public_token_expires_at > now()`,
    [orderId, sha256(token)]
  );
  return result.rows[0] || null;
}

async function serializeOrder(client, order) {
  const items = await client.query(
    `SELECT oi.id AS order_item_id, oi.line_no, oi.product_id, oi.variant_id,
            p.legacy_id, oi.name_ru, oi.name_kk, oi.quantity,
            oi.unit_price_minor, oi.line_total_minor, oi.sku, oi.unit_label,
            oi.size_label, oi.package_label,
            pi.storage_key AS image_path
       FROM public.order_items oi JOIN public.products p ON p.id=oi.product_id
       LEFT JOIN public.product_images pi ON pi.product_id=p.id AND pi.is_primary
      WHERE oi.order_id=$1 ORDER BY oi.line_no`,
    [order.id]
  );
  const payment = await client.query(
    "SELECT id FROM public.payments WHERE order_id=$1 ORDER BY created_at DESC, id DESC LIMIT 1",
    [order.id]
  );
  return {
    id: order.id,
    number: order.order_number,
    status: order.status,
    paymentStatus: order.payment_status,
    paymentMethod: order.payment_method || null,
    hasPayment: Boolean(payment.rows[0]),
    deliveryDate: databaseDateOnly(order.delivery_date),
    deliveryWindowStart: order.delivery_window_start || null,
    deliveryWindowEnd: order.delivery_window_end || null,
    fulfillmentType: order.fulfillment_type,
    currency: order.currency,
    subtotalMinor: Number(order.subtotal_minor),
    deliveryMinor: Number(order.delivery_minor),
    discountMinor: Number(order.discount_minor),
    totalMinor: Number(order.total_minor),
    itemCount: Number(order.item_count),
    customer: { name: order.customer_name, phone: order.customer_phone, address: order.delivery_address, comment: order.comment },
    placedAt: order.placed_at,
    items: items.rows.map((item) => ({
      id: item.order_item_id,
      productId: item.legacy_id,
      variantId: item.variant_id,
      name: item.name_ru,
      nameKz: item.name_kk || "",
      image: item.image_path || "",
      quantity: Number(item.quantity),
      unitPriceMinor: Number(item.unit_price_minor),
      lineTotalMinor: Number(item.line_total_minor),
      sku: item.sku,
      sizeLabel: item.size_label || "",
      packageLabel: item.package_label || "",
      unitLabel: item.unit_label
    }))
  };
}

// Public order access is authorized only by the order access token. A caller that
// knows the UUID but not the token must not be able to load customer data.
async function publicOrder(client, orderId, token) {
  if (!token || !String(token).trim()) throw Object.assign(new Error("Заказ не найден"), { status: 404 });
  const order = await orderByToken(client, orderId, token);
  if (!order) throw Object.assign(new Error("Заказ не найден"), { status: 404 });
  return serializeOrder(client, order);
}

// Internal order loading for authenticated admin routes and idempotent replays.
// It must never be used by an unauthenticated public route.
async function internalOrder(client, orderId) {
  const order = (await client.query("SELECT * FROM public.orders WHERE id=$1", [orderId])).rows[0];
  if (!order) throw Object.assign(new Error("Заказ не найден"), { status: 404 });
  return serializeOrder(client, order);
}

function checkoutPausedError() {
  return Object.assign(new Error("Приём заказов временно приостановлен"), {
    status: 503,
    code: "CHECKOUT_PAUSED"
  });
}

async function createOrderInternal(token, body, idempotencyKey, buyer = null) {
  if (!idempotencyKey || !/^[A-Za-z0-9._:-]{8,128}$/.test(String(idempotencyKey))) {
    throw Object.assign(new Error("Нужен Idempotency-Key (8–128)"), { status: 400 });
  }
  const customer = body && body.customer && typeof body.customer === "object" ? body.customer : {};
  const name = buyer ? text(buyer.displayName, 120) : text(customer.name, 120);
  // Guest checkout keeps the legacy exact-phone behavior. An authenticated
  // buyer context is supplied by the verified buyer session, never by the
  // request body; it uses the account's verified normalized phone and name.
  let customerPhone = buyer ? null : normalizeLegacyCheckoutPhone(customer.phone);
  const method = customer.method === "pickup" ? "pickup" : "delivery";
  const paymentMethod = normalizePaymentMethod(body.paymentMethod) || normalizePaymentMethod(customer.payment);
  if (!paymentMethod) throw Object.assign(new Error("Укажите способ оплаты"), { status: 400, code: "INVALID_PAYMENT_METHOD" });
  const address = text(customer.address, 500);
  const addressCity = text(customer.city, 80);
  let deliveryWindow = null;
  if (method === "delivery") {
    const deliveryDate = text(body.deliveryDate, 10);
    const start = text(body.deliveryWindowStart, 40);
    const end = text(body.deliveryWindowEnd, 40);
    deliveryWindow = validateDeliverySlot(deliveryDate, start, end);
    if (!deliveryWindow) {
      throw Object.assign(new Error("Выберите доступную дату и интервал доставки"), { status: 400 });
    }
  }
  if (name.length < 2) throw Object.assign(new Error("Укажите имя"), { status: 400 });
  if (method === "delivery" && address.length < 5) throw Object.assign(new Error("Укажите адрес"), { status: 400 });
  if (method === "delivery" && !isDeliveryCity(addressCity || cityFromAddress(address))) {
    throw Object.assign(new Error("Доставка доступна только по городу Сатпаев"), { status: 400 });
  }
  const expectedTotalMinor = body && body.expectedTotalMinor != null ? Number(body.expectedTotalMinor) : null;
  if (expectedTotalMinor !== null && (!Number.isSafeInteger(expectedTotalMinor) || expectedTotalMinor < 0)) {
    throw Object.assign(new Error("Некорректная сумма"), { status: 400 });
  }
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    // Shared gate for the checkout transaction. The admin pause transaction
    // takes the exclusive form before changing stores.settings, so it waits
    // for every checkout that started before the pause and blocks checkouts
    // that start afterwards until the pause is committed.
    await client.query("SELECT pg_advisory_xact_lock_shared(hashtext('nissomarket:checkout:maintenance'), 1)");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [String(body.cartToken || token)]);
    const cart = await cartByToken(client, token, true);
    const store = await client.query("SELECT currency, settings FROM public.stores WHERE id=$1", [cart.store_id]);
    const settings = store.rows[0] && store.rows[0].settings || {};
    if (settings.checkout_enabled === false) throw checkoutPausedError();
    if (buyer) customerPhone = buyer.phoneNormalized;
    const hashCustomer = {
      name,
      phone: customerPhone,
      address,
      method,
      comment: text(customer.comment, 1000),
      payment: text(customer.payment, 40),
      paymentMethod,
      deliveryDate: deliveryWindow ? deliveryWindow.date : null,
      deliveryWindowStart: deliveryWindow ? deliveryWindow.start : null,
      deliveryWindowEnd: deliveryWindow ? deliveryWindow.end : null,
      ...(buyer ? { buyerCustomerId: buyer.id } : {})
    };
    const items = await cartItems(client, cart.id);
    const checkoutProductIds = [...new Set(items.map((item) => item.product_id))];
    const checkoutProducts = checkoutProductIds.length
      ? await client.query(
        "SELECT id, category_id FROM public.products WHERE id = ANY($1::uuid[]) ORDER BY id FOR SHARE",
        [checkoutProductIds]
      )
      : { rows: [] };
    const checkoutCategoryIds = [...new Set(checkoutProducts.rows.map((row) => row.category_id).filter(Boolean))];
    if (checkoutCategoryIds.length) {
      await client.query(
        "SELECT id FROM public.categories WHERE id = ANY($1::uuid[]) ORDER BY id FOR SHARE",
        [checkoutCategoryIds]
      );
    }
    const checkoutVariantIds = [...new Set(items.map((item) => item.variant_id))];
    const lockedPrices = checkoutVariantIds.length
      ? await client.query(
        "SELECT id, price_minor FROM public.product_variants WHERE id = ANY($1::uuid[]) ORDER BY id FOR SHARE",
        [checkoutVariantIds]
      )
      : { rows: [] };
    const lockedPriceById = new Map(lockedPrices.rows.map((row) => [row.id, row.price_minor]));
    const hashItems = items.map((item) => ({
      ...item,
      current_price_minor: lockedPriceById.has(item.variant_id) ? lockedPriceById.get(item.variant_id) : item.current_price_minor
    }));
    const reqHash = requestHash(cart.id, hashCustomer, method, expectedTotalMinor, cart.version, hashItems);
    const prior = await client.query(
      "SELECT request_hash, order_id, response FROM public.order_idempotency WHERE store_id=$1 AND idempotency_key=$2 FOR UPDATE",
      [cart.store_id, idempotencyKey]
    );
    if (prior.rows[0]) {
      if (prior.rows[0].request_hash !== reqHash) throw Object.assign(new Error("Idempotency key conflict"), { status: 409 });
      const existingId = prior.rows[0].order_id;
      const existingOrder = await internalOrder(client, existingId);
      await client.query("COMMIT");
      return { order: existingOrder, accessToken: orderToken(existingId), replayed: true };
    }
    if (cart.status !== "active") throw Object.assign(new Error("Корзина уже использована"), { status: 409 });
    if (!items.length) throw Object.assign(new Error("Корзина пуста"), { status: 400 });
    const validation = await validateCheckoutItems(client, cart, items);
    if (validation.unavailable.length) {
      throw Object.assign(new Error("Некоторые товары в корзине недоступны"), {
        status: 409,
        code: "CART_ITEMS_UNAVAILABLE",
        unavailableItems: validation.unavailable
      });
    }
    const variantsById = validation.variantsById;
    for (const item of items) {
      const variant = variantsById.get(item.variant_id);
      const unit = Number(variant && variant.price_minor);
      const quantity = Number(item.quantity);
      if (!variant || variant.price_minor == null || !Number.isSafeInteger(unit) || unit < 0 || !Number.isInteger(quantity) || quantity < 1) {
        throw Object.assign(new Error("Некорректная цена или количество товара"), { status: 409 });
      }
    }
    const changed = items.some((item) => {
      const variant = variantsById.get(item.variant_id);
      return Number(item.unit_price_minor) !== Number(variant.price_minor);
    });
    const subtotalMinor = items.reduce((sum, item) => {
      const variant = variantsById.get(item.variant_id);
      return sum + Number(variant.price_minor) * Number(item.quantity);
    }, 0);
    const deliveryMinor = method === "pickup" ? 0 : (subtotalMinor >= Number(settings.free_delivery_from_minor || 0) ? 0 : Number(settings.delivery_fee_minor || 0));
    const totalMinor = subtotalMinor + deliveryMinor;
    if (!Number.isSafeInteger(subtotalMinor) || !Number.isSafeInteger(deliveryMinor) || !Number.isSafeInteger(totalMinor)) {
      throw Object.assign(new Error("Некорректная сумма заказа"), { status: 400 });
    }
    const expectedMismatch = expectedTotalMinor === null || expectedTotalMinor !== totalMinor;
    if (expectedMismatch) {
      const quote = priceChangedQuote(items, variantsById, subtotalMinor, deliveryMinor, totalMinor, changed ? "PRICE_CHANGED" : "ORDER_TOTAL_MISMATCH");
      throw Object.assign(new Error(changed ? "Цена изменилась" : "Сумма заказа изменилась"), { status: 409, quote });
    }
    if (changed && body.confirmPrice !== true) {
      const quote = priceChangedQuote(items, variantsById, subtotalMinor, deliveryMinor, totalMinor, "PRICE_CHANGED");
      throw Object.assign(new Error("Цена изменилась"), { status: 409, quote });
    }
    let customerId;
    if (buyer) {
      customerId = buyer.id;
    } else {
      const classification = customerPhoneNormalization(customerPhone);
      if (classification.state === "supported" && classification.normalized) {
        const candidates = await lockAndFindCustomersByNormalizedPhone(client, classification.normalized);
        if (candidates.length > 1) {
          throw Object.assign(new Error("Не удалось определить покупателя"), { status: 409 });
        }
        if (candidates.length === 1) {
          customerId = candidates[0].id;
        } else {
          const customerRow = await client.query(
            `INSERT INTO public.customers(phone, full_name, locale, phone_normalized, phone_normalized_state)
             VALUES ($1,$2,'ru',$3,$4)
             ON CONFLICT (phone) DO UPDATE SET
               full_name = public.customers.full_name,
               updated_at = now()
             RETURNING id`,
            [customerPhone, name, classification.normalized, classification.state]
          );
          customerId = customerRow.rows[0].id;
        }
      } else {
        const customerRow = await client.query(
          `INSERT INTO public.customers(phone, full_name, locale, phone_normalized, phone_normalized_state)
           VALUES ($1,$2,'ru',$3,$4)
           ON CONFLICT (phone) DO UPDATE SET
             full_name = public.customers.full_name,
             updated_at = now()
           RETURNING id`,
          [customerPhone, name, classification.normalized, classification.state]
        );
        customerId = customerRow.rows[0].id;
      }
    }
    const period = new Date().toISOString().slice(0,10).replace(/-/g, "");
    const counter = await client.query(
      `INSERT INTO public.order_counters(store_id, period, last_value) VALUES ($1,$2,1)
       ON CONFLICT (store_id, period) DO UPDATE SET last_value=public.order_counters.last_value+1
       RETURNING last_value`,
      [cart.store_id, period]
    );
    const orderNumber = "NS-" + period + "-" + String(counter.rows[0].last_value).padStart(6, "0");
    const orderId = crypto.randomUUID();
    const accessToken = orderToken(orderId);
    await client.query(
      `INSERT INTO public.orders(id,store_id,order_number,customer_id,status,payment_status,fulfillment_type,locale,currency,
        subtotal_minor,discount_minor,delivery_minor,total_minor,item_count,customer_name,customer_phone,delivery_address,comment,
        idempotency_key,public_token_hash,public_token_expires_at,payment_method,delivery_date,delivery_window_start,delivery_window_end)
       VALUES ($1,$2,$3,$4,'pending','unpaid',$5,'ru',$6,$7,0,$8,$9,$10,$11,$12,$13,$14,$15,$16,now()+interval '30 days',$17,$18,$19,$20)`,
      [orderId, cart.store_id, orderNumber, customerId, method, store.rows[0].currency || "KZT", subtotalMinor, deliveryMinor, totalMinor,
       items.reduce((sum, item) => sum + Number(item.quantity), 0), name, customerPhone,
       method === "delivery" ? JSON.stringify({ address }) : null, text(customer.comment, 1000), idempotencyKey,
       sha256(accessToken), paymentMethod, deliveryWindow ? deliveryWindow.date : null,
       deliveryWindow ? deliveryWindow.start : null, deliveryWindow ? deliveryWindow.end : null]
    );
    await client.query(
      `INSERT INTO public.payments(store_id, order_id, method, status, amount_minor, currency, idempotency_key)
       VALUES ($1,$2,$3,'pending',$4,$5,$6)`,
      [cart.store_id, orderId, paymentMethod, totalMinor, store.rows[0].currency || "KZT", orderId]
    );
    if (buyer) {
      await client.query(
        "INSERT INTO public.customer_order_claims(order_id, customer_id, claim_method) VALUES ($1,$2,'session')",
        [orderId, buyer.id]
      );
    }
    let lineNo = 0;
    for (const item of items) {
      lineNo += 1;
      const variant = variantsById.get(item.variant_id);
      if (!variant || !variant.is_active || variant.price_minor == null) {
        throw Object.assign(new Error("Вариант товара недоступен"), { status: 409 });
      }
      const unit = Number(variant.price_minor);
      const line = unit * Number(item.quantity);
      if (!Number.isSafeInteger(line)) throw Object.assign(new Error("Некорректная сумма заказа"), { status: 400 });
      await client.query(
        `INSERT INTO public.order_items(store_id,order_id,line_no,product_id,variant_id,sku,name_ru,name_kk,size_label,package_label,unit_label,quantity,unit_price_minor,line_subtotal_minor,line_discount_minor,line_total_minor)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,0,$14)`,
        [
          cart.store_id, orderId, lineNo, item.product_id, variant.id, variant.sku,
          item.name_ru, item.name_kk || null, variant.size_label || item.size_label || null,
          item.package_label || null, variant.unit_label || variant.size_label || null,
          Number(item.quantity), unit, line
        ]
      );
    }
    const reservation = await client.query(
      "SELECT public.app_reserve_order_inventory($1,$2,$3) AS result",
      [cart.store_id, orderId, null]
    );
    const reservationResult = reservation.rows[0] && reservation.rows[0].result;
    if (!reservationResult || reservationResult.ok !== true) {
      const rawUnavailable = reservationResult && Array.isArray(reservationResult.unavailableItems)
        ? reservationResult.unavailableItems
        : [];
      const unavailableItems = await enrichOrderUnavailableItems(client, orderId, rawUnavailable);
      throw Object.assign(new Error("Недостаточно товара на складе"), {
        status: 409,
        code: "INSUFFICIENT_STOCK",
        unavailableItems
      });
    }
    await client.query("UPDATE public.carts SET status='converted', updated_at=now() WHERE id=$1", [cart.id]);
    const response = { orderId, orderNumber, status: "pending", totalMinor };
    await client.query(
      "INSERT INTO public.order_idempotency(store_id,idempotency_key,request_hash,order_id,response) VALUES ($1,$2,$3,$4,$5::jsonb)",
      [cart.store_id, idempotencyKey, reqHash, orderId, JSON.stringify(response)]
    );
    await client.query(
      "INSERT INTO public.audit_logs(store_id,actor_user_id,action,entity_type,entity_id,after) VALUES ($1,NULL,'order.create','order',$2,$3::jsonb)",
      [cart.store_id, orderId, JSON.stringify({ order_number: orderNumber, total_minor: totalMinor })]
    ).catch(() => {});
    await client.query("COMMIT");
    return { order: await internalOrder(client, orderId), accessToken, replayed: false };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally { client.release(); }
}

async function listCustomerOrders(customerId, { limit = 50, offset = 0 } = {}) {
  const client = await getPool().connect();
  try {
    const result = await client.query(
      `SELECT o.id,o.order_number,o.status,o.payment_status,o.payment_method,o.fulfillment_type,o.currency,
              o.subtotal_minor,o.delivery_minor,o.total_minor,o.item_count,o.placed_at,
              o.delivery_date,o.delivery_window_start,o.delivery_window_end
         FROM public.orders o
         JOIN public.customer_order_claims c ON c.order_id=o.id
        WHERE c.customer_id=$1 AND o.customer_id=c.customer_id
        ORDER BY o.placed_at DESC
        LIMIT $2 OFFSET $3`,
      [customerId, Math.max(1, Math.min(200, Number(limit) || 50)), Math.max(0, Number(offset) || 0)]
    );
    return result.rows.map((o) => ({
      id: o.id,
      number: o.order_number,
      status: o.status,
      paymentStatus: o.payment_status,
      paymentMethod: o.payment_method || null,
      fulfillmentType: o.fulfillment_type,
      currency: o.currency,
      subtotalMinor: Number(o.subtotal_minor),
      deliveryMinor: Number(o.delivery_minor),
      totalMinor: Number(o.total_minor),
      itemCount: Number(o.item_count),
      deliveryDate: databaseDateOnly(o.delivery_date),
      deliveryWindowStart: o.delivery_window_start || null,
      deliveryWindowEnd: o.delivery_window_end || null,
      placedAt: o.placed_at
    }));
  } finally { client.release(); }
}

async function getCustomerOrder(customerId, orderId) {
  const client = await getPool().connect();
  try {
    const result = await client.query(
      `SELECT o.*
         FROM public.orders o
         JOIN public.customer_order_claims c ON c.order_id=o.id
        WHERE o.id=$1 AND c.customer_id=$2 AND o.customer_id=c.customer_id`,
      [orderId, customerId]
    );
    if (!result.rows[0]) throw Object.assign(new Error("Заказ не найден"), { status: 404 });
    return serializeOrder(client, result.rows[0]);
  } finally { client.release(); }
}

async function createOrder(token, body, idempotencyKey) {
  return createOrderInternal(token, body, idempotencyKey, null);
}

async function createOrderForBuyer(buyerSessionToken, token, body, idempotencyKey) {
  const session = await requireBuyerSession(buyerSessionToken);
  return createOrderInternal(token, body, idempotencyKey, {
    id: session.customerId,
    phoneNormalized: session.customer.phone,
    displayName: session.customer.displayName || session.fullName
  });
}

async function customerListOrdersForBuyer(buyerSessionToken, options = {}) {
  const session = await requireBuyerSession(buyerSessionToken);
  return listCustomerOrders(session.customerId, options);
}

async function customerGetOrderForBuyer(buyerSessionToken, orderId) {
  const session = await requireBuyerSession(buyerSessionToken);
  return getCustomerOrder(session.customerId, orderId);
}

async function publicGetOrder(orderId, token) {
  if (!token || !String(token).trim()) throw Object.assign(new Error("Заказ не найден"), { status: 404 });
  const client = await getPool().connect();
  try { return await publicOrder(client, orderId, token); } finally { client.release(); }
}

async function adminListOrders(storeId, options = {}) {
  const limit = Math.max(1, Math.min(500, Number(options.limit) || 200));
  const offset = Math.max(0, Number(options.offset) || 0);
  const result = await getPool().query(
    `SELECT o.id,o.order_number,o.status,o.payment_status,o.payment_method,o.fulfillment_type,o.currency,
            o.subtotal_minor,o.delivery_minor,o.total_minor,o.item_count,
            EXISTS (SELECT 1 FROM public.payments p WHERE p.order_id=o.id) AS has_payment,
            o.customer_name,o.customer_phone,o.delivery_address,
            o.delivery_date,o.delivery_window_start,o.delivery_window_end,
            o.placed_at,o.updated_at,
            COALESCE(
              json_agg(
                json_build_object(
                  'name', oi.name_ru,
                  'quantity', oi.quantity,
                  'unitPriceMinor', oi.unit_price_minor,
                  'lineTotalMinor', oi.line_total_minor,
                  'unitLabel', oi.unit_label
                ) ORDER BY oi.line_no
              ) FILTER (WHERE oi.id IS NOT NULL),
              '[]'::json
            ) AS items
       FROM public.orders o
       LEFT JOIN public.order_items oi ON oi.order_id=o.id
      WHERE o.store_id=$1
      GROUP BY o.id
      ORDER BY o.placed_at DESC, o.id DESC
      LIMIT $2 OFFSET $3`, [storeId, limit, offset]
  );
  return result.rows.map((o) => ({
    id: o.id,
    number: o.order_number,
    status: o.status,
    paymentStatus: o.payment_status,
    paymentMethod: o.payment_method || null,
    hasPayment: Boolean(o.has_payment),
    fulfillmentType: o.fulfillment_type,
    currency: o.currency,
    subtotalMinor: Number(o.subtotal_minor),
    deliveryMinor: Number(o.delivery_minor),
    totalMinor: Number(o.total_minor),
    itemCount: Number(o.item_count),
    customerName: o.customer_name,
    customerPhone: o.customer_phone,
    deliveryAddress: o.delivery_address || null,
    deliveryDate: databaseDateOnly(o.delivery_date),
    deliveryWindowStart: o.delivery_window_start || null,
    deliveryWindowEnd: o.delivery_window_end || null,
    items: Array.isArray(o.items) ? o.items.map((item) => ({
      name: item.name,
      quantity: Number(item.quantity),
      unitPriceMinor: Number(item.unitPriceMinor),
      lineTotalMinor: Number(item.lineTotalMinor),
      unitLabel: item.unitLabel
    })) : [],
    placedAt: o.placed_at,
    updatedAt: o.updated_at
  }));
}

async function adminCountOrders(storeId) {
  const result = await getPool().query(
    "SELECT count(*)::int AS total FROM public.orders WHERE store_id=$1",
    [storeId]
  );
  return Number(result.rows[0] && result.rows[0].total ? result.rows[0].total : 0);
}

async function adminGetOrder(storeId, orderId) {
  const client = await getPool().connect();
  try {
    const ownership = await client.query("SELECT store_id FROM public.orders WHERE id=$1", [orderId]);
    if (!ownership.rows[0] || ownership.rows[0].store_id !== storeId) throw Object.assign(new Error("Заказ не найден"), { status: 404 });
    const order = await internalOrder(client, orderId);
    const states = await client.query(
      `SELECT oi.id AS order_item_id,
              sr.status AS reservation_status,
              COALESCE(sr.quantity,0) AS consumed_quantity,
              COALESCE(SUM(ir.quantity),0) AS returned_quantity
         FROM public.order_items oi
         LEFT JOIN public.stock_reservations sr
           ON sr.order_item_id=oi.id AND sr.store_id=oi.store_id
         LEFT JOIN public.inventory_returns ir
           ON ir.order_item_id=oi.id AND ir.store_id=oi.store_id
        WHERE oi.order_id=$1
        GROUP BY oi.id, sr.status, sr.quantity`,
      [orderId]
    );
    const byId = new Map(states.rows.map((row) => [row.order_item_id, row]));
    order.items = order.items.map((item) => {
      const state = byId.get(item.id);
      const consumed = state && state.reservation_status === "consumed" ? Number(state.consumed_quantity) : 0;
      const returned = state ? Number(state.returned_quantity) : 0;
      return {
        ...item,
        reservationStatus: state ? state.reservation_status : null,
        consumedQuantity: consumed,
        returnedQuantity: returned,
        returnableQuantity: Math.max(0, consumed - returned)
      };
    });
    return order;
  } finally { client.release(); }
}

async function checkPublicRate({ scope, ip, identity, limit, windowSeconds }) {
  const secret = process.env.PUBLIC_RATE_LIMIT_SECRET || process.env.ORDER_TOKEN_SECRET || "";
  if (secret.length < 32) throw new Error("PUBLIC_RATE_LIMIT_SECRET_NOT_CONFIGURED");
  const bucketKey = crypto.createHmac("sha256", secret)
    .update(scope + "|" + String(ip || "unknown") + "|" + String(identity || "none"))
    .digest("hex");
  const seconds = Math.max(1, Number(windowSeconds) || 60);
  const result = await getPool().query(
    `INSERT INTO public.public_rate_limits(bucket_key, window_start, counter, expires_at)
     VALUES ($1, now(), 1, now() + make_interval(secs => $2))
     ON CONFLICT (bucket_key) DO UPDATE SET
       counter = CASE WHEN public.public_rate_limits.expires_at <= now() THEN 1 ELSE public.public_rate_limits.counter + 1 END,
       window_start = CASE WHEN public.public_rate_limits.expires_at <= now() THEN now() ELSE public.public_rate_limits.window_start END,
       expires_at = CASE WHEN public.public_rate_limits.expires_at <= now() THEN now() + make_interval(secs => $2) ELSE public.public_rate_limits.expires_at END
     RETURNING counter, expires_at`,
    [bucketKey, seconds]
  );
  if (Math.random() < 0.01) {
    getPool().query("DELETE FROM public.public_rate_limits WHERE expires_at < now() - interval '1 day'").catch(() => {});
  }
  const row = result.rows[0];
  return {
    blocked: row.counter > Number(limit),
    retryAfter: Math.max(1, Math.ceil((new Date(row.expires_at).getTime() - Date.now()) / 1000))
  };
}

async function replaceCart(token, items, baseVersion) {
  if (!Array.isArray(items)) throw Object.assign(new Error("Некорректный состав корзины"), { status: 400 });
  const clean = [];
  const seen = new Set();
  for (const raw of items.slice(0, 50)) {
    const id = cartProductId(raw && raw.productId);
    const variantId = cartVariantId(raw && raw.variantId);
    const qty = cartQuantity(raw && raw.quantity);
    if (seen.has(variantId)) {
      throw cartError("Дублирующийся вариант в корзине", 400, "VARIANT_DUPLICATE");
    }
    seen.add(variantId);
    clean.push({ id, variantId, qty });
  }
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    const cart = await cartByToken(client, token, true);
    if (cart.status !== "active") throw Object.assign(new Error("Корзина недоступна"), { status: 409 });
    if (baseVersion != null && Number(baseVersion) !== Number(cart.version)) {
      throw Object.assign(new Error("Версия корзины устарела"), { status: 409, code: "CART_STALE" });
    }
    const rows = [];
    for (const item of clean) {
      const selected = await resolveCartVariant(client, cart, item.id, item.variantId);
      rows.push({ ...item, productId: selected.productId, variantId: selected.variantId, price: selected.priceMinor });
    }
    await client.query("DELETE FROM public.cart_items WHERE cart_id=$1", [cart.id]);
    for (const row of rows) {
      await client.query(
        "INSERT INTO public.cart_items(cart_id,store_id,product_id,variant_id,quantity,unit_price_minor) VALUES ($1,$2,$3,$4,$5,$6)",
        [cart.id, cart.store_id, row.productId, row.variantId, row.qty, row.price]
      );
    }
    const updated = await client.query(
      "UPDATE public.carts SET version=version+1, updated_at=now() WHERE id=$1 RETURNING id,store_id,status,currency,expires_at,version",
      [cart.id]
    );
    const responseItems = await cartItems(client, cart.id);
    const cartResponse = publicCart(
      updated.rows[0],
      responseItems,
      responseItems.some((item) => Number(item.unit_price_minor) !== Number(item.current_price_minor))
    );
    await client.query("COMMIT");
    return cartResponse;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally { client.release(); }
}

async function revokeToken(storeId, orderId) {
  const client = await getPool().connect();
  try {
    const result = await client.query(
      "UPDATE public.orders SET public_token_revoked_at=now(), updated_at=now() WHERE id=$1 AND store_id=$2 AND public_token_revoked_at IS NULL RETURNING id",
      [orderId, storeId]
    );
    if (!result.rowCount) return false;
    await client.query(
      "INSERT INTO public.audit_logs(store_id,actor_user_id,action,entity_type,entity_id,after) VALUES ($1,NULL,'order.token.revoke','order',$2,'{}'::jsonb)",
      [storeId, orderId]
    ).catch(() => {});
    return true;
  } finally { client.release(); }
}

function poolStats() {
  if (!pool) return { total: 0, idle: 0, waiting: 0, max: 0 };
  return { total: Number(pool.totalCount || 0), idle: Number(pool.idleCount || 0), waiting: Number(pool.waitingCount || 0), max: Number((poolConfig() || {}).max || 0) };
}

async function close() {
  if (buyerAuthService && typeof buyerAuthService.close === "function") {
    await buyerAuthService.close().catch(() => {});
    buyerAuthService = null;
  }
  if (pool) await pool.end();
}

module.exports = { getPool, poolStats, checkPublicRate, replaceCart, createCart, getCart, addItem, updateItem, removeItem, clearCart, createOrder, createOrderForBuyer, customerListOrdersForBuyer, customerGetOrderForBuyer, publicGetOrder, adminListOrders, adminCountOrders, adminGetOrder, revokeToken, close, orderToken, sha256 };
