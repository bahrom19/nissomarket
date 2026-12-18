"use strict";

const crypto = require("node:crypto");
const path = require("node:path");
const { fork } = require("node:child_process");
const argon2 = require("argon2");
const { Pool } = require("pg");
const { attachPoolErrorHandler, dbSslFromEnv } = require("./db-resilience");
const { normalizeKzMobilePhone } = require("./phone-utils");
const { DisabledOtpProvider, createOtpProviderFromEnv } = require("./customer-otp-provider");
const { lockCustomerPhone, findCustomersByNormalizedPhone: findNormalizedCustomers } = require("./customer-identity");
const { isDeliveryCity } = require("./delivery-zone");

const SESSION_COOKIE = "nissomarket_customer_session";
const CSRF_COOKIE = "nissomarket_customer_csrf";
const COOKIE_PATH = "/";
const PASSWORD_MIN_LENGTH = 12;
const PASSWORD_MAX_LENGTH = 256;
const OTP_LENGTH = 6;
const OTP_MAX_ATTEMPTS = 5;
const ACCOUNT_POLICY_VERSION = String(process.env.CUSTOMER_ACCOUNT_POLICY_VERSION || "2026-12-17").trim().slice(0, 64) || "2026-12-17";
const ARGON = { type: argon2.argon2id, memoryCost: 65536, timeCost: 3, parallelism: 4 };
const COOKIE_SECURE = process.env.COOKIE_SECURE === "1" || process.env.NODE_ENV === "production";

class CustomerAuthError extends Error {
  constructor(code, message = "Ошибка авторизации покупателя", status = 400) {
    super(message);
    this.name = "CustomerAuthError";
    this.code = code;
    this.status = status;
  }
}

function sha256(value) {
  return crypto.createHash("sha256").update(String(value), "utf8").digest("hex");
}

function safeEqualHex(left, right) {
  if (typeof left !== "string" || typeof right !== "string") return false;
  const a = Buffer.from(left, "utf8");
  const b = Buffer.from(right, "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function randomToken() {
  return crypto.randomBytes(32).toString("base64url");
}

function generateOtp() {
  return String(crypto.randomInt(0, 1000000)).padStart(OTP_LENGTH, "0");
}

function validateCustomerName(value) {
  if (typeof value !== "string") {
    throw new CustomerAuthError("CUSTOMER_AUTH_NAME_POLICY", "Укажите имя покупателя", 400);
  }
  const name = value
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .trim();
  const length = Array.from(name).length;
  if (length < 2 || length > 120) {
    throw new CustomerAuthError("CUSTOMER_AUTH_NAME_POLICY", "Укажите имя покупателя", 400);
  }
  return name;
}

function buyerAddressText(value, max, fieldLabel) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") {
    throw new CustomerAuthError("CUSTOMER_ADDRESS_INVALID", `Некорректное поле: ${fieldLabel}`, 400);
  }
  const normalized = value.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  if (!normalized) return null;
  if (Array.from(normalized).length > max) {
    throw new CustomerAuthError("CUSTOMER_ADDRESS_INVALID", `Слишком длинное поле: ${fieldLabel}`, 400);
  }
  return normalized;
}

function buyerAddressField(body, camel, snake) {
  if (Object.prototype.hasOwnProperty.call(body, camel)) return body[camel];
  if (Object.prototype.hasOwnProperty.call(body, snake)) return body[snake];
  return undefined;
}

function normalizeBuyerAddressInput(body, existing = null) {
  const source = body && typeof body === "object" && !Array.isArray(body) ? body : {};
  const provided = (camel, snake) => Object.prototype.hasOwnProperty.call(source, camel) ||
    Object.prototype.hasOwnProperty.call(source, snake);
  const value = (camel, snake, max, label) => {
    if (!provided(camel, snake)) return existing ? existing[snake] : null;
    return buyerAddressText(buyerAddressField(source, camel, snake), max, label);
  };
  const city = value("city", "city", 120, "город");
  const street = value("street", "street", 200, "улица");
  const house = value("house", "house", 40, "дом");
  if (!city) throw new CustomerAuthError("CUSTOMER_ADDRESS_INVALID", "Укажите город", 400);
  if (!isDeliveryCity(city)) {
    throw new CustomerAuthError("CUSTOMER_ADDRESS_INVALID", "Доставка доступна только по городу Сатпаев", 400);
  }
  if (!street) throw new CustomerAuthError("CUSTOMER_ADDRESS_INVALID", "Укажите улицу", 400);
  if (!house) throw new CustomerAuthError("CUSTOMER_ADDRESS_INVALID", "Укажите дом", 400);
  let isDefault = existing ? Boolean(existing.is_default) : false;
  if (provided("isDefault", "is_default")) {
    const raw = buyerAddressField(source, "isDefault", "is_default");
    if (raw !== true && raw !== false) {
      throw new CustomerAuthError("CUSTOMER_ADDRESS_INVALID", "Некорректное значение адреса по умолчанию", 400);
    }
    isDefault = raw;
  }
  return {
    label: value("label", "label", 80, "название"),
    city,
    street,
    house,
    apartment: value("apartment", "apartment", 40, "квартира"),
    entrance: value("entrance", "entrance", 40, "подъезд"),
    floor: value("floor", "floor", 40, "этаж"),
    comment: value("comment", "comment", 500, "комментарий"),
    isDefault
  };
}

function formatBuyerAddress(row) {
  const parts = [row.city, row.street, row.house].filter(Boolean);
  if (row.apartment) parts.push("кв. " + row.apartment);
  if (row.entrance) parts.push("подъезд " + row.entrance);
  if (row.floor) parts.push("этаж " + row.floor);
  return parts.join(", ");
}

function serializeBuyerAddress(row) {
  return {
    id: row.id,
    label: row.label,
    city: row.city,
    street: row.street,
    house: row.house,
    apartment: row.apartment,
    entrance: row.entrance,
    floor: row.floor,
    comment: row.comment,
    isDefault: Boolean(row.is_default),
    formattedAddress: formatBuyerAddress(row),
    createdAt: row.created_at
  };
}

function normalizeConsents(consents) {
  const source = consents && typeof consents === "object" ? consents : {};
  if (source.personalData !== true) {
    throw new CustomerAuthError(
      "CUSTOMER_AUTH_CONSENT_REQUIRED",
      "Требуется согласие на обработку персональных данных",
      400
    );
  }
  return {
    personalData: true,
    marketing: source.marketing === true,
    whatsappNotifications: source.whatsappNotifications === true
  };
}

function validatePassword(password) {
  if (typeof password !== "string") {
    throw new CustomerAuthError("CUSTOMER_AUTH_PASSWORD_POLICY", "Пароль должен быть строкой", 400);
  }
  const length = Array.from(password).length;
  if (length < PASSWORD_MIN_LENGTH || length > PASSWORD_MAX_LENGTH) {
    throw new CustomerAuthError(
      "CUSTOMER_AUTH_PASSWORD_POLICY",
      `Пароль должен содержать от ${PASSWORD_MIN_LENGTH} до ${PASSWORD_MAX_LENGTH} символов`,
      400
    );
  }
  return password;
}

