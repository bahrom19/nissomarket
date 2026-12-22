"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { Pool } = require("pg");
const { attachPoolErrorHandler, dbSslFromEnv } = require("./db-resilience");
const storageModule = require("./storage-service");

const ROOT = __dirname;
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
  attachPoolErrorHandler(pool, "catalog");
  return pool;
}

function poolStats() {
  if (!pool) return { total: 0, idle: 0, waiting: 0, max: 0 };
  return { total: Number(pool.totalCount || 0), idle: Number(pool.idleCount || 0), waiting: Number(pool.waitingCount || 0), max: Number((poolConfig() || {}).max || 0) };
}

async function ping(timeoutMs = 2500) {
  await getPool().query({ text: "SELECT 1", query_timeout: Math.max(1, Number(timeoutMs) || 2500) });
}

function expectedUpdatedAtTime(value) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string") {
    throw Object.assign(new Error("Некорректная версия товара"), { status: 400, code: "INVALID_PRODUCT_VERSION" });
  }
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) {
    throw Object.assign(new Error("Некорректная версия товара"), { status: 400, code: "INVALID_PRODUCT_VERSION" });
  }
  return parsed;
}

function productVersionConflict() {
  return Object.assign(
    new Error("Товар был изменён другим пользователем. Обновите данные и повторите попытку."),
    { status: 409, code: "PRODUCT_VERSION_CONFLICT" }
  );
}

function moneyToMinor(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) throw Object.assign(new Error("Некорректная цена"), { status: 400 });
  const minor = Math.round(number * 100);
  if (!Number.isSafeInteger(minor)) throw Object.assign(new Error("Слишком большая цена"), { status: 400 });
  return minor;
}

function text(value, max) {
  return String(value == null ? "" : value).replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max);
}

const HOME_SECTIONS = ["superprice", "popular", "new", "recommended"];

const SALE_UNIT_LABELS = Object.freeze({
  piece: "шт",
  kilogram: "кг",
  litre: "л",
  package: "упаковка"
});
const SALE_UNIT_LABEL_VALUES = Object.freeze(Object.values(SALE_UNIT_LABELS));

function normalizeSaleUnit(value) {
  const raw = text(value, 40).toLowerCase();
  if (!raw) return undefined;
  if (!Object.prototype.hasOwnProperty.call(SALE_UNIT_LABELS, raw)) {
    throw Object.assign(new Error("Некорректная единица продажи"), { status: 400, code: "INVALID_SALE_UNIT" });
  }
  return raw;
}

function normalizeUnitLabel(value) {
  const raw = text(value, 40);
  if (!raw) return undefined;
  if (!SALE_UNIT_LABEL_VALUES.includes(raw)) {
    throw Object.assign(new Error("Некорректная единица учёта"), { status: 400, code: "INVALID_UNIT_LABEL" });
  }
  return raw;
}

const CYRILLIC_TO_LATIN = {
  "а": "a", "ә": "a", "б": "b", "в": "v", "г": "g", "ғ": "g", "д": "d",
  "е": "e", "ё": "e", "ж": "zh", "з": "z", "и": "i", "й": "y", "к": "k",
  "қ": "q", "л": "l", "м": "m", "н": "n", "ң": "n", "о": "o", "ө": "o",
  "п": "p", "р": "r", "с": "s", "т": "t", "у": "u", "ұ": "u", "ү": "u",
  "ф": "f", "х": "kh", "һ": "h", "ц": "ts", "ч": "ch", "ш": "sh",
  "щ": "shch", "ъ": "", "ы": "y", "і": "i", "ь": "", "э": "e",
  "ю": "yu", "я": "ya"
};

function transliterateCyrillic(value) {
  return String(value == null ? "" : value)
    .toLowerCase()
    .split("")
    .map((char) => Object.prototype.hasOwnProperty.call(CYRILLIC_TO_LATIN, char) ? CYRILLIC_TO_LATIN[char] : char)
    .join("");
}

function slugifyProductId(value, maxLength = 120) {
  const limit = Math.max(1, Math.min(120, Number(maxLength) || 120));
  const latin = transliterateCyrillic(value).normalize("NFKD").replace(/[\u0300-\u036f]/g, "");
  const slug = latin.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return (slug.slice(0, limit).replace(/-+$/g, "") || "product").slice(0, limit);
}

async function availableLegacyId(client, storeId, base) {
  let suffix = 1;
  while (suffix <= 100000) {
    const suffixText = suffix === 1 ? "" : "-" + suffix;
    const room = Math.max(1, 120 - suffixText.length);
    const stem = base.slice(0, room).replace(/-+$/g, "") || "product";
    const candidate = stem + suffixText;
    const existing = await client.query(
      "SELECT 1 FROM public.products WHERE store_id=$1 AND legacy_id=$2 LIMIT 1",
      [storeId, candidate]
    );
    if (!existing.rowCount) return candidate;
    suffix += 1;
  }
  throw Object.assign(new Error("Не удалось сгенерировать ID товара"), { status: 500 });
}

function metadataObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function homeConfig(metadata) {
  const meta = metadataObject(metadata);
  const homeSections = Array.isArray(meta.homeSections)
    ? [...new Set(meta.homeSections.filter((section) => HOME_SECTIONS.includes(section)))]
    : null;
  const rawOrder = meta.homeOrder;
  const order = rawOrder === null || rawOrder === undefined || rawOrder === "" ? null : Number(rawOrder);
  return {
    homeSections,
    homeOrder: Number.isInteger(order) && order >= 0 ? order : null
  };
}

function publicProduct(row) {
  const price = Number(row.base_price_minor) / 100;
  const oldPrice = row.compare_at_price_minor == null ? null : Number(row.compare_at_price_minor) / 100;
  const home = homeConfig(row.metadata);
  const images = Array.isArray(row.images) ? row.images : [];
  const primaryImage = images.find((image) => image && image.isPrimary) || images[0] || null;
  return {
    id: row.legacy_id || row.id,
    name: row.name_ru,
    nameKz: row.name_kk || "",
    category: row.category_ru,
    categoryKz: row.category_kk || row.category_ru || "",
    price,
    oldPrice,
    badge: row.badge_code || "",
    image: row.image_path || (primaryImage && primaryImage.url) || "",
    images,
    color: row.package_label || "",
    description: row.description_ru || "",
    descriptionKz: row.description_kk || "",
    details: Array.isArray(row.details) ? row.details : [],
    detailsKz: Array.isArray(row.details_kk) ? row.details_kk : [],
    sizes: [],
    homeSections: home.homeSections,
    homeOrder: home.homeOrder
  };
}

function adminProduct(row) {
  return {
    ...publicProduct(row),
    status: row.status,
    categoryCode: row.category_code,
    updatedAt: row.updated_at,
    saleUnit: row.sale_unit || "",
    unitLabel: row.unit_label || ""
  };
}

function publicCategory(row) {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    sortOrder: Number(row.sort_order),
    showOnHome: Boolean(row.show_on_home),
    activeProducts: Number(row.active_products)
  };
}

function adminCategory(row) {
  return { ...publicCategory(row), isActive: Boolean(row.is_active) };
}

const SELECT_COLUMNS = `
  p.id, p.legacy_id, p.status, p.package_label, p.base_price_minor,
  p.compare_at_price_minor, p.badge_code, p.metadata, p.updated_at, p.sale_unit,
  (SELECT v.unit_label
     FROM public.product_variants v
    WHERE v.product_id=p.id AND v.store_id=p.store_id AND v.is_default
    LIMIT 1) AS unit_label,
  pt.name AS name_ru, pt.description AS description_ru, pt.details,
  ptk.name AS name_kk, ptk.description AS description_kk, ptk.details AS details_kk,
  ct.name AS category_ru, c.code AS category_code, ctk.name AS category_kk,
  pi.storage_key AS image_path,
  COALESCE((
    SELECT jsonb_agg(
      jsonb_build_object(
        'id', pimg.id,
        'url', pimg.storage_key,
        'alt', COALESCE(pimg.alt_text, ''),
        'isPrimary', pimg.is_primary,
        'sortOrder', pimg.sort_order
      )
      ORDER BY pimg.is_primary DESC, pimg.sort_order ASC, pimg.created_at ASC, pimg.id ASC
    )
      FROM public.product_images pimg
     WHERE pimg.product_id = p.id
  ), '[]'::jsonb) AS images
`;

const CATEGORY_SELECT = `
  c.id, c.code, c.sort_order, c.show_on_home, c.is_active,
  COALESCE(ct.name, c.code) AS name,
  (SELECT count(*)::int
     FROM public.products p
    WHERE p.store_id = c.store_id
      AND p.category_id = c.id
      AND p.status = 'active') AS active_products
`;

async function listPublic(storeId) {
  const result = await getPool().query(
    `SELECT ${SELECT_COLUMNS}
       FROM public.products p
       JOIN public.product_translations pt
         ON pt.product_id=p.id AND pt.store_id=p.store_id AND pt.locale='ru'
       LEFT JOIN public.product_translations ptk
         ON ptk.product_id=p.id AND ptk.store_id=p.store_id AND ptk.locale='kk'
       JOIN public.categories c
         ON c.id=p.category_id AND c.store_id=p.store_id
       JOIN public.category_translations ct
         ON ct.category_id=c.id AND ct.store_id=c.store_id AND ct.locale='ru'
       LEFT JOIN public.category_translations ctk
         ON ctk.category_id=c.id AND ctk.store_id=c.store_id AND ctk.locale='kk'
       LEFT JOIN public.product_images pi
         ON pi.product_id=p.id AND pi.is_primary
      WHERE p.store_id=$1 AND p.status='active' AND c.is_active
      ORDER BY c.sort_order ASC, p.created_at ASC, p.legacy_id ASC`,
    [storeId]
  );
  return result.rows.map(publicProduct);
}

