const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const vm = require("vm");
const net = require("net");
const authModule = require("./auth");
const customerAuthModule = require("./customer-auth");
const customerAdminModule = require("./customer-admin-service");
const buyerAccessService = require("./buyer-access-service");
const productService = require("./product-service");
const schemaCompatibility = require("./schema-compatibility");
const commerceService = require("./commerce-service");
const inventoryService = require("./inventory-service");
const stocktakeService = require("./stocktake-service");
const { createOrderExpiryScheduler, parseRolloutCutoff } = require("./order-expiry-scheduler");
const { generateDeliverySlots, nextAvailableDeliveryDate, dateInTimeZone } = require("./delivery-slots");
const { isDbUnavailable, logDb, installProcessErrorHandlers } = require("./db-resilience");
const storageModule = require("./storage-service");
const observability = require("./observability");
const { AlertEvaluator, readBackupStatus, readWalArchiveStatus, readOffsiteStatus } = require("./alerting");
const { metrics, log, requestContext, createRequestId, routeTemplate, setDbHealth, setStorageHealth, getDependencyState } = observability;
installProcessErrorHandlers();

const ROOT = __dirname;
let storageService;
try {
  storageService = storageModule.storageFromEnv(process.env, ROOT);
  storageService.init();
  storageModule.configureStorage(storageService);
} catch (error) {
  console.error(JSON.stringify({ ts: new Date().toISOString(), level: "error", event: "storage_init_failed", code: error.code || "STORAGE_CONFIG", message: String(error.message || "storage unavailable").slice(0, 220) }));
  process.exit(1);
}
const STORAGE_DIR = storageService.root;
let DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : storageService.root;
let PRODUCTS_FILE = path.join(DATA_DIR, "products.json");
const PORT = Number(process.env.PORT) || 4173;
const HOST = process.env.HOST || "0.0.0.0";
const STORE_ID = process.env.STORE_ID || "00000000-0000-0000-0000-000000000001";
const METRICS_TOKEN = process.env.METRICS_TOKEN || "";
const CART_CONTRACT_HEADER = "x-cart-contract-version";
const CART_CONTRACT_VERSION = "2";
const ADMIN_PASSWORD_MIN_LENGTH = 16;
const alertEvaluator = new AlertEvaluator();
const publicRateBuckets = new Map();
const PUBLIC_ORIGIN = parseConfiguredOrigin(process.env.PUBLIC_ORIGIN);
const NODE_ENV_NAME = String(process.env.NODE_ENV || "").trim().toLowerCase();
const LOCAL_ENVIRONMENT = NODE_ENV_NAME === "test" || NODE_ENV_NAME === "development";

if (!LOCAL_ENVIRONMENT) {
  if (NODE_ENV_NAME !== "production" && NODE_ENV_NAME !== "staging") {
    console.error(JSON.stringify({
      ts: new Date().toISOString(),
      level: "error",
      event: "node_env_invalid",
      message: "NODE_ENV must explicitly be production, staging, test, or development"
    }));
    process.exit(1);
  }
  if (!PUBLIC_ORIGIN) {
    console.error(JSON.stringify({
      ts: new Date().toISOString(),
      level: "error",
      event: "public_origin_invalid",
      message: "PUBLIC_ORIGIN must be a valid absolute origin in production-like environments"
    }));
    process.exit(1);
  }
}

async function publicRateLimit(req, scope, limit, windowMs, token) {
  const ip = resolveClientIp(req).ip || "unknown";
  return commerceService.checkPublicRate({
    scope,
    ip,
    identity: token || "",
    limit,
    windowSeconds: Math.max(1, Math.ceil(windowMs / 1000))
  });
}

function rateLimitResponse(res, result) {
  metrics.rateLimitRejected();
  res.setHeader("Retry-After", String(result.retryAfter));
  sendJson(res, 429, { error: "Слишком много запросов. Попробуйте чуть позже.", code: "RATE_LIMITED" });
}

function sendApiError(res, error, fallbackMessage = "Сервис временно недоступен", fallbackStatus = 500) {
  if (isDbUnavailable(error)) {
    logDb("db_request_error", "http", error);
    return sendJson(res, 503, { error: "Сервис временно недоступен", code: "DB_UNAVAILABLE" });
  }
  if (error && error.status === 503) {
    return sendJson(res, 503, { error: "Сервис временно недоступен", code: error.code || "SERVICE_UNAVAILABLE" });
  }
  if (error && error.status) {
    return sendJson(res, error.status, { error: error.message || fallbackMessage });
  }
  log("error", "request_error", { status: fallbackStatus, error_code: error && error.code ? error.code : "UNEXPECTED" });
  metrics.unexpectedError();
  return sendJson(res, fallbackStatus, { error: fallbackMessage });
}

const DB_HEALTH_TIMEOUT_MS = Math.max(250, Number(process.env.DB_HEALTH_TIMEOUT_MS || 2500));
let healthInFlight = null;
let healthBackoffUntil = 0;
let healthFailures = 0;

function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error("DB_HEALTH_TIMEOUT"), { code: "DB_HEALTH_TIMEOUT" })), ms);
      if (timer.unref) timer.unref();
    })
  ]).finally(() => clearTimeout(timer));
}

function readSchemaMigrationState() {
  return productService.schemaMigrationState(schemaCompatibility.EXPECTED_SCHEMA.version);
}

async function checkSchemaCompatibility() {
  return schemaCompatibility.assertCompatibleSchema(readSchemaMigrationState);
}

async function healthResult() {
  if (Date.now() < healthBackoffUntil) {
    return { ok: false, db: false, catalog: false, storage: false, schema: false, auth: Boolean(auth.ready), backoff: true };
  }
  let storageOk = false;
  try {
    fs.accessSync(DATA_DIR, fs.constants.W_OK);
    storageOk = storageService.health().ok;
  } catch { storageOk = false; }
  const dbPromise = auth.ready ? withTimeout(auth.ping(DB_HEALTH_TIMEOUT_MS), DB_HEALTH_TIMEOUT_MS + 250) : Promise.reject(Object.assign(new Error("AUTH_NOT_CONFIGURED"), { status: 503 }));
  const catalogPromise = withTimeout(productService.ping(DB_HEALTH_TIMEOUT_MS), DB_HEALTH_TIMEOUT_MS + 250);
  const schemaPromise = withTimeout(checkSchemaCompatibility(), DB_HEALTH_TIMEOUT_MS);
  const [dbResult, catalogResult, schemaResult] = await Promise.allSettled([dbPromise, catalogPromise, schemaPromise]);
  const db = dbResult.status === "fulfilled";
  const catalog = catalogResult.status === "fulfilled";
  const schema = schemaResult.status === "fulfilled";
  setDbHealth(db);
  setStorageHealth(storageOk);
  if (db && catalog && schema) {
    healthFailures = 0;
    healthBackoffUntil = 0;
  } else {
    healthFailures = Math.min(healthFailures + 1, 6);
    healthBackoffUntil = Date.now() + Math.min(30000, 1000 * Math.pow(2, healthFailures - 1));
    const error = dbResult.status === "rejected"
      ? dbResult.reason
      : catalogResult.status === "rejected"
        ? catalogResult.reason
        : schemaResult.reason;
    logDb("db_health_error", "health", error);
  }
  return { ok: Boolean(auth.ready && db && storageOk && catalog && schema), db, catalog, schema, storage: storageOk, auth: Boolean(auth.ready), backoff: false };
}

async function checkHealth() {
  if (healthInFlight) return healthInFlight;
  healthInFlight = healthResult().finally(() => { healthInFlight = null; });
  return healthInFlight;
}
const auth = authModule.authServiceFromEnv();
const customerAuthService = customerAuthModule.customerAuthServiceFromEnv();
const customerAdminService = customerAdminModule.createCustomerAdminService({ auth, commerceService });

async function buyerAccessState(storeId = STORE_ID) {
  return buyerAccessService.getBuyerAccessState({ auth, storeId, customerAuthService });
}

async function buyerSessionForRequest(req) {
  if (!customerAuthService) return null;
  const token = buyerSessionToken(req);
  if (!token) return null;
  try {
    return await customerAuthService.getSessionByToken(token);
  } catch (error) {
    if (isDbUnavailable(error)) throw error;
    return null;
  }
}
const SESSION_TTL = 1000 * 60 * 60 * 8;
const MAX_BODY = 12 * 1024 * 1024;

const CATEGORY_ALIASES = {
  "Овощи и фрукты": "Овощи, фрукты, зелень",
  "Молочное и яйца": "Молоко, сыр, яйца",
  "Молочные продукты": "Молоко, сыр, яйца"
};

const PRODUCT_CATEGORY_FIXES = {
  "bread-sourdough": "Хлеб и выпечка",
  "honey-herbs": "Сладости, снеки, чипсы",
  "coffee-beans": "Чай, кофе, какао",
  "tea-black": "Чай, кофе, какао"
};

function migrateCategories(products) {
  let changed = false;
  products.forEach((product) => {
    if (!product || typeof product !== "object") return;
    const next = PRODUCT_CATEGORY_FIXES[product.id] || CATEGORY_ALIASES[product.category];
    if (next && product.category !== next) {
      product.category = next;
      changed = true;
    }
  });
  return changed;
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json",
  ".svg": "image/svg+xml",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8"
};

/* ---------- Данные ---------- */
function seedProducts() {
  // При первом запуске с внешним хранилищем (Railway) переносим товары
  // из data/products.json, если он есть в проекте.
  const projectProducts = path.join(ROOT, "data", "products.json");
  if (path.resolve(projectProducts) !== path.resolve(PRODUCTS_FILE) && fs.existsSync(projectProducts)) {
    try {
      const value = JSON.parse(fs.readFileSync(projectProducts, "utf8"));
      if (Array.isArray(value) && value.length) return value;
    } catch { /* используем стартовый каталог */ }
  }

  const code = fs.readFileSync(path.join(ROOT, "js", "products.js"), "utf8");
  const sandbox = { window: {} };
  vm.runInNewContext(code, sandbox, { timeout: 2000 });
  return Array.isArray(sandbox.window.PRODUCTS) ? sandbox.window.PRODUCTS : [];
}

function readProducts() {
  if (!fs.existsSync(PRODUCTS_FILE)) {
    const seeded = seedProducts();
    migrateCategories(seeded);
    writeProducts(seeded);
    return seeded;
  }

  try {
    const value = JSON.parse(fs.readFileSync(PRODUCTS_FILE, "utf8"));
    if (!Array.isArray(value)) throw new Error("products.json должен содержать массив");
    if (migrateCategories(value)) writeProducts(value);
    return value;
  } catch (error) {
    log("error", "legacy_products_read_failed", { error_code: error.code || "PRODUCTS_JSON" });
    const broken = PRODUCTS_FILE + ".broken-" + Date.now();
    try { fs.renameSync(PRODUCTS_FILE, broken); } catch { /* ignore */ }
    const seeded = seedProducts();
    writeProducts(seeded);
    return seeded;
  }
}

function writeProducts(products) {
  const temp = PRODUCTS_FILE + ".tmp";
  fs.writeFileSync(temp, JSON.stringify(products, null, 2), "utf8");
  fs.renameSync(temp, PRODUCTS_FILE);
}

/* ---------- Утилиты ---------- */
function sendJson(res, status, payload, headers = {}) {
  let output = payload;
  if (status >= 400 && payload && typeof payload === "object" && !Array.isArray(payload)) {
    const ctx = requestContext.getStore();
    if (ctx && ctx.requestId && !payload.request_id) output = { ...payload, request_id: ctx.requestId };
  }
  const body = JSON.stringify(output);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...headers
  });
  res.end(body);
}

