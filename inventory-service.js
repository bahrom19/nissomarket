"use strict";

const { Pool } = require("pg");
const { attachPoolErrorHandler, dbSslFromEnv } = require("./db-resilience");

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
  attachPoolErrorHandler(pool, "inventory");
  return pool;
}

function poolStats() {
  if (!pool) return { total: 0, idle: 0, waiting: 0, max: 0 };
  return {
    total: Number(pool.totalCount || 0),
    idle: Number(pool.idleCount || 0),
    waiting: Number(pool.waitingCount || 0),
    max: Number((poolConfig() || {}).max || 0)
  };
}

function calculateAvailable(onHand, reserved, safetyStock) {
  if (onHand === null || onHand === undefined ||
      reserved === null || reserved === undefined ||
      safetyStock === null || safetyStock === undefined) {
    return null;
  }
  const values = [Number(onHand), Number(reserved), Number(safetyStock)];
  if (values.some((value) => !Number.isFinite(value))) return null;
  return Math.round((values[0] - values[1] - values[2]) * 1000) / 1000;
}

function inventoryFields(row) {
  if (!row || !row.inventory_variant_id) {
    return {
      variantId: row && row.variant_id ? row.variant_id : null,
      onHand: null,
      reserved: null,
      safetyStock: null,
      available: null,
      inventoryConfigured: false,
      inventoryVersion: null
    };
  }
  const onHand = Number(row.on_hand);
  const reserved = Number(row.reserved);
  const safetyStock = Number(row.safety_stock);
  return {
    variantId: row.variant_id || row.inventory_variant_id,
    onHand,
    reserved,
    safetyStock,
    available: calculateAvailable(onHand, reserved, safetyStock),
    inventoryConfigured: true,
    inventoryVersion: Number(row.inventory_version === null || row.inventory_version === undefined ? row.version : row.inventory_version)
  };
}

async function attachInventory(storeId, products) {
  const list = Array.isArray(products) ? products : [];
  if (!list.length) return list;
  const productIds = list.map((product) => product.id).filter(Boolean);
  if (!productIds.length) return list;
  const result = await getPool().query(
    `SELECT COALESCE(p.legacy_id, p.id::text) AS product_id,
            v.id AS variant_id,
            i.variant_id AS inventory_variant_id,
            i.on_hand, i.reserved, i.safety_stock, i.version AS inventory_version
       FROM public.products p
       LEFT JOIN public.product_variants v
         ON v.product_id=p.id AND v.store_id=p.store_id AND v.is_default
       LEFT JOIN public.store_inventory i
         ON i.variant_id=v.id AND i.store_id=p.store_id
      WHERE p.store_id=$1
        AND COALESCE(p.legacy_id, p.id::text) = ANY($2::text[])`,
    [storeId, productIds]
  );
  const byProduct = new Map(result.rows.map((row) => [row.product_id, row]));
  return list.map((product) => ({ ...product, ...inventoryFields(byProduct.get(product.id)) }));
}

function inventoryValidationError(code, message) {
  return Object.assign(new Error(message), { status: 400, code });
}

function normalizeInventoryQuantity(value) {
  const raw = typeof value === "number" ? String(value) : String(value == null ? "" : value).trim();
  if (!/^(?:\d+(?:\.\d{1,3})?|\.\d{1,3})$/.test(raw)) {
    throw inventoryValidationError("INVALID_QUANTITY", "Укажите положительное количество");
  }
  const amount = Number(raw);
  if (!Number.isFinite(amount) || amount <= 0 || amount > 99999999999.999) {
    throw inventoryValidationError("INVALID_QUANTITY", "Укажите положительное количество");
  }
  return raw.startsWith(".") ? "0" + raw : raw;
}

function normalizeInventoryReason(value) {
  if (value === null || value === undefined) return null;
  const reason = String(value).replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  if (!reason) return null;
  if (reason.length > 500) throw inventoryValidationError("INVALID_REASON", "Причина слишком длинная");
  return reason;
}