async function listAdmin(storeId) {
  const result = await getPool().query(
    `SELECT ${SELECT_COLUMNS}
       FROM public.products p
       JOIN public.product_translations pt
         ON pt.product_id=p.id AND pt.store_id=p.store_id AND pt.locale='ru'
       LEFT JOIN public.product_translations ptk
         ON ptk.product_id=p.id AND ptk.store_id=p.store_id AND ptk.locale='kk'
       JOIN public.categories c
         ON c.id=p.category_id AND c.store_id=p.store_id
       JOIN public.category_translations ct
         ON ct.category_id=c.id AND ct.store_id=c.store_id AND ct.locale='ru'
       LEFT JOIN public.category_translations ctk
         ON ctk.category_id=c.id AND ctk.store_id=c.store_id AND ctk.locale='kk'
       LEFT JOIN public.product_images pi
         ON pi.product_id=p.id AND pi.is_primary
      WHERE p.store_id=$1
      ORDER BY c.sort_order ASC, p.created_at ASC, p.legacy_id ASC`,
    [storeId]
  );
  return result.rows.map(adminProduct);
}

async function listPublicCategories(storeId) {
  const result = await getPool().query(
    `SELECT ${CATEGORY_SELECT}
       FROM public.categories c
       LEFT JOIN public.category_translations ct
         ON ct.category_id=c.id AND ct.store_id=c.store_id AND ct.locale='ru'
      WHERE c.store_id=$1 AND c.is_active
      ORDER BY c.sort_order ASC, COALESCE(ct.name, c.code) ASC, c.id ASC`,
    [storeId]
  );
  return result.rows.map(publicCategory);
}

async function listAdminCategories(storeId) {
  const result = await getPool().query(
    `SELECT ${CATEGORY_SELECT}
       FROM public.categories c
       LEFT JOIN public.category_translations ct
         ON ct.category_id=c.id AND ct.store_id=c.store_id AND ct.locale='ru'
      WHERE c.store_id=$1
      ORDER BY c.sort_order ASC, COALESCE(ct.name, c.code) ASC, c.id ASC`,
    [storeId]
  );
  return result.rows.map(adminCategory);
}

function normalizeCategoryName(value) {
  const name = text(value, 120);
  if (name.length < 2) throw Object.assign(new Error("Укажите название категории"), { status: 400 });
  return name;
}

function normalizeCategorySortOrder(value) {
  const order = Number(value);
  if (!Number.isInteger(order) || order < 0 || order > 999999) {
    throw Object.assign(new Error("Некорректный порядок категории"), { status: 400 });
  }
  return order;
}

function normalizeCategoryBoolean(value, message) {
  if (typeof value !== "boolean") throw Object.assign(new Error(message), { status: 400 });
  return value;
}

function categorySortProvided(value) {
  return value !== undefined && value !== null && value !== "";
}

async function categoryNameExists(client, storeId, name, excludeId = null) {
  const result = await client.query(
    `SELECT 1
       FROM public.categories c
       JOIN public.category_translations ct
         ON ct.category_id=c.id AND ct.store_id=c.store_id AND ct.locale='ru'
      WHERE c.store_id=$1
        AND lower(ct.name)=lower($2)
        AND ($3::uuid IS NULL OR c.id <> $3::uuid)
      LIMIT 1`,
    [storeId, name, excludeId]
  );
  return result.rowCount > 0;
}

