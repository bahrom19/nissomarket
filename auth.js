"use strict";

const crypto = require("crypto");
const argon2 = require("argon2");
const { Pool } = require("pg");
const { attachPoolErrorHandler, dbSslFromEnv } = require("./db-resilience");

const ARGON = { type: argon2.argon2id, memoryCost: 65536, timeCost: 3, parallelism: 4 };
const SESSION_TTL_SECONDS = Number(process.env.AUTH_SESSION_TTL_SECONDS || 8 * 60 * 60);
const CONTEXT_TTL_SECONDS = Math.min(Number(process.env.AUTH_CONTEXT_TTL_SECONDS || 300), 900);
const LOGIN_WINDOW_SECONDS = Number(process.env.AUTH_LOGIN_WINDOW_SECONDS || 900);
const ACCOUNT_LIMIT = Number(process.env.AUTH_ACCOUNT_LIMIT || 5);
const IP_LIMIT = Number(process.env.AUTH_IP_LIMIT || 30);
const LOCK_SECONDS = Number(process.env.AUTH_LOCK_SECONDS || 900);
const EMERGENCY_LIMIT = Number(process.env.AUTH_EMERGENCY_LIMIT || 300);
const EMERGENCY_WINDOW_SECONDS = Number(process.env.AUTH_EMERGENCY_WINDOW_SECONDS || 300);
const EMERGENCY_LOCK_SECONDS = Number(process.env.AUTH_EMERGENCY_LOCK_SECONDS || 60);
function positiveIntegerEnv(name, fallback, min, max) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

const ARGON_MAX_CONCURRENCY = positiveIntegerEnv("AUTH_ARGON_MAX_CONCURRENCY", 10, 1, 64);
const ARGON_MAX_QUEUE = positiveIntegerEnv("AUTH_ARGON_MAX_QUEUE", 100, 1, 1000);
const RESERVATION_LEASE_SECONDS = positiveIntegerEnv("AUTH_RESERVATION_LEASE_SECONDS", 120, 5, 3600);
const RESERVATION_HEARTBEAT_MS = positiveIntegerEnv("AUTH_RESERVATION_HEARTBEAT_MS", 30000, 100, 600000);
if (RESERVATION_HEARTBEAT_MS >= RESERVATION_LEASE_SECONDS * 1000 / 2) {
  throw new Error("AUTH_RESERVATION_HEARTBEAT_MS must be less than half AUTH_RESERVATION_LEASE_SECONDS");
}
const RATE_LIMIT_KEY_ID = process.env.AUTH_RATE_LIMIT_KEY_ID || "v1";
const COOKIE_SECURE = process.env.COOKIE_SECURE === "1" || process.env.NODE_ENV === "production";
const COOKIE_PATH = "/";
const SESSION_COOKIE = "nissomarket_session";
const CSRF_COOKIE = "nissomarket_csrf";

function sha256(value) {
  return crypto.createHash("sha256").update(String(value), "utf8").digest("hex");
}

function safeEqualHex(left, right) {
  if (typeof left !== "string" || typeof right !== "string") return false;
  const a = Buffer.from(left, "utf8");
  const b = Buffer.from(right, "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function normalizeLogin(value) {
  return String(value == null ? "" : value).trim().toLowerCase();
}

function parseCookies(req) {
  const result = {};
  String(req.headers.cookie || "").split(";").forEach((part) => {
    const index = part.indexOf("=");
    if (index === -1) return;
    try {
      result[part.slice(0, index).trim()] = decodeURIComponent(part.slice(index + 1).trim());
    } catch { /* ignore malformed cookies */ }
  });
  return result;
}

function cookie(name, value, { httpOnly = true, maxAge = 0, sameSite = "Lax" } = {}) {
  const parts = [`${name}=${encodeURIComponent(value)}`, "Path=" + COOKIE_PATH, "SameSite=" + sameSite];
  if (httpOnly) parts.push("HttpOnly");
  if (COOKIE_SECURE) parts.push("Secure");
  if (maxAge) parts.push("Max-Age=" + Math.floor(maxAge));
  return parts.join("; ");
}

function clearCookie(name) {
  const parts = [`${name}=`, "Path=" + COOKIE_PATH, "SameSite=Lax", "HttpOnly", "Max-Age=0"];
  if (COOKIE_SECURE) parts.push("Secure");
  return parts.join("; ");
}

function authConfigFromEnv() {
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
    max: Number(process.env.AUTH_DB_POOL_MAX || 20),
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: Number(process.env.AUTH_DB_CONNECT_TIMEOUT_MS || 15000),
    ssl: dbSslFromEnv("AUTH_DB"),
    options: `-c role=${process.env.AUTH_DB_ROLE || "nissomarket_auth"}`
  };
}