async function hashPassword(password) {
  validatePassword(password);
  return defaultArgonLimiter.hash(password);
}

async function verifyPassword(hash, password) {
  if (typeof hash !== "string" || !hash || typeof password !== "string") return false;
  try {
    return await argon2.verify(hash, password);
  } catch {
    return false;
  }
}

function parseCustomerCookies(req) {
  const result = {};
  const seen = new Set();
  let ambiguous = false;
  const header = req && req.headers ? req.headers.cookie : "";
  String(header || "").split(";").forEach((part) => {
    const index = part.indexOf("=");
    if (index === -1) return;
    const name = part.slice(0, index).trim();
    if (name !== SESSION_COOKIE && name !== CSRF_COOKIE) return;
    if (seen.has(name)) ambiguous = true;
    seen.add(name);
    try {
      result[name] = decodeURIComponent(part.slice(index + 1).trim());
    } catch { /* ignore malformed cookie */ }
  });
  return ambiguous ? null : result;
}

function customerCookie(name, value, {
  httpOnly = true,
  maxAge = 0,
  sameSite = "Lax",
  secure = COOKIE_SECURE
} = {}) {
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    "Path=" + COOKIE_PATH,
    "SameSite=" + sameSite
  ];
  if (httpOnly) parts.push("HttpOnly");
  if (secure) parts.push("Secure");
  if (maxAge) parts.push("Max-Age=" + Math.floor(maxAge));
  return parts.join("; ");
}