async function createCategory(storeId, body = {}) {
  if (!body || typeof body !== "object") throw Object.assign(new Error("Некорректное тело"), { status: 400 });
  const name = normalizeCategoryName(body.name);
  const showOnHome = body.showOnHome === undefined
    ? true : normalizeCategoryBoolean(body.showOnHome, "Некорректное значение показа на главной");
  const isActive = body.isActive === undefined
    ? true : normalizeCategoryBoolean(body.isActive, "Некорректное значение активности");
  const id = crypto.randomUUID();
  const code = `cat-${id}`;
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    if (await categoryNameExists(client, storeId, name)) {
      throw Object.assign(new Error("Категория с таким названием уже существует"), { status: 409 });
    }
    let sortOrder;
    if (categorySortProvided(body.sortOrder)) sortOrder = normalizeCategorySortOrder(body.sortOrder);
    else {
      const next = await client.query(
        "SELECT COALESCE(MAX(sort_order), -1) + 1 AS next FROM public.categories WHERE store_id=$1",
        [storeId]
      );
      sortOrder = Number(next.rows[0].next);
    }
    await client.query(
      `INSERT INTO public.categories(id, store_id, code, sort_order, is_active, show_on_home)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [id, storeId, code, sortOrder, isActive, showOnHome]
    );
    await client.query(
      `INSERT INTO public.category_translations(category_id, store_id, locale, name, slug)
       VALUES ($1,$2,'ru',$3,$4),($1,$2,'kk',$3,$4)`,
      [id, storeId, name, code]
    );
    await client.query("COMMIT");
    const categories = await listAdminCategories(storeId);
    return { category: categories.find((item) => item.id === id), categories };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function updateCategory(storeId, id, body = {}) {
  if (!body || typeof body !== "object") throw Object.assign(new Error("Некорректное тело"), { status: 400 });
  const name = body.name === undefined ? null : normalizeCategoryName(body.name);
  const sortOrder = categorySortProvided(body.sortOrder) ? normalizeCategorySortOrder(body.sortOrder) : null;
  const showOnHome = body.showOnHome === undefined
    ? null : normalizeCategoryBoolean(body.showOnHome, "Некорректное значение показа на главной");
  const isActive = body.isActive === undefined
    ? null : normalizeCategoryBoolean(body.isActive, "Некорректное значение активности");
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    const current = await client.query(
      `SELECT c.id, c.sort_order, c.show_on_home, c.is_active
         FROM public.categories c
        WHERE c.store_id=$1 AND c.id=$2
        FOR UPDATE`,
      [storeId, id]
    );
    if (!current.rows[0]) throw Object.assign(new Error("Категория не найдена"), { status: 404 });
    if (name !== null && await categoryNameExists(client, storeId, name, id)) {
      throw Object.assign(new Error("Категория с таким названием уже существует"), { status: 409 });
    }
    const nextSort = sortOrder === null ? Number(current.rows[0].sort_order) : sortOrder;
    const nextShow = showOnHome === null ? Boolean(current.rows[0].show_on_home) : showOnHome;
    const nextActive = isActive === null ? Boolean(current.rows[0].is_active) : isActive;
    await client.query(
      `UPDATE public.categories
          SET sort_order=$3, show_on_home=$4, is_active=$5, updated_at=now()
        WHERE store_id=$1 AND id=$2`,
      [storeId, id, nextSort, nextShow, nextActive]
    );
    if (name !== null) {
      await client.query(
        `UPDATE public.category_translations
            SET name=$3
          WHERE category_id=$1 AND store_id=$2 AND locale='ru'`,
        [id, storeId, name]
      );
    }
    await client.query("COMMIT");
    const categories = await listAdminCategories(storeId);
    return { category: categories.find((item) => item.id === id), categories };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function categoryFor(storeId, category, options = {}) {
  const value = text(category, 120);
  if (!value) throw Object.assign(new Error("Укажите категорию"), { status: 400 });
  const allowInactive = Boolean(options && options.allowInactive);
  const result = await getPool().query(
    `SELECT c.id, ct.name
       FROM public.categories c
       JOIN public.category_translations ct
         ON ct.category_id=c.id AND ct.store_id=c.store_id AND ct.locale='ru'
      WHERE c.store_id=$1 AND ($3::boolean OR c.is_active) AND (c.code=$2 OR ct.name=$2)
      LIMIT 1`,
    [storeId, value, allowInactive]
  );
  if (!result.rows[0]) throw Object.assign(new Error("Категория не найдена"), { status: 400 });
  return result.rows[0];
}

function imagePath(value) {
  const input = text(value, 500).replace(/\\/g, "/");
  if (!input) return null;
  if (input.includes("..") || input.startsWith("//") || /^[a-z]+:/i.test(input)) {
    throw Object.assign(new Error("Некорректный путь изображения"), { status: 400 });
  }
  const relative = input.replace(/^\/+/, "");
  if (!/^(assets\/img|assets\/uploads|uploads)\//.test(relative)) {
    throw Object.assign(new Error("Некорректный путь изображения"), { status: 400 });
  }
  const uploadStorage = relative.startsWith("uploads/") ? storageModule.getConfiguredStorage() : null;
  if (relative.startsWith("uploads/") && !uploadStorage) {
    throw Object.assign(new Error("Хранилище не настроено"), { status: 503, code: "STORAGE_UNAVAILABLE" });
  }
  const base = uploadStorage ? uploadStorage.uploadsDir : ROOT;
  const diskPath = uploadStorage
    ? uploadStorage.resolve(relative)
    : path.join(base, relative);
  const root = uploadStorage ? uploadStorage.uploadsDir : ROOT;
  const resolved = path.resolve(diskPath);
  if (!resolved.startsWith(path.resolve(root) + path.sep)) {
    throw Object.assign(new Error("Некорректный путь изображения"), { status: 400 });
  }
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
    throw Object.assign(new Error("Изображение не найдено"), { status: 400 });
  }
  return { relative, diskPath: resolved };
}

function imageInfo(image) {
  if (!image) return null;
  const buffer = fs.readFileSync(image.diskPath);
  if (buffer.length > Number(process.env.MAX_IMAGE_BYTES || 8 * 1024 * 1024)) {
    throw Object.assign(new Error("Файл изображения слишком большой"), { status: 413 });
  }
  const mime = image.diskPath.endsWith(".png") ? "image/png"
    : image.diskPath.endsWith(".webp") ? "image/webp"
    : "image/jpeg";
  const magic = mime === "image/png"
    ? buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    : mime === "image/webp"
      ? buffer.subarray(0, 4).toString() === "RIFF" && buffer.subarray(8, 12).toString() === "WEBP"
      : buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  if (!magic) throw Object.assign(new Error("Файл не является JPG/PNG/WebP"), { status: 400 });
  return {
    storageKey: image.relative,
    mime,
    byteSize: buffer.length,
    checksum: crypto.createHash("sha256").update(buffer).digest("hex")
  };
}

function normalizeHomeSections(value) {
  if (value === null) return null;
  if (!Array.isArray(value)) {
    throw Object.assign(new Error("Некорректные блоки главной страницы"), { status: 400 });
  }
  const sections = [];
  for (const raw of value) {
    const section = text(raw, 40);
    if (!HOME_SECTIONS.includes(section)) {
      throw Object.assign(new Error("Некорректный блок главной страницы"), { status: 400 });
    }
    if (!sections.includes(section)) sections.push(section);
  }
  return sections;
}

function normalizeHomeOrder(value) {
  if (value === null || value === "") return null;
  const order = Number(value);
  if (!Number.isInteger(order) || order < 0 || order > 999999) {
    throw Object.assign(new Error("Некорректный порядок отображения"), { status: 400 });
  }
  return order;
}

function normalizeImageList(value) {
  if (value === undefined) return null;
  if (value === null) return [];
  if (!Array.isArray(value)) throw Object.assign(new Error("Некорректный список изображений"), { status: 400 });
  if (value.length > 20) throw Object.assign(new Error("Слишком много изображений"), { status: 400 });
  const result = [];
  const seen = new Set();
  for (const item of value) {
    const raw = typeof item === "string" ? item : (item && typeof item === "object" ? (item.image || item.url || "") : "");
    const parsed = imagePath(raw);
    if (!parsed) throw Object.assign(new Error("Некорректный путь изображения"), { status: 400 });
    if (seen.has(parsed.relative)) continue;
    seen.add(parsed.relative);
    result.push(parsed);
  }
  return result;
}

function normalizeInput(body) {
  if (!body || typeof body !== "object") throw Object.assign(new Error("Некорректное тело"), { status: 400 });
  const name = text(body.name, 200);
  const category = text(body.category, 120);
  const description = text(body.description, 4000);
  const details = Array.isArray(body.details)
    ? body.details.map((item) => text(item, 300)).filter(Boolean).slice(0, 30)
    : [];
  const badge = text(body.badge, 40);
  const color = text(body.color || body.unit || body.packageLabel, 80);
  const saleUnit = normalizeSaleUnit(body.saleUnit !== undefined ? body.saleUnit : body.sale_unit);
  const unitLabel = normalizeUnitLabel(body.unitLabel !== undefined ? body.unitLabel : body.unit_label);
  if (saleUnit && unitLabel && SALE_UNIT_LABELS[saleUnit] !== unitLabel) {
    throw Object.assign(new Error("Единица учёта не соответствует единице продажи"), { status: 400, code: "UNIT_LABEL_MISMATCH" });
  }
  const parsedImages = normalizeImageList(body.images);
  const image = imagePath(body.image) || (parsedImages && parsedImages[0]) || null;
  const status = ["active", "draft", "archived"].includes(body.status) ? body.status : null;
  const homeSections = Object.prototype.hasOwnProperty.call(body, "homeSections")
    ? normalizeHomeSections(body.homeSections) : undefined;
  const homeOrder = Object.prototype.hasOwnProperty.call(body, "homeOrder")
    ? normalizeHomeOrder(body.homeOrder) : undefined;
  if (!name) throw Object.assign(new Error("Укажите название"), { status: 400 });
  if (!category) throw Object.assign(new Error("Укажите категорию"), { status: 400 });
  if (body.price === undefined || body.price === null || body.price === "") {
    throw Object.assign(new Error("Укажите цену"), { status: 400 });
  }
  const priceMinor = moneyToMinor(body.price);
  const oldPriceMinor = body.oldPrice === undefined || body.oldPrice === null || body.oldPrice === ""
    ? null : moneyToMinor(body.oldPrice);
  if (oldPriceMinor !== null && oldPriceMinor < priceMinor) {
    throw Object.assign(new Error("Старая цена не может быть меньше текущей"), { status: 400 });
  }
  return { name, category, description, details, badge, color, saleUnit, unitLabel, image, images: parsedImages, status, priceMinor, oldPriceMinor, homeSections, homeOrder };
}

/*
 * Product unit contract:
 * - create requires saleUnit: piece | kilogram | litre | package;
 * - unitLabel is optional and, when omitted, is derived from saleUnit;
 * - update may omit both fields to preserve the stored pair;
 * - unknown or mismatched unit values are rejected; no implicit piece/default.
 */
async function upsert(storeId, body, legacyIdOverride) {
  const data = normalizeInput(body);
  const expectedVersion = expectedUpdatedAtTime(body && body.expectedUpdatedAt);
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    const explicitId = text(legacyIdOverride || body.id || body.legacyId || "", 120);
    const autoGenerated = !explicitId;
    let legacyId = explicitId;
    if (autoGenerated) {
      const base = slugifyProductId(data.name);
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", ["nissomarket:product-id:" + storeId + ":" + base]);
      legacyId = await availableLegacyId(client, storeId, base);
    }
    if (!legacyId) throw Object.assign(new Error("Укажите ID товара"), { status: 400 });
    const existing = autoGenerated
      ? { rows: [] }
      : await client.query(
        `SELECT p.id, p.metadata, p.status, p.updated_at, p.sale_unit,
                (SELECT v.unit_label
                   FROM public.product_variants v
                  WHERE v.product_id=p.id AND v.store_id=p.store_id AND v.is_default
                  LIMIT 1) AS unit_label
           FROM public.products p
          WHERE p.store_id=$1 AND p.legacy_id=$2
          FOR UPDATE`,
        [storeId, legacyId]
      );
    if (expectedVersion !== null) {
      if (!existing.rows[0]) throw productVersionConflict();
      if (new Date(existing.rows[0].updated_at).getTime() !== expectedVersion) {
        throw productVersionConflict();
      }
    }
    const category = await categoryFor(storeId, data.category, { allowInactive: Boolean(existing.rows[0]) });
    const status = data.status || (existing.rows[0] ? existing.rows[0].status : "active");
    const metadata = metadataObject(existing.rows[0] ? existing.rows[0].metadata : null);
    if (data.homeSections !== undefined) {
      if (data.homeSections === null) delete metadata.homeSections;
      else metadata.homeSections = data.homeSections;
    }
    if (data.homeOrder !== undefined) {
      if (data.homeOrder === null) delete metadata.homeOrder;
      else metadata.homeOrder = data.homeOrder;
    }
    const currentProduct = existing.rows[0] || null;
    const resolvedSaleUnit = data.saleUnit !== undefined ? data.saleUnit : (currentProduct ? currentProduct.sale_unit : undefined);
    if (!resolvedSaleUnit) {
      throw Object.assign(new Error("Укажите единицу продажи"), { status: 400, code: "SALE_UNIT_REQUIRED" });
    }
    if (!Object.prototype.hasOwnProperty.call(SALE_UNIT_LABELS, resolvedSaleUnit)) {
      throw Object.assign(new Error("Некорректная единица продажи"), { status: 400, code: "INVALID_SALE_UNIT" });
    }
    let resolvedUnitLabel;
    if (data.unitLabel !== undefined) {
      if (data.unitLabel !== SALE_UNIT_LABELS[resolvedSaleUnit]) {
        throw Object.assign(new Error("Единица учёта не соответствует единице продажи"), { status: 400, code: "UNIT_LABEL_MISMATCH" });
      }
      resolvedUnitLabel = data.unitLabel;
    } else if (data.saleUnit !== undefined || !currentProduct || !currentProduct.unit_label) {
      resolvedUnitLabel = SALE_UNIT_LABELS[resolvedSaleUnit];
    } else {
      resolvedUnitLabel = currentProduct.unit_label;
    }
    let productId;
    if (existing.rows[0]) {
      productId = existing.rows[0].id;
      await client.query(
        `UPDATE public.products SET category_id=$3, status=$4, package_label=$5,
          base_price_minor=$6, compare_at_price_minor=$7, badge_code=$8, metadata=$9,
          sale_unit=$10, updated_at=now()
         WHERE id=$1 AND store_id=$2`,
        [productId, storeId, category.id, status, data.color, data.priceMinor, data.oldPriceMinor, data.badge, JSON.stringify(metadata), resolvedSaleUnit]
      );
    } else {
      const inserted = await client.query(
        `INSERT INTO public.products(store_id, category_id, legacy_id, status, sale_unit, package_label,
          base_price_minor, compare_at_price_minor, currency, badge_code, metadata)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'KZT',$9,$10::jsonb)
         RETURNING id`,
        [storeId, category.id, legacyId, status, resolvedSaleUnit, data.color, data.priceMinor, data.oldPriceMinor, data.badge, JSON.stringify(metadata)]
      );
      productId = inserted.rows[0].id;
    }
    await client.query(
      `INSERT INTO public.product_translations(product_id, store_id, locale, name, slug, description, details)
       VALUES ($1,$2,'ru',$3,$4,$5,$6::jsonb)
       ON CONFLICT (product_id, locale) DO UPDATE SET
         name=EXCLUDED.name, slug=EXCLUDED.slug, description=EXCLUDED.description, details=EXCLUDED.details`,
      [productId, storeId, data.name, legacyId, data.description, JSON.stringify(data.details)]
    );
    await client.query(
      `INSERT INTO public.product_variants(store_id, product_id, variant_key, size_label, sku,
        price_minor, compare_at_price_minor, unit_label, is_default, is_active)
       VALUES ($1,$2,'default',$3,$4,$5,$6,$7,true,true)
       ON CONFLICT (product_id, variant_key) DO UPDATE SET
         size_label=EXCLUDED.size_label, price_minor=EXCLUDED.price_minor,
         compare_at_price_minor=EXCLUDED.compare_at_price_minor,
         unit_label=EXCLUDED.unit_label, is_active=true`,
      [storeId, productId, data.color, "LEGACY-" + legacyId, data.priceMinor, data.oldPriceMinor, resolvedUnitLabel]
    );
    if (data.image) {
      const info = imageInfo(data.image);
      const position = await client.query(
        "SELECT COALESCE(MAX(sort_order), -1) + 1 AS next FROM public.product_images WHERE product_id=$1",
        [productId]
      );
      await client.query("UPDATE public.product_images SET is_primary=false WHERE product_id=$1", [productId]);
      await client.query(
        `INSERT INTO public.product_images(product_id, storage_key, alt_text, mime_type, byte_size, checksum_sha256, sort_order, is_primary)
         VALUES ($1,$2,$3,$4,$5,$6,$7,true)
         ON CONFLICT (storage_key) DO UPDATE SET product_id=EXCLUDED.product_id, alt_text=EXCLUDED.alt_text,
           mime_type=EXCLUDED.mime_type, byte_size=EXCLUDED.byte_size, checksum_sha256=EXCLUDED.checksum_sha256,
           sort_order=EXCLUDED.sort_order, is_primary=true`,
        [productId, info.storageKey, data.name, info.mime, info.byteSize, info.checksum, position.rows[0].next]
      );
    }
    if (Array.isArray(data.images) && data.images.length) {
      const existingImages = await client.query(
        "SELECT storage_key, sort_order FROM public.product_images WHERE product_id=$1",
        [productId]
      );
      const existingKeys = new Set(existingImages.rows.map((row) => row.storage_key));
      let nextSort = existingImages.rows.reduce((max, row) => Math.max(max, Number(row.sort_order)), -1) + 1;
      for (const image of data.images) {
        if (data.image && image.relative === data.image.relative) continue;
        if (existingKeys.has(image.relative)) continue;
        const info = imageInfo(image);
        await client.query(
          `INSERT INTO public.product_images(product_id, storage_key, alt_text, mime_type, byte_size, checksum_sha256, sort_order, is_primary)
           VALUES ($1,$2,$3,$4,$5,$6,$7,false)`,
          [productId, info.storageKey, data.name, info.mime, info.byteSize, info.checksum, nextSort]
        );
        existingKeys.add(image.relative);
        nextSort += 1;
      }
    }
    await client.query("COMMIT");
    return { id: legacyId, internalId: productId };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

const MAX_PRODUCT_IMAGES = 20;

function productImagePayload(row) {
  return {
    id: row.id,
    url: row.storage_key,
    alt: row.alt_text || "",
    isPrimary: Boolean(row.is_primary),
    sortOrder: Number(row.sort_order)
  };
}

async function productImageState(client, productId) {
  const result = await client.query(
    `SELECT id, storage_key, alt_text, is_primary, sort_order
       FROM public.product_images
      WHERE product_id=$1
      ORDER BY is_primary DESC, sort_order ASC, created_at ASC, id ASC`,
    [productId]
  );
  const images = result.rows.map(productImagePayload);
  return {
    images,
    image: (images.find((image) => image.isPrimary) || images[0] || {}).url || ""
  };
}

async function productForImageAdmin(client, storeId, legacyId, lock = false) {
  const result = await client.query(
    `SELECT p.id, p.legacy_id, pt.name AS name_ru
       FROM public.products p
       LEFT JOIN public.product_translations pt
         ON pt.product_id=p.id AND pt.store_id=p.store_id AND pt.locale='ru'
      WHERE p.store_id=$1 AND p.legacy_id=$2
      ${lock ? "FOR UPDATE OF p" : ""}`,
    [storeId, legacyId]
  );
  if (!result.rowCount) throw Object.assign(new Error("Товар не найден"), { status: 404, code: "PRODUCT_NOT_FOUND" });
  return result.rows[0];
}

async function addProductImage(storeId, legacyId, body) {
  const parsed = imagePath(body && body.image);
  if (!parsed) throw Object.assign(new Error("Укажите изображение"), { status: 400, code: "IMAGE_REQUIRED" });
  const info = imageInfo(parsed);
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    const product = await productForImageAdmin(client, storeId, legacyId, true);
    const alt = text(body && body.alt, 200) || product.name_ru || product.legacy_id || "";
    const makePrimary = body && body.isPrimary === true;
    const existing = await client.query(
      "SELECT id, product_id FROM public.product_images WHERE storage_key=$1 FOR UPDATE",
      [info.storageKey]
    );
    if (existing.rows[0]) {
      if (existing.rows[0].product_id !== product.id) {
        throw Object.assign(new Error("Изображение уже используется другим товаром"), { status: 409, code: "IMAGE_CONFLICT" });
      }
      if (makePrimary) {
        await client.query("UPDATE public.product_images SET is_primary=false WHERE product_id=$1", [product.id]);
        await client.query("UPDATE public.product_images SET is_primary=true WHERE id=$1 AND product_id=$2", [existing.rows[0].id, product.id]);
      }
      await client.query("UPDATE public.product_images SET alt_text=$1 WHERE id=$2", [alt, existing.rows[0].id]);
      const state = await productImageState(client, product.id);
      await client.query("COMMIT");
      return state;
    }
    const aggregate = await client.query(
      "SELECT count(*)::int AS count, count(*) FILTER (WHERE is_primary)::int AS primary_count, COALESCE(MAX(sort_order), -1) AS max_sort FROM public.product_images WHERE product_id=$1",
      [product.id]
    );
    if (aggregate.rows[0].count >= MAX_PRODUCT_IMAGES) {
      throw Object.assign(new Error("Слишком много изображений"), { status: 400, code: "TOO_MANY_IMAGES" });
    }
    const shouldBePrimary = makePrimary || aggregate.rows[0].primary_count === 0;
    if (shouldBePrimary) {
      await client.query("UPDATE public.product_images SET is_primary=false WHERE product_id=$1", [product.id]);
    }
    await client.query(
      `INSERT INTO public.product_images(product_id, storage_key, alt_text, mime_type, byte_size, checksum_sha256, sort_order, is_primary)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [product.id, info.storageKey, alt, info.mime, info.byteSize, info.checksum, Number(aggregate.rows[0].max_sort) + 1, shouldBePrimary]
    );
    const state = await productImageState(client, product.id);
    await client.query("COMMIT");
    return state;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function setPrimaryProductImage(storeId, legacyId, imageId) {
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    const product = await productForImageAdmin(client, storeId, legacyId, true);
    const image = await client.query(
      "SELECT id FROM public.product_images WHERE id=$1 AND product_id=$2 FOR UPDATE",
      [imageId, product.id]
    );
    if (!image.rowCount) throw Object.assign(new Error("Фото не найдено"), { status: 404, code: "IMAGE_NOT_FOUND" });
    await client.query("UPDATE public.product_images SET is_primary=false WHERE product_id=$1", [product.id]);
    await client.query("UPDATE public.product_images SET is_primary=true WHERE id=$1 AND product_id=$2", [imageId, product.id]);
    const state = await productImageState(client, product.id);
    await client.query("COMMIT");
    return state;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function reorderProductImages(storeId, legacyId, imageIds) {
  if (!Array.isArray(imageIds)) throw Object.assign(new Error("Некорректный порядок изображений"), { status: 400, code: "INVALID_IMAGE_ORDER" });
  const normalized = imageIds.map((id) => String(id == null ? "" : id).trim()).filter(Boolean);
  if (normalized.length !== new Set(normalized).size) {
    throw Object.assign(new Error("Некорректный порядок изображений"), { status: 400, code: "INVALID_IMAGE_ORDER" });
  }
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    const product = await productForImageAdmin(client, storeId, legacyId, true);
    const rows = await client.query(
      "SELECT id, sort_order FROM public.product_images WHERE product_id=$1 FOR UPDATE",
      [product.id]
    );
    const existing = new Set(rows.rows.map((row) => row.id));
    if (normalized.length !== existing.size || normalized.some((id) => !existing.has(id))) {
      throw Object.assign(new Error("Некорректный порядок изображений"), { status: 400, code: "INVALID_IMAGE_ORDER" });
    }
    if (rows.rows.length) {
      await client.query("UPDATE public.product_images SET sort_order = sort_order + 1000000 WHERE product_id=$1", [product.id]);
      for (let index = 0; index < normalized.length; index += 1) {
        await client.query(
          "UPDATE public.product_images SET sort_order=$1 WHERE id=$2 AND product_id=$3",
          [index, normalized[index], product.id]
        );
      }
    }
    const state = await productImageState(client, product.id);
    await client.query("COMMIT");
    return state;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function deleteProductImage(storeId, legacyId, imageId) {
  const client = await getPool().connect();
  let removedStorageKey = null;
  try {
    await client.query("BEGIN");
    const product = await productForImageAdmin(client, storeId, legacyId, true);
    const image = await client.query(
      "SELECT id, storage_key, is_primary FROM public.product_images WHERE id=$1 AND product_id=$2 FOR UPDATE",
      [imageId, product.id]
    );
    if (!image.rowCount) throw Object.assign(new Error("Фото не найдено"), { status: 404, code: "IMAGE_NOT_FOUND" });
    removedStorageKey = image.rows[0].storage_key;
    await client.query("DELETE FROM public.product_images WHERE id=$1 AND product_id=$2", [imageId, product.id]);
    if (image.rows[0].is_primary) {
      const next = await client.query(
        "SELECT id FROM public.product_images WHERE product_id=$1 ORDER BY sort_order ASC, created_at ASC, id ASC LIMIT 1 FOR UPDATE",
        [product.id]
      );
      if (next.rows[0]) {
        await client.query("UPDATE public.product_images SET is_primary=true WHERE id=$1 AND product_id=$2", [next.rows[0].id, product.id]);
      }
    }
    const state = await productImageState(client, product.id);
    await client.query("COMMIT");
    if (removedStorageKey && removedStorageKey.startsWith("uploads/")) {
      const storage = storageModule.getConfiguredStorage();
      if (storage) {
        try { storage.delete(removedStorageKey); } catch { /* best-effort orphan cleanup */ }
      }
    }
    return state;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function archive(storeId, legacyId) {
  const result = await getPool().query(
    "UPDATE public.products SET status='archived', updated_at=now() WHERE store_id=$1 AND legacy_id=$2 RETURNING id",
    [storeId, legacyId]
  );
  if (!result.rowCount) throw Object.assign(new Error("Товар не найден"), { status: 404 });
  return true;
}

async function close() { if (pool) await pool.end(); }

module.exports = {
  ping, poolStats, listPublic, listAdmin, listPublicCategories, listAdminCategories,
  createCategory, updateCategory, upsert, archive, close, imagePath, imageInfo, normalizeInput,
  addProductImage, setPrimaryProductImage, reorderProductImages, deleteProductImage,
  categoryFor, publicProduct, adminProduct, moneyToMinor, slugifyProductId, transliterateCyrillic,
  SALE_UNIT_LABELS
};
