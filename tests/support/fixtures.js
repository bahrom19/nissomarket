"use strict";

const crypto = require("node:crypto");
const argon2 = require("argon2");
const { TestHttpClient } = require("./http");

const STORE_ID = "00000000-0000-0000-0000-000000000001";
const ARGON = { type: argon2.argon2id, memoryCost: 65536, timeCost: 3, parallelism: 4 };

function uid(prefix) {
  return `${prefix}-${crypto.randomUUID()}`;
}

function syntheticPhone() {
  const tail = crypto.randomInt(1000000, 9999999);
  return "7700" + String(tail);
}

async function roleId(client, code) {
  const result = await client.query("SELECT id FROM public.roles WHERE code=$1", [code]);
  if (!result.rows[0]) throw new Error(`test fixture role not found: ${code}`);
  return result.rows[0].id;
}

async function createUser(client, { role = "manager", superAdmin = false, label = "user" } = {}) {
  const email = `test-${label}-${crypto.randomUUID()}@test.invalid`;
  const password = crypto.randomBytes(24).toString("base64url");
  const hash = await argon2.hash(password, ARGON);
  const inserted = await client.query(
    `INSERT INTO public.users(email, full_name, password_hash, status, is_super_admin)
     VALUES ($1,$2,$3,'active',$4) RETURNING id, email`,
    [email, `Synthetic ${label}`, hash, Boolean(superAdmin)]
  );
  const user = inserted.rows[0];
  const rid = await roleId(client, superAdmin ? "owner" : role);
  await client.query(
    "INSERT INTO public.user_store_roles(user_id, store_id, role_id) VALUES ($1,$2,$3)",
    [user.id, STORE_ID, rid]
  );
  return { id: user.id, email, password, role: superAdmin ? "owner" : role, superAdmin: Boolean(superAdmin) };
}

async function deleteUser(client, id) {
  await client.query("DELETE FROM public.auth_operations WHERE actor_id=$1", [id]);
  await client.query("DELETE FROM public.sessions WHERE user_id=$1", [id]);
  await client.query("DELETE FROM public.auth_events WHERE user_id=$1", [id]);
  await client.query("DELETE FROM public.user_store_roles WHERE user_id=$1", [id]);
  // audit_logs is append-only. Deleting a user referenced by an audit log would
  // trigger ON DELETE SET NULL, which the append-only trigger intentionally rejects.
  // Leave that identity row in the disposable test database; remove its access instead.
  const audit = await client.query("SELECT count(*)::int AS n FROM public.audit_logs WHERE actor_user_id=$1", [id]);
  if (audit.rows[0].n === 0) await client.query("DELETE FROM public.users WHERE id=$1", [id]);
}

async function createCategory(client, label = "category") {
  const id = crypto.randomUUID();
  const code = `test-cat-${crypto.randomBytes(8).toString("hex")}`;
  await client.query(
    "INSERT INTO public.categories(id, store_id, code, sort_order, is_active) VALUES ($1,$2,$3,0,true)",
    [id, STORE_ID, code]
  );
  for (const locale of ["ru", "kk"]) {
    const name = `Synthetic ${label} ${locale.toUpperCase()} ${code.slice(-5)}`;
    await client.query(
      "INSERT INTO public.category_translations(category_id, store_id, locale, name, slug) VALUES ($1,$2,$3,$4,$5)",
      [id, STORE_ID, locale, name, code]
    );
  }
  return { id, code, storeId: STORE_ID };
}

async function deleteCategory(client, id) {
  await client.query("DELETE FROM public.category_translations WHERE category_id=$1", [id]);
  await client.query("DELETE FROM public.categories WHERE id=$1", [id]);
}