class AuthService {
  constructor(config) {
    this.config = config;
    this.pool = config ? new Pool(config) : null;
    if (this.pool) attachPoolErrorHandler(this.pool, "auth");
    this.ready = Boolean(config);
    this.dummyHash = null;
    this.argonActive = 0;
    this.argonQueue = [];
    this.hmacKey = process.env.AUTH_HMAC_SECRET || "";
    this.hmacKeyId = process.env.AUTH_HMAC_KEY_ID || "";
    this.rateLimitKeySecret = process.env.AUTH_RATE_LIMIT_HMAC_SECRET || "";
    if (this.ready && (this.hmacKey.length < 32 || !this.hmacKeyId)) {
      throw new Error("AUTH_HMAC_SECRET (>=32 chars) and AUTH_HMAC_KEY_ID are required");
    }
    if (this.ready && this.rateLimitKeySecret.length < 32) {
      throw new Error("AUTH_RATE_LIMIT_HMAC_SECRET (>=32 chars) is required");
    }
  }

  async init() {
    if (!this.ready) return;
    this.dummyHash = await argon2.hash(crypto.randomBytes(24).toString("hex"), ARGON);
    await this.pool.query("SELECT 1");
  }

  async close() { if (this.pool) await this.pool.end(); }

  async query(text, params) { return this.pool.query(text, params); }

  poolStats() {
    if (!this.pool) return { total: 0, idle: 0, waiting: 0, max: 0 };
    return { total: Number(this.pool.totalCount || 0), idle: Number(this.pool.idleCount || 0), waiting: Number(this.pool.waitingCount || 0), max: Number(this.config && this.config.max || 0) };
  }

  async ping(timeoutMs = 2500) {
    return this.pool.query({ text: "SELECT 1", query_timeout: Math.max(1, Number(timeoutMs) || 2500) });
  }

  rateLimitKey(scope, value) {
    return crypto.createHmac("sha256", this.rateLimitKeySecret)
      .update(`${RATE_LIMIT_KEY_ID}|${scope}|${value}`, "utf8")
      .digest("hex");
  }

  async beginRateLimit(scope, identifier, limit, windowSeconds, lockSeconds) {
    const result = await this.query(
      "SELECT public.auth_rate_limit_begin($1,$2,$3,$4,$5) AS locked_until",
      [scope, identifier, limit, windowSeconds, lockSeconds]
    );
    const value = result.rows[0] && result.rows[0].locked_until;
    return value && new Date(value).getTime() > Date.now() ? new Date(value) : null;
  }

  async clearRateLimit(scope, identifier) {
    await this.query("SELECT public.auth_rate_limit_clear($1,$2)", [scope, identifier]);
  }

  async cleanupRateLimits() {
    await this.query("SELECT public.auth_rate_limit_cleanup(30, 1000)");
    await this.query("SELECT public.auth_event_cleanup(90, 1000)");
  }

