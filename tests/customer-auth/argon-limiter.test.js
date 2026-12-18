"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  ArgonLimiter,
  hashPassword,
  verifyPassword
} = require("../../customer-auth");

const PASSWORD = "Synthetic buyer password 123";

function assertReleased(limiter) {
  assert.equal(limiter.active, 0);
  assert.equal(limiter.queue.length, 0);
  assert.equal(limiter.children.size, 0);
}

test("Argon limiter hashes successfully and releases its child process and slot", async () => {
  const limiter = new ArgonLimiter({ maxConcurrency: 1, maxQueue: 0, timeoutMs: 10000 });
  try {
    const hash = await limiter.hash(PASSWORD);
    assert.match(hash, /^\$argon2id\$/);
    assert.equal(await verifyPassword(hash, PASSWORD), true);
    assertReleased(limiter);
  } finally {
    await limiter.close();
  }
});

test("Argon child rejection releases the slot and returns a generic error", async () => {
  const limiter = new ArgonLimiter({ maxConcurrency: 1, maxQueue: 0, timeoutMs: 10000 });
  try {
    await assert.rejects(
      limiter.hash({ invalid: "input" }),
      { code: "CUSTOMER_AUTH_HASH_FAILED", status: 503 }
    );
    assertReleased(limiter);
  } finally {
    await limiter.close();
  }
});

test("synchronous child send failure releases the slot and returns a generic error", async () => {
  const limiter = new ArgonLimiter({ maxConcurrency: 1, maxQueue: 0, timeoutMs: 10000 });
  try {
    await assert.rejects(
      limiter.hash(() => {}),
      { code: "CUSTOMER_AUTH_HASH_FAILED", status: 503 }
    );
    assertReleased(limiter);
  } finally {
    await limiter.close();
  }
});

test("a hung Argon child is killed on timeout before the slot is released", async () => {
  const limiter = new ArgonLimiter({ maxConcurrency: 1, maxQueue: 0, timeoutMs: 1 });
  try {
    const started = Date.now();
    await assert.rejects(
      limiter.hash(PASSWORD),
      { code: "CUSTOMER_AUTH_HASH_FAILED", status: 503 }
    );
    assert.ok(Date.now() - started < 5000);
    assertReleased(limiter);
  } finally {
    await limiter.close();
  }
});

test("a crashed Argon worker releases the slot and returns a generic error", async () => {
  const limiter = new ArgonLimiter({ maxConcurrency: 1, maxQueue: 0, timeoutMs: 10000 });
  try {
    const pending = limiter.hash(PASSWORD);
    const child = [...limiter.children][0];
    assert.ok(child);
    assert.equal(child.kill("SIGKILL"), true);
    await assert.rejects(
      pending,
      { code: "CUSTOMER_AUTH_HASH_FAILED", status: 503 }
    );
    assertReleased(limiter);
  } finally {
    await limiter.close();
  }
});

test("Argon queue overflow returns busy without starting more child processes", async () => {
  const limiter = new ArgonLimiter({ maxConcurrency: 1, maxQueue: 1, timeoutMs: 10000 });
  try {
    const first = limiter.hash(PASSWORD);
    const second = limiter.hash(PASSWORD);
    await assert.rejects(
      limiter.hash(PASSWORD),
      { code: "CUSTOMER_AUTH_BUSY", status: 503 }
    );
    assert.ok(limiter.children.size <= 1);
    const results = await Promise.allSettled([first, second]);
    assert.equal(results.every((r) => r.status === "fulfilled"), true);
    assertReleased(limiter);
  } finally {
    await limiter.close();
  }
});

test("hashPassword uses the bounded child-process Argon path", async () => {
  const hash = await hashPassword(PASSWORD);
  assert.match(hash, /^\$argon2id\$/);
  assert.equal(await verifyPassword(hash, PASSWORD), true);
});
