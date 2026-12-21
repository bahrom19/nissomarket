"use strict";

const { Pool } = require("pg");
const { attachPoolErrorHandler, dbSslFromEnv } = require("./db-resilience");
const { normalizeInventoryActualOnHand } = require("./inventory-service");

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
  attachPoolErrorHandler(pool, "stocktake");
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

function stocktakeValidationError(code, message) {
  return Object.assign(new Error(message), { status: 400, code });
}

function normalizeStocktakeScope(value) {
  const scope = String(value == null ? "" : value).trim();
  if (scope !== "all" && scope !== "selected") {
    throw stocktakeValidationError("INVALID_SCOPE", "Некорректный режим инвентаризации");
  }
  return scope;
}

function normalizeStocktakeProductIds(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw stocktakeValidationError("INVALID_SELECTION", "Некорректный список товаров");
  }
  const ids = Array.from(new Set(value
    .map((item) => String(item == null ? "" : item).trim())
    .filter(Boolean)));
  if (ids.some((id) => id.length > 200)) {
    throw stocktakeValidationError("INVALID_SELECTION", "Некорректный список товаров");
  }
  return ids;
}

function normalizeStocktakeNote(value) {
  if (value === null || value === undefined) return null;
  const note = String(value).replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  if (!note) return null;
  if (note.length > 500) throw stocktakeValidationError("INVALID_NOTE", "Комментарий слишком длинный");
  return note;
}

function normalizeStocktakeItemVersion(value) {
  if (value === null || value === undefined || value === "") {
    throw stocktakeValidationError("INVALID_STOCKTAKE_ITEM_VERSION", "Укажите версию позиции");
  }
  const version = Number(value);
  if (!Number.isSafeInteger(version) || version < 0) {
    throw stocktakeValidationError("INVALID_STOCKTAKE_ITEM_VERSION", "Укажите версию позиции");
  }
  return version;
}

function mapStocktakeError(error) {
  if (!error || error.status) return error;
  const messages = {
    FORBIDDEN: [403, "Недостаточно прав"],
    INVALID_REQUEST: [400, "Некорректный запрос"],
    INVALID_SCOPE: [400, "Некорректный режим инвентаризации"],
    INVALID_NOTE: [400, "Комментарий слишком длинный"],
    INVALID_STOCKTAKE_ITEM_VERSION: [400, "Укажите версию позиции"],
    INVALID_ACTUAL_ON_HAND: [400, "Укажите фактический остаток"],
    STOCKTAKE_EMPTY: [400, "Нет товаров для инвентаризации"],
    STOCKTAKE_PRODUCT_NOT_FOUND: [404, "Товар не найден"],
    STOCKTAKE_NOT_FOUND: [404, "Инвентаризация не найдена"],
    STOCKTAKE_ITEM_NOT_FOUND: [404, "Позиция инвентаризации не найдена"],
    STOCKTAKE_ALREADY_OPEN: [409, "Уже есть открытая инвентаризация"],
    STOCKTAKE_CLOSED: [409, "Инвентаризация закрыта"],
    STOCKTAKE_ALREADY_CANCELLED: [409, "Инвентаризация отменена"],
    STOCKTAKE_INCOMPLETE: [409, "Не все позиции пересчитаны"],
    STOCKTAKE_VERSION_CONFLICT: [409, "Остаток изменился после начала инвентаризации"],
    STOCKTAKE_ITEM_VERSION_CONFLICT: [409, "Позиция уже изменена другим пользователем"],
    STOCKTAKE_BELOW_RESERVED: [409, "Фактический остаток ниже резерва"],
    FORBIDDEN_CALLER: [403, "Операция недоступна"]
  };
  const mapped = error && error.code === "P0001" && messages[error.message] ? messages[error.message] : null;
  if (!mapped) return error;
  let details = null;
  if (error.detail && typeof error.detail === "string") {
    try { details = JSON.parse(error.detail); } catch { details = null; }
  }
  const result = Object.assign(new Error(mapped[1]), { status: mapped[0], code: error.message });
  if (details) result.details = details;
  return result;
}