function readBody(req, limit = MAX_BODY) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error("Слишком большой файл"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

async function readJson(req) {
  const buffer = await readBody(req);
  if (!buffer.length) return {};
  try {
    return JSON.parse(buffer.toString("utf8"));
  } catch {
    throw Object.assign(new Error("Некорректный JSON"), { status: 400 });
  }
}

function parseCookies(req) {
  const header = req.headers.cookie || "";
  const result = {};
  header.split(";").forEach((part) => {
    const index = part.indexOf("=");
    if (index === -1) return;
    result[part.slice(0, index).trim()] = decodeURIComponent(part.slice(index + 1).trim());
  });
  return result;
}

function canonicalAddress(value) {
  let address = String(value || "").trim().toLowerCase();
  if (!address) return null;
  if (address.startsWith("[")) address = address.replace(/^\[|\]$/g, "");
  address = address.split("%")[0];
  if (net.isIP(address) === 4) {
    return address.split(".").map((part) => String(Number(part))).join(".");
  }
  if (net.isIP(address) !== 6) return null;
  try {
    const canonical = new URL(`http://[${address}]/`).hostname.slice(1, -1);
    const parsed = ipv6ToBigInt(canonical);
    if (parsed === null) return null;
    if ((parsed >> 32n) === 0xffffn) {
      const v4 = Number(parsed & 0xffffffffn);
      return [24, 16, 8, 0].map((shift) => (v4 >>> shift) & 255).join(".");
    }
    return canonical;
  } catch {
    return null;
  }
}

function ipv6ToBigInt(address) {
  let normalized;
  try { normalized = new URL(`http://[${address}]/`).hostname.slice(1, -1); } catch { return null; }
  const [left, right] = normalized.split("::");
  const leftParts = left ? left.split(":") : [];
  const rightParts = right ? right.split(":") : [];
  let parts;
  if (normalized.includes("::")) {
    const missing = 8 - leftParts.length - rightParts.length;
    if (missing < 0) return null;
    parts = [...leftParts, ...Array(missing).fill("0"), ...rightParts];
  } else {
    parts = normalized.split(":");
  }
  if (parts.length !== 8 || parts.some((part) => !/^[0-9a-f]{1,4}$/.test(part))) return null;
  let value = 0n;
  for (const part of parts) value = (value << 16n) + BigInt(`0x${part}`);
  return value;
}

function ipToBigInt(value) {
  let address = String(value || "").trim().toLowerCase();
  if (address.startsWith("[")) address = address.replace(/^\[|\]$/g, "");
  address = address.split("%")[0];
  if (net.isIP(address) !== 4 && net.isIP(address) !== 6) return null;
  if (net.isIP(address) === 6) {
    try { address = new URL(`http://[${address}]/`).hostname.slice(1, -1); } catch { return null; }
  }
  if (net.isIP(address) === 4) {
    const parts = address.split(".").map(Number);
    return { version: 4, bits: 32, value: (BigInt(parts[0]) << 24n) | (BigInt(parts[1]) << 16n) | (BigInt(parts[2]) << 8n) | BigInt(parts[3]) };
  }
  const parsed = ipv6ToBigInt(address);
  return parsed === null ? null : { version: 6, bits: 128, value: parsed };
}

function parseTrustedProxies(raw) {
  const entries = String(raw || "").split(",").map((value) => value.trim()).filter(Boolean);
  const parsed = [];
  let invalid = false;
  for (const entry of entries) {
    const [networkRaw, bitsRaw] = entry.split("/");
    const network = ipToBigInt(networkRaw);
    if (!network) { invalid = true; continue; }
    const bits = bitsRaw === undefined ? network.bits : Number(bitsRaw);
    if (!Number.isInteger(bits) || bits < 0 || bits > network.bits) { invalid = true; continue; }
    const hostBits = BigInt(network.bits - bits);
    const mask = bits === 0 ? 0n : ((1n << BigInt(bits)) - 1n) << hostBits;
    parsed.push({ version: network.version, bits, mask, network: network.value & mask });
  }
  return { entries: parsed, invalid };
}

const TRUSTED_PROXY_CONFIG = parseTrustedProxies(process.env.TRUSTED_PROXIES || "");

function isTrustedProxy(value) {
  const ip = ipToBigInt(value);
  if (!ip || TRUSTED_PROXY_CONFIG.invalid) return false;
  return TRUSTED_PROXY_CONFIG.entries.some((entry) =>
    entry.version === ip.version && (ip.value & entry.mask) === entry.network
  );
}

function resolveClientIp(req) {
  if (!TRUSTED_PROXY_CONFIG.entries.length || TRUSTED_PROXY_CONFIG.invalid) {
    return { ip: null, mode: "unknown", reason: "no_trusted_proxy" };
  }
  const remote = canonicalAddress(req.socket && req.socket.remoteAddress ? req.socket.remoteAddress : "");
  if (!isTrustedProxy(remote)) {
    return { ip: null, mode: "unknown", reason: "untrusted_peer" };
  }
  const header = req.headers["x-forwarded-for"];
  if (!header) return { ip: null, mode: "unknown", reason: "missing_xff" };
  const raw = String(header);
  if (raw.length > 1024) return { ip: null, mode: "unknown", reason: "xff_too_long" };
  const parts = raw.split(",").map((value) => value.trim());
  if (!parts.length || parts.length > 20 || parts.some((part) => !part)) {
    return { ip: null, mode: "unknown", reason: "xff_malformed" };
  }
  const chain = parts.map(canonicalAddress);
  if (chain.some((value) => !value)) return { ip: null, mode: "unknown", reason: "xff_malformed" };
  for (let i = chain.length - 1; i >= 0; i -= 1) {
    if (!isTrustedProxy(chain[i])) return { ip: chain[i], mode: "trusted", reason: "trusted_chain" };
  }
  return { ip: null, mode: "unknown", reason: "only_trusted_proxies" };
}

function requestIp(req) {
  return resolveClientIp(req).ip;
}

function parseOriginValue(value) {
  if (typeof value !== "string" || !value || value !== value.trim() || value === "null") return null;
  if (!/^https?:\/\/[^/?#]+$/i.test(value)) return null;
  let parsed;
  try { parsed = new URL(value); } catch { return null; }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (parsed.username || parsed.password || parsed.search || parsed.hash || parsed.pathname !== "/") return null;
  return parsed.origin;
}

function parseConfiguredOrigin(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  const trimmed = value.trim();
  if (!/^https?:\/\/[^/?#]+(?:\/)?$/i.test(trimmed)) return null;
  let parsed;
  try { parsed = new URL(trimmed); } catch { return null; }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (parsed.username || parsed.password || parsed.search || parsed.hash || parsed.pathname !== "/") return null;
  return parsed.origin;
}

function rawHeaderValues(req, name) {
  const raw = req && req.rawHeaders;
  const wanted = String(name).toLowerCase();
  if (Array.isArray(raw)) {
    const values = [];
    for (let index = 0; index < raw.length - 1; index += 2) {
      if (String(raw[index]).toLowerCase() === wanted) values.push(String(raw[index + 1]));
    }
    return values;
  }
  const value = req && req.headers ? req.headers[wanted] : undefined;
  if (value === undefined) return [];
  return Array.isArray(value) ? value.map(String) : [String(value)];
}

function sameOrigin(req) {
  if (!PUBLIC_ORIGIN) return false;
  const origins = rawHeaderValues(req, "origin");
  if (origins.length !== 1) return false;
  const origin = parseOriginValue(origins[0]);
  if (!origin || origin !== PUBLIC_ORIGIN) return false;
  const fetchSites = rawHeaderValues(req, "sec-fetch-site");
  if (fetchSites.length > 1) return false;
  if (fetchSites.length === 1 && fetchSites[0].trim().toLowerCase() !== "same-origin") return false;
  return true;
}

function setAuthCookies(res, result) {
  res.setHeader("Set-Cookie", [
    authModule.cookie(authModule.SESSION_COOKIE, result.token, {
      httpOnly: true,
      sameSite: "Lax",
      maxAge: authModule.SESSION_TTL_SECONDS
    }),
    authModule.cookie(authModule.CSRF_COOKIE, result.csrf, {
      httpOnly: false,
      sameSite: "Strict",
      maxAge: authModule.SESSION_TTL_SECONDS
    })
  ]);
}

function clearAuthCookies(res) {
  res.setHeader("Set-Cookie", [
    authModule.clearCookie(authModule.SESSION_COOKIE),
    authModule.clearCookie(authModule.CSRF_COOKIE)
  ]);
}

function setCustomerAuthCookies(res, session) {
  res.setHeader("Set-Cookie", [
    customerAuthModule.customerSessionCookie(session.token, session.ttlSeconds),
    customerAuthModule.customerCsrfCookie(session.csrf, session.ttlSeconds)
  ]);
}

function clearCustomerAuthCookies(res) {
  res.setHeader("Set-Cookie", [
    customerAuthModule.clearCustomerCookie(customerAuthModule.SESSION_COOKIE),
    customerAuthModule.clearCustomerCookie(customerAuthModule.CSRF_COOKIE, { httpOnly: false, sameSite: "Strict" })
  ]);
}

function customerAuthErrorResponse(res, error) {
  if (isDbUnavailable(error)) return sendApiError(res, error);
  if (error && error.status === 429) {
    const retryAfter = Math.max(1, Number(error.retryAfterSeconds) || 60);
    res.setHeader("Retry-After", String(retryAfter));
    return sendJson(res, 429, { error: "Слишком много попыток. Попробуйте позже." });
  }
  if (error && error.status === 503) {
    return sendJson(res, 503, { error: "Сервис временно недоступен" });
  }
  if (error && (error.status === 400 || error.status === 401 || error.status === 409)) {
    return sendJson(res, error.status, { error: error.message || "Запрос отклонён" });
  }
  log("error", "customer_auth_error", { status: 500, error_code: error && error.code ? error.code : "CUSTOMER_AUTH_FAILED" });
  return sendJson(res, 500, { error: "Не удалось выполнить операцию" });
}

async function requireBuyerSession(req, res, { csrf = false } = {}) {
  if (!customerAuthService) {
    sendJson(res, 503, { error: "Сервис временно недоступен" });
    return null;
  }
  let session;
  try {
    session = await customerAuthService.getSession(req);
  } catch (error) {
    return customerAuthErrorResponse(res, error);
  }
  if (!session) {
    sendJson(res, 401, { error: "Требуется вход покупателя" });
    return null;
  }
  if (csrf && !customerAuthService.verifyCsrf(session, req)) {
    sendJson(res, 403, { error: "CSRF-токен недействителен" });
    return null;
  }
  return session;
}

async function requireAdmin(req, res, { csrf = true, superAdmin = false } = {}) {
  if (!auth.ready) {
    sendJson(res, 503, { error: "Авторизация не настроена" });
    return null;
  }
  let session;
  try {
    session = await auth.getSession(req);
  } catch (error) {
    console.error("Ошибка проверки сессии:", error.message);
    sendJson(res, 503, { error: "Сервис авторизации недоступен" });
    return null;
  }
  if (!session) {
    sendJson(res, 401, { error: "Нужно войти в админ-панель" });
    return null;
  }
  if (csrf && !auth.verifyCsrf(session, req)) {
    sendJson(res, 403, { error: "CSRF-токен недействителен" });
    return null;
  }
  if (superAdmin && !session.user.is_super_admin) {
    sendJson(res, 403, { error: "Недостаточно прав" });
    return null;
  }
  return session;
}

async function requirePermission(session, permission) {
  if (session.user.is_super_admin) return true;
  const result = await auth.query(
    `SELECT 1 FROM public.user_store_roles usr
       JOIN public.role_permissions rp ON rp.role_id=usr.role_id
       JOIN public.permissions p ON p.id=rp.permission_id
      WHERE usr.user_id=$1 AND usr.store_id=$2 AND p.code=$3 LIMIT 1`,
    [session.actorId, session.storeId, permission]
  );
  return Boolean(result.rowCount);
}

async function adminProductsPayload(session, products) {
  const [canReadInventory, canAdjustInventory] = await Promise.all([
    requirePermission(session, "inventory.read"),
    requirePermission(session, "inventory.adjust")
  ]);
  if (!canReadInventory) {
    return { products, inventoryAccess: false, inventoryAdjustAccess: canAdjustInventory };
  }
  try {
    const enriched = await inventoryService.attachInventory(session.storeId, products);
    return { products: enriched, inventoryAccess: true, inventoryAdjustAccess: canAdjustInventory };
  } catch (error) {
    if (isDbUnavailable(error)) throw error;
    log("warn", "inventory_read_failed", { error_code: error && error.code ? error.code : "INVENTORY_READ_FAILED" });
    return { products, inventoryAccess: false, inventoryAdjustAccess: canAdjustInventory };
  }
}

function authMeResponse(session, csrfToken) {
  return {
    authenticated: true,
    user: session.user,
    storeId: session.storeId,
    roles: session.roles,
    expiresAt: session.expiresAt,
    csrfToken: csrfToken || null
  };
}

function text(value, max = 500) {
  return String(value == null ? "" : value).replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max);
}

function slugify(value) {
  const map = {
    а: "a", б: "b", в: "v", г: "g", д: "d", е: "e", ё: "e", ж: "zh", з: "z", и: "i",
    й: "y", к: "k", л: "l", м: "m", н: "n", о: "o", п: "p", р: "r", с: "s", т: "t",
    у: "u", ф: "f", х: "h", ц: "ts", ч: "ch", ш: "sh", щ: "sch", ъ: "", ы: "y", ь: "",
    э: "e", ю: "yu", я: "ya"
  };
  return text(value, 120)
    .toLowerCase()
    .split("")
    .map((char) => (map[char] !== undefined ? map[char] : char))
    .join("")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
}

function validateUpload(dataUrl, filename) {
  const match = String(dataUrl || "").match(/^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=\s]+)$/);
  if (!match) throw Object.assign(new Error("Поддерживаются JPG, PNG и WebP"), { status: 400 });

  const buffer = Buffer.from(match[2].replace(/\s/g, ""), "base64");
  if (!buffer.length) throw Object.assign(new Error("Пустой файл"), { status: 400 });
  return storageService.saveImage(buffer, { type: match[1], filename });
}

/* ---------- API ---------- */
function buildMetricsSnapshot() {
  const dependencies = getDependencyState();
  const dbPools = [
    { name: "auth", ...auth.poolStats() },
    { name: "catalog", ...productService.poolStats() },
    { name: "commerce", ...commerceService.poolStats() }
  ];
  const backupStatus = readBackupStatus();
  const walStatus = readWalArchiveStatus();
  const offsiteStatus = readOffsiteStatus();
  const snapshot = metrics.snapshot({ dbPools, dependencies, backupStatus, walStatus, offsiteStatus });
  snapshot.dependencies = dependencies;
  return snapshot;
}

function evaluateAlerts() {
  const snapshot = buildMetricsSnapshot();
  const result = alertEvaluator.evaluate(snapshot);
  for (const event of result.events) {
    log(event.type === "triggered" ? "warn" : "info", "alert_" + event.type, {
      alert_id: event.alert.id,
      severity: event.alert.severity,
      description: event.alert.description
    });
  }
  return result;
}

function metricsAuthorized(req) {
  if (!METRICS_TOKEN || METRICS_TOKEN.length < 16) return false;
  let supplied = "";
  const authorization = req.headers.authorization || "";
  if (typeof authorization === "string" && authorization.startsWith("Bearer ")) supplied = authorization.slice(7);
  if (req.headers["x-metrics-token"]) supplied = String(req.headers["x-metrics-token"]);
  if (!supplied) return false;
  const a = Buffer.from(supplied, "utf8");
  const b = Buffer.from(METRICS_TOKEN, "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function buyerSessionToken(req) {
  const cookies = customerAuthModule.parseCustomerCookies(req);
  return cookies ? cookies[customerAuthModule.SESSION_COOKIE] : "";
}

function customerAccountError(res, error, notFoundMessage = "Не найдено") {
  if (isDbUnavailable(error)) return sendApiError(res, error);
  if (error && error.status === 401) return sendJson(res, 401, { error: "Требуется вход покупателя" });
  if (error && error.status === 404) return sendJson(res, 404, { error: notFoundMessage });
  if (error && error.status === 400) return sendJson(res, 400, { error: error.message || "Некорректный запрос" });
  if (error && error.status === 409) return sendJson(res, 409, { error: error.message || "Конфликт" });
  log("error", "customer_account_error", { status: 500, error_code: error && error.code ? error.code : "CUSTOMER_ACCOUNT_FAILED" });
  return sendJson(res, 500, { error: "Не удалось выполнить операцию" });
}

function parseAccountPagination(searchParams) {
  const rawLimit = searchParams.get("limit");
  const rawOffset = searchParams.get("offset");
  if (rawOffset !== null && String(rawOffset).trim() === "") {
    throw Object.assign(new Error("Некорректная пагинация"), { status: 400 });
  }
  const limit = rawLimit === null ? 20 : Number(rawLimit);
  const offset = rawOffset === null ? 0 : Number(rawOffset);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
      !Number.isSafeInteger(offset) || offset < 0 || offset > 100000) {
    throw Object.assign(new Error("Некорректная пагинация"), { status: 400 });
  }
  return { limit, offset };
}

function parseAdminPage(searchParams, limitParam, defaultLimit, maxLimit, offsetParam = "offset") {
  const rawLimit = searchParams.get(limitParam);
  const rawOffset = searchParams.get(offsetParam);
  const limit = rawLimit === null ? defaultLimit : Number(rawLimit);
  const offset = rawOffset === null ? 0 : Number(rawOffset);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > maxLimit ||
      !Number.isSafeInteger(offset) || offset < 0 || offset > 100000) {
    throw Object.assign(new Error("Некорректная пагинация"), { status: 400 });
  }
  return { limit, offset };
}

function buyerOrderView(order) {
  const customer = order && order.customer && typeof order.customer === "object" ? order.customer : {};
  return {
    id: order.id,
    number: order.number,
    status: order.status,
    paymentStatus: order.paymentStatus,
    paymentMethod: order.paymentMethod || null,
    deliveryDate: order.deliveryDate || null,
    deliveryWindowStart: order.deliveryWindowStart || null,
    deliveryWindowEnd: order.deliveryWindowEnd || null,
    fulfillmentType: order.fulfillmentType,
    currency: order.currency,
    subtotalMinor: order.subtotalMinor,
    discountMinor: order.discountMinor,
    deliveryMinor: order.deliveryMinor,
    totalMinor: order.totalMinor,
    itemCount: order.itemCount,
    placedAt: order.placedAt,
    customer: {
      name: customer.name == null ? null : customer.name,
      address: customer.address == null ? null : customer.address,
      comment: customer.comment == null ? null : customer.comment
    },
    items: Array.isArray(order.items) ? order.items : []
  };
}

function profileDisplayNameFromBody(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw Object.assign(new Error("Некорректный запрос"), { status: 400 });
  }
  const keys = Object.keys(body);
  if (keys.some((key) => /phone/i.test(key) || /^(customer|account)_?id$/i.test(key))) {
    throw Object.assign(new Error("Телефон и идентификатор аккаунта изменить нельзя"), { status: 400 });
  }
  if (keys.some((key) => key !== "displayName" && key !== "display_name")) {
    throw Object.assign(new Error("Некорректное поле профиля"), { status: 400 });
  }
  const hasCamel = Object.prototype.hasOwnProperty.call(body, "displayName");
  const hasSnake = Object.prototype.hasOwnProperty.call(body, "display_name");
  if (!hasCamel && !hasSnake) {
    throw Object.assign(new Error("Укажите имя покупателя"), { status: 400 });
  }
  if (hasCamel && hasSnake && body.displayName !== body.display_name) {
    throw Object.assign(new Error("Некорректное поле профиля"), { status: 400 });
  }
  const displayName = hasCamel ? body.displayName : body.display_name;
  if (typeof displayName !== "string") {
    throw Object.assign(new Error("Укажите имя покупателя"), { status: 400 });
  }
  return displayName;
}

