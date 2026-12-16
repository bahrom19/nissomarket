"use strict";

const crypto = require("node:crypto");
const { Pool } = require("pg");
const { attachPoolErrorHandler, dbSslFromEnv } = require("./db-resilience");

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
function phone(value) {
  const digits = text(value, 30).replace(/\D/g, "");
  if (digits.length < 10 || digits.length > 15) throw Object.assign(new Error("Некорректный телефон"), { status: 400 });
  return digits;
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
      name: item.name_ru,
      image: item.image_path || "",
      quantity: Number(item.quantity),
      unitPriceMinor: Number(item.unit_price_minor),
      lineTotalMinor: Number(item.unit_price_minor) * Number(item.quantity),
      priceChanged: Number(item.unit_price_minor) !== Number(item.current_price_minor)
    })),
    subtotalMinor,
    totalMinor: subtotalMinor,
    priceChanged: priceChanged
  };
}

async function cartByToken(client, token) {
  if (!token) throw Object.assign(new Error("Корзина не найдена"), { status: 404 });
  const result = await client.query(
    "SELECT id, store_id, status, currency, expires_at, version FROM public.carts WHERE token_hash=$1 AND expires_at > now() LIMIT 1",
    [sha256(token)]
  );
  if (!result.rows[0]) throw Object.assign(new Error("Корзина не найдена"), { status: 404 });
  return result.rows[0];
}

async function cartItems(client, cartId) {
  const result = await client.query(
    `SELECT ci.product_id, p.legacy_id, p.base_price_minor AS current_price_minor,
            ci.quantity, ci.unit_price_minor, pt.name AS name_ru, pi.storage_key AS image_path
       FROM public.cart_items ci
       JOIN public.products p ON p.id=ci.product_id AND p.store_id=ci.store_id
       JOIN public.product_translations pt ON pt.product_id=p.id AND pt.store_id=p.store_id AND pt.locale='ru'
       LEFT JOIN public.product_images pi ON pi.product_id=p.id AND pi.is_primary
      WHERE ci.cart_id=$1 ORDER BY ci.created_at, p.legacy_id`,
    [cartId]
  );
  return result.rows;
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
    const cart = await cartByToken(client, token);
    if (cart.status !== "active") throw Object.assign(new Error("Корзина недоступна"), { status: 409 });
    const result = await fn(client, cart);
    await client.query("UPDATE public.carts SET updated_at=now() WHERE id=$1", [cart.id]);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally { client.release(); }
}

async function addItem(token, legacyId, quantity) {
  const qty = int(quantity);
  if (!legacyId || !qty || qty < 1 || qty > 99) throw Object.assign(new Error("Некорректное количество"), { status: 400 });
  return mutateCart(token, async (client, cart) => {
    const product = await client.query(
      `SELECT p.id, p.base_price_minor FROM public.products p
        WHERE p.store_id=$1 AND p.legacy_id=$2 AND p.status='active' LIMIT 1`,
      [cart.store_id, legacyId]
    );
    if (!product.rows[0]) throw Object.assign(new Error("Товар недоступен"), { status: 404 });
    const current = await client.query("SELECT quantity FROM public.cart_items WHERE cart_id=$1 AND product_id=$2", [cart.id, product.rows[0].id]);
    const next = Math.min(99, qty + (current.rows[0] ? Number(current.rows[0].quantity) : 0));
    await client.query(
      `INSERT INTO public.cart_items(cart_id,store_id,product_id,quantity,unit_price_minor)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (cart_id,product_id) DO UPDATE SET quantity=EXCLUDED.quantity, unit_price_minor=EXCLUDED.unit_price_minor, updated_at=now()`,
      [cart.id, cart.store_id, product.rows[0].id, next, product.rows[0].base_price_minor]
    );
    return getCartInClient(client, cart);
  });
}

async function getCartInClient(client, cart) {
  const items = await cartItems(client, cart.id);
  return publicCart(cart, items, items.some((item) => Number(item.unit_price_minor) !== Number(item.current_price_minor)));
}

async function updateItem(token, legacyId, quantity) {
  const qty = int(quantity);
  if (!qty || qty < 1 || qty > 99) throw Object.assign(new Error("Некорректное количество"), { status: 400 });
  return mutateCart(token, async (client, cart) => {
    const result = await client.query(
      `UPDATE public.cart_items ci SET quantity=$3, unit_price_minor=p.base_price_minor, updated_at=now()
         FROM public.products p
        WHERE ci.cart_id=$1 AND ci.product_id=p.id AND p.store_id=$2 AND p.legacy_id=$4 AND p.status='active'
        RETURNING ci.product_id`,
      [cart.id, cart.store_id, qty, legacyId]
    );
    if (!result.rowCount) throw Object.assign(new Error("Товар недоступен"), { status: 404 });
    return getCartInClient(client, cart);
  });
}

