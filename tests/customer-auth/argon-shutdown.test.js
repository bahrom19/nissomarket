"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  ArgonLimiter,
  CustomerAuthService,
  closeSharedArgonLimiter,
  hashPassword,
  sharedArgonLimiterStats
} = require("../../customer-auth");

const PASSWORD = "Synthetic shutdown password 123";

test("closing one CustomerAuthService does not stop another service sharing the Argon limiter", async () => {
  const first = new CustomerAuthService();
  const second = new CustomerAuthService();
  const active = second.hashCompletionPassword(PASSWORD).catch((error) => error);
  await first.close();
  const completed = await active;
  assert.match(completed, /^\$argon2id\$/);
  const next = await second.hashCompletionPassword(PASSWORD);
  assert.match(next, /^\$argon2id\$/);
  assert.equal(sharedArgonLimiterStats().closed, false);
  const shutdownJobs = Array.from({ length: 6 }, () => second.hashCompletionPassword(PASSWORD).catch((error) => error));
  await closeSharedArgonLimiter();
  const shutdownResults = await Promise.all(shutdownJobs);
  assert.equal(shutdownResults.every((result) => result && result.code === "CUSTOMER_AUTH_HASH_FAILED"), true);
  const stats = sharedArgonLimiterStats();
  assert.equal(stats.closed, true);
  assert.equal(stats.active, 0);
  assert.equal(stats.queue, 0);
  assert.equal(stats.children, 0);
  await assert.rejects(second.hashCompletionPassword(PASSWORD), {
    code: "CUSTOMER_AUTH_HASH_FAILED",
    status: 503
  });
  await closeSharedArgonLimiter();
  await first.close();
  await second.close();
});


test("ArgonLimiter.close kills active children, rejects queued work, clears state, and rejects new jobs", async () => {
  const limiter = new ArgonLimiter({ maxConcurrency: 2, maxQueue: 2, timeoutMs: 10000 });
  const jobs = Array.from({ length: 4 }, () => limiter.hash(PASSWORD).catch((error) => error));
  assert.ok(limiter.active > 0 || limiter.queue.length > 0);
  await limiter.close();
  const results = await Promise.all(jobs);
  assert.equal(results.every((result) => result && result.code === "CUSTOMER_AUTH_HASH_FAILED"), true);
  assert.equal(limiter.active, 0);
  assert.equal(limiter.queue.length, 0);
  assert.equal(limiter.children.size, 0);
  await assert.rejects(limiter.hash(PASSWORD), { code: "CUSTOMER_AUTH_HASH_FAILED", status: 503 });
  await limiter.close();
  assert.equal(limiter.active, 0);
  assert.equal(limiter.queue.length, 0);
  assert.equal(limiter.children.size, 0);
});
