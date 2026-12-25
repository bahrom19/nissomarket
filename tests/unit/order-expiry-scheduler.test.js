"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");

const { createOrderExpiryScheduler, DEFAULT_INTERVAL_MS } = require("../../order-expiry-scheduler");

const nextImmediate = () => new Promise((resolve) => setImmediate(resolve));

function harness({ query, intervalMs = DEFAULT_INTERVAL_MS, batchSize = 7 } = {}) {
  const calls = [];
  const logs = [];
  let callback = null;
  let interval = null;
  let cleared = false;
  let unrefCalled = false;
  const timer = { unref() { unrefCalled = true; } };
  const scheduler = createOrderExpiryScheduler({
    query: async (text, params) => {
      calls.push({ text, params });
      return query(text, params);
    },
    log: (level, event, fields) => logs.push({ level, event, fields }),
    intervalMs,
    batchSize,
    setIntervalFn: (fn, ms) => {
      callback = fn;
      interval = ms;
      return timer;
    },
    clearIntervalFn: (value) => {
      if (value === timer) cleared = true;
    }
  });
  return {
    scheduler,
    calls,
    logs,
    invoke: () => callback(),
    interval: () => interval,
    cleared: () => cleared,
    unrefCalled: () => unrefCalled
  };
}

test("scheduler starts on the 60 second default, passes the batch size and stops cleanly", async () => {
  const h = harness({
    query: async () => ({
      rows: [{ result: { skipped: false, expired: 2, examined: 3, orderIds: ["a", "b"] } }]
    })
  });

  assert.equal(h.scheduler.start(), true);
  assert.equal(h.interval(), 60000);
  assert.equal(h.unrefCalled(), true);
  assert.equal(h.calls.length, 0, "start must not run the query immediately");

  h.invoke();
  await nextImmediate();
  assert.equal(h.calls.length, 1);
  assert.match(h.calls[0].text, /public\.app_expire_stale_orders\(\$1\)/);
  assert.deepEqual(h.calls[0].params, [7]);
  assert.equal(h.logs.at(-1).event, "order_expiry_completed");
  assert.equal(h.logs.at(-1).fields.expired, 2);

  await h.scheduler.stop();
  assert.equal(h.cleared(), true);
  h.invoke();
  await nextImmediate();
  assert.equal(h.calls.length, 1, "the stopped interval callback must not run");
  assert.equal(h.scheduler.start(), false, "a stopped scheduler must not restart");
});

test("scheduler skips a tick while the previous run is still in flight", async () => {
  const releases = [];
  const h = harness({
    query: () => new Promise((resolve) => releases.push(resolve))
  });
  h.scheduler.start();
  h.invoke();
  h.invoke();

  assert.equal(h.calls.length, 1, "overlapping interval ticks must not start a second run");
  assert.equal(h.scheduler.running, true);

  releases.shift()({ rows: [{ result: { skipped: false, expired: 1, examined: 1, orderIds: [] } }] });
  await nextImmediate();
  assert.equal(h.scheduler.running, false);

  h.invoke();
  assert.equal(h.calls.length, 2);
  releases.shift()({ rows: [{ result: { skipped: false, expired: 0, examined: 0, orderIds: [] } }] });
  await nextImmediate();
  await h.scheduler.stop();
});

test("scheduler logs query errors and keeps serving later ticks", async () => {
  let attempts = 0;
  const h = harness({
    query: async () => {
      attempts += 1;
      if (attempts === 1) {
        const error = new Error("database down");
        error.code = "DB_DOWN";
        throw error;
      }
      return { rows: [{ result: { skipped: false, expired: 0, examined: 0, orderIds: [] } }] };
    }
  });
  h.scheduler.start();

  h.invoke();
  await nextImmediate();
  assert.equal(attempts, 1);
  assert.equal(h.logs.some((entry) => entry.event === "order_expiry_failed" && entry.fields.error_code === "DB_DOWN"), true);

  h.invoke();
  await nextImmediate();
  assert.equal(attempts, 2);
  await h.scheduler.stop();
});

test("stop waits for the in-flight run before returning", async () => {
  let release;
  const h = harness({
    query: () => new Promise((resolve) => { release = resolve; })
  });
  h.scheduler.start();
  h.invoke();

  let stopped = false;
  const stopPromise = h.scheduler.stop().then(() => { stopped = true; });
  await nextImmediate();
  assert.equal(stopped, false, "stop must wait for the in-flight query");

  release({ rows: [{ result: { skipped: false, expired: 0, examined: 0, orderIds: [] } }] });
  await stopPromise;
  assert.equal(stopped, true);
  h.invoke();
  await nextImmediate();
  assert.equal(h.calls.length, 1);
});

test("runOnce rejects an invalid database result and logs a safe error code", async () => {
  const h = harness({
    query: async () => ({ rows: [{ result: null }] })
  });
  await assert.rejects(
    h.scheduler.runOnce(),
    (error) => /ORDER_EXPIRY_RESULT_INVALID/.test(error.message)
  );
  assert.equal(h.logs.at(-1).event, "order_expiry_failed");
  assert.equal(h.logs.at(-1).fields.error_code, "ORDER_EXPIRY_FAILED");
  assert.equal(h.scheduler.running, false);
});