async function removeItem(token, legacyId) {
  return mutateCart(token, async (client, cart) => {
    await client.query(
      "DELETE FROM public.cart_items ci USING public.products p WHERE ci.cart_id=$1 AND ci.product_id=p.id AND p.store_id=$2 AND p.legacy_id=$3",
      [cart.id, cart.store_id, legacyId]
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

function requestHash(cartId, customer, method, expectedTotalMinor) {
  return sha256(JSON.stringify({ cartId, customer, method, expectedTotalMinor: expectedTotalMinor == null ? null : Number(expectedTotalMinor) }));
}

async function orderByToken(client, orderId, token) {
  if (!token) throw Object.assign(new Error("Заказ не найден"), { status: 404 });
  const result = await client.query(
    `SELECT id,store_id,order_number,status,payment_status,fulfillment_type,currency,
            subtotal_minor,discount_minor,delivery_minor,total_minor,item_count,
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
    `SELECT oi.line_no, oi.product_id, p.legacy_id, oi.name_ru, oi.quantity,
            oi.unit_price_minor, oi.line_total_minor, oi.sku, oi.unit_label,
            pi.storage_key AS image_path
       FROM public.order_items oi JOIN public.products p ON p.id=oi.product_id
       LEFT JOIN public.product_images pi ON pi.product_id=p.id AND pi.is_primary
      WHERE oi.order_id=$1 ORDER BY oi.line_no`,
    [order.id]
  );
  return {
    id: order.id,
    number: order.order_number,
    status: order.status,
    paymentStatus: order.payment_status,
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
      productId: item.legacy_id,
      name: item.name_ru,
      image: item.image_path || "",
      quantity: Number(item.quantity),
      unitPriceMinor: Number(item.unit_price_minor),
      lineTotalMinor: Number(item.line_total_minor),
      sku: item.sku,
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

async function createOrder(token, body, idempotencyKey) {
  if (!idempotencyKey || !/^[A-Za-z0-9._:-]{8,128}$/.test(String(idempotencyKey))) {
    throw Object.assign(new Error("Нужен Idempotency-Key (8–128)"), { status: 400 });
  }
  const customer = body && body.customer && typeof body.customer === "object" ? body.customer : {};
  const name = text(customer.name, 120);
  const customerPhone = phone(customer.phone);
  const method = customer.method === "pickup" ? "pickup" : "delivery";
  const address = text(customer.address, 500);
  if (name.length < 2) throw Object.assign(new Error("Укажите имя"), { status: 400 });
  if (method === "delivery" && address.length < 5) throw Object.assign(new Error("Укажите адрес"), { status: 400 });
  const expectedTotalMinor = body && body.expectedTotalMinor != null ? Number(body.expectedTotalMinor) : null;
  if (expectedTotalMinor !== null && (!Number.isSafeInteger(expectedTotalMinor) || expectedTotalMinor < 0)) {
    throw Object.assign(new Error("Некорректная сумма"), { status: 400 });
  }
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [String(body.cartToken || token)]);
    const cart = await cartByToken(client, token);
    const reqHash = requestHash(cart.id, { name, phone: customerPhone, address, method, comment: text(customer.comment, 1000), payment: text(customer.payment, 40) }, method, expectedTotalMinor);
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
    const items = await cartItems(client, cart.id);
    if (!items.length) throw Object.assign(new Error("Корзина пуста"), { status: 400 });
    const changed = items.some((item) => Number(item.unit_price_minor) !== Number(item.current_price_minor));
    const subtotalMinor = items.reduce((sum, item) => sum + Number(item.current_price_minor) * Number(item.quantity), 0);
    const store = await client.query("SELECT currency, settings FROM public.stores WHERE id=$1", [cart.store_id]);
    const settings = store.rows[0] && store.rows[0].settings || {};
    const deliveryMinor = method === "pickup" ? 0 : (subtotalMinor >= Number(settings.free_delivery_from_minor || 0) ? 0 : Number(settings.delivery_fee_minor || 0));
    const totalMinor = subtotalMinor + deliveryMinor;
    if (changed) {
      if (body.confirmPrice !== true || expectedTotalMinor !== totalMinor) {
        const quote = {
          code: "PRICE_CHANGED",
          currentSubtotalMinor: subtotalMinor,
          currentTotalMinor: totalMinor,
          items: items.map((item) => ({ productId: item.legacy_id, previousUnitPriceMinor: Number(item.unit_price_minor), currentUnitPriceMinor: Number(item.current_price_minor), quantity: Number(item.quantity) }))
        };
        throw Object.assign(new Error("Цена изменилась"), { status: 409, quote });
      }
    }
    const customerRow = await client.query(
      `INSERT INTO public.customers(phone, full_name, locale) VALUES ($1,$2,'ru')
       ON CONFLICT (phone) DO UPDATE SET full_name=EXCLUDED.full_name, updated_at=now()
       RETURNING id`,
      [customerPhone, name]
    );
    const customerId = customerRow.rows[0].id;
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
        idempotency_key,public_token_hash,public_token_expires_at)
       VALUES ($1,$2,$3,$4,'pending','unpaid',$5,'ru',$6,$7,0,$8,$9,$10,$11,$12,$13,$14,$15,$16,now()+interval '30 days')`,
      [orderId, cart.store_id, orderNumber, customerId, method, store.rows[0].currency || "KZT", subtotalMinor, deliveryMinor, totalMinor,
       items.reduce((sum, item) => sum + Number(item.quantity), 0), name, customerPhone,
       method === "delivery" ? JSON.stringify({ address }) : null, text(customer.comment, 1000), idempotencyKey,
       sha256(accessToken)]
    );
    let lineNo = 0;
    for (const item of items) {
      lineNo += 1;
      const variant = await client.query(
        "SELECT id, sku, size_label FROM public.product_variants WHERE product_id=$1 AND store_id=$2 AND is_default AND is_active LIMIT 1",
        [item.product_id, cart.store_id]
      );
      if (!variant.rows[0]) throw Object.assign(new Error("Вариант товара недоступен"), { status: 409 });
      const unit = Number(item.current_price_minor);
      const line = unit * Number(item.quantity);
      await client.query(
        `INSERT INTO public.order_items(store_id,order_id,line_no,product_id,variant_id,sku,name_ru,unit_label,quantity,unit_price_minor,line_subtotal_minor,line_discount_minor,line_total_minor)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,0,$11)`,
        [cart.store_id, orderId, lineNo, item.product_id, variant.rows[0].id, variant.rows[0].sku, item.name_ru, variant.rows[0].size_label, Number(item.quantity), unit, line]
      );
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

async function publicGetOrder(orderId, token) {
  if (!token || !String(token).trim()) throw Object.assign(new Error("Заказ не найден"), { status: 404 });
  const client = await getPool().connect();
  try { return await publicOrder(client, orderId, token); } finally { client.release(); }
}

async function adminListOrders(storeId) {
  const result = await getPool().query(
    `SELECT id,order_number,status,payment_status,fulfillment_type,currency,subtotal_minor,delivery_minor,total_minor,
            item_count,customer_name,customer_phone,placed_at,updated_at
       FROM public.orders WHERE store_id=$1 ORDER BY placed_at DESC LIMIT 200`, [storeId]
  );
  return result.rows.map((o) => ({ id: o.id, number: o.order_number, status: o.status, paymentStatus: o.payment_status, fulfillmentType: o.fulfillment_type, currency: o.currency, subtotalMinor: Number(o.subtotal_minor), deliveryMinor: Number(o.delivery_minor), totalMinor: Number(o.total_minor), itemCount: Number(o.item_count), customerName: o.customer_name, customerPhone: o.customer_phone, placedAt: o.placed_at }));
}

async function adminGetOrder(storeId, orderId) {
  const client = await getPool().connect();
  try {
    const ownership = await client.query("SELECT store_id FROM public.orders WHERE id=$1", [orderId]);
    if (!ownership.rows[0] || ownership.rows[0].store_id !== storeId) throw Object.assign(new Error("Заказ не найден"), { status: 404 });
    return await internalOrder(client, orderId);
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
    const id = text(raw && raw.productId, 120);
    const qty = Number(raw && raw.quantity);
    if (!id || !Number.isInteger(qty) || qty < 1 || qty > 99 || seen.has(id)) {
      throw Object.assign(new Error("Некорректная позиция корзины"), { status: 400 });
    }
    seen.add(id);
    clean.push({ id, qty });
  }
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    const cart = await cartByToken(client, token);
    if (cart.status !== "active") throw Object.assign(new Error("Корзина недоступна"), { status: 409 });
    if (baseVersion != null && Number(baseVersion) !== Number(cart.version)) {
      throw Object.assign(new Error("Версия корзины устарела"), { status: 409, code: "CART_STALE" });
    }
    const rows = [];
    for (const item of clean) {
      const product = await client.query(
        "SELECT id, base_price_minor FROM public.products WHERE store_id=$1 AND legacy_id=$2 AND status='active' LIMIT 1",
        [cart.store_id, item.id]
      );
      if (!product.rows[0]) throw Object.assign(new Error("Товар недоступен"), { status: 404 });
      rows.push({ ...item, productId: product.rows[0].id, price: product.rows[0].base_price_minor });
    }
    await client.query("DELETE FROM public.cart_items WHERE cart_id=$1", [cart.id]);
    for (const row of rows) {
      await client.query(
        "INSERT INTO public.cart_items(cart_id,store_id,product_id,quantity,unit_price_minor) VALUES ($1,$2,$3,$4,$5)",
        [cart.id, cart.store_id, row.productId, row.qty, row.price]
      );
    }
    const updated = await client.query(
      "UPDATE public.carts SET version=version+1, updated_at=now() WHERE id=$1 RETURNING id,store_id,status,currency,expires_at,version",
      [cart.id]
    );
    await client.query("COMMIT");
    return publicCart(updated.rows[0], await cartItems(client, cart.id), false);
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

async function close() { if (pool) await pool.end(); }

module.exports = { getPool, poolStats, checkPublicRate, replaceCart, createCart, getCart, addItem, updateItem, removeItem, clearCart, createOrder, publicGetOrder, adminListOrders, adminGetOrder, revokeToken, close, orderToken, sha256 };