async function handleCustomerAccountApi(req, res, url) {
  const pathname = url.pathname;
  const method = req.method;
  const mutating = method === "POST" || method === "PATCH" || method === "DELETE";
  if (mutating && !sameOrigin(req)) return sendJson(res, 403, { error: "Запрос отклонён" });
  const access = await buyerAccessState();
  if (access.effectiveMode !== "authenticated") {
    return sendJson(res, 403, {
      error: "Авторизация покупателей отключена",
      code: "BUYER_ACCESS_MODE_GUEST"
    });
  }
  if (!customerAuthService) return sendJson(res, 503, { error: "Сервис временно недоступен" });
  const session = await requireBuyerSession(req, res, { csrf: mutating });
  if (!session) return;

  try {
    if (pathname === "/api/customer-account/profile" && method === "GET") {
      const profile = await customerAuthService.getBuyerProfile(session.customerId);
      if (!profile) return sendJson(res, 401, { error: "Требуется вход покупателя" });
      return sendJson(res, 200, { profile });
    }

    if (pathname === "/api/customer-account/profile" && method === "PATCH") {
      let body;
      try { body = await readJson(req); } catch (error) { return customerAccountError(res, error); }
      const displayName = profileDisplayNameFromBody(body);
      const profile = await customerAuthService.updateBuyerDisplayName(session.customerId, displayName);
      return sendJson(res, 200, { profile });
    }

    if (pathname === "/api/customer-account/addresses" && method === "GET") {
      return sendJson(res, 200, { addresses: await customerAuthService.listBuyerAddresses(session.customerId) });
    }

    if (pathname === "/api/customer-account/addresses" && method === "POST") {
      let body;
      try { body = await readJson(req); } catch (error) { return customerAccountError(res, error); }
      try {
        const address = await customerAuthService.createBuyerAddress(session.customerId, body);
        return sendJson(res, 201, { address });
      } catch (error) {
        return customerAccountError(res, error, "Адрес не найден");
      }
    }

    const addressDefaultMatch = pathname.match(/^\/api\/customer-account\/addresses\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/default$/i);
    if (addressDefaultMatch && method === "POST") {
      try {
        const address = await customerAuthService.setBuyerAddressDefault(session.customerId, addressDefaultMatch[1]);
        return sendJson(res, 200, { address });
      } catch (error) {
        return customerAccountError(res, error, "Адрес не найден");
      }
    }

    const addressMatch = pathname.match(/^\/api\/customer-account\/addresses\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i);
    if (addressMatch && (method === "PATCH" || method === "PUT")) {
      let body;
      try { body = await readJson(req); } catch (error) { return customerAccountError(res, error); }
      try {
        const address = await customerAuthService.updateBuyerAddress(session.customerId, addressMatch[1], body);
        return sendJson(res, 200, { address });
      } catch (error) {
        return customerAccountError(res, error, "Адрес не найден");
      }
    }

    if (addressMatch && method === "DELETE") {
      try {
        const result = await customerAuthService.deleteBuyerAddress(session.customerId, addressMatch[1]);
        return sendJson(res, 200, result);
      } catch (error) {
        return customerAccountError(res, error, "Адрес не найден");
      }
    }

    if (pathname === "/api/customer-account/orders" && method === "GET") {
      const { limit, offset } = parseAccountPagination(url.searchParams);
      const token = buyerSessionToken(req);
      if (!token) return sendJson(res, 401, { error: "Требуется вход покупателя" });
      const rows = await commerceService.customerListOrdersForBuyer(token, { limit: limit + 1, offset });
      const hasMore = rows.length > limit;
      const orders = rows.slice(0, limit);
      return sendJson(res, 200, {
        orders,
        pagination: { limit, offset, hasMore, nextOffset: hasMore ? offset + orders.length : null }
      });
    }

    const orderMatch = pathname.match(/^\/api\/customer-account\/orders\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i);
    if (orderMatch && method === "GET") {
      const token = buyerSessionToken(req);
      if (!token) return sendJson(res, 401, { error: "Требуется вход покупателя" });
      try {
        const order = await commerceService.customerGetOrderForBuyer(token, orderMatch[1]);
        return sendJson(res, 200, { order: buyerOrderView(order) });
      } catch (error) {
        return customerAccountError(res, error, "Заказ не найден");
      }
    }

    if (pathname.startsWith("/api/customer-account/")) return sendJson(res, 404, { error: "API не найден" });
    return sendJson(res, 404, { error: "API не найден" });
  } catch (error) {
    return customerAccountError(res, error);
  }
}

async function handleCustomerAuthApi(req, res, url) {
  const pathname = url.pathname;
  const method = req.method;

  const access = await buyerAccessState();
  if (access.effectiveMode !== "authenticated") {
    if (pathname === "/api/customer-auth/logout" && method === "POST") {
      clearCustomerAuthCookies(res);
      return sendJson(res, 200, { ok: true });
    }
    if (pathname === "/api/customer-auth/me" && method === "GET") {
      clearCustomerAuthCookies(res);
      return sendJson(res, 401, { error: "Требуется вход покупателя" });
    }
    return sendJson(res, 403, {
      error: "Авторизация покупателей отключена",
      code: "BUYER_ACCESS_MODE_GUEST"
    });
  }

  const isPost = method === "POST";
  if (isPost && !sameOrigin(req)) return sendJson(res, 403, { error: "Запрос отклонён" });
  if (!customerAuthService) return sendJson(res, 503, { error: "Сервис временно недоступен" });

  const ip = resolveClientIp(req).ip;
  const userAgent = req.headers["user-agent"] || "";

  if (pathname === "/api/customer-auth/me" && method === "GET") {
    const session = await requireBuyerSession(req, res);
    if (!session) return;
    return sendJson(res, 200, {
      authenticated: true,
      customer: {
        phone: session.customer.phone,
        displayName: session.customer.displayName
      },
      fullName: session.fullName,
      expiresAt: session.expiresAt
    });
  }

  if (pathname === "/api/customer-auth/logout" && method === "POST") {
    const session = await requireBuyerSession(req, res, { csrf: true });
    if (!session) return;
    try {
      await customerAuthService.logout(session);
    } catch (error) {
      return customerAuthErrorResponse(res, error);
    }
    clearCustomerAuthCookies(res);
    return sendJson(res, 200, { ok: true });
  }

  if (!isPost) return sendJson(res, 404, { error: "API не найден" });
  let body;
  try { body = await readJson(req); } catch (error) { return sendJson(res, error.status || 400, { error: error.message }); }

  try {
    if (pathname === "/api/customer-auth/register/start") {
      const result = await customerAuthService.startRegistration({ phone: body.phone, ip, userAgent });
      return sendJson(res, 200, {
        ok: true,
        challengeId: result.challengeId,
        purpose: result.purpose,
        expiresAt: result.expiresAt,
        resendAfterSeconds: result.resendAfterSeconds
      });
    }
    if (pathname === "/api/customer-auth/register/verify") {
      const result = await customerAuthService.verifyChallenge({
        challengeId: body.challengeId,
        code: body.code,
        ip
      });
      return sendJson(res, 200, {
        ok: true,
        ticket: result.ticket,
        ticketExpiresAt: result.ticketExpiresAt
      });
    }
    if (pathname === "/api/customer-auth/register/complete") {
      const result = await customerAuthService.completeRegistration({
        ticket: body.ticket,
        password: body.password,
        name: body.name,
        consents: body.consents,
        ip,
        userAgent
      });
      setCustomerAuthCookies(res, result.session);
      return sendJson(res, 200, {
        ok: true,
        authenticated: true,
        expiresAt: result.session.expiresAt
      });
    }
    if (pathname === "/api/customer-auth/login") {
      const result = await customerAuthService.login({ phone: body.phone, password: body.password, ip, userAgent });
      setCustomerAuthCookies(res, result);
      return sendJson(res, 200, {
        ok: true,
        authenticated: true,
        expiresAt: result.expiresAt
      });
    }
    if (pathname === "/api/customer-auth/recovery/start") {
      const result = await customerAuthService.startRecovery({ phone: body.phone, ip, userAgent });
      return sendJson(res, 200, {
        ok: true,
        challengeId: result.challengeId,
        purpose: result.purpose,
        expiresAt: result.expiresAt,
        resendAfterSeconds: result.resendAfterSeconds
      });
    }
    if (pathname === "/api/customer-auth/recovery/verify") {
      const result = await customerAuthService.verifyChallenge({
        challengeId: body.challengeId,
        code: body.code,
        ip
      });
      return sendJson(res, 200, {
        ok: true,
        ticket: result.ticket,
        ticketExpiresAt: result.ticketExpiresAt
      });
    }
    if (pathname === "/api/customer-auth/recovery/complete") {
      await customerAuthService.completeRecovery({ ticket: body.ticket, password: body.password, ip });
      return sendJson(res, 200, { ok: true });
    }
    return sendJson(res, 404, { error: "API не найден" });
  } catch (error) {
    return customerAuthErrorResponse(res, error);
  }
}

function isCartApiPath(pathname) {
  return pathname === "/api/cart" || pathname.startsWith("/api/cart/");
}

function rejectUnsupportedCartContract(req, res, pathname) {
  if (!isCartApiPath(pathname)) return false;
  const rawHeader = req.headers[CART_CONTRACT_HEADER];
  const supplied = Array.isArray(rawHeader) ? rawHeader.join(",").trim() : String(rawHeader || "").trim();
  if (supplied === CART_CONTRACT_VERSION) return false;
  const missing = !supplied;
  sendJson(res, 426, {
    error: missing
      ? "Требуется обновить приложение для работы с корзиной"
      : "Версия контракта корзины не поддерживается",
    code: missing ? "CART_CONTRACT_REQUIRED" : "CART_CONTRACT_UNSUPPORTED",
    supportedContractVersion: CART_CONTRACT_VERSION
  }, {
    Vary: "X-Cart-Contract-Version",
    Upgrade: "nissomarket-cart-contract/2",
    "X-Cart-Contract-Version": CART_CONTRACT_VERSION
  });
  return true;
}