function normalizeInventoryActualOnHand(value) {
  const raw = typeof value === "number" ? String(value) : String(value == null ? "" : value).trim();
  if (!/^(?:\d+(?:\.\d{1,3})?|\.\d{1,3})$/.test(raw)) {
    throw inventoryValidationError("INVALID_ACTUAL_ON_HAND", "Укажите фактический остаток");
  }
  const amount = Number(raw);
  if (!Number.isFinite(amount) || amount < 0 || amount > 99999999999.999) {
    throw inventoryValidationError("INVALID_ACTUAL_ON_HAND", "Укажите фактический остаток");
  }
  return raw.startsWith(".") ? "0" + raw : raw;
}

function normalizeInventoryOperationReason(operation, value) {
  const reason = normalizeInventoryReason(value);
  if (operation === "waste" && !reason) {
    throw inventoryValidationError("REASON_REQUIRED", "Укажите причину списания");
  }
  if (operation === "adjustment" && !reason) {
    throw inventoryValidationError("REASON_REQUIRED", "Укажите причину корректировки");
  }
  return reason;
}

function normalizeExpectedVersion(value) {
  if (value === null || value === undefined || value === "") return null;
  const version = Number(value);
  if (!Number.isSafeInteger(version) || version < 0) {
    throw inventoryValidationError("INVALID_EXPECTED_VERSION", "Некорректная версия остатка");
  }
  return version;
}

function normalizeIdempotencyKey(value) {
  const key = String(value == null ? "" : value).replace(/[\u0000-\u001f\u007f]/g, "").trim();
  if (!key || key.length > 200) {
    throw inventoryValidationError("INVALID_IDEMPOTENCY_KEY", "Укажите корректный Idempotency-Key");
  }
  return key;
}

function mapInventoryOperationError(error) {
  if (!error || error.status) return error;
  const messages = {
    FORBIDDEN: [403, "Недостаточно прав"],
    INVALID_OPERATION: [400, "Неподдерживаемая операция"],
    INVALID_REQUEST: [400, "Некорректный запрос"],
    REASON_REQUIRED: [400, "Укажите причину операции"],
    INVALID_QUANTITY: [400, "Укажите положительное количество"],
    INVALID_QUANTITY_PRECISION: [400, "Количество должно иметь не более 3 знаков после запятой"],
    INVENTORY_OVERFLOW: [400, "Слишком большой остаток"],
    INVALID_REASON: [400, "Причина слишком длинная"],
    INVALID_IDEMPOTENCY_KEY: [400, "Укажите корректный Idempotency-Key"],
    INVALID_EXPECTED_VERSION: [400, "Некорректная версия остатка"],
    INVENTORY_VARIANT_NOT_FOUND: [404, "Вариант товара не найден"],
    INVENTORY_NOT_FOUND: [404, "Остаток не настроен"],
    INVALID_ACTUAL_ON_HAND: [400, "Укажите фактический остаток"],
    EXPECTED_VERSION_REQUIRED: [400, "Укажите версию остатка"],
    INVENTORY_VERSION_CONFLICT: [409, "Остаток был изменён. Обновите данные и повторите попытку"],
    INSUFFICIENT_STOCK: [409, "Недостаточно остатка для списания"],
    INVENTORY_BELOW_RESERVED: [409, "Фактический остаток не может быть меньше резерва"],
    NO_STOCK_CHANGE: [400, "Фактический остаток совпадает с текущим"],
    IDEMPOTENCY_KEY_CONFLICT: [409, "Idempotency-Key уже использован с другим запросом"],
    IDEMPOTENCY_IN_PROGRESS: [409, "Операция уже выполняется"],
    IDEMPOTENCY_RETRY: [409, "Повторите операцию"],
    FORBIDDEN_CALLER: [403, "Операция недоступна"]
  };
  const mapped = error && error.code === "P0001" && messages[error.message] ? messages[error.message] : null;
  if (!mapped) return error;
  return Object.assign(new Error(mapped[1]), { status: mapped[0], code: error.message });
}

