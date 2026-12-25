"use strict";

const DEFAULT_INTERVAL_MS = 60000;
const DEFAULT_BATCH_SIZE = 100;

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
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval
} = {}) {
  if (typeof query !== "function") throw new TypeError("ORDER_EXPIRY_QUERY_REQUIRED");
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) throw new TypeError("ORDER_EXPIRY_INTERVAL_INVALID");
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
          "SELECT public.app_expire_stale_orders($1) AS result",
          [limit]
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
  createOrderExpiryScheduler
};
