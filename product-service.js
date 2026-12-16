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

function publicProduct(row) {
  const price = Number(row.base_price_minor) / 100;
  const oldPrice = row.compare_at_price_minor == null ? null : Number(row.compare_at_price_minor) / 100;
  return {
    id: row.legacy_id || row.id,
    name: row.name_ru,
    category: row.category_ru,
    price,
    oldPrice,
    badge: row.badge_code || "",
    image: row.image_path || "",
    color: row.package_label || "",
    description: row.description_ru || "",
    details: Array.isArray(row.details) ? row.details : [],
    sizes: []
  };
}

function adminProduct(row) {
  return {
    ...publicProduct(row),
    status: row.status,
    categoryCode: row.category_code,
    updatedAt: row.updated_at
  };
}

const SELECT_COLUMNS = `
  p.id, p.legacy_id, p.status, p.package_label, p.base_price_minor,
  p.compare_at_price_minor, p.badge_code, p.updated_at,
  pt.name AS name_ru, pt.description AS description_ru, pt.details,
  ct.name AS category_ru, c.code AS category_code,
  pi.storage_key AS image_path
`;

async function listPublic(storeId) {
  const result = await getPool().query(
    `SELECT ${SELECT_COLUMNS}
       FROM public.products p
       JOIN public.product_translations pt
         ON pt.product_id=p.id AND pt.store_id=p.store_id AND pt.locale='ru'
       JOIN public.categories c
         ON c.id=p.category_id AND c.store_id=p.store_id
       JOIN public.category_translations ct
         ON ct.category_id=c.id AND ct.store_id=c.store_id AND ct.locale='ru'
       LEFT JOIN public.product_images pi
         ON pi.product_id=p.id AND pi.is_primary
      WHERE p.store_id=$1 AND p.status='active'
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
       JOIN public.categories c
         ON c.id=p.category_id AND c.store_id=p.store_id
       JOIN public.category_translations ct
         ON ct.category_id=c.id AND ct.store_id=c.store_id AND ct.locale='ru'
       LEFT JOIN public.product_images pi
         ON pi.product_id=p.id AND pi.is_primary
      WHERE p.store_id=$1
      ORDER BY c.sort_order ASC, p.created_at ASC, p.legacy_id ASC`,
    [storeId]
  );
  return result.rows.map(adminProduct);
}

async function categoryFor(storeId, category) {
  const value = text(category, 120);
  if (!value) throw Object.assign(new Error("Укажите категорию"), { status: 400 });
  const result = await getPool().query(
    `SELECT c.id, ct.name
       FROM public.categories c
       JOIN public.category_translations ct
         ON ct.category_id=c.id AND ct.store_id=c.store_id AND ct.locale='ru'
      WHERE c.store_id=$1 AND c.is_active AND (c.code=$2 OR ct.name=$2)
      LIMIT 1`,
    [storeId, value]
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
  const image = imagePath(body.image);
  const status = ["active", "draft", "archived"].includes(body.status) ? body.status : "active";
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
  return { name, category, description, details, badge, color, image, status, priceMinor, oldPriceMinor };
}

async function upsert(storeId, body, legacyIdOverride) {
  const data = normalizeInput(body);
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    const category = await categoryFor(storeId, data.category);
    const legacyId = text(legacyIdOverride || body.id || body.legacyId || data.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, ""), 120);
    if (!legacyId) throw Object.assign(new Error("Укажите ID товара"), { status: 400 });
    const existing = await client.query(
      "SELECT id FROM public.products WHERE store_id=$1 AND legacy_id=$2 FOR UPDATE",
      [storeId, legacyId]
    );
    let productId;
    if (existing.rows[0]) {
      productId = existing.rows[0].id;
      await client.query(
        `UPDATE public.products SET category_id=$3, status=$4, package_label=$5,
          base_price_minor=$6, compare_at_price_minor=$7, badge_code=$8, updated_at=now()
         WHERE id=$1 AND store_id=$2`,
        [productId, storeId, category.id, data.status, data.color, data.priceMinor, data.oldPriceMinor, data.badge]
      );
    } else {
      const inserted = await client.query(
        `INSERT INTO public.products(store_id, category_id, legacy_id, status, sale_unit, package_label,
          base_price_minor, compare_at_price_minor, currency, badge_code, metadata)
         VALUES ($1,$2,$3,$4,'piece',$5,$6,$7,'KZT',$8,'{}'::jsonb)
         RETURNING id`,
        [storeId, category.id, legacyId, data.status, data.color, data.priceMinor, data.oldPriceMinor, data.badge]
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
       VALUES ($1,$2,'default',$3,$4,$5,$6,'default',true,true)
       ON CONFLICT (product_id, variant_key) DO UPDATE SET
         size_label=EXCLUDED.size_label, price_minor=EXCLUDED.price_minor,
         compare_at_price_minor=EXCLUDED.compare_at_price_minor, is_active=true`,
      [storeId, productId, data.color, "LEGACY-" + legacyId, data.priceMinor, data.oldPriceMinor]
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
    await client.query("COMMIT");
    return { id: legacyId, internalId: productId };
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
  ping, poolStats, listPublic, listAdmin, upsert, archive, close, imagePath, imageInfo, normalizeInput,
  categoryFor, publicProduct, adminProduct, moneyToMinor
};
