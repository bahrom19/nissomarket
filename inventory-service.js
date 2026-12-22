"use strict";

const crypto = require("crypto");
const { Pool } = require("pg");
const { attachPoolErrorHandler, dbSslFromEnv } = require("./db-resilience");

const INITIAL_STOCK_COLUMNS = [
  "variant_id", "sku", "product_id", "product_name", "category",
  "initial_on_hand", "safety_stock", "reason"
];
const INITIAL_STOCK_DEFAULT_REASON = "Начальный остаток";
const MAX_INITIAL_STOCK_ROWS = 5000;
const MAX_INITIAL_STOCK_BYTES = 2 * 1024 * 1024;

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


function initialStockImportError(code, message, status = 400, extra = {}) {
  return Object.assign(new Error(message), { status, code, ...extra });
}

function initialStockImportSecret() {
  const value = process.env.INVENTORY_IMPORT_SECRET || process.env.ORDER_TOKEN_SECRET || "";
  if (value.length < 32) throw initialStockImportError("INVENTORY_IMPORT_NOT_CONFIGURED", "Импорт начальных остатков не настроен", 503);
  return value;
}

function initialStockFileHash(text) {
  return crypto.createHash("sha256").update(String(text || ""), "utf8").digest("hex");
}

function initialStockPreviewToken(storeId, actorId, batchId, fileHash) {
  const payload = [storeId, actorId, batchId, fileHash].join("|");
  return crypto.createHmac("sha256", initialStockImportSecret())
    .update("initial-stock-preview:" + payload, "utf8")
    .digest("base64url");
}