async function createProduct(client, { categoryId, name, priceMinor = 12345, image = null } = {}) {
  if (!categoryId) throw new Error("createProduct requires categoryId");
  const id = crypto.randomUUID();
  const legacyId = `test-product-${crypto.randomUUID()}`;
  const productName = name || `Synthetic product ${legacyId.slice(-8)}`;
  await client.query(
    `INSERT INTO public.products(id, store_id, category_id, legacy_id, status, sale_unit, package_label,
       base_price_minor, currency, metadata)
     VALUES ($1,$2,$3,$4,'active','piece',$5,$6,'KZT','{}'::jsonb)`,
    [id, STORE_ID, categoryId, legacyId, "1 кг", priceMinor]
  );
  await client.query(
    `INSERT INTO public.product_translations(product_id, store_id, locale, name, slug, description, details)
     VALUES ($1,$2,'ru',$3,$4,$5,'[]'::jsonb)`,
    [id, STORE_ID, productName, legacyId, `Synthetic test description for ${productName}`]
  );
  await client.query(
    `INSERT INTO public.product_translations(product_id, store_id, locale, name, slug, description, details)
     VALUES ($1,$2,'kk',$3,$4,$5,'[]'::jsonb)`,
    [id, STORE_ID, `${productName} (KK)`, `${legacyId}-kk`, `Synthetic KZ test description for ${productName}`]
  );
  const variant = await client.query(
    `INSERT INTO public.product_variants(store_id, product_id, variant_key, size_label, sku, price_minor,
       compare_at_price_minor, unit_label, is_default, is_active)
     VALUES ($1,$2,'default',$3,$4,$5,NULL,'1 кг',true,true)
     RETURNING id`,
    [STORE_ID, id, "1 кг", `LEGACY-${legacyId}`, priceMinor]
  );
  if (image) {
    await client.query(
      `INSERT INTO public.product_images(product_id, storage_key, alt_text, mime_type, byte_size,
         checksum_sha256, sort_order, is_primary)
       VALUES ($1,$2,$3,'image/jpeg',1,$4,0,true)`,
      [id, image, productName, crypto.createHash("sha256").update(image).digest("hex")]
    );
  }
  return {
    id,
    legacyId,
    name: productName,
    priceMinor,
    image,
    categoryId: categoryId,
    storeId: STORE_ID,
    defaultVariantId: variant.rows[0].id
  };
}

async function defaultVariantId(client, product) {
  if (product && product.defaultVariantId) return product.defaultVariantId;
  if (!product || !product.id) throw new Error("defaultVariantId requires a product");
  const result = await client.query(
    "SELECT id FROM public.product_variants WHERE product_id=$1 AND store_id=$2 AND is_default LIMIT 1",
    [product.id, product.storeId || STORE_ID]
  );
  if (!result.rows[0]) throw new Error("defaultVariantId requires a default variant");
  return result.rows[0].id;
}

async function deleteProduct(client, productId) {
  await client.query("DELETE FROM public.product_images WHERE product_id=$1", [productId]);
  await client.query("DELETE FROM public.product_variants WHERE product_id=$1", [productId]);
  await client.query("DELETE FROM public.product_translations WHERE product_id=$1", [productId]);
  await client.query("DELETE FROM public.products WHERE id=$1", [productId]);
}

async function createCustomer(client, { label = "customer" } = {}) {
  const phone = syntheticPhone();
  const normalized = "+7" + phone.slice(1);
  const inserted = await client.query(
    `INSERT INTO public.customers(phone, full_name, locale, phone_normalized, phone_normalized_state)
     VALUES ($1,$2,'ru',$3,'supported') RETURNING id, phone`,
    [phone, `Synthetic ${label}`, normalized]
  );
  return { id: inserted.rows[0].id, phone: inserted.rows[0].phone, name: `Synthetic ${label}` };
}

async function deleteCustomer(client, customerId) {
  const orders = await client.query("SELECT count(*)::int AS n FROM public.orders WHERE customer_id=$1", [customerId]);
  if (orders.rows[0].n > 0) throw new Error("cannot delete fixture customer with orders");
  await client.query("DELETE FROM public.customers WHERE id=$1", [customerId]);
}