async function handleApi(req, res, url) {
  const pathname = url.pathname;
  const method = req.method;

  if (rejectUnsupportedCartContract(req, res, pathname)) return;

  if (pathname === "/api/buyer-access-mode" && method === "GET") {
    const access = await buyerAccessState();
    return sendJson(res, 200, {
      mode: access.mode,
      effectiveMode: access.effectiveMode,
      loginEnabled: access.loginEnabled,
      otpEnabled: access.otpEnabled,
      registrationEnabled: access.registrationEnabled,
      recoveryEnabled: access.recoveryEnabled
    });
  }

  if (pathname === "/api/checkout-state" && method === "GET") {
    const state = await buyerAccessService.getCheckoutState({ auth, storeId: STORE_ID });
    return sendJson(res, 200, { checkoutEnabled: state.checkoutEnabled });
  }

  if (pathname.startsWith("/api/customer-auth/")) {
    return handleCustomerAuthApi(req, res, url);
  }

  if (pathname.startsWith("/api/customer-account/")) {
    return handleCustomerAccountApi(req, res, url);
  }

  if (pathname === "/api/health" && method === "GET") {
    const health = await checkHealth();
    return sendJson(res, health.ok ? 200 : 503, {
      ok: health.ok,
      name: "Nissomarket",
      checks: { auth: health.auth, db: health.db, storage: health.storage, catalog: health.catalog, schema: health.schema },
      authConcurrency: auth.metrics ? auth.metrics() : null
    });
  }

  if (pathname === "/api/health/live" && method === "GET") {
    return sendJson(res, 200, { ok: true, service: "nissomarket-web", status: "alive", uptime_seconds: Math.floor(process.uptime()) });
  }

  if (pathname === "/api/health/ready" && method === "GET") {
    const health = await checkHealth();
    return sendJson(res, health.ok ? 200 : 503, {
      ok: health.ok,
      service: "nissomarket-web",
      status: health.ok ? "ready" : "not_ready",
      checks: { auth: health.auth, db: health.db, storage: health.storage, catalog: health.catalog, schema: health.schema }
    });
  }

  if (pathname === "/api/metrics" && method === "GET") {
    if (!METRICS_TOKEN || METRICS_TOKEN.length < 16) return sendJson(res, 404, { error: "Not found" });
    if (!metricsAuthorized(req)) return sendJson(res, 401, { error: "Unauthorized" });
    const result = evaluateAlerts();
    const snapshot = buildMetricsSnapshot();
    return sendJson(res, 200, { ...snapshot, alerts: result.active });
  }

  if (pathname === "/api/categories" && method === "GET") {
    try {
      return sendJson(res, 200, { categories: await productService.listPublicCategories(STORE_ID) });
    } catch (error) {
      return sendApiError(res, error, "Каталог временно недоступен", 503);
    }
  }

  if (pathname === "/api/products" && method === "GET") {
    try {
      const products = await productService.listPublic(STORE_ID);
      return sendJson(res, 200, { products });
    } catch (error) {
      return sendApiError(res, error, "Каталог временно недоступен", 503);
    }
  }

  if (pathname === "/api/cart" && method === "POST") {
    const rl = await publicRateLimit(req, "cart-create", Number(process.env.PUBLIC_CART_CREATE_LIMIT || 30), 60000, "");
    if (rl.blocked) return rateLimitResponse(res, rl);
    try { return sendJson(res, 201, await commerceService.createCart(STORE_ID)); }
    catch (error) { return sendApiError(res, error, "Корзина временно недоступна", 503); }
  }

  if (pathname === "/api/cart" && method === "GET") {
    const rl = await publicRateLimit(req, "cart-read", Number(process.env.PUBLIC_CART_READ_LIMIT || 240), 60000, req.headers["x-cart-token"] || "");
    if (rl.blocked) return rateLimitResponse(res, rl);
    try { return sendJson(res, 200, { cart: await commerceService.getCart(req.headers["x-cart-token"] || "") }); }
    catch (error) { return isDbUnavailable(error) ? sendApiError(res, error) : sendJson(res, error.status || 404, { error: error.status === 404 ? "Корзина не найдена" : "Корзина временно недоступна" }); }
  }

  if (pathname === "/api/cart" && method === "DELETE") {
    const rl = await publicRateLimit(req, "cart-mutate", Number(process.env.PUBLIC_CART_MUTATE_LIMIT || 240), 60000, req.headers["x-cart-token"] || "");
    if (rl.blocked) return rateLimitResponse(res, rl);
    try { return sendJson(res, 200, { cart: await commerceService.clearCart(req.headers["x-cart-token"] || "") }); }
    catch (error) { return isDbUnavailable(error) ? sendApiError(res, error) : sendJson(res, error.status || 404, { error: "Корзина не найдена" }); }
  }

  if (pathname === "/api/cart" && method === "PUT") {
    const rl = await publicRateLimit(req, "cart-mutate", Number(process.env.PUBLIC_CART_MUTATE_LIMIT || 240), 60000, req.headers["x-cart-token"] || "");
    if (rl.blocked) return rateLimitResponse(res, rl);
    let body;
    try { body = await readJson(req); } catch (error) { return sendJson(res, error.status || 400, { error: error.message }); }
    try {
      const cart = await commerceService.replaceCart(req.headers["x-cart-token"] || "", body.items, body.baseVersion);
      return sendJson(res, 200, { cart });
    } catch (error) {
      if (isDbUnavailable(error)) return sendApiError(res, error);
      return sendJson(res, error.status || 400, { error: error.status ? error.message : "Не удалось обновить корзину", code: error.code || undefined });
    }
  }

  if (pathname === "/api/cart/items" && method === "POST") {
    const rl = await publicRateLimit(req, "cart-mutate", Number(process.env.PUBLIC_CART_MUTATE_LIMIT || 240), 60000, req.headers["x-cart-token"] || "");
    if (rl.blocked) return rateLimitResponse(res, rl);
    let body;
    try { body = await readJson(req); } catch (error) { return sendJson(res, error.status || 400, { error: error.message }); }
    try { return sendJson(res, 200, { cart: await commerceService.addItem(req.headers["x-cart-token"] || "", body.productId, body.variantId, body.quantity) }); }
    catch (error) { return isDbUnavailable(error) ? sendApiError(res, error) : sendJson(res, error.status || 400, { error: error.status ? error.message : "Не удалось добавить товар", code: error.code || undefined }); }
  }

  const cartItemMatch = pathname.match(/^\/api\/cart\/items\/([^/]+)$/);
  if (cartItemMatch && (method === "PATCH" || method === "DELETE")) {
    const rl = await publicRateLimit(req, "cart-mutate", Number(process.env.PUBLIC_CART_MUTATE_LIMIT || 240), 60000, req.headers["x-cart-token"] || "");
    if (rl.blocked) return rateLimitResponse(res, rl);
    const variantId = decodeURIComponent(cartItemMatch[1]);
    try {
      if (method === "DELETE") {
        return sendJson(res, 200, { cart: await commerceService.removeItem(req.headers["x-cart-token"] || "", variantId) });
      }
      let body;
      try { body = await readJson(req); } catch (error) { return sendJson(res, error.status || 400, { error: error.message }); }
      return sendJson(res, 200, { cart: await commerceService.updateItem(req.headers["x-cart-token"] || "", variantId, body.quantity) });
    } catch (error) {
      return isDbUnavailable(error) ? sendApiError(res, error) : sendJson(res, error.status || 400, { error: error.status ? error.message : "Не удалось изменить корзину", code: error.code || undefined });
    }
  }

  if (pathname === "/api/delivery-slots" && method === "GET") {
    try {
      const date = url.searchParams.get("date");
      const data = date ? generateDeliverySlots(date) : nextAvailableDeliveryDate();
      return sendJson(res, 200, {
        timezone: data.timezone,
        today: data.today,
        minDate: data.today,
        date: data.date,
        slots: data.slots
      });
    } catch (error) {
      return sendJson(res, error.status || 400, { error: error.message || "Некорректная дата доставки" });
    }
  }

  if (pathname === "/api/orders" && method === "POST") {
    const rl = await publicRateLimit(req, "order-create", Number(process.env.PUBLIC_ORDER_LIMIT || 12), 60000, req.headers["x-cart-token"] || "");
    if (rl.blocked) return rateLimitResponse(res, rl);
    let body;
    try { body = await readJson(req); } catch (error) { return sendJson(res, error.status || 400, { error: error.message }); }
    try {
      const cartToken = req.headers["x-cart-token"] || "";
      const idempotencyKey = req.headers["idempotency-key"] || body.idempotencyKey;
      const access = await buyerAccessState();
      const buyerToken = access.effectiveMode === "authenticated" ? buyerSessionToken(req) : "";
      const buyerSession = buyerToken && customerAuthService
        ? await customerAuthService.getSessionByToken(buyerToken)
        : null;
      const result = buyerSession
        ? await commerceService.createOrderForBuyer(buyerToken, cartToken, body, idempotencyKey)
        : await commerceService.createOrder(cartToken, body, idempotencyKey);
      metrics.checkoutSuccess();
      return sendJson(res, 201, result);
    } catch (error) {
      metrics.checkoutFailure();
      if (error.status === 409 && error.quote) return sendJson(res, 409, { error: error.message || "Цена изменилась", ...error.quote });
      if (error.status === 409 && (error.code === "CART_ITEMS_UNAVAILABLE" || error.code === "INSUFFICIENT_STOCK")) {
        return sendJson(res, 409, {
          error: error.message,
          code: error.code,
          unavailableItems: Array.isArray(error.unavailableItems) ? error.unavailableItems : []
        });
      }
      if (error.status === 503 && error.code === "CHECKOUT_PAUSED") {
        return sendJson(res, 503, { error: error.message, code: "CHECKOUT_PAUSED" });
      }
      if (error.code === "P0001" && error.message === "CHECKOUT_PAUSED") {
        return sendJson(res, 503, { error: "Приём заказов временно приостановлен", code: "CHECKOUT_PAUSED" });
      }
      return isDbUnavailable(error) ? sendApiError(res, error) : sendJson(res, error.status || 500, { error: error.status ? error.message : "Не удалось создать заказ" });
    }
  }

  const publicOrderMatch = pathname.match(/^\/api\/orders\/([0-9a-f-]+)$/);
  if (publicOrderMatch && method === "GET") {
    const orderToken = typeof req.headers["x-order-token"] === "string" ? req.headers["x-order-token"] : "";
    // A UUID is an identifier, not an authorization credential. Do not even perform
    // the order lookup without a non-blank access token; return the same response as
    // any other failed public order lookup.
    if (!orderToken.trim()) return sendJson(res, 404, { error: "Заказ не найден" });
    const rl = await publicRateLimit(req, "order-lookup", Number(process.env.PUBLIC_ORDER_LOOKUP_LIMIT || 60), 60000, orderToken);
    if (rl.blocked) return rateLimitResponse(res, rl);
    try { return sendJson(res, 200, { order: await commerceService.publicGetOrder(publicOrderMatch[1], orderToken) }); }
    catch (error) { return isDbUnavailable(error) ? sendApiError(res, error) : sendJson(res, error.status || 404, { error: "Заказ не найден" }); }
  }

  if (pathname === "/api/admin/customers" && method === "GET") {
    const session = await requireAdmin(req, res, { csrf: false });
    if (!session) return;
    if (!(await requirePermission(session, "customers.read"))) return sendJson(res, 403, { error: "Недостаточно прав" });
    try {
      const page = parseAdminPage(url.searchParams, "limit", 50, 100);
      const data = await customerAdminService.listCustomers({
        query: url.searchParams.get("query") || "",
        limit: page.limit,
        offset: page.offset,
        storeId: session.storeId
      });
      return sendJson(res, 200, data);
    } catch (error) {
      if (isDbUnavailable(error)) return sendApiError(res, error);
      return sendJson(res, error.status || 500, { error: error.status ? error.message : "Покупатели временно недоступны" });
    }
  }

  const adminCustomerMatch = pathname.match(/^\/api\/admin\/customers\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i);
  if (adminCustomerMatch && method === "GET") {
    const session = await requireAdmin(req, res, { csrf: false });
    if (!session) return;
    if (!(await requirePermission(session, "customers.read"))) return sendJson(res, 403, { error: "Недостаточно прав" });
    try {
      const page = parseAdminPage(url.searchParams, "ordersLimit", 20, 50, "ordersOffset");
      const data = await customerAdminService.getCustomer({
        customerId: adminCustomerMatch[1],
        storeId: session.storeId,
        ordersLimit: page.limit,
        ordersOffset: page.offset
      });
      return sendJson(res, 200, data);
    } catch (error) {
      if (isDbUnavailable(error)) return sendApiError(res, error);
      return sendJson(res, error.status || 500, { error: error.status ? error.message : "Покупатель временно недоступен" });
    }
  }

  if (pathname === "/api/admin/settings/buyer-access-mode" && method === "GET") {
    const session = await requireAdmin(req, res, { csrf: false });
    if (!session) return;
    if (!(await requirePermission(session, "settings.read"))) return sendJson(res, 403, { error: "Недостаточно прав" });
    const state = await buyerAccessState(session.storeId);
    const canWrite = await requirePermission(session, "settings.write");
    return sendJson(res, 200, { ...state, canWrite });
  }

  if (pathname === "/api/admin/settings/buyer-access-mode" && method === "PUT") {
    const session = await requireAdmin(req, res, { csrf: true });
    if (!session) return;
    if (!(await requirePermission(session, "settings.write"))) return sendJson(res, 403, { error: "Недостаточно прав" });
    let body;
    try { body = await readJson(req); } catch (error) { return sendJson(res, error.status || 400, { error: error.message }); }
    const mode = buyerAccessService.normalizeBuyerAccessMode(body && body.mode);
    if (!mode) return sendJson(res, 400, { error: "Некорректный режим покупателей", code: "INVALID_ACCESS_MODE" });
    const state = await buyerAccessState(session.storeId);
    if (mode === state.mode) {
      return sendJson(res, 200, {
        ...state,
        canWrite: true,
        changed: false,
        previousMode: state.mode,
        revokedSessions: 0
      });
    }
    if (mode === "authenticated" && !state.passwordAuthReady) {
      return sendJson(res, 409, {
        error: "Вход покупателей не настроен: отсутствует обязательный секрет",
        code: "CUSTOMER_AUTH_NOT_CONFIGURED"
      });
    }
    try {
      const requestId = requestContext.getStore() ? requestContext.getStore().requestId : null;
      const ip = resolveClientIp(req).ip || null;
      const result = await buyerAccessService.setBuyerAccessMode({
        auth,
        storeId: session.storeId,
        actorId: session.actorId,
        mode,
        requestId,
        ip,
        userAgent: req.headers["user-agent"] || ""
      });
      const updated = await buyerAccessState(session.storeId);
      return sendJson(res, 200, {
        ...updated,
        canWrite: true,
        changed: Boolean(result && result.changed),
        previousMode: result ? result.previousMode : state.mode,
        revokedSessions: result ? Number(result.revokedSessions || 0) : 0
      });
    } catch (error) {
      if (error && error.code === "P0001") {
        if (error.message === "FORBIDDEN") return sendJson(res, 403, { error: "Недостаточно прав" });
        if (error.message === "STORE_NOT_FOUND") return sendJson(res, 404, { error: "Магазин не найден" });
        if (error.message === "INVALID_ACCESS_MODE") return sendJson(res, 400, { error: "Некорректный режим покупателей", code: "INVALID_ACCESS_MODE" });
      }
      return sendApiError(res, error, "Не удалось изменить режим покупателей", 500);
    }
  }

  if (pathname === "/api/admin/settings/checkout" && method === "GET") {
    const session = await requireAdmin(req, res, { csrf: false });
    if (!session) return;
    if (!(await requirePermission(session, "settings.read"))) return sendJson(res, 403, { error: "Недостаточно прав" });
    const state = await buyerAccessService.getCheckoutState({ auth, storeId: session.storeId });
    const canWrite = await requirePermission(session, "settings.write");
    return sendJson(res, 200, { ...state, canWrite });
  }

  if (pathname === "/api/admin/settings/checkout" && method === "PUT") {
    const session = await requireAdmin(req, res, { csrf: true });
    if (!session) return;
    if (!(await requirePermission(session, "settings.write"))) return sendJson(res, 403, { error: "Недостаточно прав" });
    let body;
    try { body = await readJson(req); } catch (error) { return sendJson(res, error.status || 400, { error: error.message }); }
    if (!body || typeof body.enabled !== "boolean") {
      return sendJson(res, 400, { error: "Укажите состояние приёма заказов", code: "INVALID_CHECKOUT_ENABLED" });
    }
    try {
      const requestId = requestContext.getStore() ? requestContext.getStore().requestId : null;
      const result = await buyerAccessService.setCheckoutEnabled({
        auth,
        storeId: session.storeId,
        actorId: session.actorId,
        enabled: body.enabled,
        requestId
      });
      const updated = await buyerAccessService.getCheckoutState({ auth, storeId: session.storeId });
      return sendJson(res, 200, {
        checkoutEnabled: updated.checkoutEnabled,
        canWrite: true,
        changed: Boolean(result && result.changed),
        previousEnabled: result ? result.previous : null
      });
    } catch (error) {
      if (error && (error.code === "CHECKOUT_MAINTENANCE_MIGRATION_REQUIRED" || error.code === "42883")) {
        return sendJson(res, 503, {
          error: "Механизм приостановки заказов ещё не установлен",
          code: "CHECKOUT_MAINTENANCE_MIGRATION_REQUIRED"
        });
      }
      if (error && error.code === "P0001") {
        if (error.message === "FORBIDDEN") return sendJson(res, 403, { error: "Недостаточно прав" });
        if (error.message === "STORE_NOT_FOUND") return sendJson(res, 404, { error: "Магазин не найден" });
        if (error.message === "INVALID_REQUEST") return sendJson(res, 400, { error: "Некорректное состояние приёма заказов" });
      }
      return sendApiError(res, error, "Не удалось изменить приём заказов", 500);
    }
  }

  if (pathname === "/api/admin/orders" && method === "GET") {
    const session = await requireAdmin(req, res, { csrf: false });
    if (!session) return;
    if (!(await requirePermission(session, "orders.read"))) return sendJson(res, 403, { error: "Недостаточно прав" });
    try {
      const requestedLimit = Number.parseInt(url.searchParams.get("limit") || "200", 10);
      const requestedOffset = Number.parseInt(url.searchParams.get("offset") || "0", 10);
      const limit = Number.isFinite(requestedLimit) ? Math.max(1, Math.min(500, requestedLimit)) : 200;
      const offset = Number.isFinite(requestedOffset) ? Math.max(0, requestedOffset) : 0;
      const [orders, total, canConfirmPayment, canReturnInventory] = await Promise.all([
        commerceService.adminListOrders(session.storeId, { limit, offset }),
        commerceService.adminCountOrders(session.storeId),
        requirePermission(session, "payments.write"),
        requirePermission(session, "inventory.adjust")
      ]);
      return sendJson(res, 200, {
        orders,
        today: dateInTimeZone(new Date(), "Asia/Almaty"),
        total,
        limit,
        offset,
        hasMore: offset + orders.length < total,
        canConfirmPayment,
        canReturnInventory
      });
    }
    catch (error) { return sendApiError(res, error, "Заказы временно недоступны", 503); }
  }

  const revokeOrderMatch = pathname.match(/^\/api\/admin\/orders\/([0-9a-f-]+)\/revoke-token$/);
  if (revokeOrderMatch && method === "POST") {
    const session = await requireAdmin(req, res, { csrf: true });
    if (!session) return;
    if (!(await requirePermission(session, "orders.update"))) return sendJson(res, 403, { error: "Недостаточно прав" });
    const revoked = await commerceService.revokeToken(session.storeId, revokeOrderMatch[1]);
    if (!revoked) return sendJson(res, 404, { error: "Заказ не найден" });
    return sendJson(res, 200, { ok: true });
  }

  const adminOrderMatch = pathname.match(/^\/api\/admin\/orders\/([0-9a-f-]+)$/);
  if (adminOrderMatch && method === "GET") {
    const session = await requireAdmin(req, res, { csrf: false });
    if (!session) return;
    if (!(await requirePermission(session, "orders.read"))) return sendJson(res, 403, { error: "Недостаточно прав" });
    try { return sendJson(res, 200, { order: await commerceService.adminGetOrder(session.storeId, adminOrderMatch[1]) }); }
    catch (error) { return isDbUnavailable(error) ? sendApiError(res, error) : sendJson(res, 404, { error: "Заказ не найден" }); }
  }

  if ((pathname === "/api/auth/login" || pathname === "/api/admin/login") && method === "POST") {
    if (!sameOrigin(req)) return sendJson(res, 403, { error: "Запрос отклонён" });
    let body;
    try { body = await readJson(req); } catch (error) { return sendJson(res, error.status || 400, { error: error.message }); }
    if (typeof body.login !== "string" || typeof body.password !== "string") {
      return sendJson(res, 400, { error: "Укажите логин и пароль" });
    }
    try {
      const result = await auth.login({
        login: body.login,
        password: body.password,
        ip: resolveClientIp(req).ip,
        ipMode: resolveClientIp(req).mode,
        userAgent: req.headers["user-agent"] || ""
      });
      if (!result.ok) {
        if (result.status === 429) return sendJson(res, 429, {
          error: "Слишком много попыток. Попробуйте позже.",
          reason: result.reason || "rate_limited"
        });
        if (result.status === 503) return sendJson(res, 503, {
          error: "Авторизация временно недоступна",
          reason: result.reason || "unavailable"
        });
        return sendJson(res, 401, { error: "Неверный логин или пароль" });
      }
      setAuthCookies(res, result);
      return sendJson(res, 200, {
        ok: true,
        user: result.user,
        storeId: result.storeId,
        csrfToken: result.csrf,
        expiresAt: result.expiresAt
      });
    } catch (error) {
      if (isDbUnavailable(error)) return sendApiError(res, error);
      if (error.status === 503) return sendJson(res, 503, { error: "Авторизация не настроена" });
      log("error", "login_error", { status: 500, error_code: error.code || "LOGIN_FAILED" });
      return sendJson(res, 500, { error: "Не удалось выполнить вход" });
    }
  }

  if ((pathname === "/api/auth/logout" || pathname === "/api/admin/logout") && method === "POST") {
    const session = await requireAdmin(req, res, { csrf: true });
    if (!session && res.writableEnded) return;
    if (session) await auth.logout(session.tokenCookie);
    clearAuthCookies(res);
    return sendJson(res, 200, { ok: true });
  }

  if ((pathname === "/api/auth/me" || pathname === "/api/admin/session") && method === "GET") {
    if (!auth.ready) return sendJson(res, 503, { authenticated: false, error: "Авторизация не настроена" });
    const session = await auth.getSession(req);
    if (!session) return sendJson(res, 401, { authenticated: false });
    const cookies = authModule.parseCookies(req);
    return sendJson(res, 200, authMeResponse(session, cookies[authModule.CSRF_COOKIE] || null));
  }

  if (pathname === "/api/auth/password" && method === "POST") {
    const session = await requireAdmin(req, res, { csrf: true });
    if (!session) return;
    let body;
    try { body = await readJson(req); } catch (error) { return sendJson(res, error.status || 400, { error: error.message }); }
    if (typeof body.currentPassword !== "string" || typeof body.newPassword !== "string" || body.newPassword.length < ADMIN_PASSWORD_MIN_LENGTH) {
      return sendJson(res, 400, { error: `Новый пароль должен содержать минимум ${ADMIN_PASSWORD_MIN_LENGTH} символов` });
    }
    try {
      const changed = await auth.changePassword(session, body.currentPassword, body.newPassword);
      if (!changed) return sendJson(res, 401, { error: "Неверный текущий пароль" });
      return sendJson(res, 200, { ok: true });
    } catch (error) {
      if (isDbUnavailable(error)) return sendApiError(res, error);
      log("error", "password_change_error", { status: 500, error_code: error.code || "PASSWORD_CHANGE_FAILED" });
      return sendJson(res, 500, { error: "Не удалось сменить пароль" });
    }
  }

  if (pathname === "/api/auth/sessions" && method === "GET") {
    const session = await requireAdmin(req, res, { csrf: false });
    if (!session) return;
    const rows = process.env.AUTH_SESSION_LIST === "0" ? [] : session.user.is_super_admin
      ? await auth.query(
        "SELECT s.id,s.user_id,u.email,s.created_at,s.last_seen_at,s.expires_at,s.revoked_at,s.ip,s.user_agent FROM public.sessions s JOIN public.users u ON u.id=s.user_id ORDER BY s.created_at DESC LIMIT 100"
      )
      : await auth.query(
        "SELECT id,user_id,created_at,last_seen_at,expires_at,revoked_at,ip,user_agent FROM public.sessions WHERE user_id=$1 ORDER BY created_at DESC LIMIT 50",
        [session.actorId]
      );
    return sendJson(res, 200, { sessions: rows.rows });
  }

  const revokeMatch = pathname.match(/^\/api\/auth\/sessions\/([0-9a-f-]+)\/revoke$/);
  if (revokeMatch && method === "POST") {
    const session = await requireAdmin(req, res, { csrf: true });
    if (!session) return;
    const revoked = await auth.revokeSession(revokeMatch[1], session.actorId, session.user.is_super_admin);
    if (!revoked) return sendJson(res, 404, { error: "Сессия не найдена" });
    return sendJson(res, 200, { ok: true });
  }

  if (pathname === "/api/auth/users" && method === "POST") {
    const session = await requireAdmin(req, res, { csrf: true, superAdmin: true });
    if (!session) return;
    let body;
    try { body = await readJson(req); } catch (error) { return sendJson(res, error.status || 400, { error: error.message }); }
    if (typeof body.email !== "string" || typeof body.fullName !== "string" || typeof body.password !== "string" || body.password.length < 12 || typeof body.storeId !== "string" || typeof body.roleCode !== "string") {
      return sendJson(res, 400, { error: "Заполните email, имя, пароль (12+), магазин и роль" });
    }
    try {
      const id = await auth.createUser({ ...body, actorId: session.actorId, ip: requestIp(req), userAgent: req.headers["user-agent"] || "" });
      return sendJson(res, 201, { ok: true, id });
    } catch (error) {
      if (isDbUnavailable(error)) return sendApiError(res, error);
      if (error.code === "23505") return sendJson(res, 409, { error: "Пользователь с таким email уже существует" });
      console.error("Ошибка создания сотрудника:", error.message);
      return sendJson(res, 500, { error: "Не удалось создать сотрудника" });
    }
  }

  const statusMatch = pathname.match(/^\/api\/auth\/users\/([0-9a-f-]+)\/status$/);
  if (statusMatch && method === "PATCH") {
    const session = await requireAdmin(req, res, { csrf: true, superAdmin: true });
    if (!session) return;
    let body;
    try { body = await readJson(req); } catch (error) { return sendJson(res, error.status || 400, { error: error.message }); }
    if (!["active", "suspended"].includes(body.status)) return sendJson(res, 400, { error: "Некорректный статус" });
    if (statusMatch[1] === session.actorId && body.status !== "active") return sendJson(res, 400, { error: "Нельзя отключить собственную учётную запись" });
    try {
      await auth.setUserStatus(statusMatch[1], body.status, session.actorId, requestIp(req), req.headers["user-agent"] || "");
      return sendJson(res, 200, { ok: true });
    } catch (error) {
      console.error("Ошибка изменения статуса:", error.message);
      return sendJson(res, 500, { error: "Не удалось изменить статус" });
    }
  }

  const resetMatch = pathname.match(/^\/api\/auth\/users\/([0-9a-f-]+)\/password$/);
  if (resetMatch && method === "POST") {
    const session = await requireAdmin(req, res, { csrf: true, superAdmin: true });
    if (!session) return;
    let body;
    try { body = await readJson(req); } catch (error) { return sendJson(res, error.status || 400, { error: error.message }); }
    if (typeof body.password !== "string" || body.password.length < 12) return sendJson(res, 400, { error: "Пароль должен содержать минимум 12 символов" });
    try {
      await auth.resetUserPassword(resetMatch[1], body.password, session.actorId, requestIp(req), req.headers["user-agent"] || "");
      return sendJson(res, 200, { ok: true });
    } catch (error) {
      console.error("Ошибка сброса пароля:", error.message);
      return sendJson(res, 500, { error: "Не удалось сбросить пароль" });
    }
  }

  const orderStatusMatch = pathname.match(/^\/api\/admin\/orders\/([0-9a-f-]+)\/status$/);
  if (orderStatusMatch && (method === "POST" || method === "PATCH")) {
    const session = await requireAdmin(req, res, { csrf: true });
    if (!session) return;
    if (!(await requirePermission(session, "orders.update"))) return sendJson(res, 403, { error: "Недостаточно прав" });
    let body;
    try { body = await readJson(req); } catch (error) { return sendJson(res, error.status || 400, { error: error.message }); }
    if (typeof body.status !== "string") return sendJson(res, 400, { error: "Укажите статус" });
    try {
      const result = await auth.signedOrderStatus(session, orderStatusMatch[1], body.status, text(body.reason, 500));
      return sendJson(res, 200, { ok: true, status: result.rows[0].result });
    } catch (error) {
      if (isDbUnavailable(error)) return sendApiError(res, error);
      console.error(JSON.stringify({ ts: new Date().toISOString(), level: "error", event: "order_status_error", code: error.code || null, message: String(error.message || "unknown").slice(0, 180) }));
      const inventoryErrors = {
        RESERVATION_NOT_FOUND: [409, "Резерв заказа не найден"],
        RESERVATION_NOT_ACTIVE: [409, "Резерв заказа не активен"],
        RESERVATION_QUANTITY_MISMATCH: [409, "Количество резерва не совпадает с количеством позиции"],
        RESERVATION_INSUFFICIENT: [409, "Недостаточно зарезервированного товара"],
        ORDER_HAS_NO_ITEMS: [409, "В заказе нет позиций"],
        ORDER_NOT_COMPLETED: [409, "Заказ не завершён"],
        CANCELLATION_REASON_REQUIRED: [400, "Необходимо указать причину отмены и возврата товара"],
        ACTOR_REQUIRED: [403, "Требуется автор изменения"],
        INVENTORY_OVERFLOW: [409, "Превышено максимальное количество на складе"]
      };
      if (inventoryErrors[error.message]) {
        return sendJson(res, inventoryErrors[error.message][0], {
          error: inventoryErrors[error.message][1],
          code: error.message
        });
      }
      const code = error.code || "AUTH_OPERATION_FAILED";
      const status = /FORBIDDEN|INVALID_TRANSITION|AUTH_/.test(error.message) ? 403 : 400;
      return sendJson(res, status, { error: code });
    }
  }

  const orderReturnMatch = pathname.match(/^\/api\/admin\/orders\/([0-9a-f-]+)\/items\/([0-9a-f-]+)\/returns$/);
  if (orderReturnMatch && method === "POST") {
    const session = await requireAdmin(req, res, { csrf: true });
    if (!session) return;
    if (req.headers["x-requested-with"] !== "nissomarket-admin") {
      return sendJson(res, 403, { error: "Запрос отклонён" });
    }
    if (!(await requirePermission(session, "inventory.adjust"))) {
      return sendJson(res, 403, { error: "Недостаточно прав", code: "FORBIDDEN" });
    }
    let body;
    try { body = await readJson(req); } catch (error) { return sendJson(res, error.status || 400, { error: error.message }); }
    try {
      const result = await inventoryService.recordOrderReturn(
        session.storeId, orderReturnMatch[1], orderReturnMatch[2], body,
        { actorId: session.actorId, idempotencyKey: req.headers["idempotency-key"], requestId: null }
      );
      return sendJson(res, 200, { ok: true, result });
    } catch (error) {
      if (isDbUnavailable(error)) return sendApiError(res, error);
      return sendJson(res, error.status || 500, {
        error: error.status ? error.message : "Не удалось оформить возврат",
        ...(error.code ? { code: error.code } : {})
      });
    }
  }

  const orderPaymentConfirmMatch = pathname.match(/^\/api\/admin\/orders\/([0-9a-f-]+)\/payment\/confirm$/);
  if (orderPaymentConfirmMatch && method === "POST") {
    const session = await requireAdmin(req, res, { csrf: true });
    if (!session) return;
    if (req.headers["x-requested-with"] !== "nissomarket-admin") {
      return sendJson(res, 403, { error: "Запрос отклонён" });
    }
    if (!(await requirePermission(session, "payments.write"))) return sendJson(res, 403, { error: "Недостаточно прав" });
    let body;
    try { body = await readJson(req); } catch (error) { return sendJson(res, error.status || 400, { error: error.message }); }
    try {
      const result = await auth.signedConfirmOrderPayment(
        session,
        orderPaymentConfirmMatch[1],
        text(body.reason, 500) || "manual payment confirmation"
      );
      return sendJson(res, 200, { ok: true, payment: result.rows[0].result });
    } catch (error) {
      if (isDbUnavailable(error)) return sendApiError(res, error);
      const raw = String(error && error.message ? error.message : "");
      const code = /^[A-Z0-9_]+$/.test(raw) ? raw : "PAYMENT_CONFIRM_FAILED";
      const messages = {
        ORDER_NOT_FOUND: "Заказ не найден",
        PAYMENT_NOT_FOUND: "Платёж по заказу не найден",
        ORDER_NOT_PAYABLE: "Нельзя подтвердить оплату отменённого или истёкшего заказа",
        PAYMENT_NOT_PAYABLE: "Платёж уже завершён или недоступен для подтверждения",
        INVALID_TRANSITION: "Недопустимый переход оплаты",
        FORBIDDEN: "Недостаточно прав",
        AUTH_REQUEST_CONFLICT: "Повторите попытку"
      };
      const status = code === "ORDER_NOT_FOUND" || code === "PAYMENT_NOT_FOUND" ? 404
        : code === "ORDER_NOT_PAYABLE" || code === "PAYMENT_NOT_PAYABLE" || code === "INVALID_TRANSITION" || code === "AUTH_REQUEST_CONFLICT" ? 409
        : code === "FORBIDDEN" || code.startsWith("AUTH_") ? 403
        : 500;
      return sendJson(res, status, {
        error: messages[code] || "Не удалось подтвердить оплату",
        ...(code !== "PAYMENT_CONFIRM_FAILED" ? { code } : {})
      });
    }
  }

  if (pathname === "/api/admin/categories" && method === "GET") {
    const session = await requireAdmin(req, res, { csrf: false });
    if (!session) return;
    if (!(await requirePermission(session, "categories.read"))) return sendJson(res, 403, { error: "Недостаточно прав" });
    try {
      return sendJson(res, 200, { categories: await productService.listAdminCategories(session.storeId) });
    } catch (error) {
      return isDbUnavailable(error) ? sendApiError(res, error) : sendJson(res, 503, { error: "Каталог временно недоступен" });
    }
  }

  if (pathname === "/api/admin/categories" && method === "POST") {
    const session = await requireAdmin(req, res, { csrf: true });
    if (!session) return;
    if (req.headers["x-requested-with"] !== "nissomarket-admin") {
      return sendJson(res, 403, { error: "Запрос отклонён" });
    }
    if (!(await requirePermission(session, "categories.write"))) return sendJson(res, 403, { error: "Недостаточно прав" });
    try {
      const body = await readJson(req);
      const result = await productService.createCategory(session.storeId, body);
      await auth.query(
        "INSERT INTO public.audit_logs(store_id,actor_user_id,action,entity_type,entity_id,after) VALUES ($1,$2,'category.create','category',$3,$4::jsonb)",
        [session.storeId, session.actorId, result.category.id, JSON.stringify({ name: result.category.name })]
      ).catch(() => {});
      return sendJson(res, 201, result);
    } catch (error) {
      return isDbUnavailable(error) ? sendApiError(res, error) : sendJson(res, error.status || 500, { error: error.status ? error.message : "Не удалось создать категорию" });
    }
  }

  const adminCategoryMatch = pathname.match(/^\/api\/admin\/categories\/([^/]+)$/);
  if (adminCategoryMatch && method === "PATCH") {
    const session = await requireAdmin(req, res, { csrf: true });
    if (!session) return;
    if (req.headers["x-requested-with"] !== "nissomarket-admin") {
      return sendJson(res, 403, { error: "Запрос отклонён" });
    }
    if (!(await requirePermission(session, "categories.write"))) return sendJson(res, 403, { error: "Недостаточно прав" });
    try {
      const body = await readJson(req);
      const result = await productService.updateCategory(session.storeId, decodeURIComponent(adminCategoryMatch[1]), body);
      await auth.query(
        "INSERT INTO public.audit_logs(store_id,actor_user_id,action,entity_type,entity_id,after) VALUES ($1,$2,'category.update','category',$3,$4::jsonb)",
        [session.storeId, session.actorId, result.category.id, JSON.stringify({ name: result.category.name })]
      ).catch(() => {});
      return sendJson(res, 200, result);
    } catch (error) {
      return isDbUnavailable(error) ? sendApiError(res, error) : sendJson(res, error.status || 500, { error: error.status ? error.message : "Не удалось сохранить категорию" });
    }
  }

  if (pathname === "/api/admin/products" && method === "GET") {
    const session = await requireAdmin(req, res, { csrf: false });
    if (!session) return;
    if (!(await requirePermission(session, "products.read"))) return sendJson(res, 403, { error: "Недостаточно прав" });
    try {
      const products = await productService.listAdmin(session.storeId);
      return sendJson(res, 200, await adminProductsPayload(session, products));
    } catch (error) {
      return isDbUnavailable(error) ? sendApiError(res, error) : sendJson(res, 503, { error: "Каталог временно недоступен" });
    }
  }

  const inventoryOperationMatch = pathname.match(/^\/api\/admin\/products\/([^/]+)\/inventory\/operations$/);
  if (inventoryOperationMatch && method === "POST") {
    const session = await requireAdmin(req, res, { csrf: true });
    if (!session) return;
    if (req.headers["x-requested-with"] !== "nissomarket-admin") {
      return sendJson(res, 403, { error: "Запрос отклонён" });
    }
    if (!(await requirePermission(session, "inventory.adjust"))) {
      return sendJson(res, 403, { error: "Недостаточно прав", code: "FORBIDDEN" });
    }
    const productId = decodeURIComponent(inventoryOperationMatch[1]);
    try {
      const body = await readJson(req);
      const result = await inventoryService.applyInventoryOperation(session.storeId, productId, body, {
        actorId: session.actorId,
        idempotencyKey: req.headers["idempotency-key"]
      });
      return sendJson(res, 200, result);
    } catch (error) {
      if (isDbUnavailable(error)) return sendApiError(res, error);
      return sendJson(res, error.status || 500, {
        error: error.status ? error.message : "Не удалось выполнить складскую операцию",
        ...(error.code ? { code: error.code } : {})
      });
    }
  }

  if (pathname === "/api/admin/inventory/initial-stock/export" && method === "GET") {
    const session = await requireAdmin(req, res, { csrf: false });
    if (!session) return;
    if (!(await requirePermission(session, "inventory.read"))) return sendJson(res, 403, { error: "Недостаточно прав" });
    try {
      const canImport = await requirePermission(session, "inventory.adjust");
      const data = await inventoryService.exportInitialStock(session.storeId);
      return sendJson(res, 200, { ...data, canImport });
    } catch (error) {
      if (isDbUnavailable(error)) return sendApiError(res, error);
      return sendJson(res, error.status || 500, {
        error: error.status ? error.message : "Не удалось подготовить экспорт начальных остатков",
        ...(error.code ? { code: error.code } : {})
      });
    }
  }

  if (pathname === "/api/admin/inventory/initial-stock/preview" && method === "POST") {
    const session = await requireAdmin(req, res, { csrf: true });
    if (!session) return;
    if (req.headers["x-requested-with"] !== "nissomarket-admin") {
      return sendJson(res, 403, { error: "Запрос отклонён" });
    }
    if (!(await requirePermission(session, "inventory.adjust"))) {
      return sendJson(res, 403, { error: "Недостаточно прав", code: "FORBIDDEN" });
    }
    let body;
    try { body = await readJson(req); } catch (error) { return sendJson(res, error.status || 400, { error: error.message }); }
    try {
      const result = await inventoryService.previewInitialStockImport(session.storeId, session.actorId, body && body.csv);
      return sendJson(res, 200, result);
    } catch (error) {
      if (isDbUnavailable(error)) return sendApiError(res, error);
      return sendJson(res, error.status || 500, {
        error: error.status ? error.message : "Не удалось проверить файл начальных остатков",
        ...(error.code ? { code: error.code } : {})
      });
    }
  }

  if (pathname === "/api/admin/inventory/initial-stock/apply" && method === "POST") {
    const session = await requireAdmin(req, res, { csrf: true });
    if (!session) return;
    if (req.headers["x-requested-with"] !== "nissomarket-admin") {
      return sendJson(res, 403, { error: "Запрос отклонён" });
    }
    if (!(await requirePermission(session, "inventory.adjust"))) {
      return sendJson(res, 403, { error: "Недостаточно прав", code: "FORBIDDEN" });
    }
    let body;
    try { body = await readJson(req); } catch (error) { return sendJson(res, error.status || 400, { error: error.message }); }
    try {
      const result = await inventoryService.applyInitialStockImport(session.storeId, session.actorId, body);
      return sendJson(res, 200, result);
    } catch (error) {
      if (isDbUnavailable(error)) return sendApiError(res, error);
      return sendJson(res, error.status || 500, {
        error: error.status ? error.message : "Не удалось применить импорт начальных остатков",
        ...(error.code ? { code: error.code } : {})
      });
    }
  }

  if (pathname === "/api/admin/inventory/analytics" && method === "GET") {
    const session = await requireAdmin(req, res, { csrf: false });
    if (!session) return;
    if (!(await requirePermission(session, "inventory.read"))) return sendJson(res, 403, { error: "Недостаточно прав" });
    const rawLimit = url.searchParams.get("limit");
    const limit = rawLimit === null ? 50 : Number(rawLimit);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      return sendJson(res, 400, { error: "Некорректный лимит" });
    }
    try {
      return sendJson(res, 200, await inventoryService.getInventoryAnalytics(session.storeId, { limit }));
    } catch (error) {
      if (isDbUnavailable(error)) return sendApiError(res, error);
      return sendJson(res, error.status || 500, {
        error: error.status ? error.message : "Не удалось загрузить складскую аналитику",
        ...(error.code ? { code: error.code } : {})
      });
    }
  }

  if (pathname === "/api/admin/inventory/movements" && method === "GET") {
    const session = await requireAdmin(req, res, { csrf: false });
    if (!session) return;
    if (!(await requirePermission(session, "inventory.read"))) return sendJson(res, 403, { error: "Недостаточно прав" });
    const variantId = url.searchParams.get("variantId") || "";
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(variantId)) {
      return sendJson(res, 400, { error: "Укажите корректный variantId" });
    }
    const rawLimit = url.searchParams.get("limit");
    const limit = rawLimit === null ? 50 : Number(rawLimit);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      return sendJson(res, 400, { error: "Некорректный лимит" });
    }
    try {
      return sendJson(res, 200, await inventoryService.listMovements(session.storeId, variantId, { limit }));
    } catch (error) {
      if (isDbUnavailable(error)) return sendApiError(res, error);
      return sendJson(res, error.status || 500, {
        error: error.status ? error.message : "Не удалось загрузить историю остатков",
        ...(error.code ? { code: error.code } : {})
      });
    }
  }

  if (pathname === "/api/admin/stocktakes" && method === "GET") {
    const session = await requireAdmin(req, res, { csrf: false });
    if (!session) return;
    if (!(await requirePermission(session, "inventory.read"))) return sendJson(res, 403, { error: "Недостаточно прав" });
    try {
      return sendJson(res, 200, { stocktakes: await stocktakeService.listStocktakes(session.storeId) });
    } catch (error) {
      if (isDbUnavailable(error)) return sendApiError(res, error);
      return sendJson(res, error.status || 500, {
        error: error.status ? error.message : "Не удалось загрузить инвентаризации",
        ...(error.code ? { code: error.code } : {})
      });
    }
  }

  if (pathname === "/api/admin/stocktakes" && method === "POST") {
    const session = await requireAdmin(req, res, { csrf: true });
    if (!session) return;
    if (req.headers["x-requested-with"] !== "nissomarket-admin") {
      return sendJson(res, 403, { error: "Запрос отклонён" });
    }
    if (!(await requirePermission(session, "inventory.adjust"))) {
      return sendJson(res, 403, { error: "Недостаточно прав", code: "FORBIDDEN" });
    }
    try {
      const body = await readJson(req);
      const result = await stocktakeService.createStocktake(session.storeId, body, { actorId: session.actorId });
      return sendJson(res, 201, result);
    } catch (error) {
      if (isDbUnavailable(error)) return sendApiError(res, error);
      return sendJson(res, error.status || 500, {
        error: error.status ? error.message : "Не удалось создать инвентаризацию",
        ...(error.code ? { code: error.code } : {})
      });
    }
  }

  const stocktakeItemMatch = pathname.match(/^\/api\/admin\/stocktakes\/([^/]+)\/items\/([^/]+)$/);
  if (stocktakeItemMatch && method === "PATCH") {
    const session = await requireAdmin(req, res, { csrf: true });
    if (!session) return;
    if (req.headers["x-requested-with"] !== "nissomarket-admin") {
      return sendJson(res, 403, { error: "Запрос отклонён" });
    }
    if (!(await requirePermission(session, "inventory.adjust"))) {
      return sendJson(res, 403, { error: "Недостаточно прав", code: "FORBIDDEN" });
    }
    const stocktakeId = decodeURIComponent(stocktakeItemMatch[1]);
    const itemId = decodeURIComponent(stocktakeItemMatch[2]);
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(stocktakeId) ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(itemId)) {
      return sendJson(res, 400, { error: "Укажите корректный идентификатор инвентаризации" });
    }
    try {
      const body = await readJson(req);
      const result = await stocktakeService.updateStocktakeItem(
        session.storeId, stocktakeId, itemId, body, { actorId: session.actorId }
      );
      return sendJson(res, 200, result);
    } catch (error) {
      if (isDbUnavailable(error)) return sendApiError(res, error);
      return sendJson(res, error.status || 500, {
        error: error.status ? error.message : "Не удалось сохранить фактический остаток",
        ...(error.code ? { code: error.code } : {}),
        ...(error.details ? { details: error.details } : {})
      });
    }
  }

  const stocktakeCompleteMatch = pathname.match(/^\/api\/admin\/stocktakes\/([^/]+)\/complete$/);
  if (stocktakeCompleteMatch && method === "POST") {
    const session = await requireAdmin(req, res, { csrf: true });
    if (!session) return;
    if (req.headers["x-requested-with"] !== "nissomarket-admin") {
      return sendJson(res, 403, { error: "Запрос отклонён" });
    }
    if (!(await requirePermission(session, "inventory.adjust"))) {
      return sendJson(res, 403, { error: "Недостаточно прав", code: "FORBIDDEN" });
    }
    const stocktakeId = decodeURIComponent(stocktakeCompleteMatch[1]);
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(stocktakeId)) {
      return sendJson(res, 400, { error: "Укажите корректный идентификатор инвентаризации" });
    }
    try {
      const result = await stocktakeService.completeStocktake(session.storeId, stocktakeId, { actorId: session.actorId });
      return sendJson(res, 200, result);
    } catch (error) {
      if (isDbUnavailable(error)) return sendApiError(res, error);
      return sendJson(res, error.status || 500, {
        error: error.status ? error.message : "Не удалось завершить инвентаризацию",
        ...(error.code ? { code: error.code } : {}),
        ...(error.details ? { details: error.details } : {})
      });
    }
  }

  const stocktakeCancelMatch = pathname.match(/^\/api\/admin\/stocktakes\/([^/]+)\/cancel$/);
  if (stocktakeCancelMatch && method === "POST") {
    const session = await requireAdmin(req, res, { csrf: true });
    if (!session) return;
    if (req.headers["x-requested-with"] !== "nissomarket-admin") {
      return sendJson(res, 403, { error: "Запрос отклонён" });
    }
    if (!(await requirePermission(session, "inventory.adjust"))) {
      return sendJson(res, 403, { error: "Недостаточно прав", code: "FORBIDDEN" });
    }
    const stocktakeId = decodeURIComponent(stocktakeCancelMatch[1]);
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(stocktakeId)) {
      return sendJson(res, 400, { error: "Укажите корректный идентификатор инвентаризации" });
    }
    try {
      const result = await stocktakeService.cancelStocktake(session.storeId, stocktakeId, { actorId: session.actorId });
      return sendJson(res, 200, result);
    } catch (error) {
      if (isDbUnavailable(error)) return sendApiError(res, error);
      return sendJson(res, error.status || 500, {
        error: error.status ? error.message : "Не удалось отменить инвентаризацию",
        ...(error.code ? { code: error.code } : {})
      });
    }
  }

  const stocktakeMatch = pathname.match(/^\/api\/admin\/stocktakes\/([^/]+)$/);
  if (stocktakeMatch && method === "GET") {
    const session = await requireAdmin(req, res, { csrf: false });
    if (!session) return;
    if (!(await requirePermission(session, "inventory.read"))) return sendJson(res, 403, { error: "Недостаточно прав" });
    const stocktakeId = decodeURIComponent(stocktakeMatch[1]);
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(stocktakeId)) {
      return sendJson(res, 400, { error: "Укажите корректный идентификатор инвентаризации" });
    }
    try {
      return sendJson(res, 200, { stocktake: await stocktakeService.getStocktake(session.storeId, stocktakeId) });
    } catch (error) {
      if (isDbUnavailable(error)) return sendApiError(res, error);
      return sendJson(res, error.status || 500, {
        error: error.status ? error.message : "Не удалось загрузить инвентаризацию",
        ...(error.code ? { code: error.code } : {})
      });
    }
  }

  if (pathname === "/api/admin/products" && method === "POST") {
    const session = await requireAdmin(req, res, { csrf: true });
    if (!session) return;
    if (req.headers["x-requested-with"] !== "nissomarket-admin") {
      return sendJson(res, 403, { error: "Запрос отклонён" });
    }
    if (!(await requirePermission(session, "products.write"))) return sendJson(res, 403, { error: "Недостаточно прав" });
    try {
      const body = await readJson(req);
      const saved = await productService.upsert(session.storeId, body);
      await auth.query(
        "INSERT INTO public.audit_logs(store_id,actor_user_id,action,entity_type,entity_id,after) VALUES ($1,$2,'product.create','product',$3,$4::jsonb)",
        [session.storeId, session.actorId, saved.internalId, JSON.stringify({ legacy_id: saved.id })]
      ).catch(() => {});
      const payload = await adminProductsPayload(session, await productService.listAdmin(session.storeId));
      return sendJson(res, 201, { product: saved, ...payload });
    } catch (error) {
      return isDbUnavailable(error) ? sendApiError(res, error) : sendJson(res, error.status || 500, { error: error.status ? error.message : "Не удалось сохранить товар" });
    }
  }

  const productVariantsMatch = pathname.match(/^\/api\/admin\/products\/([^/]+)\/variants$/);
  if (productVariantsMatch && (method === "GET" || method === "POST")) {
    const session = await requireAdmin(req, res, { csrf: method !== "GET" });
    if (!session) return;
    if (method !== "GET" && req.headers["x-requested-with"] !== "nissomarket-admin") {
      return sendJson(res, 403, { error: "Запрос отклонён" });
    }
    if (!(await requirePermission(session, method === "GET" ? "products.read" : "products.write"))) {
      return sendJson(res, 403, { error: "Недостаточно прав" });
    }
    const productId = decodeURIComponent(productVariantsMatch[1]);
    if (method === "GET") {
      try {
        return sendJson(res, 200, await productService.listProductVariants(session.storeId, productId));
      } catch (error) {
        if (isDbUnavailable(error)) return sendApiError(res, error);
        return sendJson(res, error.status || 500, {
          error: error.status ? error.message : "Не удалось загрузить варианты",
          ...(error.code ? { code: error.code } : {})
        });
      }
    }
    try {
      const body = await readJson(req);
      const result = await productService.createProductVariant(session.storeId, productId, body);
      await auth.query(
        "INSERT INTO public.audit_logs(store_id,actor_user_id,action,entity_type,entity_id,after) VALUES ($1,$2,'variant.create','product_variant',$3,$4::jsonb)",
        [session.storeId, session.actorId, result.variant.id, JSON.stringify({ product_id: productId, variant_key: result.variant.variant_key })]
      ).catch(() => {});
      return sendJson(res, 201, result);
    } catch (error) {
      if (isDbUnavailable(error)) return sendApiError(res, error);
      return sendJson(res, error.status || 500, {
        error: error.status ? error.message : "Не удалось создать вариант",
        ...(error.code ? { code: error.code } : {})
      });
    }
  }

  const productVariantMatch = pathname.match(/^\/api\/admin\/products\/([^/]+)\/variants\/([0-9a-f-]+)$/i);
  if (productVariantMatch && (method === "PATCH" || method === "PUT" || method === "DELETE")) {
    const session = await requireAdmin(req, res, { csrf: true });
    if (!session) return;
    if (req.headers["x-requested-with"] !== "nissomarket-admin") {
      return sendJson(res, 403, { error: "Запрос отклонён" });
    }
    if (!(await requirePermission(session, "products.write"))) return sendJson(res, 403, { error: "Недостаточно прав" });
    const productId = decodeURIComponent(productVariantMatch[1]);
    const variantId = productVariantMatch[2];
    try {
      let result;
      if (method === "DELETE") {
        result = await productService.deactivateProductVariant(session.storeId, productId, variantId);
      } else {
        const body = await readJson(req);
        result = await productService.updateProductVariant(session.storeId, productId, variantId, body);
      }
      if (method === "DELETE") {
        await auth.query(
          "INSERT INTO public.audit_logs(store_id,actor_user_id,action,entity_type,entity_id,after) VALUES ($1,$2,'variant.deactivate','product_variant',$3,$4::jsonb)",
          [session.storeId, session.actorId, variantId, JSON.stringify({ product_id: productId })]
        ).catch(() => {});
      } else {
        await auth.query(
          "INSERT INTO public.audit_logs(store_id,actor_user_id,action,entity_type,entity_id,after) VALUES ($1,$2,'variant.update','product_variant',$3,$4::jsonb)",
          [session.storeId, session.actorId, variantId, JSON.stringify({ product_id: productId })]
        ).catch(() => {});
      }
      return sendJson(res, 200, result);
    } catch (error) {
      if (isDbUnavailable(error)) return sendApiError(res, error);
      return sendJson(res, error.status || 500, {
        error: error.status ? error.message : (method === "DELETE" ? "Не удалось деактивировать вариант" : "Не удалось сохранить вариант"),
        ...(error.code ? { code: error.code } : {})
      });
    }
  }

  const productImagesMatch = pathname.match(/^\/api\/admin\/products\/([^/]+)\/images$/);
  if (productImagesMatch && method === "POST") {
    const session = await requireAdmin(req, res, { csrf: true });
    if (!session) return;
    if (req.headers["x-requested-with"] !== "nissomarket-admin") {
      return sendJson(res, 403, { error: "Запрос отклонён" });
    }
    if (!(await requirePermission(session, "products.write"))) return sendJson(res, 403, { error: "Недостаточно прав" });
    const productId = decodeURIComponent(productImagesMatch[1]);
    try {
      const body = await readJson(req);
      return sendJson(res, 201, await productService.addProductImage(session.storeId, productId, body));
    } catch (error) {
      if (isDbUnavailable(error)) return sendApiError(res, error);
      return sendJson(res, error.status || 500, {
        error: error.status ? error.message : "Не удалось добавить фото",
        ...(error.code ? { code: error.code } : {})
      });
    }
  }

  const productImageReorderMatch = pathname.match(/^\/api\/admin\/products\/([^/]+)\/images\/reorder$/);
  if (productImageReorderMatch && method === "POST") {
    const session = await requireAdmin(req, res, { csrf: true });
    if (!session) return;
    if (req.headers["x-requested-with"] !== "nissomarket-admin") {
      return sendJson(res, 403, { error: "Запрос отклонён" });
    }
    if (!(await requirePermission(session, "products.write"))) return sendJson(res, 403, { error: "Недостаточно прав" });
    const productId = decodeURIComponent(productImageReorderMatch[1]);
    try {
      const body = await readJson(req);
      return sendJson(res, 200, await productService.reorderProductImages(session.storeId, productId, body.imageIds));
    } catch (error) {
      if (isDbUnavailable(error)) return sendApiError(res, error);
      return sendJson(res, error.status || 500, {
        error: error.status ? error.message : "Не удалось изменить порядок фото",
        ...(error.code ? { code: error.code } : {})
      });
    }
  }

  const productImagePrimaryMatch = pathname.match(/^\/api\/admin\/products\/([^/]+)\/images\/([0-9a-f-]+)\/primary$/i);
  if (productImagePrimaryMatch && method === "POST") {
    const session = await requireAdmin(req, res, { csrf: true });
    if (!session) return;
    if (req.headers["x-requested-with"] !== "nissomarket-admin") {
      return sendJson(res, 403, { error: "Запрос отклонён" });
    }
    if (!(await requirePermission(session, "products.write"))) return sendJson(res, 403, { error: "Недостаточно прав" });
    try {
      return sendJson(res, 200, await productService.setPrimaryProductImage(
        session.storeId,
        decodeURIComponent(productImagePrimaryMatch[1]),
        productImagePrimaryMatch[2]
      ));
    } catch (error) {
      if (isDbUnavailable(error)) return sendApiError(res, error);
      return sendJson(res, error.status || 500, {
        error: error.status ? error.message : "Не удалось выбрать главное фото",
        ...(error.code ? { code: error.code } : {})
      });
    }
  }

  const productImageDeleteMatch = pathname.match(/^\/api\/admin\/products\/([^/]+)\/images\/([0-9a-f-]+)$/i);
  if (productImageDeleteMatch && method === "DELETE") {
    const session = await requireAdmin(req, res, { csrf: true });
    if (!session) return;
    if (req.headers["x-requested-with"] !== "nissomarket-admin") {
      return sendJson(res, 403, { error: "Запрос отклонён" });
    }
    if (!(await requirePermission(session, "products.write"))) return sendJson(res, 403, { error: "Недостаточно прав" });
    try {
      return sendJson(res, 200, await productService.deleteProductImage(
        session.storeId,
        decodeURIComponent(productImageDeleteMatch[1]),
        productImageDeleteMatch[2]
      ));
    } catch (error) {
      if (isDbUnavailable(error)) return sendApiError(res, error);
      return sendJson(res, error.status || 500, {
        error: error.status ? error.message : "Не удалось удалить фото",
        ...(error.code ? { code: error.code } : {})
      });
    }
  }

  const productMatch = pathname.match(/^\/api\/admin\/products\/([^/]+)$/);
  if (productMatch && (method === "PUT" || method === "PATCH" || method === "DELETE")) {
    const session = await requireAdmin(req, res, { csrf: true });
    if (!session) return;
    if (req.headers["x-requested-with"] !== "nissomarket-admin") {
      return sendJson(res, 403, { error: "Запрос отклонён" });
    }
    if (!(await requirePermission(session, "products.write"))) return sendJson(res, 403, { error: "Недостаточно прав" });
    const id = decodeURIComponent(productMatch[1]);
    if (method === "DELETE") {
      try {
        await productService.archive(session.storeId, id);
        await auth.query(
          "INSERT INTO public.audit_logs(store_id,actor_user_id,action,entity_type,entity_id,after) VALUES ($1,$2,'product.archive','product',$3,$4::jsonb)",
          [session.storeId, session.actorId, id, JSON.stringify({ legacy_id: id })]
        ).catch(() => {});
        const payload = await adminProductsPayload(session, await productService.listAdmin(session.storeId));
        return sendJson(res, 200, { ok: true, removed: id, ...payload });
      } catch (error) {
        return isDbUnavailable(error) ? sendApiError(res, error) : sendJson(res, error.status || 500, { error: error.status ? error.message : "Не удалось архивировать товар" });
      }
    }
    try {
      const body = await readJson(req);
      const saved = await productService.upsert(session.storeId, body, id);
      await auth.query(
        "INSERT INTO public.audit_logs(store_id,actor_user_id,action,entity_type,entity_id,after) VALUES ($1,$2,'product.update','product',$3,$4::jsonb)",
        [session.storeId, session.actorId, saved.internalId, JSON.stringify({ legacy_id: saved.id })]
      ).catch(() => {});
      const payload = await adminProductsPayload(session, await productService.listAdmin(session.storeId));
      return sendJson(res, 200, { product: saved, ...payload });
    } catch (error) {
      return sendJson(res, error.status || 500, {
        error: error.status ? error.message : "Не удалось сохранить товар",
        ...(error.code ? { code: error.code } : {})
      });
    }
  }

  if (pathname === "/api/admin/upload" && method === "POST") {
    const session = await requireAdmin(req, res, { csrf: true });
    if (!session) return;
    if (req.headers["x-requested-with"] !== "nissomarket-admin") {
      return sendJson(res, 403, { error: "Запрос отклонён" });
    }
    if (!(await requirePermission(session, "images.upload"))) return sendJson(res, 403, { error: "Недостаточно прав" });
    try {
      const body = await readJson(req);
      const imagePath = validateUpload(body.data, body.filename);
      return sendJson(res, 201, { path: imagePath });
    } catch (error) {
      metrics.uploadFailure();
      log("warn", "upload_failed", { status: Number(error.status || 500), error_code: error.code || "UPLOAD_FAILED" });
      return sendJson(res, Number(error.status || 500), { error: error.message || "Не удалось загрузить фото" });
    }
  }

  if (pathname === "/api/__observability/error" && method === "GET" && process.env.OBSERVABILITY_TEST_HOOKS === "1" && process.env.NODE_ENV !== "production") {
    throw Object.assign(new Error("synthetic observability test error"), { status: 500, code: "OBS_TEST_ERROR" });
  }

  return sendJson(res, 404, { error: "API не найден" });
}

