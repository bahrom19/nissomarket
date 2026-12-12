const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const vm = require("vm");
const net = require("net");
const authModule = require("./auth");

const ROOT = __dirname;
const STORAGE_DIR = process.env.STORAGE_DIR ? path.resolve(process.env.STORAGE_DIR) : "";
let DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : (STORAGE_DIR || path.join(ROOT, "data"));
let UPLOAD_DIR = process.env.UPLOAD_DIR
  ? path.resolve(process.env.UPLOAD_DIR)
  : (STORAGE_DIR ? path.join(STORAGE_DIR, "uploads") : path.join(ROOT, "assets", "uploads"));
let PRODUCTS_FILE = path.join(DATA_DIR, "products.json");
const PORT = Number(process.env.PORT) || 4173;
const HOST = process.env.HOST || "0.0.0.0";
const auth = authModule.authServiceFromEnv();
const SESSION_TTL = 1000 * 60 * 60 * 8;
const MAX_BODY = 12 * 1024 * 1024;
const MAX_UPLOAD = 8 * 1024 * 1024;

const CATEGORIES = [
  "Овощи, фрукты, зелень",
  "Молоко, сыр, яйца",
  "Мясо, птица, фарш",
  "Рыба и морепродукты",
  "Колбасы, сосиски, деликатесы",
  "Хлеб и выпечка",
  "Готовая еда и кулинария",
  "Замороженные продукты",
  "Напитки",
  "Бакалея",
  "Консервы, соусы, кетчупы",
  "Чай, кофе, какао",
  "Сладости, снеки, чипсы",
  "Здоровое питание (ЗОЖ / ПП)",
  "Детские товары и питание",
  "Бытовая химия и товары для дома"
];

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
  ".svg": "image/svg+xml",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8"
};

function ensureWritableStorage() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.mkdirSync(UPLOAD_DIR, { recursive: true });
    fs.accessSync(DATA_DIR, fs.constants.W_OK);
    fs.accessSync(UPLOAD_DIR, fs.constants.W_OK);
  } catch (error) {
    console.error("Хранилище недоступно для записи:", DATA_DIR, error.message);
    if (!STORAGE_DIR) throw error;
    console.warn("Использую временное хранилище внутри /app. Данные могут пропасть после перезапуска.");
    DATA_DIR = path.join(ROOT, "data");
    UPLOAD_DIR = path.join(ROOT, "assets", "uploads");
    PRODUCTS_FILE = path.join(DATA_DIR, "products.json");
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  }
}
ensureWritableStorage();

// При переезде на внешнее хранилище переносим уже загруженные фото.
function migrateLocalUploads() {
  const source = path.join(ROOT, "assets", "uploads");
  if (path.resolve(source) === path.resolve(UPLOAD_DIR) || !fs.existsSync(source)) return;
  try {
    fs.mkdirSync(UPLOAD_DIR, { recursive: true });
    for (const file of fs.readdirSync(source)) {
      if (file.startsWith(".")) continue;
      const from = path.join(source, file);
      const to = path.join(UPLOAD_DIR, file);
      if (fs.statSync(from).isFile() && !fs.existsSync(to)) fs.copyFileSync(from, to);
    }
  } catch (error) {
    console.warn("Не удалось перенести старые фото:", error.message);
  }
}
migrateLocalUploads();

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
    console.error("Не удалось прочитать data/products.json:", error.message);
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
  const body = JSON.stringify(payload);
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

function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  let expected = process.env.PUBLIC_ORIGIN;
  if (!expected) {
    const host = req.headers.host;
    if (!host) return false;
    expected = "http://" + host;
    if (origin && origin.startsWith("https://")) expected = "https://" + host;
  }
  return origin === expected;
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

