"use strict";

/* Phase 18.4: structured logging, request correlation and lightweight metrics.
   No external telemetry or secret-bearing data is emitted by this module. */
const { AsyncLocalStorage } = require("node:async_hooks");
const crypto = require("node:crypto");

const requestContext = new AsyncLocalStorage();
const LEVELS = { error: 0, warn: 1, info: 2, debug: 3 };
const LEVEL = LEVELS[String(process.env.LOG_LEVEL || "info").toLowerCase()] ?? LEVELS.info;
const REQUEST_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,63}$/;

function sanitizeString(value, max = 500) {
  let s = String(value == null ? "" : value);
  s = s.replace(/postgres(?:ql)?:\/\/\S+/gi, "[redacted-url]")
    .replace(/(password|passwd|pwd|secret|token|authorization|cookie)\s*[:=]\s*[^,\s]+/gi, "$1=[redacted]")
    .replace(/(x-cart-token|x-order-token|x-csrf-token|csrf)\s*[:=]\s*[^,\s]+/gi, "$1=[redacted]")
    .replace(/[\r\n\t]/g, " ");
  return s.slice(0, max);
}

function log(level, event, fields = {}) {
  try {
    const l = String(level || "info").toLowerCase();
    if ((LEVELS[l] ?? LEVELS.info) > LEVEL) return;
    const ctx = requestContext.getStore();
    const record = {
      ts: new Date().toISOString(),
      level: l,
      event: sanitizeString(event, 120),
      service: "nissomarket-web",
      ...(ctx ? { request_id: ctx.requestId } : {}),
      ...(ctx && ctx.method ? { method: ctx.method } : {}),
      ...(ctx && ctx.route ? { route: ctx.route } : {})
    };
    for (const [key, value] of Object.entries(fields || {})) {
      if (value === undefined) continue;
      if (key === "request_id" || key === "method" || key === "route") continue;
      record[key] = typeof value === "string" ? sanitizeString(value, 500) : value;
    }
    const line = JSON.stringify(record);
    if (l === "error") console.error(line); else console.log(line);
  } catch {
    // Logging failure must never crash request processing.
    try { console.error(JSON.stringify({ ts: new Date().toISOString(), level: "error", event: "logger_failure", service: "nissomarket-web" })); } catch {}
  }
}

function createRequestId(req) {
  const candidates = [req.headers["x-request-id"], req.headers["x-correlation-id"]];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.length <= 64 && REQUEST_ID_RE.test(candidate)) return candidate;
  }
  return crypto.randomUUID();
}

function routeTemplate(method, rawUrl) {
  let pathname;
  try { pathname = new URL(rawUrl || "/", "http://localhost").pathname; } catch { return "/invalid"; }
  if (pathname === "/api/health") return "/api/health";
  if (pathname === "/api/health/live" || pathname === "/api/health/ready") return pathname;
  if (pathname === "/api/products") return "/api/products";
  if (pathname === "/api/cart" || pathname === "/api/cart/items") return "/api/cart";
  if (/^\/api\/cart\/items\/[^/]+$/.test(pathname)) return "/api/cart/items/:productId";
  if (pathname === "/api/orders") return "/api/orders";
  if (/^\/api\/orders\/[0-9a-f-]+$/.test(pathname)) return "/api/orders/:id";
  if (pathname === "/api/admin/orders") return "/api/admin/orders";
  if (/^\/api\/admin\/orders\/[0-9a-f-]+\/status$/.test(pathname)) return "/api/admin/orders/:id/status";
  if (/^\/api\/admin\/orders\/[0-9a-f-]+\/revoke-token$/.test(pathname)) return "/api/admin/orders/:id/revoke-token";
  if (/^\/api\/admin\/orders\/[0-9a-f-]+$/.test(pathname)) return "/api/admin/orders/:id";
  if (/^\/api\/admin\/products\/[^/]+$/.test(pathname)) return "/api/admin/products/:id";
  if (pathname === "/api/admin/products" || pathname === "/api/admin/upload") return pathname;
  if (pathname.startsWith("/api/auth/")) return "/api/auth/*";
  if (pathname === "/api/admin/login" || pathname === "/api/admin/logout" || pathname === "/api/admin/session") return "/api/admin/*";
  if (pathname === "/api/metrics") return "/api/metrics";
  if (pathname.startsWith("/api/")) return "/api/*";
  if (pathname.startsWith("/uploads/")) return "/uploads/:key";
  if (pathname.startsWith("/assets/")) return "/static/*";
  if (pathname === "/" || /\.(html|css|js|json|webmanifest|png|jpg|jpeg|webp|svg|woff2|ico)$/i.test(pathname)) return "/static/*";
  return "/other";
}

const dependencyState = {
  db: null,
  storage: null,
  dbSince: null,
  storageSince: null,
  updatedAt: null
};
function setDbHealth(ok) {
  const now = Date.now();
  if (ok !== dependencyState.db) dependencyState.dbSince = ok ? null : now;
  dependencyState.db = Boolean(ok);
  dependencyState.updatedAt = new Date(now).toISOString();
}
function setStorageHealth(ok) {
  const now = Date.now();
  if (ok !== dependencyState.storage) dependencyState.storageSince = ok ? null : now;
  dependencyState.storage = Boolean(ok);
  dependencyState.updatedAt = new Date(now).toISOString();
}
function getDependencyState() { return { ...dependencyState }; }