async function resolveDefaultVariant(storeId, productId) {
  const result = await getPool().query(
    `SELECT v.id AS variant_id
       FROM public.products p
       JOIN public.product_variants v
         ON v.product_id=p.id AND v.store_id=p.store_id AND v.is_default
      WHERE p.store_id=$1
        AND COALESCE(p.legacy_id, p.id::text)=$2
      LIMIT 1`,
    [storeId, String(productId)]
  );
  if (!result.rowCount) {
    throw Object.assign(new Error("Товар или его базовый вариант не найден"), {
      status: 404,
      code: "PRODUCT_NOT_FOUND"
    });
  }
  return result.rows[0].variant_id;
}

async function applyInventoryOperation(storeId, productId, body, { actorId, idempotencyKey } = {}) {
  const operation = body && typeof body.operation === "string" ? body.operation.trim() : "";
  if (operation !== "receipt" && operation !== "waste" && operation !== "adjustment") {
    throw inventoryValidationError("INVALID_OPERATION", "Неподдерживаемая операция");
  }
  const operationAmount = operation === "adjustment"
    ? normalizeInventoryActualOnHand(body.actualOnHand)
    : normalizeInventoryQuantity(body.quantity);
  const reason = normalizeInventoryOperationReason(operation, body.reason);
  const expectedVersion = normalizeExpectedVersion(body.expectedVersion);
  if (operation === "adjustment" && expectedVersion === null) {
    throw inventoryValidationError("EXPECTED_VERSION_REQUIRED", "Укажите версию остатка");
  }
  const key = normalizeIdempotencyKey(idempotencyKey);
  if (!actorId) {
    throw Object.assign(new Error("Недостаточно прав"), { status: 403, code: "FORBIDDEN" });
  }
  const variantId = await resolveDefaultVariant(storeId, productId);
  try {
    const result = await getPool().query(
      `SELECT public.app_apply_inventory_operation($1,$2,$3,$4,$5,$6,$7,$8) AS result`,
      [storeId, variantId, operation, operationAmount, reason, actorId, key, expectedVersion]
    );
    return result.rows[0].result;
  } catch (error) {
    throw mapInventoryOperationError(error);
  }
}

async function listMovements(storeId, variantId, { limit = 50 } = {}) {
  const safeLimit = Number.isSafeInteger(Number(limit)) ? Math.max(1, Math.min(100, Number(limit))) : 50;
  const variant = await getPool().query(
    "SELECT id FROM public.product_variants WHERE store_id=$1 AND id=$2 LIMIT 1",
    [storeId, variantId]
  );
  if (!variant.rowCount) {
    throw Object.assign(new Error("Вариант товара не найден"), {
      status: 404,
      code: "INVENTORY_VARIANT_NOT_FOUND"
    });
  }
  const result = await getPool().query(
    `SELECT id, movement_type, on_hand_delta, reserved_delta, order_id,
            reference_type, reference_id, reason, actor_user_id, created_at
       FROM public.inventory_movements
      WHERE store_id=$1 AND variant_id=$2
      ORDER BY created_at DESC, id DESC
      LIMIT $3`,
    [storeId, variantId, safeLimit]
  );
  return {
    variantId,
    limit: safeLimit,
    movements: result.rows.map((row) => ({
      id: row.id,
      movementType: row.movement_type,
      onHandDelta: Number(row.on_hand_delta),
      reservedDelta: Number(row.reserved_delta),
      orderId: row.order_id || null,
      referenceType: row.reference_type || null,
      referenceId: row.reference_id || null,
      reason: row.reason || null,
      actorUserId: row.actor_user_id || null,
      createdAt: row.created_at
    }))
  };
}