/* ---------- Статика ---------- */
function sendFile(req, res, filePath, cacheControl = "no-cache") {
  fs.stat(filePath, (error, stats) => {
    if (error || !stats.isFile()) {
      res.writeHead(404, { "Content-Type": "text/html; charset=utf-8" });
      return res.end('<h1>404</h1><p>Страница не найдена. <a href="/">На главную</a></p>');
    }

    const ext = path.extname(filePath).toLowerCase();
    const type = MIME[ext] || "application/octet-stream";
    res.writeHead(200, {
      "Content-Type": type,
      "Cache-Control": cacheControl,
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "SAMEORIGIN",
      "Referrer-Policy": "strict-origin-when-cross-origin"
    });

    if (req.method === "HEAD") return res.end();
    fs.createReadStream(filePath).pipe(res);
  });
}

const BUYER_AUTH_PAGE_PATHS = new Set([
  "/login.html",
  "/register.html",
  "/recovery.html",
  "/account.html",
  "/addresses.html"
]);

function redirectBuyerPage(res, location, clearCustomer = false) {
  if (clearCustomer) clearCustomerAuthCookies(res);
  res.writeHead(302, {
    Location: location,
    "Cache-Control": "no-store"
  });
  res.end();
}

async function serveBuyerPageGate(req, res, pathname) {
  if (!BUYER_AUTH_PAGE_PATHS.has(pathname)) return false;
  const access = await buyerAccessState();
  let lang = null;
  try {
    const value = new URL(req.url, "http://localhost").searchParams.get("lang");
    if (value === "ru" || value === "kz") lang = value;
  } catch { /* ignore malformed query */ }
  const langSuffix = lang ? "?lang=" + encodeURIComponent(lang) : "";
  if (access.effectiveMode !== "authenticated") {
    redirectBuyerPage(res, "/" + langSuffix, true);
    return true;
  }
  const session = await buyerSessionForRequest(req);
  if (pathname === "/login.html") return false;
  if (pathname === "/register.html" || pathname === "/recovery.html") {
    const allowed = pathname === "/register.html"
      ? access.registrationEnabled && access.otpEnabled
      : access.recoveryEnabled && access.otpEnabled;
    if (!allowed) {
      redirectBuyerPage(res, "/login.html" + langSuffix);
      return true;
    }
    return false;
  }
  if (!session) {
    const query = new URLSearchParams();
    query.set("next", pathname);
    if (lang) query.set("lang", lang);
    redirectBuyerPage(res, "/login.html?" + query.toString());
    return true;
  }
  return false;
}