function clearCustomerCookie(name, { httpOnly = true, sameSite = "Lax", secure = COOKIE_SECURE } = {}) {
  const parts = [`${name}=`, "Path=" + COOKIE_PATH, "SameSite=" + sameSite, "Max-Age=0"];
  if (httpOnly) parts.push("HttpOnly");
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

function customerSessionCookie(token, maxAge, options = {}) {
  return customerCookie(SESSION_COOKIE, token, { httpOnly: true, maxAge, sameSite: "Lax", ...options });
}

function customerCsrfCookie(csrf, maxAge, options = {}) {
  return customerCookie(CSRF_COOKIE, csrf, { httpOnly: false, maxAge, sameSite: "Strict", ...options });
}

function positiveInteger(value, fallback, name, min, max, allowZero = false) {
  if (value === undefined || value === null || value === "") return fallback;
  const n = Number(value);
  const lower = allowZero ? 0 : min;
  if (!Number.isInteger(n) || n < lower || n > max) {
    throw new Error(`${name} must be an integer between ${lower} and ${max}`);
  }
  return n;
}

class ArgonLimiter {
  constructor({
    maxConcurrency = 4,
    maxQueue = 32,
    timeoutMs = 10_000
  } = {}) {
    if (!Number.isInteger(maxConcurrency) || maxConcurrency < 1) throw new Error("Argon maxConcurrency must be positive");
    if (!Number.isInteger(maxQueue) || maxQueue < 0) throw new Error("Argon maxQueue must be non-negative");
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1) throw new Error("Argon timeoutMs must be positive");
    this.maxConcurrency = maxConcurrency;
    this.maxQueue = maxQueue;
    this.timeoutMs = timeoutMs;
    this.active = 0;
    this.queue = [];
    this.children = new Set();
    this.closed = false;
  }

  hash(password) {
    if (this.closed) {
      return Promise.reject(new CustomerAuthError("CUSTOMER_AUTH_HASH_FAILED", "Сервис временно недоступен", 503));
    }
    return new Promise((resolve, reject) => {
      if (this.active >= this.maxConcurrency) {
        if (this.queue.length >= this.maxQueue) {
          reject(new CustomerAuthError("CUSTOMER_AUTH_BUSY", "Сервис временно недоступен", 503));
          return;
        }
        this.queue.push({ password, resolve, reject });
        return;
      }
      this._start({ password, resolve, reject });
    });
  }

  _start(job) {
    this.active += 1;
    let child;
    try {
      child = fork(path.join(__dirname, "argon-worker.js"), [], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
    } catch {
      this.active -= 1;
      job.reject(new CustomerAuthError("CUSTOMER_AUTH_HASH_FAILED", "Сервис временно недоступен", 503));
      this._drain();
      return;
    }
    this.children.add(child);
    let settled = false;
    let timeout = null;

    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      if (timeout) clearTimeout(timeout);
      this._terminateAndRelease(child, job, outcome);
    };

    timeout = setTimeout(() => finish({ ok: false }), this.timeoutMs);
    child.once("message", (message) => {
      if (message && message.ok === true && typeof message.hash === "string") {
        finish({ ok: true, hash: message.hash });
      } else {
        finish({ ok: false });
      }
    });
    child.once("error", () => finish({ ok: false }));
    child.once("exit", () => finish({ ok: false }));

    try {
      child.send({ password: job.password, options: ARGON }, (error) => {
        if (error) finish({ ok: false });
      });
      job.password = null;
    } catch {
      finish({ ok: false });
    }
  }

  _terminateAndRelease(child, job, outcome) {
    const exited = new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve();
        return;
      }
      child.once("exit", resolve);
    });
    try {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    } catch { /* already gone; exit will resolve */ }
    exited.then(() => {
      this.children.delete(child);
      this.active -= 1;
      if (outcome.ok) job.resolve(outcome.hash);
      else job.reject(new CustomerAuthError("CUSTOMER_AUTH_HASH_FAILED", "Сервис временно недоступен", 503));
      this._drain();
    });
  }

  _drain() {
    if (this.closed) return;
    if (this.active < this.maxConcurrency && this.queue.length > 0) {
      const next = this.queue.shift();
      this._start(next);
    }
  }

  async close() {
    this.closed = true;
    while (this.queue.length > 0) {
      this.queue.shift().reject(new CustomerAuthError("CUSTOMER_AUTH_HASH_FAILED", "Сервис временно недоступен", 503));
    }
    for (const child of this.children) {
      try {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      } catch { /* ignore */ }
    }
    while (this.active > 0) await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const defaultArgonLimiter = new ArgonLimiter({
  maxConcurrency: positiveInteger(process.env.CUSTOMER_ARGON_MAX_CONCURRENCY, 4, "CUSTOMER_ARGON_MAX_CONCURRENCY", 1, 64),
  maxQueue: positiveInteger(process.env.CUSTOMER_ARGON_MAX_QUEUE, 32, "CUSTOMER_ARGON_MAX_QUEUE", 0, 1000, true),
  timeoutMs: positiveInteger(process.env.CUSTOMER_ARGON_TIMEOUT_MS, 10000, "CUSTOMER_ARGON_TIMEOUT_MS", 1, 120000)
});

function readConfig(overrides = {}) {
  return {
    sessionTtlSeconds: positiveInteger(overrides.sessionTtlSeconds ?? process.env.CUSTOMER_SESSION_TTL_SECONDS, 30 * 24 * 60 * 60, "CUSTOMER_SESSION_TTL_SECONDS", 60, 90 * 24 * 60 * 60),
    otpTtlSeconds: positiveInteger(overrides.otpTtlSeconds ?? process.env.CUSTOMER_OTP_TTL_SECONDS, 10 * 60, "CUSTOMER_OTP_TTL_SECONDS", 5 * 60, 10 * 60),
    otpCooldownSeconds: positiveInteger(overrides.otpCooldownSeconds ?? process.env.CUSTOMER_OTP_COOLDOWN_SECONDS, 60, "CUSTOMER_OTP_COOLDOWN_SECONDS", 0, 24 * 60 * 60, true),
    ticketTtlSeconds: positiveInteger(overrides.ticketTtlSeconds ?? process.env.CUSTOMER_OTP_TICKET_TTL_SECONDS, 10 * 60, "CUSTOMER_OTP_TICKET_TTL_SECONDS", 60, 30 * 60),
    rateWindowSeconds: positiveInteger(overrides.rateWindowSeconds ?? process.env.CUSTOMER_AUTH_RATE_WINDOW_SECONDS, 15 * 60, "CUSTOMER_AUTH_RATE_WINDOW_SECONDS", 1, 24 * 60 * 60),
    sendPhoneLimit: positiveInteger(overrides.sendPhoneLimit ?? process.env.CUSTOMER_OTP_PHONE_LIMIT, 5, "CUSTOMER_OTP_PHONE_LIMIT", 1, 1000),
    sendIpLimit: positiveInteger(overrides.sendIpLimit ?? process.env.CUSTOMER_OTP_IP_LIMIT, 20, "CUSTOMER_OTP_IP_LIMIT", 1, 10000),
    verifyIpLimit: positiveInteger(overrides.verifyIpLimit ?? process.env.CUSTOMER_AUTH_VERIFY_IP_LIMIT, 30, "CUSTOMER_AUTH_VERIFY_IP_LIMIT", 1, 10000),
    loginPhoneLimit: positiveInteger(overrides.loginPhoneLimit ?? process.env.CUSTOMER_AUTH_LOGIN_PHONE_LIMIT, 10, "CUSTOMER_AUTH_LOGIN_PHONE_LIMIT", 1, 1000),
    loginIpLimit: positiveInteger(overrides.loginIpLimit ?? process.env.CUSTOMER_AUTH_LOGIN_IP_LIMIT, 50, "CUSTOMER_AUTH_LOGIN_IP_LIMIT", 1, 10000),
    completionIpLimit: positiveInteger(overrides.completionIpLimit ?? process.env.CUSTOMER_AUTH_COMPLETION_IP_LIMIT, 30, "CUSTOMER_AUTH_COMPLETION_IP_LIMIT", 1, 10000),
    consentPolicyVersion: String(overrides.consentPolicyVersion ?? process.env.CUSTOMER_ACCOUNT_POLICY_VERSION ?? ACCOUNT_POLICY_VERSION).trim().slice(0, 64) || ACCOUNT_POLICY_VERSION
  };
}

function databaseConfigFromEnv() {
  const host = process.env.AUTH_DB_HOST;
  const database = process.env.AUTH_DB_NAME;
  const user = process.env.AUTH_DB_USER;
  if (!host || !database || !user) return null;
  return {
    host,
    port: Number(process.env.AUTH_DB_PORT || 5432),
    database,
    user,
    password: process.env.AUTH_DB_PASSWORD,
    max: Number(process.env.AUTH_DB_POOL_MAX || 10),
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: Number(process.env.AUTH_DB_CONNECT_TIMEOUT_MS || 15000),
    ssl: dbSslFromEnv("AUTH_DB"),
    options: "-c role=" + (process.env.AUTH_DB_ROLE || "nissomarket_auth")
  };
}

class CustomerAuthService {
  constructor({
    pool = null,
    provider = new DisabledOtpProvider(),
    otpSecret = process.env.CUSTOMER_OTP_HMAC_SECRET || "",
    rateLimitSecret = process.env.CUSTOMER_RATE_LIMIT_HMAC_SECRET || "",
    rateLimitKeyId = process.env.CUSTOMER_RATE_LIMIT_KEY_ID || "v1",
    registrationEnabled = false,
    recoveryEnabled = false,
    config = {}
  } = {}) {
    this.pool = pool;
    this.provider = provider || new DisabledOtpProvider();
    this.otpSecret = otpSecret;
    this.rateLimitSecret = rateLimitSecret;
    this.rateLimitKeyId = rateLimitKeyId;
    this.registrationEnabled = Boolean(registrationEnabled);
    this.recoveryEnabled = Boolean(recoveryEnabled);
    this.closePromise = null;
    this.config = readConfig(config);
    this.dummyHashPromise = null;
  }

  requirePool() {
    if (!this.pool) throw new CustomerAuthError("CUSTOMER_AUTH_NOT_CONFIGURED", "Сервис авторизации не настроен", 503);
  }

  requireOtpSecrets() {
    if (this.otpSecret.length < 32) {
      throw new CustomerAuthError("CUSTOMER_AUTH_NOT_CONFIGURED", "OTP-ключ не настроен", 503);
    }
    this.requireRateLimitSecret();
  }

  requireRateLimitSecret() {
    if (this.rateLimitSecret.length < 32) {
      throw new CustomerAuthError("CUSTOMER_AUTH_NOT_CONFIGURED", "Ключ ограничений не настроен", 503);
    }
  }

  requireProvider(purpose) {
    if (!this.provider || !this.provider.enabled || typeof this.provider.send !== "function") {
      throw new CustomerAuthError("CUSTOMER_AUTH_DISABLED", "Регистрация временно недоступна", 503);
    }
    if (purpose === "registration" && !this.registrationEnabled) {
      throw new CustomerAuthError("CUSTOMER_AUTH_DISABLED", "Регистрация временно недоступна", 503);
    }
    if (purpose === "recovery" && !this.recoveryEnabled) {
      throw new CustomerAuthError("CUSTOMER_AUTH_DISABLED", "Восстановление временно недоступно", 503);
    }
  }

  async requireRegistrationCoverage(client = this.pool) {
    // Readiness policy (Phase 23.1.5D):
    // - pending: global registration block until the phone backfill is complete;
    // - unsupported/invalid: never valid buyer identities and never auto-matched;
    // - duplicate: per-phone N-match produces no OTP and a generic start response, completion rejects, no automatic merge;
    // - supported: unique match may attach, 0 matches may create a new customer.
    const coverage = await client.query(
      "SELECT 1 FROM public.customers WHERE phone_normalized_state = 'pending' LIMIT 1"
    );
    if (coverage.rows[0]) {
      throw new CustomerAuthError(
        "CUSTOMER_REGISTRATION_NOT_READY",
        "Регистрация временно недоступна",
        503
      );
    }
  }

  async findCustomersByNormalizedPhone(normalized, client = this.pool) {
    return findNormalizedCustomers(client, normalized);
  }

  async insertSessionInTransaction(client, customerId, { ip, userAgent } = {}) {
    const token = randomToken();
    const csrf = randomToken();
    const expiresAt = new Date(Date.now() + this.config.sessionTtlSeconds * 1000);
    const inserted = await client.query(
      `INSERT INTO public.customer_sessions
         (customer_id, token_hash, csrf_hash, expires_at, ip, user_agent)
       VALUES ($1,$2,$3,$4,$5,$6)
       RETURNING id`,
      [
        customerId,
        sha256(token),
        sha256(csrf),
        expiresAt,
        ip || null,
        String(userAgent || "").slice(0, 500) || null
      ]
    );
    return {
      id: inserted.rows[0].id,
      customerId,
      token,
      csrf,
      expiresAt: expiresAt.toISOString(),
      ttlSeconds: this.config.sessionTtlSeconds
    };
  }

  keyFor(scope, identifier) {
    const digest = crypto.createHmac("sha256", this.rateLimitSecret)
      .update(String(identifier))
      .digest("hex");
    return `customer:${this.rateLimitKeyId}:${scope}:${digest}`;
  }

  async consumeRateLimit(scope, identifier, limit, windowSeconds) {
    if (!this.rateLimitSecret || this.rateLimitSecret.length < 32) {
      throw new CustomerAuthError("CUSTOMER_AUTH_NOT_CONFIGURED", "Ключ ограничений не настроен", 503);
    }
    if (!Number.isInteger(limit) || limit < 1 || !Number.isInteger(windowSeconds) || windowSeconds < 1) {
      throw new Error("Invalid customer rate-limit configuration");
    }
    const key = this.keyFor(scope, identifier);
    const result = await this.pool.query(
      `INSERT INTO public.public_rate_limits(bucket_key, window_start, counter, expires_at)
       VALUES ($1, now(), 1, now() + make_interval(secs => $2))
       ON CONFLICT (bucket_key) DO UPDATE SET
         window_start = CASE
           WHEN public.public_rate_limits.expires_at <= now() THEN now()
           ELSE public.public_rate_limits.window_start
         END,
         counter = CASE
           WHEN public.public_rate_limits.expires_at <= now() THEN 1
           ELSE public.public_rate_limits.counter + 1
         END,
         expires_at = CASE
           WHEN public.public_rate_limits.expires_at <= now() THEN now() + make_interval(secs => $2)
           ELSE public.public_rate_limits.expires_at
         END
       RETURNING counter, expires_at`,
      [key, windowSeconds]
    );
    const row = result.rows[0];
    if (row.counter > limit) {
      const retryAfterSeconds = Math.max(1, Math.ceil((new Date(row.expires_at).getTime() - Date.now()) / 1000));
      const error = new CustomerAuthError("CUSTOMER_AUTH_RATE_LIMITED", "Слишком много попыток. Повторите позже", 429);
      error.retryAfterSeconds = retryAfterSeconds;
      throw error;
    }
    return { remaining: limit - row.counter, expiresAt: row.expires_at };
  }

  async hashCompletionPassword(password) {
    try {
      return await hashPassword(password);
    } catch (error) {
      if (error instanceof CustomerAuthError) throw error;
      throw new CustomerAuthError("CUSTOMER_AUTH_HASH_FAILED", "Сервис временно недоступен", 503);
    }
  }

  async preflightCompletionTicket(ticket, purpose) {
    const result = await this.pool.query(
      `SELECT id, verified_at, consumed_at, ticket_expires_at
         FROM public.customer_verification_challenges
        WHERE ticket_hash = $1 AND purpose = $2`,
      [sha256(ticket), purpose]
    );
    const row = result.rows[0];
    return Boolean(row && row.verified_at && !row.consumed_at &&
      row.ticket_expires_at && new Date(row.ticket_expires_at).getTime() > Date.now());
  }

  async preflightTicketOrThrow(ticket, purpose) {
    if (!await this.preflightCompletionTicket(ticket, purpose)) {
      throw new CustomerAuthError("CUSTOMER_VERIFICATION_TICKET_INVALID", "Подтверждение недействительно", 400);
    }
  }

  otpHash(code, challengeId, purpose) {
    return crypto.createHmac("sha256", this.otpSecret)
      .update(`${challengeId}:${purpose}:${code}`)
      .digest("hex");
  }

  async startChallenge({ phone, purpose, ip, userAgent } = {}) {
    this.requirePool();
    this.requireOtpSecrets();
    if (purpose !== "registration" && purpose !== "recovery") {
      throw new CustomerAuthError("CUSTOMER_AUTH_INVALID_PURPOSE", "Недопустимая цель подтверждения", 400);
    }
    this.requireProvider(purpose);
    if (purpose === "registration") await this.requireRegistrationCoverage();

    let normalized;
    try {
      normalized = normalizeKzMobilePhone(phone);
    } catch {
      throw new CustomerAuthError("CUSTOMER_PHONE_INVALID", "Некорректный номер телефона", 400);
    }
    const phoneIdentifier = normalized;
    const ipIdentifier = ip || "unknown";
    if (this.config.otpCooldownSeconds > 0) {
      await this.consumeRateLimit(
        `otp_send_cooldown:${purpose}`, phoneIdentifier, 1, this.config.otpCooldownSeconds
      );
    }
    await this.consumeRateLimit(
      `otp_send_phone:${purpose}`, phoneIdentifier, this.config.sendPhoneLimit, this.config.rateWindowSeconds
    );
    await this.consumeRateLimit(
      `otp_send_ip:${purpose}`, ipIdentifier, this.config.sendIpLimit, this.config.rateWindowSeconds
    );

    let suppressDelivery = false;
    if (purpose === "registration") {
      const candidates = await findNormalizedCustomers(this.pool, normalized);
      suppressDelivery = candidates.length > 1;
    }

    const challengeId = crypto.randomUUID();
    const code = generateOtp();
    const now = Date.now();
    const expiresAt = new Date(now + this.config.otpTtlSeconds * 1000);

    // A resend invalidates every older unconsumed challenge (including verified
    // tickets), and the replacement is created in the same transaction. The
    // advisory lock and the one-active-challenge index protect concurrent starts.
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
        [`customer-otp-start:${purpose}:${normalized}`]
      );
      await client.query(
        `UPDATE public.customer_verification_challenges
            SET consumed_at = now()
          WHERE phone = $1 AND purpose = $2
            AND consumed_at IS NULL`,
        [normalized, purpose]
      );
      await client.query(
        `INSERT INTO public.customer_verification_challenges
           (id, phone, purpose, code_hash, expires_at, ip, user_agent)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [
          challengeId,
          normalized,
          purpose,
          this.otpHash(code, challengeId, purpose),
          expiresAt,
          ip || null,
          String(userAgent || "").slice(0, 500) || null
        ]
      );
      if (suppressDelivery) {
        // Keep the ambiguous registration path on the same challenge
        // transaction without leaving a verifiable challenge or sending an OTP.
        await client.query(
          "DELETE FROM public.customer_verification_challenges WHERE id = $1",
          [challengeId]
        );
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }

    if (suppressDelivery) {
      return {
        challengeId,
        purpose,
        expiresAt: expiresAt.toISOString(),
        resendAfterSeconds: this.config.otpCooldownSeconds,
        provider: this.provider.name
      };
    }

    // Provider delivery happens after commit. A resend can therefore invalidate
    // this challenge before a slow provider finishes; production cooldown is the
    // only serialization guard for this external side effect. The challenge is
    // consumed if delivery fails, and a resend DB failure rolls back atomically.
    let delivery;
    try {
      delivery = await this.provider.send({ phone: normalized, code, purpose, challengeId });
    } catch {
      await this.pool.query(
        "UPDATE public.customer_verification_challenges SET consumed_at = now() WHERE id = $1",
        [challengeId]
      );
      throw new CustomerAuthError("CUSTOMER_OTP_SEND_FAILED", "Не удалось отправить код. Повторите позже", 503);
    }
    await this.pool.query(
      `UPDATE public.customer_verification_challenges
          SET provider = $1, provider_message_id = $2
        WHERE id = $3`,
      [delivery.provider || this.provider.name, delivery.messageId || null, challengeId]
    );

    return {
      challengeId,
      purpose,
      expiresAt: expiresAt.toISOString(),
      resendAfterSeconds: this.config.otpCooldownSeconds,
      provider: delivery.provider || this.provider.name
    };
  }

  async startRegistration(input = {}) {
    if (!this.registrationEnabled) {
      throw new CustomerAuthError("CUSTOMER_AUTH_DISABLED", "Регистрация временно недоступна", 503);
    }
    return this.startChallenge({ ...input, purpose: "registration" });
  }

  async startRecovery(input = {}) {
    if (!this.recoveryEnabled) {
      throw new CustomerAuthError("CUSTOMER_AUTH_DISABLED", "Восстановление временно недоступно", 503);
    }
    return this.startChallenge({ ...input, purpose: "recovery" });
  }

  async verifyChallenge({ challengeId, code, ip } = {}) {
    this.requirePool();
    this.requireOtpSecrets();
    if (typeof challengeId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(challengeId)) {
      throw new CustomerAuthError("CUSTOMER_OTP_INVALID", "Неверный или просроченный код", 400);
    }
    if (typeof code !== "string" || !/^[0-9]{6}$/.test(code)) {
      throw new CustomerAuthError("CUSTOMER_OTP_INVALID", "Неверный или просроченный код", 400);
    }
    await this.consumeRateLimit(
      "otp_verify_ip", ip || "unknown", this.config.verifyIpLimit, this.config.rateWindowSeconds
    );

    const client = await this.pool.connect();
    let committed = false;
    try {
      await client.query("BEGIN");
      const result = await client.query(
        `SELECT id, phone, purpose, code_hash, attempts, expires_at, verified_at, consumed_at
           FROM public.customer_verification_challenges
          WHERE id = $1
          FOR UPDATE`,
        [challengeId]
      );
      const challenge = result.rows[0];
      const invalid = () => new CustomerAuthError("CUSTOMER_OTP_INVALID", "Неверный или просроченный код", 400);
      if (!challenge) throw invalid();
      if (challenge.verified_at || challenge.consumed_at || new Date(challenge.expires_at).getTime() <= Date.now()) {
        throw invalid();
      }
      if (challenge.attempts >= OTP_MAX_ATTEMPTS) throw invalid();

      const actualHash = this.otpHash(code, challenge.id, challenge.purpose);
      if (!safeEqualHex(actualHash, challenge.code_hash)) {
        const attempts = challenge.attempts + 1;
        await client.query(
          `UPDATE public.customer_verification_challenges
              SET attempts = $1::integer,
                  consumed_at = CASE WHEN $1::integer >= $2::integer THEN now() ELSE consumed_at END
            WHERE id = $3`,
          [attempts, OTP_MAX_ATTEMPTS, challenge.id]
        );
        await client.query("COMMIT");
        committed = true;
        const error = invalid();
        error.attemptsRemaining = Math.max(0, OTP_MAX_ATTEMPTS - attempts);
        throw error;
      }

      const ticket = randomToken();
      const ticketExpiresAt = new Date(Date.now() + this.config.ticketTtlSeconds * 1000);
      await client.query(
        `UPDATE public.customer_verification_challenges
            SET verified_at = now(), ticket_hash = $1, ticket_expires_at = $2
          WHERE id = $3`,
        [sha256(ticket), ticketExpiresAt, challenge.id]
      );
      await client.query("COMMIT");
      committed = true;
      return {
        challengeId: challenge.id,
        purpose: challenge.purpose,
        ticket,
        ticketExpiresAt: ticketExpiresAt.toISOString()
      };
    } catch (error) {
      if (!committed) await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async consumeVerificationTicket({ ticket, purpose } = {}) {
    this.requirePool();
    if (typeof ticket !== "string" || !ticket || typeof purpose !== "string") {
      throw new CustomerAuthError("CUSTOMER_VERIFICATION_TICKET_INVALID", "Подтверждение недействительно", 400);
    }
    const result = await this.pool.query(
      `UPDATE public.customer_verification_challenges
          SET consumed_at = now()
        WHERE ticket_hash = $1 AND purpose = $2
          AND verified_at IS NOT NULL AND consumed_at IS NULL
          AND ticket_expires_at > now()
        RETURNING id, phone, purpose`,
      [sha256(ticket), purpose]
    );
    if (!result.rows[0]) {
      throw new CustomerAuthError("CUSTOMER_VERIFICATION_TICKET_INVALID", "Подтверждение недействительно", 400);
    }
    return {
      challengeId: result.rows[0].id,
      phone: result.rows[0].phone,
      purpose: result.rows[0].purpose
    };
  }

  async completeRegistration({
    ticket,
    password,
    name,
    consents,
    ip,
    userAgent
  } = {}) {
    this.requirePool();
    if (!this.registrationEnabled) {
      throw new CustomerAuthError("CUSTOMER_AUTH_DISABLED", "Регистрация временно недоступна", 503);
    }
    if (typeof ticket !== "string" || !ticket || ticket.length > 256) {
      throw new CustomerAuthError("CUSTOMER_VERIFICATION_TICKET_INVALID", "Подтверждение недействительно", 400);
    }
    const customerName = validateCustomerName(name);
    const consentFlags = normalizeConsents(consents);
    validatePassword(password);
    this.requireRateLimitSecret();
    await this.requireRegistrationCoverage();
    await this.consumeRateLimit(
      "complete_registration_ip", ip || "unknown", this.config.completionIpLimit, this.config.rateWindowSeconds
    );
    await this.preflightTicketOrThrow(ticket, "registration");
    const passwordHash = await this.hashCompletionPassword(password);

    const client = await this.pool.connect();
    let committed = false;
    try {
      await client.query("BEGIN");
      await this.requireRegistrationCoverage(client);

      const ticketResult = await client.query(
        `SELECT id, phone, purpose, verified_at, consumed_at, ticket_expires_at
           FROM public.customer_verification_challenges
          WHERE ticket_hash = $1 AND purpose = 'registration'
          FOR UPDATE`,
        [sha256(ticket)]
      );
      const challenge = ticketResult.rows[0];
      if (!challenge || !challenge.verified_at || challenge.consumed_at ||
          !challenge.ticket_expires_at || new Date(challenge.ticket_expires_at).getTime() <= Date.now()) {
        throw new CustomerAuthError("CUSTOMER_VERIFICATION_TICKET_INVALID", "Подтверждение недействительно", 400);
      }

      let normalized;
      try {
        normalized = normalizeKzMobilePhone(challenge.phone);
      } catch {
        throw new CustomerAuthError("CUSTOMER_VERIFICATION_TICKET_INVALID", "Подтверждение недействительно", 400);
      }
      await lockCustomerPhone(client, normalized);
      const candidates = await findNormalizedCustomers(client, normalized);
      if (candidates.length > 1) {
        throw new CustomerAuthError("CUSTOMER_REGISTRATION_CONFLICT", "Не удалось завершить регистрацию", 409);
      }

      let customerId;
      if (candidates.length === 1) {
        customerId = candidates[0].id;
        const existingAccount = await client.query(
          "SELECT 1 FROM public.customer_accounts WHERE customer_id = $1",
          [customerId]
        );
        if (existingAccount.rows[0]) {
          throw new CustomerAuthError("CUSTOMER_REGISTRATION_CONFLICT", "Не удалось завершить регистрацию", 409);
        }
      } else {
        const insertedCustomer = await client.query(
          `INSERT INTO public.customers(phone, full_name, locale, phone_normalized, phone_normalized_state)
           VALUES ($1,$2,'ru',$1,'supported')
           RETURNING id`,
          [normalized, customerName]
        );
        customerId = insertedCustomer.rows[0].id;
      }

      await client.query(
        `INSERT INTO public.customer_accounts
           (customer_id, password_hash, phone_verified_at, status, display_name)
         VALUES ($1,$2,now(),'active',$3)`,
        [customerId, passwordHash, customerName]
      );

      await client.query(
        `INSERT INTO public.customer_consents
           (customer_id, consent_type, granted, policy_version, source, granted_at)
         VALUES
           ($1,'personal_data',true,$2,'account',now()),
           ($1,'marketing',$3,$2,'account',now()),
           ($1,'whatsapp_notifications',$4,$2,'account',now())`,
        [customerId, this.config.consentPolicyVersion, consentFlags.marketing, consentFlags.whatsappNotifications]
      );

      const consumed = await client.query(
        `UPDATE public.customer_verification_challenges
            SET consumed_at = now()
          WHERE id = $1 AND consumed_at IS NULL
          RETURNING id`,
        [challenge.id]
      );
      if (!consumed.rows[0]) {
        throw new CustomerAuthError("CUSTOMER_VERIFICATION_TICKET_INVALID", "Подтверждение недействительно", 400);
      }

      const session = await this.insertSessionInTransaction(client, customerId, { ip, userAgent });
      await client.query("COMMIT");
      committed = true;
      return { customerId, session };
    } catch (error) {
      if (!committed) await client.query("ROLLBACK").catch(() => {});
      if (error instanceof CustomerAuthError) throw error;
      if (error && error.code === "23505") {
        throw new CustomerAuthError("CUSTOMER_REGISTRATION_CONFLICT", "Не удалось завершить регистрацию", 409);
      }
      throw new CustomerAuthError("CUSTOMER_REGISTRATION_FAILED", "Не удалось завершить регистрацию", 409);
    } finally {
      client.release();
    }
  }

  async completeRecovery({ ticket, password, ip } = {}) {
    this.requirePool();
    if (!this.recoveryEnabled) {
      throw new CustomerAuthError("CUSTOMER_AUTH_DISABLED", "Восстановление временно недоступно", 503);
    }
    if (typeof ticket !== "string" || !ticket || ticket.length > 256) {
      throw new CustomerAuthError("CUSTOMER_VERIFICATION_TICKET_INVALID", "Подтверждение недействительно", 400);
    }
    validatePassword(password);
    this.requireRateLimitSecret();
    await this.consumeRateLimit(
      "complete_recovery_ip", ip || "unknown", this.config.completionIpLimit, this.config.rateWindowSeconds
    );
    await this.preflightTicketOrThrow(ticket, "recovery");
    const passwordHash = await this.hashCompletionPassword(password);

    const client = await this.pool.connect();
    let committed = false;
    try {
      await client.query("BEGIN");
      const ticketResult = await client.query(
        `SELECT id, phone, purpose, verified_at, consumed_at, ticket_expires_at
           FROM public.customer_verification_challenges
          WHERE ticket_hash = $1 AND purpose = 'recovery'
          FOR UPDATE`,
        [sha256(ticket)]
      );
      const challenge = ticketResult.rows[0];
      if (!challenge || !challenge.verified_at || challenge.consumed_at ||
          !challenge.ticket_expires_at || new Date(challenge.ticket_expires_at).getTime() <= Date.now()) {
        throw new CustomerAuthError("CUSTOMER_VERIFICATION_TICKET_INVALID", "Подтверждение недействительно", 400);
      }

      let normalized;
      try {
        normalized = normalizeKzMobilePhone(challenge.phone);
      } catch {
        throw new CustomerAuthError("CUSTOMER_VERIFICATION_TICKET_INVALID", "Подтверждение недействительно", 400);
      }
      await lockCustomerPhone(client, normalized);
      const candidates = await findNormalizedCustomers(client, normalized);
      // Recovery response shape is deliberately identical for all account
      // states. The existing-account branch has more DB work; timing is not
      // artificially equalized with expensive dummy queries.
      if (candidates.length === 1) {
        const account = await client.query(
          "SELECT customer_id FROM public.customer_accounts WHERE customer_id = $1 FOR UPDATE",
          [candidates[0].id]
        );
        if (account.rows[0]) {
          await client.query(
            `UPDATE public.customer_accounts
                SET password_hash = $1,
                    password_changed_at = now(),
                    failed_login_count = 0,
                    locked_until = NULL,
                    updated_at = now()
              WHERE customer_id = $2`,
            [passwordHash, candidates[0].id]
          );
          await client.query(
            "UPDATE public.customer_sessions SET revoked_at = now() WHERE customer_id = $1 AND revoked_at IS NULL",
            [candidates[0].id]
          );
        }
      }

      const consumed = await client.query(
        `UPDATE public.customer_verification_challenges
            SET consumed_at = now()
          WHERE id = $1 AND consumed_at IS NULL
          RETURNING id`,
        [challenge.id]
      );
      if (!consumed.rows[0]) {
        throw new CustomerAuthError("CUSTOMER_VERIFICATION_TICKET_INVALID", "Подтверждение недействительно", 400);
      }
      await client.query("COMMIT");
      committed = true;
      return { ok: true };
    } catch (error) {
      if (!committed) await client.query("ROLLBACK").catch(() => {});
      if (error instanceof CustomerAuthError) throw error;
      if (error && error.code === "23505") {
        throw new CustomerAuthError("CUSTOMER_VERIFICATION_TICKET_INVALID", "Подтверждение недействительно", 400);
      }
      throw new CustomerAuthError("CUSTOMER_RECOVERY_FAILED", "Не удалось завершить восстановление", 409);
    } finally {
      client.release();
    }
  }

  async dummyHash() {
    if (!this.dummyHashPromise) {
      this.dummyHashPromise = argon2.hash(crypto.randomBytes(32).toString("hex"), ARGON);
    }
    return this.dummyHashPromise;
  }

  async login({ phone, password, ip, userAgent } = {}) {
    this.requirePool();
    this.requireRateLimitSecret();
    let normalized;
    try {
      normalized = normalizeKzMobilePhone(phone);
    } catch {
      throw new CustomerAuthError("CUSTOMER_AUTH_INVALID_CREDENTIALS", "Неверный телефон или пароль", 401);
    }
    await this.consumeRateLimit(
      "login_phone", normalized, this.config.loginPhoneLimit, this.config.rateWindowSeconds
    );
    await this.consumeRateLimit(
      "login_ip", ip || "unknown", this.config.loginIpLimit, this.config.rateWindowSeconds
    );

    const lookup = await this.pool.query(
      `SELECT c.id, c.anonymized_at,
              a.password_hash, a.status, a.failed_login_count, a.locked_until,
              a.phone_verified_at
         FROM public.customers c
         JOIN public.customer_accounts a ON a.customer_id = c.id
        WHERE c.phone_normalized = $1`,
      [normalized]
    );
    const account = lookup.rows.length === 1 ? lookup.rows[0] : null;
    const hash = account ? account.password_hash : await this.dummyHash();
    const valid = await verifyPassword(hash, typeof password === "string" ? password : "");
    const unavailable = !account || account.status !== "active" ||
      account.anonymized_at !== null || !account.phone_verified_at;
    const locked = account && account.locked_until && new Date(account.locked_until).getTime() > Date.now();

    if (unavailable || locked || !valid) {
      if (account) {
        const next = account.failed_login_count + 1;
        await this.pool.query(
          `UPDATE public.customer_accounts
              SET failed_login_count = $1,
                  locked_until = CASE WHEN $1 >= 5 THEN now() + interval '15 minutes' ELSE locked_until END,
                  updated_at = now()
            WHERE customer_id = $2`,
          [next, account.id]
        );
      }
      throw new CustomerAuthError("CUSTOMER_AUTH_INVALID_CREDENTIALS", "Неверный телефон или пароль", 401);
    }

    await this.pool.query(
      `UPDATE public.customer_accounts
          SET failed_login_count = 0, locked_until = NULL, last_login_at = now(), updated_at = now()
        WHERE customer_id = $1`,
      [account.id]
    );
    return this.createSession(account.id, { ip, userAgent });
  }

  async createSession(customerId, { ip, userAgent } = {}) {
    this.requirePool();
    const result = await this.pool.query(
      `SELECT c.id
         FROM public.customers c
         JOIN public.customer_accounts a ON a.customer_id = c.id
        WHERE c.id = $1
          AND c.anonymized_at IS NULL
          AND a.status = 'active'
          AND a.phone_verified_at IS NOT NULL
          AND c.phone_normalized_state = 'supported'`,
      [customerId]
    );
    if (!result.rows[0]) {
      throw new CustomerAuthError("CUSTOMER_AUTH_SESSION_FORBIDDEN", "Сессия недоступна", 401);
    }
    return this.insertSessionInTransaction(this.pool, customerId, { ip, userAgent });
  }

  async getSessionByToken(token) {
    this.requirePool();
    if (typeof token !== "string" || !token) return null;
    const result = await this.pool.query(
      `SELECT s.id, s.customer_id, s.csrf_hash, s.expires_at,
              a.display_name, c.full_name, c.phone_normalized
         FROM public.customer_sessions s
         JOIN public.customer_accounts a ON a.customer_id = s.customer_id
         JOIN public.customers c ON c.id = s.customer_id
        WHERE s.token_hash = $1
          AND s.revoked_at IS NULL
          AND s.expires_at > now()
          AND a.status = 'active'
          AND a.phone_verified_at IS NOT NULL
          AND c.anonymized_at IS NULL
          AND c.phone_normalized_state = 'supported'`,
      [sha256(token)]
    );
    const row = result.rows[0];
    if (!row) return null;
    return {
      id: row.id,
      customerId: row.customer_id,
      csrfHash: row.csrf_hash,
      expiresAt: row.expires_at,
      customer: { phone: row.phone_normalized, displayName: row.display_name },
      fullName: row.full_name
    };
  }

  async getSession(req) {
    const cookies = parseCustomerCookies(req);
    if (!cookies) return null;
    return this.getSessionByToken(cookies[SESSION_COOKIE]);
  }

  async listBuyerAddresses(customerId) {
    this.requirePool();
    const result = await this.pool.query(
      `SELECT id,label,city,street,house,apartment,entrance,floor,comment,is_default,created_at
         FROM public.customer_addresses
        WHERE customer_id=$1 AND account_id=$1
        ORDER BY is_default DESC, created_at DESC`,
      [customerId]
    );
    return result.rows.map(serializeBuyerAddress);
  }

  async createBuyerAddress(customerId, body) {
    this.requirePool();
    const input = normalizeBuyerAddressInput(body);
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      if (input.isDefault) {
        await client.query(
          "UPDATE public.customer_addresses SET is_default=false WHERE customer_id=$1 AND account_id=$1 AND is_default",
          [customerId]
        );
      }
      const result = await client.query(
        `INSERT INTO public.customer_addresses
           (customer_id,account_id,label,city,street,house,apartment,entrance,floor,comment,is_default)
         VALUES ($1,$1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
         RETURNING id,label,city,street,house,apartment,entrance,floor,comment,is_default,created_at`,
        [customerId, input.label, input.city, input.street, input.house, input.apartment,
          input.entrance, input.floor, input.comment, input.isDefault]
      );
      await client.query("COMMIT");
      return serializeBuyerAddress(result.rows[0]);
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async updateBuyerAddress(customerId, addressId, body) {
    this.requirePool();
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const existing = await client.query(
        `SELECT id,label,city,street,house,apartment,entrance,floor,comment,is_default,created_at
           FROM public.customer_addresses
          WHERE id=$1 AND customer_id=$2 AND account_id=$2
          FOR UPDATE`,
        [addressId, customerId]
      );
      if (!existing.rows[0]) throw new CustomerAuthError("CUSTOMER_ADDRESS_NOT_FOUND", "Адрес не найден", 404);
      const input = normalizeBuyerAddressInput(body, existing.rows[0]);
      if (input.isDefault) {
        await client.query(
          "UPDATE public.customer_addresses SET is_default=false WHERE customer_id=$1 AND account_id=$1 AND id<>$2 AND is_default",
          [customerId, addressId]
        );
      }
      const result = await client.query(
        `UPDATE public.customer_addresses
            SET label=$3, city=$4, street=$5, house=$6, apartment=$7, entrance=$8, floor=$9,
                comment=$10, is_default=$11
          WHERE id=$1 AND customer_id=$2 AND account_id=$2
          RETURNING id,label,city,street,house,apartment,entrance,floor,comment,is_default,created_at`,
        [addressId, customerId, input.label, input.city, input.street, input.house, input.apartment,
          input.entrance, input.floor, input.comment, input.isDefault]
      );
      await client.query("COMMIT");
      return serializeBuyerAddress(result.rows[0]);
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async deleteBuyerAddress(customerId, addressId) {
    this.requirePool();
    const result = await this.pool.query(
      "DELETE FROM public.customer_addresses WHERE id=$1 AND customer_id=$2 AND account_id=$2 RETURNING id",
      [addressId, customerId]
    );
    if (!result.rows[0]) throw new CustomerAuthError("CUSTOMER_ADDRESS_NOT_FOUND", "Адрес не найден", 404);
    return { ok: true };
  }

  async setBuyerAddressDefault(customerId, addressId) {
    this.requirePool();
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const target = await client.query(
        "SELECT id FROM public.customer_addresses WHERE id=$1 AND customer_id=$2 AND account_id=$2 FOR UPDATE",
        [addressId, customerId]
      );
      if (!target.rows[0]) throw new CustomerAuthError("CUSTOMER_ADDRESS_NOT_FOUND", "Адрес не найден", 404);
      await client.query(
        "UPDATE public.customer_addresses SET is_default=false WHERE customer_id=$1 AND account_id=$1 AND is_default",
        [customerId]
      );
      const result = await client.query(
        `UPDATE public.customer_addresses SET is_default=true
          WHERE id=$1 AND customer_id=$2 AND account_id=$2
          RETURNING id,label,city,street,house,apartment,entrance,floor,comment,is_default,created_at`,
        [addressId, customerId]
      );
      await client.query("COMMIT");
      return serializeBuyerAddress(result.rows[0]);
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async getBuyerProfile(customerId) {
    this.requirePool();
    const result = await this.pool.query(
      `SELECT a.display_name, a.phone_verified_at, a.created_at, c.phone_normalized
         FROM public.customer_accounts a
         JOIN public.customers c ON c.id = a.customer_id
        WHERE a.customer_id = $1
          AND a.status = 'active'
          AND a.phone_verified_at IS NOT NULL
          AND c.anonymized_at IS NULL
          AND c.phone_normalized_state = 'supported'`,
      [customerId]
    );
    const row = result.rows[0];
    if (!row) return null;
    return {
      displayName: row.display_name,
      phone: row.phone_normalized,
      phoneVerified: true,
      createdAt: row.created_at
    };
  }

  async updateBuyerDisplayName(customerId, displayName) {
    this.requirePool();
    const normalized = validateCustomerName(displayName);
    const result = await this.pool.query(
      `UPDATE public.customer_accounts
          SET display_name = $2, updated_at = now()
        WHERE customer_id = $1 AND status = 'active'
        RETURNING customer_id`,
      [customerId, normalized]
    );
    if (!result.rows[0]) {
      throw new CustomerAuthError(
        "CUSTOMER_AUTH_SESSION_INVALID",
        "Требуется вход покупателя",
        401
      );
    }
    return this.getBuyerProfile(customerId);
  }

  verifyCsrf(session, req) {
    const header = req && req.headers ? req.headers["x-customer-csrf-token"] : null;
    const value = Array.isArray(header) ? header[0] : header;
    return Boolean(session && typeof value === "string" && value.length > 0 && safeEqualHex(sha256(value), session.csrfHash));
  }

  async revokeSession(sessionId) {
    this.requirePool();
    if (!sessionId) return false;
    const result = await this.pool.query(
      "UPDATE public.customer_sessions SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL",
      [sessionId]
    );
    return result.rowCount > 0;
  }

  async logout(sessionOrReq) {
    this.requirePool();
    const session = sessionOrReq && sessionOrReq.id ? sessionOrReq : await this.getSession(sessionOrReq);
    if (!session) return false;
    return this.revokeSession(session.id);
  }

  async revokeAllSessions(customerId) {
    this.requirePool();
    const result = await this.pool.query(
      "UPDATE public.customer_sessions SET revoked_at = now() WHERE customer_id = $1 AND revoked_at IS NULL",
      [customerId]
    );
    return result.rowCount;
  }

  async close() {
    if (this.closePromise) return this.closePromise;
    this.closePromise = (async () => {
      if (this.pool) await this.pool.end();
    })();
    return this.closePromise;
  }
}

let sharedArgonLimiterClosePromise = null;

async function closeSharedArgonLimiter() {
  if (!sharedArgonLimiterClosePromise) {
    sharedArgonLimiterClosePromise = defaultArgonLimiter.close();
  }
  return sharedArgonLimiterClosePromise;
}

function sharedArgonLimiterStats() {
  return {
    active: defaultArgonLimiter.active,
    queue: defaultArgonLimiter.queue.length,
    children: defaultArgonLimiter.children.size,
    closed: defaultArgonLimiter.closed
  };
}

function customerAuthServiceFromEnv({ provider } = {}) {
  const config = databaseConfigFromEnv();
  if (!config) return null;
  const pool = new Pool(config);
  attachPoolErrorHandler(pool, "customer-auth");
  const testMode = process.env.CUSTOMER_AUTH_MODE === "test" && process.env.NODE_ENV === "test";
  return new CustomerAuthService({
    pool,
    provider: provider || createOtpProviderFromEnv(),
    registrationEnabled: testMode,
    recoveryEnabled: testMode
  });
}

module.exports = {
  SESSION_COOKIE,
  CSRF_COOKIE,
  COOKIE_PATH,
  COOKIE_SECURE,
  PASSWORD_MIN_LENGTH,
  OTP_LENGTH,
  OTP_MAX_ATTEMPTS,
  CustomerAuthError,
  CustomerAuthService,
  ArgonLimiter,
  closeSharedArgonLimiter,
  sharedArgonLimiterStats,
  customerAuthServiceFromEnv,
  hashPassword,
  verifyPassword,
  validatePassword,
  generateOtp,
  parseCustomerCookies,
  customerCookie,
  clearCustomerCookie,
  customerSessionCookie,
  customerCsrfCookie
};
