"use strict";

const DEFAULT_INTERVAL_MS = 60000;
const DEFAULT_BATCH_SIZE = 100;

const ROLLOUT_CUTOFF_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?(Z|([+-])(\d{2}):(\d{2}))$/;

function daysInMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function parseRolloutCutoff(value) {
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? value.toISOString() : null;
  }
  if (typeof value !== "string") return null;
  const text = value.trim();
  const match = ROLLOUT_CUTOFF_PATTERN.exec(text);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const offsetHour = match[10] === undefined ? 0 : Number(match[10]);
  const offsetMinute = match[11] === undefined ? 0 : Number(match[11]);
  if (!Number.isInteger(year) || year < 1970 || year > 9999) return null;
  if (month < 1 || month > 12) return null;
  if (day < 1 || day > daysInMonth(year, month)) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;
  if (offsetHour > 14 || offsetMinute > 59 || (offsetHour === 14 && offsetMinute !== 0)) return null;
  const milliseconds = Date.parse(text);
  if (!Number.isFinite(milliseconds)) return null;
  return new Date(milliseconds).toISOString();
}

function normalizeBatchSize(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return DEFAULT_BATCH_SIZE;
  return Math.min(500, Math.max(1, Math.floor(parsed)));
}

function createOrderExpiryScheduler({
  query,
  log = () => {},
  intervalMs = DEFAULT_INTERVAL_MS,
  batchSize = DEFAULT_BATCH_SIZE,
  cutoff: rolloutCutoff,
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval
} = {}) {
  if (typeof query !== "function") throw new TypeError("ORDER_EXPIRY_QUERY_REQUIRED");
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) throw new TypeError("ORDER_EXPIRY_INTERVAL_INVALID");
  const cutoff = parseRolloutCutoff(rolloutCutoff);
  if (!cutoff) {
    const error = new Error("ORDER_EXPIRY_ROLLOUT_CUTOFF_INVALID");
    error.code = "ORDER_EXPIRY_ROLLOUT_CUTOFF_INVALID";
    throw error;
  }
  if (typeof setIntervalFn !== "function" || typeof clearIntervalFn !== "function") {
    throw new TypeError("ORDER_EXPIRY_TIMER_REQUIRED");
  }

  const limit = normalizeBatchSize(batchSize);
  let timer = null;
  let currentRun = null;
  let stopped = false;

  function safeLog(level, event, fields = {}) {
    try {
      log(level, event, fields);
    } catch {
      // Logging must never break the scheduler.
    }
  }

  async function runOnce() {
    if (stopped) {
      return { skipped: true, expired: 0, examined: 0, orderIds: [], reason: "stopped" };
    }
    if (currentRun) return currentRun;

    const run = (async () => {
      try {
        const result = await query(
          "SELECT public.app_expire_stale_orders($1, now(), $2::timestamptz) AS result",
          [limit, cutoff]
        );
        const state = result && result.rows && result.rows[0] && result.rows[0].result;
        if (!state || typeof state !== "object") {
          throw new Error("ORDER_EXPIRY_RESULT_INVALID");
        }
        if (state.skipped === true) {
          safeLog("info", "order_expiry_skipped", { reason: "db_advisory_lock" });
        } else {
          safeLog("info", "order_expiry_completed", {
            expired: Number(state.expired || 0),
            examined: Number(state.examined || 0)
          });
        }
        return state;
      } catch (error) {
        safeLog("error", "order_expiry_failed", {
          error_code: error && error.code ? error.code : "ORDER_EXPIRY_FAILED"
        });
        throw error;
      }
    })();

    currentRun = run;
    try {
      return await run;
    } finally {
      if (currentRun === run) currentRun = null;
    }
  }

  function tick() {
    if (stopped || currentRun) return;
    runOnce().catch(() => {});
  }

  function start() {
    if (stopped || timer) return false;
    timer = setIntervalFn(tick, intervalMs);
    if (timer && typeof timer.unref === "function") timer.unref();
    return true;
  }

  async function stop() {
    stopped = true;
    if (timer) {
      clearIntervalFn(timer);
      timer = null;
    }
    if (currentRun) {
      await currentRun.catch(() => {});
    }
  }

  return {
    start,
    stop,
    runOnce,
    get running() { return Boolean(currentRun); },
    get started() { return Boolean(timer); }
  };
}

module.exports = {
  DEFAULT_INTERVAL_MS,
  DEFAULT_BATCH_SIZE,
  parseRolloutCutoff,
  createOrderExpiryScheduler
};