function serveStatic(req, res, pathname) {
  if (pathname === "/admin") {
    res.writeHead(302, { Location: "/admin.html" });
    return res.end();
  }

  if (pathname.startsWith("/uploads/")) {
    const key = "uploads/" + pathname.slice("/uploads/".length);
    let filePath;
    try {
      if (!storageService.exists(key)) throw new Error("missing");
      filePath = storageService.resolve(key);
    } catch {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      return res.end("Not found");
    }
    return sendFile(req, res, filePath, "public, max-age=31536000, immutable");
  }

  if (
    pathname === "/server.js" ||
    pathname === "/package.json" ||
    pathname === "/package-lock.json" ||
    pathname === "/README.md" ||
    pathname === "/.gitignore" ||
    pathname === "/data" ||
    pathname.startsWith("/data/") ||
    pathname.startsWith("/.git")
  ) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    return res.end("Not found");
  }

  if (pathname === "/") pathname = "/index.html";
  const filePath = path.normalize(path.join(ROOT, pathname));

  if (filePath !== ROOT && !filePath.startsWith(ROOT + path.sep)) {
    res.writeHead(403).end("Forbidden");
    return;
  }

  const isUpload = pathname.startsWith("/assets/uploads/");
  sendFile(req, res, filePath, isUpload ? "public, max-age=31536000, immutable" : "no-cache");
}