  async event(event, { userId = null, login = null, ip = null, userAgent = null, requestId = null, detail = null } = {}) {
    try {
      await this.query(
        `INSERT INTO public.auth_events(event,user_id,login,ip,user_agent,request_id,detail)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [event, userId, login, ip, userAgent, requestId, detail]
      );
    } catch { /* audit must not break login */ }
  }

  async eventWith(client, event, { userId = null, login = null, ip = null, userAgent = null, requestId = null, detail = null } = {}) {
    await client.query(
      `INSERT INTO public.auth_events(event,user_id,login,ip,user_agent,request_id,detail)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [event, userId, login, ip, userAgent, requestId, detail]
    );
  }

  async clearRateLimitWith(client, scope, identifier) {
    await client.query("SELECT public.auth_rate_limit_clear($1,$2)", [scope, identifier]);
  }

  async withTransaction(fn) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async acquireArgonPermit() {
    if (this.argonActive < ARGON_MAX_CONCURRENCY) {
      this.argonActive += 1;
      return true;
    }
    if (this.argonQueue.length >= ARGON_MAX_QUEUE) return false;
    await new Promise((resolve) => this.argonQueue.push(resolve));
    return true;
  }

  metrics() {
    return {
      argonActive: this.argonActive,
      argonQueued: this.argonQueue.length,
      argonMaxConcurrency: ARGON_MAX_CONCURRENCY,
      argonMaxQueue: ARGON_MAX_QUEUE
    };
  }

  releaseArgonPermit() {
    const next = this.argonQueue.shift();
    if (next) next();
    else this.argonActive = Math.max(this.argonActive - 1, 0);
  }

  async rateStatus(client, scope, key) {
    const result = await client.query(
      "SELECT locked_until, attempt_count, failure_count FROM public.auth_rate_limit_status($1,$2)",
      [scope, key]
    );
    return result.rows[0] || { locked_until: null, attempt_count: 0, failure_count: 0 };
  }

  async rateReserveLease(client, scope, key, limit, windowSeconds, lockSeconds) {
    const result = await client.query(
      "SELECT allowed, reservation_id, locked_until, attempt_count FROM public.auth_rate_limit_reserve_lease($1,$2,$3,$4,$5,$6)",
      [scope, key, limit, windowSeconds, lockSeconds, RESERVATION_LEASE_SECONDS]
    );
    return result.rows[0];
  }

  async releaseReservations(reservationIds) {
    const ids = (reservationIds || []).filter(Boolean);
    if (!ids.length) return;
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      for (const id of ids) {
        await client.query("SELECT public.auth_rate_limit_release_reservation($1)", [id]);
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async finalizeFailureReservation(client, id, limit, lockSeconds) {
    if (!id) return true;
    const result = await client.query(
      "SELECT public.auth_rate_limit_finalize_failure($1,$2,$3) AS ok",
      [id, limit, lockSeconds]
    );
    return Boolean(result.rows[0] && result.rows[0].ok);
  }

  async finalizeSuccessReservation(client, id, clearFailures) {
    if (!id) return true;
    const result = await client.query(
      "SELECT public.auth_rate_limit_finalize_success($1,$2) AS ok",
      [id, Boolean(clearFailures)]
    );
    return Boolean(result.rows[0] && result.rows[0].ok);
  }

  startHeartbeat(reservationIds) {
    const state = {
      ids: (reservationIds || []).filter(Boolean),
      stopped: false,
      lost: false,
      timer: null,
      promise: null
    };
    const tick = async () => {
      if (state.stopped) return;
      state.promise = (async () => {
        try {
          const result = await this.query(
            "SELECT public.auth_rate_limit_heartbeat($1::uuid[],$2) AS n",
            [state.ids, RESERVATION_LEASE_SECONDS]
          );
          if (Number(result.rows[0] && result.rows[0].n) !== state.ids.length) {
            state.lost = true;
            state.stopped = true;
          }
        } catch {
          state.lost = true;
          state.stopped = true;
        }
      })();
      await state.promise;
      state.promise = null;
      if (!state.stopped) {
        state.timer = setTimeout(tick, RESERVATION_HEARTBEAT_MS);
        state.timer.unref?.();
      }
    };
    state.timer = setTimeout(tick, RESERVATION_HEARTBEAT_MS);
    state.timer.unref?.();
    return state;
  }

  async stopHeartbeat(state) {
    if (!state) return false;
    state.stopped = true;
    if (state.timer) clearTimeout(state.timer);
    state.timer = null;
    if (state.promise) await state.promise.catch(() => {});
    return state.lost;
  }

  async login({ login, password, ip, ipMode, userAgent }) {
    if (!this.ready) throw Object.assign(new Error("AUTH_NOT_CONFIGURED"), { status: 503 });
    const identifier = normalizeLogin(login);
    if (!identifier || typeof password !== "string" || password.length < 1 || password.length > 4096) {
      return { ok: false, status: 401 };
    }
    const accountKey = this.rateLimitKey("account", identifier);
    const trustedIp = ipMode === "trusted" && ip ? ip : null;
    const ipKey = trustedIp ? this.rateLimitKey("ip", trustedIp) : null;
    const emergencyKey = trustedIp ? null : this.rateLimitKey("emergency", "global");
    const limitFor = (scope) => scope === "account" ? ACCOUNT_LIMIT : scope === "ip" ? IP_LIMIT : EMERGENCY_LIMIT;
    const windowFor = (scope) => scope === "emergency" ? EMERGENCY_WINDOW_SECONDS : LOGIN_WINDOW_SECONDS;
    const lockFor = (scope) => scope === "emergency" ? EMERGENCY_LOCK_SECONDS : LOCK_SECONDS;

    // Phase A: short preflight transaction. No lock is retained during Argon2.
    const reservationIds = {};
    const allReservationIds = () => Object.values(reservationIds).filter(Boolean);
    const preflight = await this.pool.connect();
    try {
      await preflight.query("BEGIN");
      await preflight.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [accountKey]);
      for (const [scope, key] of [["account", accountKey], ...(ipKey ? [["ip", ipKey]] : []), ...(emergencyKey ? [["emergency", emergencyKey]] : [])]) {
        const status = await this.rateStatus(preflight, scope, key);
        const limit = limitFor(scope);
        if (status.locked_until && new Date(status.locked_until).getTime() > Date.now()) {
          await preflight.query("ROLLBACK");
          await this.event("login_rate_limited", {
            login: identifier,
            ip: trustedIp,
            userAgent,
            detail: { reason: scope, ip_mode: trustedIp ? "trusted" : "unknown" }
          });
          return { ok: false, status: 429, reason: scope };
        }
        const reservation = await this.rateReserveLease(preflight, scope, key, limit, windowFor(scope), lockFor(scope));
        if (!reservation.allowed) {
          await preflight.query("ROLLBACK");
          await this.event("login_rate_limited", {
            login: identifier,
            ip: trustedIp,
            userAgent,
            detail: { reason: scope, ip_mode: trustedIp ? "trusted" : "unknown" }
          });
          return { ok: false, status: 429, reason: scope };
        }
        reservationIds[scope] = reservation.reservation_id;
      }
      await preflight.query("COMMIT");
    } catch (error) {
      await preflight.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      preflight.release();
    }

    const heartbeat = this.startHeartbeat(allReservationIds());
    const permit = await this.acquireArgonPermit();
    if (!permit) {
      await this.stopHeartbeat(heartbeat);
      await this.releaseReservations(allReservationIds()).catch(() => {});
      return { ok: false, status: 429, reason: "overloaded" };
    }
    try {
      const userResult = await this.query(
        `SELECT u.id,u.email,u.phone,u.full_name,u.status,u.is_super_admin,u.password_hash
         FROM public.users u WHERE u.email = $1 OR u.phone = $1 LIMIT 1`,
        [identifier]
      );
      const user = userResult.rows[0] || null;
      const hash = user ? user.password_hash : this.dummyHash;
      let valid = false;
      try { valid = await argon2.verify(hash, password); } catch { valid = false; }

      const heartbeatLost = await this.stopHeartbeat(heartbeat);
      if (heartbeatLost) {
        await this.releaseReservations(allReservationIds()).catch(() => {});
        return { ok: false, status: 503, reason: "lease_lost" };
      }

      if (!user || !valid || user.status !== "active") {
        await this.finalizeFailure({ reservationIds, identifier, user, trustedIp, userAgent });
        return { ok: false, status: 401 };
      }

      const result = await this.finalizeSuccess({ reservationIds, user, hash, trustedIp, userAgent });
      if (!result.ok) await this.releaseReservations(allReservationIds()).catch(() => {});
      return result;
    } catch (error) {
      await this.stopHeartbeat(heartbeat).catch(() => {});
      await this.releaseReservations(allReservationIds()).catch(() => {});
      throw error;
    } finally {
      this.releaseArgonPermit();
    }
  }

  async finalizeFailure({ reservationIds, identifier, user, trustedIp, userAgent }) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      if (!await this.finalizeFailureReservation(client, reservationIds.account, ACCOUNT_LIMIT, LOCK_SECONDS)) {
        throw Object.assign(new Error("RESERVATION_LOST"), { status: 503 });
      }
      if (reservationIds.ip && !await this.finalizeFailureReservation(client, reservationIds.ip, IP_LIMIT, LOCK_SECONDS)) {
        throw Object.assign(new Error("RESERVATION_LOST"), { status: 503 });
      }
      if (reservationIds.emergency && !await this.finalizeFailureReservation(client, reservationIds.emergency, EMERGENCY_LIMIT, EMERGENCY_LOCK_SECONDS)) {
        throw Object.assign(new Error("RESERVATION_LOST"), { status: 503 });
      }
      await this.eventWith(client, "login_failed", {
        userId: user ? user.id : null,
        login: identifier,
        ip: trustedIp,
        userAgent,
        detail: { ip_mode: trustedIp ? "trusted" : "unknown" }
      });
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async finalizeSuccess({ reservationIds, user, hash, trustedIp, userAgent }) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const locked = await client.query(
        "SELECT id,password_hash,status FROM public.users WHERE id=$1 FOR UPDATE",
        [user.id]
      );
      const current = locked.rows[0];
      const storeResult = await client.query(
        `SELECT s.id FROM public.user_store_roles usr JOIN public.stores s ON s.id = usr.store_id
         WHERE usr.user_id = $1 AND s.is_active LIMIT 1`,
        [user.id]
      );
      if (!current || current.password_hash !== hash || current.status !== "active" || !storeResult.rows[0]) {
        await client.query("ROLLBACK");
        return { ok: false, status: 401 };
      }
      if (!await this.finalizeSuccessReservation(client, reservationIds.account, true)) {
        throw Object.assign(new Error("RESERVATION_LOST"), { status: 503 });
      }
      if (reservationIds.ip && !await this.finalizeSuccessReservation(client, reservationIds.ip, false)) {
        throw Object.assign(new Error("RESERVATION_LOST"), { status: 503 });
      }
      if (reservationIds.emergency && !await this.finalizeSuccessReservation(client, reservationIds.emergency, false)) {
        throw Object.assign(new Error("RESERVATION_LOST"), { status: 503 });
      }
      const token = crypto.randomBytes(32).toString("base64url");
      const csrf = crypto.randomBytes(32).toString("base64url");
      const expiresAt = new Date(Date.now() + SESSION_TTL_SECONDS * 1000);
      await client.query(
        `INSERT INTO public.sessions(token_hash,user_id,store_id,csrf_secret,ip,user_agent,expires_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [sha256(token), user.id, storeResult.rows[0].id, sha256(csrf), trustedIp, String(userAgent || "").slice(0, 500), expiresAt]
      );
      await client.query(
        `UPDATE public.users SET failed_login_count=0, locked_until=NULL, last_login_at=now(), updated_at=now() WHERE id=$1`,
        [user.id]
      );
      await this.eventWith(client, "login_succeeded", {
        userId: user.id,
        login: user.email || user.phone,
        ip: trustedIp,
        userAgent,
        detail: { store_id: storeResult.rows[0].id, ip_mode: trustedIp ? "trusted" : "unknown" }
      });
      await client.query("COMMIT");
      return {
        ok: true,
        token,
        csrf,
        expiresAt,
        user: { id: user.id, email: user.email, phone: user.phone, full_name: user.full_name, is_super_admin: user.is_super_admin },
        storeId: storeResult.rows[0].id
      };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async getSession(req) {
    if (!this.ready) return null;
    const token = parseCookies(req)[SESSION_COOKIE];
    if (!token) return null;
    const result = await this.query(
      `SELECT s.id,s.user_id,s.store_id,s.csrf_secret,s.expires_at,s.revoked_at,
              u.email,u.phone,u.full_name,u.status,u.is_super_admin
       FROM public.sessions s JOIN public.users u ON u.id=s.user_id
       JOIN public.stores st ON st.id=s.store_id
       WHERE s.token_hash=$1 AND s.expires_at > now() AND s.revoked_at IS NULL
         AND u.status='active' AND st.is_active LIMIT 1`,
      [sha256(token)]
    );
    const row = result.rows[0];
    if (!row) return null;
    const roles = await this.query(
      `SELECT r.code FROM public.user_store_roles usr JOIN public.roles r ON r.id=usr.role_id
       WHERE usr.user_id=$1 AND usr.store_id=$2`,
      [row.user_id, row.store_id]
    );
    return {
      id: row.id,
      actorId: row.user_id,
      storeId: row.store_id,
      csrfHash: row.csrf_secret,
      expiresAt: row.expires_at,
      user: {
        id: row.user_id,
        email: row.email,
        phone: row.phone,
        full_name: row.full_name,
        is_super_admin: row.is_super_admin
      },
      roles: roles.rows.map((r) => r.code),
      tokenCookie: token
    };
  }

  verifyCsrf(session, req) {
    const header = req.headers["x-csrf-token"];
    return Boolean(session && header && safeEqualHex(sha256(String(header)), session.csrfHash));
  }

  async logout(token) {
    if (!this.ready || !token) return;
    await this.query("UPDATE public.sessions SET revoked_at=now() WHERE token_hash=$1 AND revoked_at IS NULL", [sha256(token)]);
  }

  async revokeAllForUser(userId, exceptSessionId = null) {
    await this.query(
      "UPDATE public.sessions SET revoked_at=now() WHERE user_id=$1 AND revoked_at IS NULL AND ($2::uuid IS NULL OR id<>$2::uuid)",
      [userId, exceptSessionId]
    );
  }

  async revokeSession(sessionId, actorId, isSuperAdmin) {
    if (isSuperAdmin) {
      const r = await this.query("UPDATE public.sessions SET revoked_at=now() WHERE id=$1 AND revoked_at IS NULL RETURNING id", [sessionId]);
      return r.rowCount > 0;
    }
    const r = await this.query(
      "UPDATE public.sessions SET revoked_at=now() WHERE id=$1 AND user_id=$2 AND revoked_at IS NULL RETURNING id",
      [sessionId, actorId]
    );
    return r.rowCount > 0;
  }

  async changePassword(session, currentPassword, newPassword) {
    return this.withTransaction(async (client) => {
      const result = await client.query("SELECT password_hash FROM public.users WHERE id=$1 FOR UPDATE", [session.actorId]);
      const hash = result.rows[0] && result.rows[0].password_hash;
      if (!hash || !(await argon2.verify(hash, currentPassword))) return false;
      const next = await argon2.hash(newPassword, ARGON);
      await client.query("UPDATE public.users SET password_hash=$1, updated_at=now() WHERE id=$2", [next, session.actorId]);
      await client.query(
        "UPDATE public.sessions SET revoked_at=now() WHERE user_id=$1 AND revoked_at IS NULL AND id<>$2",
        [session.actorId, session.id]
      );
      await this.eventWith(client, "password_changed", { userId: session.actorId });
      return true;
    });
  }

  async createUser({ email, fullName, password, storeId, roleCode, isSuperAdmin, actorId, ip, userAgent }) {
    const hash = await argon2.hash(password, ARGON);
    return this.withTransaction(async (client) => {
      const role = await client.query("SELECT 1 FROM public.roles WHERE code=$1", [roleCode]);
      const store = await client.query("SELECT 1 FROM public.stores WHERE id=$1 AND is_active", [storeId]);
      if (!role.rows[0] || !store.rows[0]) {
        const error = new Error("AUTH_ROLE_OR_STORE_INVALID");
        error.code = "AUTH_ROLE_OR_STORE_INVALID";
        throw error;
      }
      const user = await client.query(
        `INSERT INTO public.users(email,full_name,password_hash,status,is_super_admin,updated_at)
         VALUES (lower($1),$2,$3,'active',$4,now()) RETURNING id`,
        [email, fullName, hash, Boolean(isSuperAdmin)]
      );
      const userId = user.rows[0].id;
      const assigned = await client.query(
        "INSERT INTO public.user_store_roles(user_id,store_id,role_id) SELECT $1,$2,id FROM public.roles WHERE code=$3",
        [userId, storeId, roleCode]
      );
      if (assigned.rowCount !== 1) throw new Error("AUTH_ROLE_ASSIGNMENT_FAILED");
      await this.eventWith(client, "user_created", { userId: actorId, ip, userAgent, detail: { created_user_id: userId, store_id: storeId, role: roleCode, is_super_admin: Boolean(isSuperAdmin) } });
      return userId;
    });
  }

  async setUserStatus(userId, status, actorId, ip, userAgent) {
    return this.withTransaction(async (client) => {
      const user = await client.query("UPDATE public.users SET status=$1, updated_at=now() WHERE id=$2 RETURNING id", [status, userId]);
      if (!user.rows[0]) throw new Error("USER_NOT_FOUND");
      if (status !== "active") {
        await client.query("UPDATE public.sessions SET revoked_at=now() WHERE user_id=$1 AND revoked_at IS NULL", [userId]);
      }
      await this.eventWith(client, "user_status_changed", { userId: actorId, ip, userAgent, detail: { target_user_id: userId, status } });
    });
  }

  async resetUserPassword(userId, password, actorId, ip, userAgent) {
    const hash = await argon2.hash(password, ARGON);
    return this.withTransaction(async (client) => {
      const user = await client.query("UPDATE public.users SET password_hash=$1, updated_at=now() WHERE id=$2 RETURNING id", [hash, userId]);
      if (!user.rows[0]) throw new Error("USER_NOT_FOUND");
      await client.query("UPDATE public.sessions SET revoked_at=now() WHERE user_id=$1 AND revoked_at IS NULL", [userId]);
      await this.eventWith(client, "password_reset", { userId: actorId, ip, userAgent, detail: { target_user_id: userId } });
    });
  }


  signContext(session, requestId = crypto.randomUUID()) {
    if (!this.hmacKey || !this.hmacKeyId) throw new Error("AUTH_HMAC_NOT_CONFIGURED");
    const now = Math.floor(Date.now() / 1000);
    const expires = Math.min(now + CONTEXT_TTL_SECONDS, Math.floor(new Date(session.expiresAt).getTime() / 1000));
    const nonce = crypto.randomBytes(16).toString("base64url");
    const context = ["v1", this.hmacKeyId, session.actorId, session.storeId, session.id, now, expires, nonce, requestId].join("|");
    const signature = crypto.createHmac("sha256", this.hmacKey).update(context, "utf8").digest("hex");
    return { context, signature, requestId };
  }

  async signedOrderStatus(session, orderId, status, reason) {
    const { context, signature, requestId } = this.signContext(session);
    return this.query(
      "SELECT public.app_signed_transition_order($1,$2,$3,$4,$5,$6) AS result",
      [context, signature, orderId, status, reason, requestId]
    );
  }

  async signedConfirmOrderPayment(session, orderId, reason) {
    const { context, signature, requestId } = this.signContext(session);
    return this.query(
      "SELECT public.app_signed_confirm_order_payment($1,$2,$3,$4,$5) AS result",
      [context, signature, orderId, reason, requestId]
    );
  }

  async issueCsrf(session) {
    return session ? null : null;
  }
}

function authServiceFromEnv() {
  const config = authConfigFromEnv();
  try {
    return new AuthService(config);
  } catch (error) {
    console.error("Auth configuration error:", error.message);
    return new AuthService(null);
  }
}

module.exports = {
  AuthService,
  authServiceFromEnv,
  parseCookies,
  cookie,
  clearCookie,
  sha256,
  safeEqualHex,
  SESSION_COOKIE,
  CSRF_COOKIE,
  SESSION_TTL_SECONDS,
  COOKIE_SECURE,
  normalizeLogin
};