class Metrics {
  constructor() {
    this.startedAt = Date.now();
    this.activeRequests = 0;
    this.counters = {
      http_requests_total: 0,
      http_4xx_total: 0,
      http_5xx_total: 0,
      uploads_failures_total: 0,
      checkout_success_total: 0,
      checkout_failure_total: 0,
      rate_limit_rejections_total: 0,
      unexpected_errors_total: 0
    };
    this.http = new Map();
    this.durations = new Map();
    this.windows = new Map();
    this.bucketMs = 10000;
    this.windowRetentionMs = 15 * 60 * 1000;
  }
  bumpWindow(name, now = Date.now()) {
    let buckets = this.windows.get(name);
    if (!buckets) { buckets = new Map(); this.windows.set(name, buckets); }
    const key = Math.floor(now / this.bucketMs);
    buckets.set(key, (buckets.get(key) || 0) + 1);
    const cutoff = Math.floor((now - this.windowRetentionMs) / this.bucketMs);
    for (const k of buckets.keys()) if (k < cutoff) buckets.delete(k);
  }
  windowSum(name, seconds, now = Date.now()) {
    const buckets = this.windows.get(name);
    if (!buckets) return 0;
    const from = Math.floor((now - seconds * 1000) / this.bucketMs);
    const to = Math.floor(now / this.bucketMs);
    let sum = 0;
    for (const [k, v] of buckets) if (k >= from && k <= to) sum += v;
    return sum;
  }
  observeRequest(method, route, status, durationMs) {
    const m = String(method || "UNKNOWN").toUpperCase().slice(0, 10);
    const r = route || "/other";
    const cls = status >= 500 ? "5xx" : status >= 400 ? "4xx" : status >= 300 ? "3xx" : "2xx";
    const key = m + "|" + r + "|" + cls;
    this.http.set(key, (this.http.get(key) || 0) + 1);
    this.counters.http_requests_total += 1;
    if (cls === "4xx") this.counters.http_4xx_total += 1;
    if (cls === "5xx") this.counters.http_5xx_total += 1;
    this.bumpWindow("requests");
    if (cls === "5xx") this.bumpWindow("5xx");
    if (cls === "4xx") this.bumpWindow("4xx");
    let d = this.durations.get(r);
    if (!d) { d = { count: 0, sum_ms: 0, buckets: { 10: 0, 25: 0, 50: 0, 100: 0, 200: 0, 500: 0, 1000: 0, 2500: 0, 5000: 0, 10000: 0, "+inf": 0 } }; this.durations.set(r, d); }
    const ms = Math.max(0, Number(durationMs) || 0);
    d.count += 1; d.sum_ms += ms;
    const bounds = [10, 25, 50, 100, 200, 500, 1000, 2500, 5000, 10000];
    for (const b of bounds) if (ms <= b) { d.buckets[String(b)] += 1; }
    if (ms > 10000) d.buckets["+inf"] += 1;
  }
  rateLimitRejected() { this.counters.rate_limit_rejections_total += 1; this.bumpWindow("rate_limited"); }
  uploadFailure() { this.counters.uploads_failures_total += 1; this.bumpWindow("upload_failures"); }
  checkoutSuccess() { this.counters.checkout_success_total += 1; this.bumpWindow("checkout_success"); }
  checkoutFailure() { this.counters.checkout_failure_total += 1; this.bumpWindow("checkout_failure"); }
  unexpectedError() { this.counters.unexpected_errors_total += 1; this.bumpWindow("unexpected_errors"); }
  beginRequest() { this.activeRequests += 1; }
  endRequest() { this.activeRequests = Math.max(0, this.activeRequests - 1); }
  snapshot({ dbPools = [], backupStatus = null, walStatus = null, offsiteStatus = null, dependencies = getDependencyState() } = {}) {
    const http = {};
    for (const [k, v] of this.http) http[k] = v;
    const durations = {};
    for (const [r, d] of this.durations) durations[r] = d;
    const total = this.windowSum("requests", 300);
    const five = this.windowSum("5xx", 300);
    const four = this.windowSum("4xx", 300);
    const limited = this.windowSum("rate_limited", 300);
    const uploads = this.windowSum("upload_failures", 300);
    return {
      service: "nissomarket-web",
      timestamp: new Date().toISOString(),
      uptime_seconds: Math.floor((Date.now() - this.startedAt) / 1000),
      memory_rss_bytes: process.memoryUsage().rss,
      active_requests: this.activeRequests,
      counters: { ...this.counters },
      http: { by_route: http, duration_ms: durations },
      windows: {
        seconds: 300,
        requests: total,
        http_4xx: four,
        http_5xx: five,
        http_4xx_rate: total ? four / total : 0,
        http_5xx_rate: total ? five / total : 0,
        rate_limit_rejections: limited,
        rate_limit_rate: total ? limited / total : 0,
        upload_failures: uploads
      },
      db_pools: dbPools,
      db_connectivity: dependencies.db,
      storage_health: dependencies.storage,
      dependencies,
      backup_status: backupStatus,
      wal_status: walStatus,
      offsite_status: offsiteStatus
    };
  }
}

const metrics = new Metrics();

module.exports = {
  requestContext,
  LEVELS,
  log,
  createRequestId,
  routeTemplate,
  sanitizeString,
  getDependencyState,
  setDbHealth,
  setStorageHealth,
  Metrics,
  metrics
};