/* ---------- Сервер ---------- */
const server = http.createServer(async (req, res) => {
  const requestId = createRequestId(req);
  const started = process.hrtime.bigint();
  const route = routeTemplate(req.method, req.url);
  requestContext.enterWith({ requestId, method: req.method, route });
  res.setHeader("X-Request-ID", requestId);
  metrics.beginRequest();
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    const durationMs = Number(process.hrtime.bigint() - started) / 1e6;
    metrics.observeRequest(req.method, route, res.statusCode, durationMs);
    metrics.endRequest();
    const status = Number(res.statusCode || 0);
    log(status >= 500 ? "error" : status >= 400 ? "warn" : "info", "http_request", {
      status,
      duration_ms: Number(durationMs.toFixed(2)),
      error_code: status >= 500 ? "HTTP_" + status : undefined
    });
  };
  res.on("finish", finish);
  res.on("close", finish);
  let url;
  try {
    url = new URL(req.url, "http://localhost");
  } catch {
    return sendJson(res, 400, { error: "Некорректный запрос" });
  }

  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    return sendJson(res, 400, { error: "Некорректный путь" });
  }

  try {
    if (pathname.startsWith("/api/")) {
      await handleApi(req, res, url);
      return;
    }
    if (await serveBuyerPageGate(req, res, pathname)) return;
    serveStatic(req, res, pathname);
  } catch (error) {
    if (isDbUnavailable(error)) {
      logDb("db_request_error", "http", error);
      if (!res.headersSent) sendJson(res, 503, { error: "Сервис временно недоступен", code: "DB_UNAVAILABLE" });
    } else {
      log("error", "unexpected_error", { status: 500, error_code: error.code || "UNEXPECTED" });
      metrics.unexpectedError();
      if (!res.headersSent) sendJson(res, error.status || 500, { error: "Внутренняя ошибка сервера" });
    }
  }
});

