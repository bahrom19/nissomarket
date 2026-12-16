"use strict";

/*
 * Database resilience helpers.
 * Phase 18.1: centralized handling for PostgreSQL pool errors and outage
 * classification. No secrets, SQL text, connection strings or PII are logged.
 */

const fs = require("node:fs");
const observability = require("./observability");

const DB_UNAVAILABLE_CODES = new Set([
  "57P01", "57P02", "57P03", "57P04",
  "08000", "08001", "08003", "08004", "08006", "08007", "08P01",
  "53300", "53400",
  "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EHOSTUNREACH",
  "ENETUNREACH", "ECONNABORTED", "EPIPE",
  "DB_HEALTH_TIMEOUT"
]);

const poolHandlers = new WeakSet();
const LOG_MAX = 220;

function dbSslFromEnv(prefix) {
  const mode = String(process.env[`${prefix}_SSL_MODE`] || process.env.PGSSLMODE || "disable").toLowerCase();
  if (mode === "disable" || mode === "off" || mode === "false") return false;
  if (mode === "require") return { rejectUnauthorized: false };
  if (mode === "verify-full" || mode === "verify-ca") {
    const caFile = process.env[`${prefix}_SSL_CA_FILE`] || process.env.PGSSLROOTCERT;
    if (!caFile || !fs.existsSync(caFile)) throw new Error(`${prefix}_SSL_MODE=${mode} requires a readable ${prefix}_SSL_CA_FILE or PGSSLROOTCERT`);
    return { rejectUnauthorized: true, ca: fs.readFileSync(caFile, "utf8") };
  }
  throw new Error(`${prefix}_SSL_MODE must be disable, require, verify-ca or verify-full`);
}

function safeMessage(error) {
  let value = String((error && (error.message || error.code)) || "unknown");
  value = value
    .replace(/postgres(?:ql)?:\/\/\S+/gi, "[redacted-url]")
    .replace(/(password|passwd|pwd|secret|token|authorization)\s*[:=]\s*\S+/gi, "$1=[redacted]")
    .replace(/(x-cart-token|x-order-token|csrf|session)\s*[:=]\s*\S+/gi, "$1=[redacted]")
    .replace(/\s+/g, " ")
    .trim();
  return value.slice(0, LOG_MAX);
}

function logDb(event, pool, error, extra = {}) {
  const ctx = observability.requestContext.getStore();
  const payload = {
    ts: new Date().toISOString(),
    level: "error",
    event,
    ...(ctx && ctx.requestId ? { request_id: ctx.requestId } : {}),
    pool: String(pool || "unknown"),
    code: error && (error.code || error.name) ? String(error.code || error.name).slice(0, 64) : null,
    message: safeMessage(error),
    ...extra
  };
  if (isDbUnavailable(error)) observability.setDbHealth(false);
  try { console.error(JSON.stringify(payload)); } catch { /* logging must not break the process */ }
}

function isDbUnavailable(error) {
  if (!error) return false;
  if (error.code && DB_UNAVAILABLE_CODES.has(String(error.code))) return true;
  const message = String(error.message || "");
  if (error.code === "DB_NOT_CONFIGURED") return true;
  if (/terminating connection|connection terminated|Connection terminated|timeout expired|ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH/i.test(message)) return true;
  return false;
}

function attachPoolErrorHandler(pool, name) {
  if (!pool || typeof pool.on !== "function" || poolHandlers.has(pool)) return;
  poolHandlers.add(pool);
  // Required by pg: an idle client error is an EventEmitter 'error'. Without
  // this listener Node terminates the process on a server restart/termination.
  pool.on("error", (error) => {
    logDb("db_pool_error", name, error);
  });
}

function installProcessErrorHandlers(processObject = process) {
  if (!processObject || processObject.__dshDbHandlersInstalled) return;
  processObject.__dshDbHandlersInstalled = true;
  processObject.on("unhandledRejection", (reason) => {
    logDb("unhandled_rejection", "process", reason);
  });
}

module.exports = {
  DB_UNAVAILABLE_CODES,
  safeMessage,
  logDb,
  isDbUnavailable,
  attachPoolErrorHandler,
  installProcessErrorHandlers,
  dbSslFromEnv
};