async function getInventoryAnalytics(storeId, { limit = 50 } = {}) {
  const safeLimit = Number(limit);
  if (!Number.isSafeInteger(safeLimit) || safeLimit < 1 || safeLimit > 100) {
    throw inventoryValidationError("INVALID_LIMIT", "Некорректный лимит");
  }
  const client = await getPool().connect();
  try {
    await client.query("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const generated = await client.query("SELECT now() AS generated_at");
    const summary = await client.query(
      `WITH default_inventory AS (
         SELECT p.id,
                coalesce(p.legacy_id, p.id::text) AS product_id,
                p.status,
                p.currency,
                p.base_price_minor,
                pt_ru.name AS name_ru,
                pt_kk.name AS name_kk,
                v.id AS variant_id,
                v.sku,
                i.on_hand,
                i.reserved,
                i.safety_stock,
                (i.on_hand - i.reserved - i.safety_stock) AS available
           FROM public.products p
           JOIN public.product_variants v
             ON v.product_id = p.id
            AND v.store_id = p.store_id
            AND v.is_default
           JOIN public.store_inventory i
             ON i.variant_id = v.id
            AND i.store_id = p.store_id
           LEFT JOIN public.product_translations pt_ru
             ON pt_ru.product_id = p.id
            AND pt_ru.store_id = p.store_id
            AND pt_ru.locale = 'ru'
           LEFT JOIN public.product_translations pt_kk
             ON pt_kk.product_id = p.id
            AND pt_kk.store_id = p.store_id
            AND pt_kk.locale = 'kk'
          WHERE p.store_id = $1
       )
       SELECT count(*)::int AS configured_products,
              coalesce(sum(on_hand), 0) AS total_on_hand,
              coalesce(sum(available), 0) AS available,
              coalesce(sum(reserved), 0) AS reserved,
              coalesce(sum(safety_stock), 0) AS safety_stock,
              count(*) FILTER (WHERE available <= 0)::int AS low_stock_count
         FROM default_inventory`,
      [storeId]
    );
    const lowStock = await client.query(
      `WITH default_inventory AS (
         SELECT coalesce(p.legacy_id, p.id::text) AS product_id,
                p.status,
                pt_ru.name AS name_ru,
                pt_kk.name AS name_kk,
                v.id AS variant_id,
                v.sku,
                i.on_hand, i.reserved, i.safety_stock,
                (i.on_hand - i.reserved - i.safety_stock) AS available
           FROM public.products p
           JOIN public.product_variants v
             ON v.product_id = p.id
            AND v.store_id = p.store_id
            AND v.is_default
           JOIN public.store_inventory i
             ON i.variant_id = v.id
            AND i.store_id = p.store_id
           LEFT JOIN public.product_translations pt_ru
             ON pt_ru.product_id = p.id
            AND pt_ru.store_id = p.store_id
            AND pt_ru.locale = 'ru'
           LEFT JOIN public.product_translations pt_kk
             ON pt_kk.product_id = p.id
            AND pt_kk.store_id = p.store_id
            AND pt_kk.locale = 'kk'
          WHERE p.store_id = $1
       )
       SELECT product_id, variant_id, name_ru, name_kk, status, sku,
              on_hand, reserved, safety_stock, available
         FROM default_inventory
        WHERE available <= 0
        ORDER BY available ASC, name_ru NULLS LAST, product_id`,
      [storeId]
    );
    const valuation = await client.query(
      `WITH default_inventory AS (
         SELECT p.currency, p.base_price_minor, i.on_hand
           FROM public.products p
           JOIN public.product_variants v
             ON v.product_id = p.id
            AND v.store_id = p.store_id
            AND v.is_default
           JOIN public.store_inventory i
             ON i.variant_id = v.id
            AND i.store_id = p.store_id
          WHERE p.store_id = $1
       )
       SELECT currency,
              coalesce(sum(on_hand), 0) AS on_hand_units,
              coalesce(round(sum(on_hand * base_price_minor)), 0)::bigint AS retail_value_minor,
              count(*) FILTER (WHERE base_price_minor = 0)::int AS zero_price_products
         FROM default_inventory
        GROUP BY currency
        ORDER BY currency`,
      [storeId]
    );
    const recentMovements = await client.query(
      `SELECT m.id,
              m.movement_type,
              m.on_hand_delta,
              m.reserved_delta,
              m.reason,
              m.created_at,
              coalesce(p.legacy_id, p.id::text) AS product_id,
              v.id AS variant_id,
              v.sku,
              pt_ru.name AS name_ru,
              pt_kk.name AS name_kk
         FROM public.inventory_movements m
         JOIN public.product_variants v
           ON v.id = m.variant_id
          AND v.store_id = m.store_id
         JOIN public.products p
           ON p.id = v.product_id
          AND p.store_id = m.store_id
         LEFT JOIN public.product_translations pt_ru
           ON pt_ru.product_id = p.id
          AND pt_ru.store_id = p.store_id
          AND pt_ru.locale = 'ru'
         LEFT JOIN public.product_translations pt_kk
           ON pt_kk.product_id = p.id
          AND pt_kk.store_id = p.store_id
          AND pt_kk.locale = 'kk'
        WHERE m.store_id = $1
        ORDER BY m.created_at DESC, m.id DESC
        LIMIT $2`,
      [storeId, safeLimit]
    );
    const unconfigured = await client.query(
      `SELECT coalesce(p.legacy_id, p.id::text) AS product_id,
              p.status,
              pt_ru.name AS name_ru,
              pt_kk.name AS name_kk
         FROM public.products p
         LEFT JOIN public.product_translations pt_ru
           ON pt_ru.product_id = p.id
          AND pt_ru.store_id = p.store_id
          AND pt_ru.locale = 'ru'
         LEFT JOIN public.product_translations pt_kk
           ON pt_kk.product_id = p.id
          AND pt_kk.store_id = p.store_id
          AND pt_kk.locale = 'kk'
        WHERE p.store_id = $1
          AND NOT EXISTS (
            SELECT 1
              FROM public.product_variants v
              JOIN public.store_inventory i
                ON i.variant_id = v.id
               AND i.store_id = v.store_id
             WHERE v.store_id = p.store_id
               AND v.product_id = p.id
               AND v.is_default
          )
        ORDER BY coalesce(pt_ru.name, p.legacy_id, p.id::text)`,
      [storeId]
    );
    await client.query("COMMIT");
    const summaryRow = summary.rows[0];
    const currencies = valuation.rows.map((row) => ({
      currency: row.currency,
      onHandUnits: Number(row.on_hand_units),
      retailValueMinor: Number(row.retail_value_minor),
      zeroPriceProducts: Number(row.zero_price_products)
    }));
    return {
      generatedAt: generated.rows[0].generated_at,
      summary: {
        configuredProducts: Number(summaryRow.configured_products),
        totalOnHand: Number(summaryRow.total_on_hand),
        available: Number(summaryRow.available),
        reserved: Number(summaryRow.reserved),
        safetyStock: Number(summaryRow.safety_stock),
        lowStockCount: Number(summaryRow.low_stock_count),
        unconfiguredCount: unconfigured.rowCount
      },
      lowStock: lowStock.rows.map((row) => ({
        productId: row.product_id,
        variantId: row.variant_id,
        nameRu: row.name_ru,
        nameKk: row.name_kk,
        status: row.status,
        sku: row.sku,
        onHand: Number(row.on_hand),
        reserved: Number(row.reserved),
        safetyStock: Number(row.safety_stock),
        available: Number(row.available)
      })),
      retailValuation: {
        kind: "retail_estimate",
        notCost: true,
        zeroPriceProducts: currencies.reduce((sum, entry) => sum + entry.zeroPriceProducts, 0),
        currencies
      },
      recentMovements: recentMovements.rows.map((row) => ({
        id: row.id,
        movementType: row.movement_type,
        onHandDelta: Number(row.on_hand_delta),
        reservedDelta: Number(row.reserved_delta),
        reason: row.reason === null || row.reason === undefined ? null : row.reason,
        createdAt: row.created_at,
        productId: row.product_id,
        variantId: row.variant_id,
        nameRu: row.name_ru,
        nameKk: row.name_kk,
        sku: row.sku
      })),
      unconfiguredProducts: unconfigured.rows.map((row) => ({
        productId: row.product_id,
        nameRu: row.name_ru,
        nameKk: row.name_kk,
        status: row.status
      }))
    };
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch { /* ignore rollback failure */ }
    throw error;
  } finally {
    client.release();
  }
}

async function close() {
  if (pool) {
    const current = pool;
    pool = null;
    await current.end();
  }
}

module.exports = {
  attachInventory,
  listMovements,
  getInventoryAnalytics,
  applyInventoryOperation,
  normalizeInventoryQuantity,
  normalizeInventoryActualOnHand,
  normalizeInventoryReason,
  normalizeInventoryOperationReason,
  normalizeExpectedVersion,
  normalizeIdempotencyKey,
  mapInventoryOperationError,
  calculateAvailable,
  poolStats,
  close
};