function stocktakeHeader(row) {
  return {
    id: row.id,
    status: row.status,
    scope: row.scope,
    note: row.note || null,
    createdBy: row.created_by || null,
    createdAt: row.created_at,
    completedBy: row.completed_by || null,
    completedAt: row.completed_at || null,
    cancelledBy: row.cancelled_by || null,
    cancelledAt: row.cancelled_at || null,
    itemsCount: Number(row.items_count || 0),
    countedCount: Number(row.counted_count || 0),
    completionResult: row.completion_result || null
  };
}

function stocktakeItem(row) {
  const productId = row.legacy_id || row.product_id;
  const nameRu = row.name_ru || productId;
  const nameKk = row.name_kk || nameRu;
  return {
    id: row.id,
    stocktakeId: row.stocktake_id,
    variantId: row.variant_id,
    productId,
    productName: nameRu,
    productNameKz: nameKk,
    productStatus: row.product_status || null,
    baselineOnHand: Number(row.baseline_on_hand),
    baselineVersion: Number(row.baseline_version),
    baselineReserved: Number(row.baseline_reserved),
    baselineSafetyStock: Number(row.baseline_safety_stock),
    actualOnHand: row.actual_on_hand === null || row.actual_on_hand === undefined ? null : Number(row.actual_on_hand),
    countedBy: row.counted_by || null,
    countedAt: row.counted_at || null,
    appliedDelta: row.applied_delta === null || row.applied_delta === undefined ? null : Number(row.applied_delta),
    adjustmentMovementId: row.adjustment_movement_id || null,
    appliedAt: row.applied_at || null,
    version: Number(row.version),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

async function listStocktakes(storeId) {
  const result = await getPool().query(
    `SELECT s.id, s.status, s.scope, s.note, s.created_by, s.created_at,
            s.completed_by, s.completed_at, s.cancelled_by, s.cancelled_at,
            s.completion_result,
            count(i.id)::int AS items_count,
            count(i.actual_on_hand)::int AS counted_count
       FROM public.stocktakes s
       LEFT JOIN public.stocktake_items i
         ON i.stocktake_id = s.id AND i.store_id = s.store_id
      WHERE s.store_id = $1
      GROUP BY s.id
      ORDER BY s.created_at DESC, s.id DESC`,
    [storeId]
  );
  return result.rows.map(stocktakeHeader);
}

async function getStocktake(storeId, stocktakeId) {
  const header = await getPool().query(
    `SELECT s.id, s.status, s.scope, s.note, s.created_by, s.created_at,
            s.completed_by, s.completed_at, s.cancelled_by, s.cancelled_at,
            s.completion_result,
            (SELECT count(*)::int FROM public.stocktake_items i
              WHERE i.stocktake_id = s.id AND i.store_id = s.store_id) AS items_count,
            (SELECT count(*)::int FROM public.stocktake_items i
              WHERE i.stocktake_id = s.id AND i.store_id = s.store_id
                AND i.actual_on_hand IS NOT NULL) AS counted_count
       FROM public.stocktakes s
      WHERE s.store_id = $1 AND s.id = $2
      LIMIT 1`,
    [storeId, stocktakeId]
  );
  if (!header.rowCount) {
    throw Object.assign(new Error("Инвентаризация не найдена"), {
      status: 404,
      code: "STOCKTAKE_NOT_FOUND"
    });
  }
  const items = await getPool().query(
    `SELECT i.id, i.stocktake_id, i.store_id, i.variant_id,
            i.baseline_on_hand, i.baseline_version, i.baseline_reserved, i.baseline_safety_stock,
            i.actual_on_hand, i.counted_by, i.counted_at,
            i.applied_delta, i.adjustment_movement_id, i.applied_at,
            i.version,
            i.created_at, i.updated_at,
            p.id AS product_id, p.legacy_id, p.status AS product_status,
            pt_ru.name AS name_ru, pt_kk.name AS name_kk
       FROM public.stocktake_items i
       JOIN public.product_variants v
         ON v.id = i.variant_id AND v.store_id = i.store_id
       JOIN public.products p
         ON p.id = v.product_id AND p.store_id = i.store_id
       LEFT JOIN public.product_translations pt_ru
         ON pt_ru.product_id = p.id AND pt_ru.store_id = p.store_id AND pt_ru.locale = 'ru'
       LEFT JOIN public.product_translations pt_kk
         ON pt_kk.product_id = p.id AND pt_kk.store_id = p.store_id AND pt_kk.locale = 'kk'
      WHERE i.stocktake_id = $1 AND i.store_id = $2
      ORDER BY coalesce(pt_ru.name, p.legacy_id, p.id::text), i.id`,
    [stocktakeId, storeId]
  );
  return {
    ...stocktakeHeader(header.rows[0]),
    items: items.rows.map(stocktakeItem)
  };
}

async function createStocktake(storeId, body, { actorId } = {}) {
  if (!actorId) {
    throw Object.assign(new Error("Недостаточно прав"), { status: 403, code: "FORBIDDEN" });
  }
  const scope = normalizeStocktakeScope(body && body.scope);
  const productIds = scope === "selected" ? normalizeStocktakeProductIds(body.productIds) : [];
  if (scope === "selected" && !productIds.length) {
    throw stocktakeValidationError("STOCKTAKE_EMPTY", "Выберите товары для инвентаризации");
  }
  const note = normalizeStocktakeNote(body && body.note);
  try {
    const result = await getPool().query(
      "SELECT public.app_create_stocktake($1,$2,$3,$4,$5) AS result",
      [storeId, actorId, scope, productIds, note]
    );
    const outcome = result.rows[0].result;
    const stocktake = await getStocktake(storeId, outcome.stocktakeId);
    return {
      stocktake,
      skipped: Array.isArray(outcome.skipped) ? outcome.skipped : []
    };
  } catch (error) {
    throw mapStocktakeError(error);
  }
}

async function updateStocktakeItem(storeId, stocktakeId, itemId, body, { actorId } = {}) {
  if (!actorId) {
    throw Object.assign(new Error("Недостаточно прав"), { status: 403, code: "FORBIDDEN" });
  }
  const actualOnHand = normalizeInventoryActualOnHand(body && body.actualOnHand);
  const expectedVersion = normalizeStocktakeItemVersion(body && body.version);
  try {
    await getPool().query(
      "SELECT public.app_set_stocktake_item_actual($1,$2,$3,$4,$5,$6) AS result",
      [storeId, stocktakeId, itemId, actualOnHand, actorId, expectedVersion]
    );
    const stocktake = await getStocktake(storeId, stocktakeId);
    return {
      stocktake,
      item: stocktake.items.find((item) => item.id === itemId) || null
    };
  } catch (error) {
    throw mapStocktakeError(error);
  }
}

async function completeStocktake(storeId, stocktakeId, { actorId } = {}) {
  if (!actorId) {
    throw Object.assign(new Error("Недостаточно прав"), { status: 403, code: "FORBIDDEN" });
  }
  try {
    const result = await getPool().query(
      "SELECT public.app_complete_stocktake($1,$2,$3) AS result",
      [storeId, stocktakeId, actorId]
    );
    const completion = result.rows[0].result;
    return {
      stocktake: await getStocktake(storeId, stocktakeId),
      result: completion
    };
  } catch (error) {
    throw mapStocktakeError(error);
  }
}

async function cancelStocktake(storeId, stocktakeId, { actorId } = {}) {
  if (!actorId) {
    throw Object.assign(new Error("Недостаточно прав"), { status: 403, code: "FORBIDDEN" });
  }
  try {
    await getPool().query(
      "SELECT public.app_cancel_stocktake($1,$2,$3) AS result",
      [storeId, stocktakeId, actorId]
    );
    return { stocktake: await getStocktake(storeId, stocktakeId) };
  } catch (error) {
    throw mapStocktakeError(error);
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
  listStocktakes,
  getStocktake,
  createStocktake,
  updateStocktakeItem,
  completeStocktake,
  cancelStocktake,
  normalizeStocktakeScope,
  normalizeStocktakeProductIds,
  normalizeStocktakeNote,
  normalizeStocktakeItemVersion,
  mapStocktakeError,
  poolStats,
  close
};