async function ensureProductInventory(client, product, { onHand = 1000000, reserved = 0, safetyStock = 0, overwrite = false } = {}) {
  if (!product || !product.id) throw new Error("ensureProductInventory requires a product");
  const storeId = product.storeId || STORE_ID;
  const variant = await client.query(
    "SELECT id FROM public.product_variants WHERE product_id=$1 AND store_id=$2 AND is_default LIMIT 1",
    [product.id, storeId]
  );
  if (!variant.rows[0]) throw new Error("ensureProductInventory requires a default variant");
  if (overwrite) {
    await client.query(
      `INSERT INTO public.store_inventory(store_id, variant_id, on_hand, reserved, safety_stock, version)
       VALUES ($1,$2,$3,$4,$5,0)
       ON CONFLICT (store_id, variant_id) DO UPDATE SET
         on_hand=EXCLUDED.on_hand, reserved=EXCLUDED.reserved,
         safety_stock=EXCLUDED.safety_stock, version=public.store_inventory.version+1,
         updated_at=now()`,
      [storeId, variant.rows[0].id, onHand, reserved, safetyStock]
    );
  } else {
    await client.query(
      `INSERT INTO public.store_inventory(store_id, variant_id, on_hand, reserved, safety_stock, version)
       VALUES ($1,$2,$3,$4,$5,0)
       ON CONFLICT (store_id, variant_id) DO NOTHING`,
      [storeId, variant.rows[0].id, onHand, reserved, safetyStock]
    );
  }
  return { variantId: variant.rows[0].id, storeId };
}

async function createOrderViaApi(http, client, { product, customer, quantity = 1, payment = "QR", method = "delivery", comment = "synthetic test order", idempotencyKey = null, seedInventory = true } = {}) {
  if (!product || !customer) throw new Error("createOrderViaApi requires product and customer");
  if (seedInventory) await ensureProductInventory(client, product, { onHand: Math.max(1000, Number(quantity) || 1) });
  const settings = (await client.query("SELECT settings FROM public.stores WHERE id=$1", [STORE_ID])).rows[0].settings || {};
  const subtotalMinor = Number(product.priceMinor) * Number(quantity);
  const deliveryMinor = method === "pickup" ? 0 : (subtotalMinor >= Number(settings.free_delivery_from_minor || 0) ? 0 : Number(settings.delivery_fee_minor || 0));
  const totalMinor = subtotalMinor + deliveryMinor;
  const cart = await http.request("/api/cart", { method: "POST", body: {} });
  if (cart.status !== 201 || !cart.body || !cart.body.cartToken) throw new Error(`cart create failed: ${cart.status}`);
  const cartToken = cart.body.cartToken;
  const variantId = await defaultVariantId(client, product);
  const add = await http.request("/api/cart/items", {
    method: "POST",
    headers: { "X-Cart-Token": cartToken },
    body: { productId: product.legacyId, variantId, quantity }
  });
  if (add.status !== 200) throw new Error(`cart add failed: ${add.status} ${JSON.stringify(add.body)}`);
  const key = idempotencyKey || uid("order-key");
  const created = await http.request("/api/orders", {
    method: "POST",
    headers: { "X-Cart-Token": cartToken, "Idempotency-Key": key },
    body: {
      customer: {
        name: customer.name,
        phone: customer.phone,
        address: method === "delivery" ? "Synthetic test address, Satpayev" : "",
        method,
        payment,
        comment
      },
      ...(method === "delivery" ? {
        deliveryDate: "2099-01-01",
        deliveryWindowStart: "2099-01-01T04:00:00.000Z",
        deliveryWindowEnd: "2099-01-01T06:00:00.000Z"
      } : {}),
      expectedTotalMinor: totalMinor
    }
  });
  return {
    cartToken,
    idempotencyKey: key,
    response: created,
    order: created.body && created.body.order ? created.body.order : null,
    accessToken: created.body && created.body.accessToken ? created.body.accessToken : null,
    subtotalMinor,
    deliveryMinor,
    totalMinor
  };
}