function initialStockPreviewTokenValid(storeId, actorId, batchId, fileHash, token) {
  if (typeof token !== "string" || !token) return false;
  const expected = initialStockPreviewToken(storeId, actorId, batchId, fileHash);
  const left = Buffer.from(expected, "utf8");
  const right = Buffer.from(token, "utf8");
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function csvEscape(value) {
  const raw = value === null || value === undefined ? "" : String(value);
  return /[",\r\n]/.test(raw) || /^\s|\s$/.test(raw)
    ? '"' + raw.replace(/"/g, '""') + '"'
    : raw;
}

function initialStockCsv(rows) {
  const lines = [INITIAL_STOCK_COLUMNS.join(",")];
  for (const row of rows) lines.push(row.map(csvEscape).join(","));
  return "\uFEFF" + lines.join("\n") + "\n";
}

function parseCsvRecords(input) {
  const source = String(input === null || input === undefined ? "" : input).replace(/^\uFEFF/, "");
  const records = [];
  let fields = [];
  let field = "";
  let inQuotes = false;
  let line = 1;
  let recordLine = 1;

  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (inQuotes) {
      if (ch === '"') {
        if (source[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        if (ch === "\n") line += 1;
        field += ch;
      }
    } else if (ch === '"') {
      if (!field) inQuotes = true;
      else field += ch;
    } else if (ch === ",") {
      fields.push(field);
      field = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && source[i + 1] === "\n") i += 1;
      fields.push(field);
      if (fields.length > 1 || fields[0] !== "") records.push({ line: recordLine, fields });
      fields = [];
      field = "";
      line += 1;
      recordLine = line;
    } else {
      field += ch;
    }
  }

  if (inQuotes) return { ok: false, line: recordLine, code: "CSV_UNCLOSED_QUOTE" };
  if (field || fields.length) {
    fields.push(field);
    if (fields.length > 1 || fields[0] !== "") records.push({ line: recordLine, fields });
  }
  return { ok: true, records };
}

function normalizeImportName(value) {
  return String(value === null || value === undefined ? "" : value).normalize("NFC").trim();
}

function parseInitialStockQuantity(value) {
  const raw = String(value === null || value === undefined ? "" : value).trim();
  if (!/^(?:\d+(?:\.\d{1,3})?|\.\d{1,3})$/.test(raw)) return null;
  const amount = Number(raw);
  if (!Number.isFinite(amount) || amount < 0 || amount > 99999999999.999) return null;
  return amount;
}

function parseInitialStockSafety(value) {
  const raw = String(value === null || value === undefined ? "" : value).trim();
  if (!raw) return 0;
  if (!/^(?:\d+(?:\.\d{1,3})?|\.\d{1,3})$/.test(raw)) return null;
  return Number(raw) === 0 ? 0 : null;
}

function addInitialStockError(row, code, message) {
  row.errors.push({ row: row.row, line: row.line, code, message });
}

function parseInitialStockCsv(input) {
  const parsed = parseCsvRecords(input);
  if (!parsed.ok) {
    return {
      totalCount: 0,
      rows: [],
      fatalErrors: [{ line: parsed.line || 1, code: parsed.code, message: "Некорректная структура CSV: не закрыта кавычка" }]
    };
  }
  if (!parsed.records.length) {
    return {
      totalCount: 0,
      rows: [],
      fatalErrors: [{ line: 1, code: "CSV_EMPTY", message: "Файл пустой" }]
    };
  }

  const headerRecord = parsed.records[0];
  const headers = headerRecord.fields.map((value) => String(value === null || value === undefined ? "" : value).trim().toLowerCase());
  const fatalErrors = [];
  const seenHeaders = new Set();
  for (const header of headers) {
    if (!header) {
      fatalErrors.push({ line: headerRecord.line, code: "CSV_HEADER_EMPTY", message: "В заголовке есть пустой столбец" });
    } else if (seenHeaders.has(header)) {
      fatalErrors.push({ line: headerRecord.line, code: "CSV_HEADER_DUPLICATE", message: "Столбец повторяется: " + header });
    }
    seenHeaders.add(header);
  }
  const missing = INITIAL_STOCK_COLUMNS.filter((column) => !headers.includes(column));
  const unknown = headers.filter((header) => header && !INITIAL_STOCK_COLUMNS.includes(header));
  if (missing.length) {
    fatalErrors.push({ line: headerRecord.line, code: "CSV_COLUMNS_MISSING", message: "Не хватает столбцов: " + missing.join(", ") });
  }
  if (unknown.length) {
    fatalErrors.push({ line: headerRecord.line, code: "CSV_COLUMNS_UNKNOWN", message: "Неизвестные столбцы: " + unknown.join(", ") });
  }
  if (fatalErrors.length) return { totalCount: 0, rows: [], fatalErrors };

  const indexes = Object.fromEntries(headers.map((header, index) => [header, index]));
  const rows = [];
  for (let i = 1; i < parsed.records.length; i += 1) {
    const record = parsed.records[i];
    const row = { row: i, line: record.line, errors: [] };
    if (record.fields.length !== headers.length) {
      row.errors.push({
        row: row.row,
        line: row.line,
        code: "CSV_COLUMN_COUNT",
        message: "Ожидалось " + headers.length + " столбцов, получено " + record.fields.length
      });
      rows.push(row);
      continue;
    }
    const value = (name) => String(record.fields[indexes[name]] === null || record.fields[indexes[name]] === undefined ? "" : record.fields[indexes[name]]).trim();
    row.variantId = value("variant_id");
    row.sku = value("sku");
    row.productId = value("product_id");
    row.productName = value("product_name");
    row.category = value("category");
    row.reasonRaw = value("reason");

    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(row.variantId)) {
      addInitialStockError(row, "INVALID_VARIANT_ID", "variant_id должен быть UUID");
    }
    if (!row.sku) addInitialStockError(row, "SKU_REQUIRED", "Укажите SKU");
    if (!row.productId) addInitialStockError(row, "PRODUCT_ID_REQUIRED", "Укажите product_id");
    if (!row.productName) addInitialStockError(row, "PRODUCT_NAME_REQUIRED", "Укажите product_name");
    if (!row.category) addInitialStockError(row, "CATEGORY_REQUIRED", "Укажите category");

    const initialOnHand = parseInitialStockQuantity(value("initial_on_hand"));
    if (initialOnHand === null) {
      addInitialStockError(row, "INVALID_INITIAL_ON_HAND", "initial_on_hand должно быть числом от 0 до 99999999999.999, не более 3 знаков после запятой");
    } else {
      row.initialOnHand = initialOnHand;
    }

    const safetyStock = parseInitialStockSafety(value("safety_stock"));
    if (safetyStock === null) {
      addInitialStockError(row, "INVALID_SAFETY_STOCK", "safety_stock на этом этапе должен быть 0");
    } else {
      row.safetyStock = safetyStock;
    }

    const reason = String(value("reason")).replace(/[\u0000-\u001f\u007f]/g, " ").trim();
    if (!reason) addInitialStockError(row, "REASON_REQUIRED", "Укажите причину импорта");
    else if (reason.length > 500) addInitialStockError(row, "REASON_TOO_LONG", "Причина не должна быть длиннее 500 символов");
    else row.reason = reason;

    rows.push(row);
  }

  if (!rows.length) {
    return {
      totalCount: 0,
      rows: [],
      fatalErrors: [{ line: headerRecord.line, code: "CSV_NO_ROWS", message: "В файле нет строк с начальными остатками" }]
    };
  }

  const seenVariants = new Map();
  const seenSkus = new Map();
  const seenProducts = new Map();
  for (const row of rows) {
    if (row.variantId) {
      if (seenVariants.has(row.variantId)) addInitialStockError(row, "DUPLICATE_VARIANT", "variant_id уже указан в строке " + seenVariants.get(row.variantId));
      else seenVariants.set(row.variantId, row.row);
    }
    if (row.sku) {
      if (seenSkus.has(row.sku)) addInitialStockError(row, "DUPLICATE_SKU", "SKU уже указан в строке " + seenSkus.get(row.sku));
      else seenSkus.set(row.sku, row.row);
    }
    if (row.productId) {
      if (seenProducts.has(row.productId)) addInitialStockError(row, "DUPLICATE_PRODUCT", "product_id уже указан в строке " + seenProducts.get(row.productId));
      else seenProducts.set(row.productId, row.row);
    }
  }

  return { totalCount: rows.length, rows, fatalErrors: [] };
}

async function loadInitialStockVariants(client, variantIds) {
  if (!variantIds.length) return new Map();
  const result = await client.query(
    `SELECT v.id AS variant_id, v.sku, v.is_default, v.is_active,
            v.store_id AS variant_store_id,
            p.id AS product_uuid, p.legacy_id, p.status AS product_status,
            p.store_id AS product_store_id, p.category_id,
            c.id AS category_uuid, c.store_id AS category_store_id, c.is_active AS category_active,
            pt_ru.name AS name_ru, pt_kk.name AS name_kk,
            ct_ru.name AS category_ru, ct_kk.name AS category_kk,
            EXISTS (
              SELECT 1 FROM public.store_inventory i
               WHERE i.store_id=v.store_id AND i.variant_id=v.id
            ) AS has_inventory,
            (SELECT count(*)::int FROM public.product_variants d
              WHERE d.product_id=p.id AND d.store_id=p.store_id AND d.is_default) AS default_count
       FROM public.product_variants v
       JOIN public.products p ON p.id=v.product_id AND p.store_id=v.store_id
       LEFT JOIN public.categories c ON c.id=p.category_id AND c.store_id=p.store_id
       LEFT JOIN public.product_translations pt_ru
         ON pt_ru.product_id=p.id AND pt_ru.store_id=p.store_id AND pt_ru.locale='ru'
       LEFT JOIN public.product_translations pt_kk
         ON pt_kk.product_id=p.id AND pt_kk.store_id=p.store_id AND pt_kk.locale='kk'
       LEFT JOIN public.category_translations ct_ru
         ON ct_ru.category_id=p.category_id AND ct_ru.store_id=p.store_id AND ct_ru.locale='ru'
       LEFT JOIN public.category_translations ct_kk
         ON ct_kk.category_id=p.category_id AND ct_kk.store_id=p.store_id AND ct_kk.locale='kk'
      WHERE v.id = ANY($1::uuid[])`,
    [variantIds]
  );
  return new Map(result.rows.map((row) => [row.variant_id, row]));
}

async function validateInitialStockRows(storeId, rows) {
  const candidates = rows.filter((row) => row.errors.length === 0);
  if (!candidates.length) return;
  const variantIds = [...new Set(candidates.map((row) => row.variantId))];
  const client = await getPool().connect();
  try {
    await client.query("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const byId = await loadInitialStockVariants(client, variantIds);
    await client.query("COMMIT");
    for (const row of candidates) {
      const item = byId.get(row.variantId);
      if (!item) {
        addInitialStockError(row, "VARIANT_NOT_FOUND", "variant_id не найден");
        continue;
      }
      if (item.variant_store_id !== storeId || item.product_store_id !== storeId ||
          (item.category_store_id && item.category_store_id !== storeId)) {
        addInitialStockError(row, "VARIANT_FOREIGN_STORE", "variant_id принадлежит другому магазину");
        continue;
      }
      if (item.sku !== row.sku) addInitialStockError(row, "SKU_MISMATCH", "SKU не совпадает с вариантом товара");
      const expectedProductIds = [item.legacy_id, item.product_uuid].filter(Boolean).map(String);
      if (!expectedProductIds.includes(row.productId)) addInitialStockError(row, "PRODUCT_ID_MISMATCH", "product_id не совпадает с товаром");
      if (item.product_status !== "active") addInitialStockError(row, "PRODUCT_INACTIVE", "Товар неактивен");
      if (!item.category_uuid || !item.category_active) addInitialStockError(row, "CATEGORY_INACTIVE", "Категория товара неактивна");
      if (Number(item.default_count) === 0) {
        addInitialStockError(row, "DEFAULT_VARIANT_MISSING", "У товара нет default variant");
      } else if (Number(item.default_count) > 1) {
        addInitialStockError(row, "DEFAULT_VARIANT_AMBIGUOUS", "У товара несколько default variants");
      } else if (!item.is_default) {
        addInitialStockError(row, "VARIANT_NOT_DEFAULT", "variant_id не является default variant");
      } else if (!item.is_active) {
        addInitialStockError(row, "VARIANT_INACTIVE", "default variant неактивен");
      }
      if (item.has_inventory) addInitialStockError(row, "INVENTORY_ALREADY_CONFIGURED", "Складская запись уже существует");
      const names = [item.name_ru, item.name_kk].filter(Boolean).map(normalizeImportName);
      if (!names.length) addInitialStockError(row, "PRODUCT_NAME_MISSING", "У товара нет названия для проверки");
      else if (!names.includes(normalizeImportName(row.productName))) addInitialStockError(row, "PRODUCT_NAME_MISMATCH", "product_name не совпадает с товаром");
      const categoryNames = [item.category_ru, item.category_kk].filter(Boolean).map(normalizeImportName);
      if (!categoryNames.length) addInitialStockError(row, "CATEGORY_NAME_MISSING", "У категории нет названия для проверки");
      else if (!categoryNames.includes(normalizeImportName(row.category))) addInitialStockError(row, "CATEGORY_MISMATCH", "category не совпадает с категорией товара");
    }
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function analyzeInitialStockCsv(storeId, text) {
  const parsed = parseInitialStockCsv(text);
  if (parsed.fatalErrors.length) return parsed;
  await validateInitialStockRows(storeId, parsed.rows);
  return parsed;
}

async function exportInitialStock(storeId) {
  const client = await getPool().connect();
  try {
    await client.query("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const result = await client.query(
      `SELECT p.id AS product_uuid, p.legacy_id, p.status,
              pt_ru.name AS name_ru, pt_kk.name AS name_kk,
              c.id AS category_uuid, c.store_id AS category_store_id, c.is_active AS category_active,
              ct_ru.name AS category_ru, ct_kk.name AS category_kk,
              (SELECT count(*)::int FROM public.product_variants d
                WHERE d.product_id=p.id AND d.store_id=p.store_id AND d.is_default) AS default_count,
              (SELECT jsonb_agg(jsonb_build_object(
                  'variantId', d.id, 'sku', d.sku, 'isActive', d.is_active
                ) ORDER BY d.id)
                 FROM public.product_variants d
                WHERE d.product_id=p.id AND d.store_id=p.store_id AND d.is_default) AS defaults,
              EXISTS (
                SELECT 1 FROM public.product_variants d
                JOIN public.store_inventory i ON i.variant_id=d.id AND i.store_id=d.store_id
                WHERE d.product_id=p.id AND d.store_id=p.store_id AND d.is_default
              ) AS has_inventory
         FROM public.products p
         LEFT JOIN public.product_translations pt_ru
           ON pt_ru.product_id=p.id AND pt_ru.store_id=p.store_id AND pt_ru.locale='ru'
         LEFT JOIN public.product_translations pt_kk
           ON pt_kk.product_id=p.id AND pt_kk.store_id=p.store_id AND pt_kk.locale='kk'
         LEFT JOIN public.categories c
           ON c.id=p.category_id AND c.store_id=p.store_id
         LEFT JOIN public.category_translations ct_ru
           ON ct_ru.category_id=p.category_id AND ct_ru.store_id=p.store_id AND ct_ru.locale='ru'
         LEFT JOIN public.category_translations ct_kk
           ON ct_kk.category_id=p.category_id AND ct_kk.store_id=p.store_id AND ct_kk.locale='kk'
        WHERE p.store_id=$1 AND p.status='active'
        ORDER BY coalesce(pt_ru.name, pt_kk.name, p.legacy_id, p.id::text), p.id`,
      [storeId]
    );
    await client.query("COMMIT");

    const products = result.rows.map((row) => {
      const defaults = Array.isArray(row.defaults) ? row.defaults : [];
      const defaultCount = Number(row.default_count);
      const defaultVariant = defaults.length === 1 ? defaults[0] : null;
      const name = String(row.name_ru || row.name_kk || "").trim();
      const category = String(row.category_ru || row.category_kk || "").trim();
      const categoryActive = Boolean(row.category_active) && row.category_store_id === storeId;
      const hasInventory = Boolean(row.has_inventory);
      const reasons = [];
      if (defaultCount === 0) reasons.push("DEFAULT_VARIANT_MISSING");
      else if (defaultCount > 1) reasons.push("DEFAULT_VARIANT_AMBIGUOUS");
      else if (!defaultVariant || !defaultVariant.isActive) reasons.push("DEFAULT_VARIANT_INACTIVE");
      if (!categoryActive) reasons.push("CATEGORY_INACTIVE");
      if (hasInventory) reasons.push("INVENTORY_ALREADY_CONFIGURED");
      if (!name) reasons.push("PRODUCT_NAME_MISSING");
      if (!category) reasons.push("CATEGORY_NAME_MISSING");
      return {
        productUuid: row.product_uuid,
        productId: row.legacy_id || row.product_uuid,
        name,
        category,
        defaultCount,
        defaultVariant,
        hasInventory,
        reasons,
        eligible: reasons.length === 0
      };
    });

    const eligible = products.filter((product) => product.eligible);
    const csvRows = eligible.map((product) => [
      product.defaultVariant.variantId,
      product.defaultVariant.sku,
      product.productId,
      product.name,
      product.category,
      "",
      0,
      INITIAL_STOCK_DEFAULT_REASON
    ]);

    const problems = products.filter((product) => !product.eligible).map((product) => ({
      productId: product.productId,
      name: product.name,
      defaultVariantCount: product.defaultCount,
      inventoryConfigured: product.hasInventory,
      reasons: product.reasons
    }));

    return {
      generatedAt: new Date().toISOString(),
      filename: "nissomarket-initial-stock.csv",
      csv: initialStockCsv(csvRows),
      summary: {
        activeProducts: products.length,
        eligible: eligible.length,
        alreadyConfigured: products.filter((product) => product.hasInventory).length,
        defaultVariantProblems: products.filter((product) =>
          product.reasons.some((reason) => reason.startsWith("DEFAULT_"))
        ).length
      },
      problems
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function previewInitialStockImport(storeId, actorId, csv) {
  const text = String(csv === null || csv === undefined ? "" : csv);
  if (Buffer.byteLength(text, "utf8") > MAX_INITIAL_STOCK_BYTES) {
    throw initialStockImportError("INITIAL_STOCK_FILE_TOO_LARGE", "CSV-файл слишком большой", 413);
  }
  const batchId = crypto.randomUUID();
  const fileHash = initialStockFileHash(text);
  const analysis = await analyzeInitialStockCsv(storeId, text);
  const errors = [];
  for (const row of analysis.rows) {
    for (const error of row.errors) errors.push(error);
  }
  const validRows = analysis.rows.filter((row) => row.errors.length === 0);
  const errorRows = analysis.rows.filter((row) => row.errors.length > 0).length;
  const canApply = !analysis.fatalErrors.length && errors.length === 0 && validRows.length > 0;
  return {
    batchId,
    fileHash,
    previewToken: canApply ? initialStockPreviewToken(storeId, actorId, batchId, fileHash) : null,
    canApply,
    totalCount: analysis.totalCount,
    validCount: validRows.length,
    errorCount: errorRows,
    rows: validRows.map((row) => ({
      row: row.row,
      line: row.line,
      variantId: row.variantId,
      sku: row.sku,
      productId: row.productId,
      productName: row.productName,
      category: row.category,
      initialOnHand: row.initialOnHand,
      reason: row.reason
    })),
    errors,
    fatalErrors: analysis.fatalErrors
  };
}

function mapOrderReturnError(error) {
  if (!error || error.status) return error;
  const raw = String(error.message || "");
  if (!/^[A-Z0-9_]+$/.test(raw)) return error;
  const messages = {
    INVALID_REQUEST: [400, "Некорректный запрос возврата"],
    INVALID_QUANTITY: [400, "Укажите положительное количество"],
    INVALID_DISPOSITION: [400, "Выберите пригоден ли товар к продаже"],
    REASON_REQUIRED: [400, "Укажите причину возврата"],
    INVALID_REASON: [400, "Причина слишком длинная"],
    INVALID_IDEMPOTENCY_KEY: [400, "Укажите корректный Idempotency-Key"],
    FORBIDDEN: [403, "Недостаточно прав"],
    ACTOR_REQUIRED: [403, "Недостаточно прав"],
    ORDER_NOT_FOUND: [404, "Заказ не найден"],
    ORDER_ITEM_NOT_FOUND: [404, "Позиция заказа не найдена"],
    RETURN_ORDER_NOT_COMPLETED: [409, "Возврат возможен только для завершённого заказа"],
    CONSUMED_RESERVATION_NOT_FOUND: [409, "Фактически списанная позиция не найдена"],
    RETURN_EXCEEDS_CONSUMED: [409, "Количество возврата превышает фактически списанное"],
    INVENTORY_NOT_FOUND: [409, "Складская запись не найдена"],
    INVENTORY_OVERFLOW: [409, "Слишком большое количество на складе"],
    IDEMPOTENCY_KEY_CONFLICT: [409, "Этот Idempotency-Key уже использован с другим запросом"],
    IDEMPOTENCY_IN_PROGRESS: [409, "Возврат с этим Idempotency-Key уже выполняется"]
  };
  if (!messages[raw]) return error;
  const [status, message] = messages[raw];
  return Object.assign(new Error(message), { status, code: raw });
}

async function recordOrderReturn(storeId, orderId, orderItemId, body, { actorId, idempotencyKey, requestId = null } = {}) {
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  if (!uuid.test(String(orderId || "")) || !uuid.test(String(orderItemId || ""))) {
    throw inventoryValidationError("INVALID_REQUEST", "Некорректный заказ или позиция заказа");
  }
  if (!actorId) {
    throw Object.assign(new Error("Недостаточно прав"), { status: 403, code: "FORBIDDEN" });
  }
  const quantity = normalizeInventoryQuantity(body && body.quantity);
  const disposition = body && typeof body.disposition === "string" ? body.disposition.trim() : "";
  if (disposition !== "receipt" && disposition !== "waste") {
    throw inventoryValidationError("INVALID_DISPOSITION", "Выберите пригоден ли товар к продаже");
  }
  const reason = normalizeInventoryReason(body && body.reason);
  if (!reason) {
    throw inventoryValidationError("REASON_REQUIRED", "Укажите причину возврата");
  }
  const key = normalizeIdempotencyKey(idempotencyKey);
  if (!/^[A-Za-z0-9._:-]{8,128}$/.test(key)) {
    throw inventoryValidationError("INVALID_IDEMPOTENCY_KEY", "Укажите корректный Idempotency-Key");
  }
  const requestHash = crypto.createHash("sha256").update(JSON.stringify({
    storeId,
    orderId,
    orderItemId,
    quantity,
    disposition,
    reason,
    actorId
  }), "utf8").digest("hex");
  try {
    const result = await getPool().query(
      "SELECT public.app_record_order_return($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) AS result",
      [storeId, orderId, orderItemId, quantity, disposition, reason, actorId, key, requestHash, requestId]
    );
    return result.rows[0].result;
  } catch (error) {
    throw mapOrderReturnError(error);
  }
}

function mapInitialStockImportError(error) {
  if (!error || error.status) return error;
  const raw = String(error.message || "");
  if (!/^[A-Z0-9_]+$/.test(raw)) return error;
  const messages = {
    INVALID_REQUEST: "Некорректный запрос импорта",
    IMPORT_EMPTY: "Файл не содержит строк для импорта",
    IMPORT_TOO_LARGE: "Слишком много строк для одного импорта",
    FORBIDDEN: "Недостаточно прав",
    IMPORT_DUPLICATE_VARIANT: "В файле есть повторяющийся variant_id",
    IMPORT_VALIDATION_FAILED: "Некорректные данные строки импорта",
    IMPORT_VARIANT_NOT_FOUND: "variant_id не найден в магазине",
    IMPORT_PRODUCT_INACTIVE: "Товар неактивен",
    IMPORT_CATEGORY_INACTIVE: "Категория товара неактивна",
    IMPORT_VARIANT_NOT_DEFAULT: "Вариант не является default variant",
    IMPORT_VARIANT_INACTIVE: "default variant неактивен",
    IMPORT_DEFAULT_VARIANT_AMBIGUOUS: "У товара нет однозначного default variant",
    INVENTORY_ALREADY_CONFIGURED: "Складская запись уже существует",
    IDEMPOTENCY_KEY_CONFLICT: "Этот batch уже использован с другим файлом",
    IDEMPOTENCY_IN_PROGRESS: "Импорт этого batch уже выполняется",
    IDEMPOTENCY_RETRY: "Повторите импорт"
  };
  if (!messages[raw]) return error;
  const status = raw === "FORBIDDEN" ? 403
    : ["INVALID_REQUEST", "IMPORT_EMPTY", "IMPORT_TOO_LARGE", "IMPORT_DUPLICATE_VARIANT", "IMPORT_VALIDATION_FAILED"].includes(raw) ? 400
    : 409;
  return initialStockImportError(raw, messages[raw], status);
}

async function applyInitialStockImport(storeId, actorId, body) {
  if (!body || typeof body !== "object") throw initialStockImportError("INVALID_REQUEST", "Некорректный запрос импорта", 400);
  const csv = String(body.csv === null || body.csv === undefined ? "" : body.csv);
  if (Buffer.byteLength(csv, "utf8") > MAX_INITIAL_STOCK_BYTES) {
    throw initialStockImportError("INITIAL_STOCK_FILE_TOO_LARGE", "CSV-файл слишком большой", 413);
  }
  const batchId = String(body.batchId || "");
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(batchId)) {
    throw initialStockImportError("INVALID_BATCH_ID", "Некорректный batch ID", 400);
  }
  const fileHash = initialStockFileHash(csv);
  if (!initialStockPreviewTokenValid(storeId, actorId, batchId, fileHash, body.previewToken)) {
    throw initialStockImportError("PREVIEW_REQUIRED", "Сначала выполните успешную проверку файла", 409);
  }
  const parsed = parseInitialStockCsv(csv);
  if (parsed.fatalErrors.length) {
    throw initialStockImportError("INVALID_PREVIEW_FILE", "Файл не соответствует проверенному формату", 409);
  }
  const rows = parsed.rows.filter((row) => row.errors.length === 0);
  if (!rows.length || rows.length !== parsed.rows.length) {
    throw initialStockImportError("INVALID_PREVIEW_FILE", "Файл содержит ошибки. Повторите проверку", 409);
  }
  const items = rows.map((row) => ({
    variant_id: row.variantId,
    initial_on_hand: row.initialOnHand,
    reason: row.reason
  }));
  try {
    const result = await getPool().query(
      "SELECT public.app_import_initial_inventory($1,$2,$3,$4::char(64),$5::jsonb) AS result",
      [storeId, batchId, actorId, fileHash, JSON.stringify(items)]
    );
    return result.rows[0].result;
  } catch (error) {
    throw mapInitialStockImportError(error);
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
  recordOrderReturn,
  mapOrderReturnError,
  calculateAvailable,
  exportInitialStock,
  previewInitialStockImport,
  applyInitialStockImport,
  parseInitialStockCsv,
  INITIAL_STOCK_COLUMNS,
  poolStats,
  close
};
