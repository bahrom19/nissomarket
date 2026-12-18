"use strict";

process.env.CUSTOMER_ARGON_MAX_CONCURRENCY = "1";
process.env.CUSTOMER_ARGON_MAX_QUEUE = "0";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { hashPassword, verifyPassword } = require("../../customer-auth");

const PASSWORD = "Synthetic buyer password 123";

test("hashPassword returns CUSTOMER_AUTH_BUSY when the default queue is full", async () => {
  const first = hashPassword(PASSWORD);
  const second = hashPassword(PASSWORD);
  await assert.rejects(second, { code: "CUSTOMER_AUTH_BUSY", status: 503 });
  const hash = await first;
  assert.match(hash, /^\$argon2id\$/);
  assert.equal(await verifyPassword(hash, PASSWORD), true);
});