async function deleteOrder(client, orderId) {
  await client.query("DELETE FROM public.payment_status_history WHERE payment_id IN (SELECT id FROM public.payments WHERE order_id=$1)", [orderId]);
  await client.query("DELETE FROM public.payments WHERE order_id=$1", [orderId]);
  await client.query("DELETE FROM public.inventory_movements WHERE order_id=$1", [orderId]);
  await client.query("DELETE FROM public.inventory_returns WHERE order_id=$1", [orderId]);
  await client.query("DELETE FROM public.stock_reservations WHERE order_id=$1", [orderId]);
  await client.query("DELETE FROM public.order_items WHERE order_id=$1", [orderId]);
  await client.query("DELETE FROM public.order_status_history WHERE order_id=$1", [orderId]);
  await client.query("DELETE FROM public.order_idempotency WHERE order_id=$1", [orderId]);
  await client.query("DELETE FROM public.orders WHERE id=$1", [orderId]);
}

async function deleteCartByToken(client, token) {
  if (!token) return;
  const hash = crypto.createHash("sha256").update(String(token)).digest("hex");
  const cart = await client.query("SELECT id FROM public.carts WHERE token_hash=$1", [hash]);
  if (!cart.rows[0]) return;
  await client.query("DELETE FROM public.cart_items WHERE cart_id=$1", [cart.rows[0].id]);
  await client.query("DELETE FROM public.carts WHERE id=$1", [cart.rows[0].id]);
}


// The isolated test database has immutable order/audit rows by design (BEFORE DELETE
// triggers + append-only audit). TRUNCATE is used only after the fail-closed test DB
// marker/identity check, and only on this dedicated test database, so each suite can
// start and finish with a clean synthetic data set. Reference stores/roles/permissions
// and schema metadata are deliberately preserved.
const TEST_DATA_TABLES = [
  "audit_logs", "auth_events", "auth_keys", "auth_nonces", "auth_operations",
  "auth_rate_limit_reservations", "auth_rate_limits", "cart_items", "carts",
  "categories", "category_translations", "customer_accounts", "customer_addresses",
  "customer_consents", "customer_order_claims", "customer_sessions",
  "customer_verification_challenges", "customers", "idempotency_keys", "inventory_movements", "inventory_returns", "order_counters",
  "order_idempotency", "order_items", "order_status_history", "orders",
  "outbox_events", "payment_status_history", "payments", "privacy_requests",
  "product_images", "product_translations", "product_variants", "products",
  "promotion_redemptions", "promotions", "public_rate_limits", "refund_items",
  "refund_status_history", "refunds", "sessions", "stock_reservations",
  "stocktake_items", "stocktakes", "store_inventory", "user_store_roles", "users"
];

async function resetTestFixtures(client) {
  await client.query("TRUNCATE TABLE " + TEST_DATA_TABLES.join(", ") + " RESTART IDENTITY");
  // The order-expiry service principal is reference data created by migration 62,
  // not a user fixture. Restore it after the synthetic users table is cleared.
  await client.query("SELECT public.app_seed_order_expiry_system_actor()");
}

async function clearTestTransientAuthState(client) {
  await client.query("DELETE FROM public.auth_rate_limits");
  await client.query("DELETE FROM public.auth_rate_limit_reservations");
}

module.exports = {
  STORE_ID,
  uid,
  syntheticPhone,
  createUser,
  deleteUser,
  createCategory,
  deleteCategory,
  createProduct,
  ensureProductInventory,
  deleteProduct,
  createCustomer,
  deleteCustomer,
  createOrderViaApi,
  defaultVariantId,
  deleteOrder,
  deleteCartByToken,
  clearTestTransientAuthState,
  resetTestFixtures,
  TestHttpClient
};