function normalizeProduct(input, products, existing = null) {
  const name = text(input.name, 120);
  if (name.length < 2) throw Object.assign(new Error("Укажите название товара"), { status: 400 });

  const price = Number(input.price);
  if (!Number.isFinite(price) || price <= 0) throw Object.assign(new Error("Укажите цену больше нуля"), { status: 400 });

  const oldPriceRaw = input.oldPrice === "" || input.oldPrice == null ? null : Number(input.oldPrice);
  const oldPrice = Number.isFinite(oldPriceRaw) && oldPriceRaw > 0 ? oldPriceRaw : null;

  if (!CATEGORIES.includes(input.category)) {
    throw Object.assign(new Error("Выберите категорию из списка"), { status: 400 });
  }
  const category = input.category;
  const image = text(input.image, 500);
  if (!image) throw Object.assign(new Error("Добавьте фото товара"), { status: 400 });
  if (!(image.startsWith("assets/") || image.startsWith("/assets/") || image.startsWith("uploads/") || /^https:\/\//i.test(image))) {
    throw Object.assign(new Error("Ссылка на фото должна вести в assets/, uploads/ или начинаться с https://"), { status: 400 });
  }
  if (image.startsWith("assets/") || image.startsWith("/assets/")) {
    const relative = image.replace(/^\/?assets\//, "assets/");
    if (!fs.existsSync(path.join(ROOT, relative))) {
      throw Object.assign(new Error("Файл по указанному пути не найден. Загрузите фото ещё раз."), { status: 400 });
    }
  }

  const details = Array.isArray(input.details)
    ? input.details.map((item) => text(item, 200)).filter(Boolean).slice(0, 10)
    : [];
  const sizes = Array.isArray(input.sizes)
    ? input.sizes.map((item) => text(item, 30)).filter(Boolean).slice(0, 10)
    : [];

  if (existing) {
    return {
      ...existing,
      name,
      category,
      price: Math.round(price),
      oldPrice,
      badge: text(input.badge, 24),
      image,
      color: text(input.unit, 40),
      description: text(input.description, 1200),
      details,
      sizes
    };
  }

  let id = slugify(name) || "product";
  let suffix = 2;
  while (products.some((product) => product.id === id)) {
    id = (slugify(name) || "product") + "-" + suffix++;
  }

  return {
    id,
    name,
    category,
    price: Math.round(price),
    oldPrice,
    badge: text(input.badge, 24),
    image,
    color: text(input.unit, 40),
    description: text(input.description, 1200),
    details,
    sizes
  };
}

function validateUpload(dataUrl, filename) {
  const match = String(dataUrl || "").match(/^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=\s]+)$/);
  if (!match) throw Object.assign(new Error("Поддерживаются JPG, PNG и WebP"), { status: 400 });

  const buffer = Buffer.from(match[2].replace(/\s/g, ""), "base64");
  if (!buffer.length) throw Object.assign(new Error("Пустой файл"), { status: 400 });
  if (buffer.length > MAX_UPLOAD) throw Object.assign(new Error("Файл больше 8 МБ"), { status: 413 });

  const type = match[1];
  const validMagic =
    (type === "jpeg" && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) ||
    (type === "png" && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) ||
    (type === "webp" && buffer.subarray(0, 4).toString() === "RIFF" && buffer.subarray(8, 12).toString() === "WEBP");

  if (!validMagic) throw Object.assign(new Error("Файл не похож на изображение"), { status: 400 });

  const ext = type === "jpeg" ? "jpg" : type;
  const base = (slugify(filename || "product") || "product").slice(0, 40);
  const name = base + "-" + Date.now().toString(36) + "." + ext;
  fs.writeFileSync(path.join(UPLOAD_DIR, name), buffer);
  return "uploads/" + name;
}