server.on("error", (error) => {
  log("error", "http_server_error", { error_code: error.code || "HTTP_SERVER_ERROR" });
});

let shuttingDown = false;
let shutdownPromise = null;
let orderExpiryScheduler = null;
let orderExpiryStopPromise = null;
function startOrderExpiryScheduler() {
  if (orderExpiryScheduler || shuttingDown) return;
  const intervalMs = Number(process.env.ORDER_EXPIRY_INTERVAL_MS || 60000);
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) return;
  const rawCutoff = process.env.ORDER_EXPIRY_ROLLOUT_CUTOFF;
  const cutoff = parseRolloutCutoff(rawCutoff);
  if (!cutoff) {
    log("warn", "order_expiry_scheduler_disabled", {
      reason: rawCutoff ? "invalid_cutoff" : "cutoff_missing"
    });
    return;
  }
  try {
    orderExpiryScheduler = createOrderExpiryScheduler({
      query: (text, params) => auth.query(text, params),
      log,
      intervalMs,
      batchSize: Number(process.env.ORDER_EXPIRY_BATCH_SIZE || 100),
      cutoff
    });
    orderExpiryScheduler.start();
    log("info", "order_expiry_scheduler_started", {
      interval_ms: intervalMs,
      batch_size: Number(process.env.ORDER_EXPIRY_BATCH_SIZE || 100)
    });
  } catch (error) {
    orderExpiryScheduler = null;
    log("error", "order_expiry_scheduler_start_failed", {
      error_code: error && error.code ? error.code : "ORDER_EXPIRY_START_FAILED"
    });
  }
}
function gracefulShutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  if (orderExpiryScheduler) {
    const scheduler = orderExpiryScheduler;
    orderExpiryScheduler = null;
    orderExpiryStopPromise = scheduler.stop().catch((error) => {
      log("error", "order_expiry_scheduler_stop_failed", {
        error_code: error && error.code ? error.code : "ORDER_EXPIRY_STOP_FAILED"
      });
    });
  }
  log("warn", "shutdown", { signal });
  const finish = () => {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      if (orderExpiryStopPromise) await orderExpiryStopPromise;
      await Promise.allSettled([
        auth.close(),
        productService.close(),
        commerceService.close(),
        inventoryService.close(),
        stocktakeService.close(),
        customerAuthService ? customerAuthService.close() : Promise.resolve()
      ]);
      await customerAuthModule.closeSharedArgonLimiter();
    })().catch((error) => {
      log("error", "shutdown_error", { error_code: error && error.code ? error.code : "SHUTDOWN_FAILED" });
    }).finally(() => process.exit(0));
    return shutdownPromise;
  };
  server.close(finish);
  setTimeout(finish, 5000).unref();
}
process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
process.on("SIGINT", () => gracefulShutdown("SIGINT"));

log("info", "startup", { node: process.version, port: PORT, host: HOST, storage: STORAGE_DIR, data: DATA_DIR, uploads: storageService.uploadsDir });

function startHttpServer() {
  if (server.listening) return;
  server.listen(PORT, HOST, () => {
    readProducts();
    log("info", "listening", { port: PORT, auth_enabled: Boolean(auth.ready) });
  });
}

let authInitInProgress = false;
let authInitFailures = 0;
async function ensureAuthInit() {
  if (!auth.ready || authInitInProgress) return;
  authInitInProgress = true;
  try {
    await auth.init();
    authInitFailures = 0;
    startOrderExpiryScheduler();
  } catch (error) {
    authInitFailures = Math.min(authInitFailures + 1, 6);
    logDb("auth_init_failed", "auth", error);
    if (!shuttingDown) {
      const delay = Math.min(30000, 1000 * Math.pow(2, authInitFailures - 1));
      const timer = setTimeout(ensureAuthInit, delay);
      if (timer.unref) timer.unref();
    }
  } finally {
    authInitInProgress = false;
  }
}

async function startApplication() {
  try {
    const schema = await checkSchemaCompatibility();
    log("info", "schema_compatible", {
      version: schema.version,
      migrations: schema.migrationCount
    });
  } catch (error) {
    log("error", "startup_schema_guard_failed", {
      error_code: error.code || "SCHEMA_CHECK_FAILED",
      expected_version: schemaCompatibility.EXPECTED_SCHEMA.version,
      cause_code: error.cause && error.cause.code ? error.cause.code : undefined
    });
    process.exit(1);
  }
  startHttpServer();
  ensureAuthInit();
}

startApplication();
const alertTimer = setInterval(() => {
  try { evaluateAlerts(); } catch (error) { log("error", "alert_evaluation_failed", { error_code: error.code || "ALERT_EVALUATION" }); }
}, 10000);
if (alertTimer.unref) alertTimer.unref();