/* ---------- API ---------- */
async function handleApi(req, res, url) {
  const pathname = url.pathname;
  const method = req.method;

  if (pathname === "/api/health" && method === "GET") {
    let db = false;
    let storage = false;
    try {
      if (auth.ready) {
        await auth.query("SELECT 1");
        db = true;
      }
    } catch { db = false; }
    try {
      fs.accessSync(DATA_DIR, fs.constants.W_OK);
      fs.accessSync(UPLOAD_DIR, fs.constants.W_OK);
      storage = true;
    } catch { storage = false; }
    const ok = auth.ready && db && storage;
    return sendJson(res, ok ? 200 : 503, {
      ok,
      name: "Nissomarket",
      checks: { auth: auth.ready, db, storage },
      authConcurrency: auth.metrics ? auth.metrics() : null
    });
  }

  if (pathname === "/api/products" && method === "GET") {
    return sendJson(res, 200, { products: readProducts() });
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
      if (error.status === 503) return sendJson(res, 503, { error: "Авторизация не настроена" });
      console.error("Ошибка входа:", error.message);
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
    if (typeof body.currentPassword !== "string" || typeof body.newPassword !== "string" || body.newPassword.length < 12) {
      return sendJson(res, 400, { error: "Новый пароль должен содержать минимум 12 символов" });
    }
    try {
      const changed = await auth.changePassword(session, body.currentPassword, body.newPassword);
      if (!changed) return sendJson(res, 401, { error: "Неверный текущий пароль" });
      return sendJson(res, 200, { ok: true });
    } catch (error) {
      console.error("Ошибка смены пароля:", error.message);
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
  if (orderStatusMatch && method === "POST") {
    const session = await requireAdmin(req, res, { csrf: true });
    if (!session) return;
    let body;
    try { body = await readJson(req); } catch (error) { return sendJson(res, error.status || 400, { error: error.message }); }
    if (typeof body.status !== "string") return sendJson(res, 400, { error: "Укажите статус" });
    try {
      const result = await auth.signedOrderStatus(session, orderStatusMatch[1], body.status, text(body.reason, 500));
      return sendJson(res, 200, { ok: true, status: result.rows[0].result });
    } catch (error) {
      const code = error.code || "AUTH_OPERATION_FAILED";
      const status = /FORBIDDEN|INVALID_TRANSITION|AUTH_/.test(error.message) ? 403 : 400;
      return sendJson(res, status, { error: code });
    }
  }

  if (pathname === "/api/admin/products" && method === "GET") {
    if (!(await requireAdmin(req, res, { csrf: false }))) return;
    return sendJson(res, 200, { products: readProducts() });
  }

  if (pathname === "/api/admin/products" && method === "POST") {
    if (!(await requireAdmin(req, res, { csrf: true }))) return;
    if (req.headers["x-requested-with"] !== "nissomarket-admin") {
      return sendJson(res, 403, { error: "Запрос отклонён" });
    }
    try {
      const body = await readJson(req);
      const products = readProducts();
      const product = normalizeProduct(body, products);
      products.push(product);
      writeProducts(products);
      return sendJson(res, 201, { product, products });
    } catch (error) {
      return sendJson(res, error.status || 500, { error: error.message || "Не удалось сохранить товар" });
    }
  }

  const productMatch = pathname.match(/^\/api\/admin\/products\/([^/]+)$/);
  if (productMatch && (method === "PUT" || method === "DELETE")) {
    if (!(await requireAdmin(req, res, { csrf: true }))) return;
    if (req.headers["x-requested-with"] !== "nissomarket-admin") {
      return sendJson(res, 403, { error: "Запрос отклонён" });
    }
    const id = decodeURIComponent(productMatch[1]);
    const products = readProducts();
    const index = products.findIndex((product) => product.id === id);
    if (index === -1) return sendJson(res, 404, { error: "Товар не найден" });

    if (method === "DELETE") {
      const removed = products.splice(index, 1)[0];
      writeProducts(products);
      return sendJson(res, 200, { ok: true, removed: removed.id, products });
    }

    try {
      const body = await readJson(req);
      const updated = normalizeProduct(body, products, products[index]);
      products[index] = updated;
      writeProducts(products);
      return sendJson(res, 200, { product: updated, products });
    } catch (error) {
      return sendJson(res, error.status || 500, { error: error.message || "Не удалось сохранить товар" });
    }
  }

  if (pathname === "/api/admin/upload" && method === "POST") {
    if (!(await requireAdmin(req, res, { csrf: true }))) return;
    if (req.headers["x-requested-with"] !== "nissomarket-admin") {
      return sendJson(res, 403, { error: "Запрос отклонён" });
    }
    try {
      const body = await readJson(req);
      const imagePath = validateUpload(body.data, body.filename);
      return sendJson(res, 201, { path: imagePath });
    } catch (error) {
      console.error("Ошибка загрузки фото:", error.message);
      return sendJson(res, error.status || 500, { error: error.message || "Не удалось загрузить фото" });
    }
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

function serveStatic(req, res, pathname) {
  if (pathname === "/admin") {
    res.writeHead(302, { Location: "/admin.html" });
    return res.end();
  }

  if (pathname.startsWith("/uploads/")) {
    const name = pathname.slice("/uploads/".length);
    if (!name || name.includes("/") || name.includes("\\") || name.includes("..")) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      return res.end("Not found");
    }
    return sendFile(req, res, path.join(UPLOAD_DIR, name), "public, max-age=31536000, immutable");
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
    serveStatic(req, res, pathname);
  } catch (error) {
    console.error(error);
    if (!res.headersSent) sendJson(res, error.status || 500, { error: "Внутренняя ошибка сервера" });
  }
});

server.on("error", (error) => {
  console.error("Ошибка HTTP-сервера:", error);
});

process.on("SIGTERM", () => {
  console.warn("Получен SIGTERM: Railway останавливает контейнер.");
  auth.close().catch(() => {});
});

console.log("Запуск Nissomarket:", {
  node: process.version,
  port: PORT,
  host: HOST,
  storage: STORAGE_DIR || "(локальная папка data)",
  data: DATA_DIR,
  uploads: UPLOAD_DIR
});

auth.init().then(() => {
  server.listen(PORT, HOST, () => {
    readProducts();
    console.log(`Nissomarket: http://127.0.0.1:${PORT}`);
    console.log(`Админ-панель: http://127.0.0.1:${PORT}/admin.html`);
    console.log(`Индивидуальная авторизация: ${auth.ready ? "включена" : "не настроена"}`);
  });
}).catch((error) => {
  console.error("Не удалось инициализировать auth service:", error.message);
  process.exitCode = 1;
});
