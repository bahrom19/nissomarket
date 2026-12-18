"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { openAdminClient } = require("../support/test-db");
const { beginHold, waitForLockWaiters, releaseHold } = require("../support/concurrency");

async function waitOnAdvisory(client, key) {
  await client.query("BEGIN");
  await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [key]);
  await client.query("ROLLBACK");
}

test("barrier counts only target blockers and ignores unrelated locked sessions", async () => {
  const holdTarget = await openAdminClient();
  const holdOther = await openAdminClient();
  const waiterTarget1 = await openAdminClient();
  const waiterTarget2 = await openAdminClient();
  const waiterOther = await openAdminClient();
  const targetKey = "review-target-" + Date.now();
  const otherKey = "review-other-" + Date.now();
  let targetWaiter1;
  let targetWaiter2;
  let otherWaiter;
  try {
    await beginHold(holdTarget, "SELECT pg_advisory_xact_lock(hashtext($1))", [targetKey]);
    await beginHold(holdOther, "SELECT pg_advisory_xact_lock(hashtext($1))", [otherKey]);
    const otherAdminPid = await backendPid(holdOther);
    const unrelatedWaiterPid = await backendPid(waiterOther);

    targetWaiter1 = waitOnAdvisory(waiterTarget1, targetKey);
    otherWaiter = waitOnAdvisory(waiterOther, otherKey);
    const first = await waitForLockWaiters(holdTarget, 1, 2000);
    await waitForLockWaiters(holdOther, 1, 2000);
    assert.equal(first.pids.length, 1);
    assert.equal(first.hold.kind, "advisory");
    assert.equal(first.waits[0].locktype, "advisory");

    // One target waiter plus one unrelated waiter must not satisfy expected=2.
    await assert.rejects(
      waitForLockWaiters(holdTarget, 2, 300),
      /Timed out waiting for 2 blocked PostgreSQL transactions/
    );

    targetWaiter2 = waitOnAdvisory(waiterTarget2, targetKey);
    const overlap = await waitForLockWaiters(holdTarget, 2, 2000);
    assert.equal(overlap.pids.length, 2);
    assert.equal(overlap.waits.every((row) => row.locktype === "advisory"), true);
    assert.equal(overlap.pids.includes(otherAdminPid), false);
    assert.equal(overlap.pids.includes(unrelatedWaiterPid), false);
  } finally {
    await Promise.allSettled([releaseHold(holdTarget), releaseHold(holdOther)]);
    await Promise.allSettled([
      targetWaiter1,
      targetWaiter2,
      otherWaiter
    ].filter(Boolean));
    await Promise.allSettled([
      holdTarget.end(),
      holdOther.end(),
      waiterTarget1.end(),
      waiterTarget2.end(),
      waiterOther.end()
    ]);
  }
});

async function backendPid(client) {
  const result = await client.query("SELECT pg_backend_pid()::int AS pid");
  return result.rows[0].pid;
}

test("beginHold rolls back when the held query fails", async () => {
  const client = await openAdminClient();
  try {
    await assert.rejects(
      beginHold(client, "SELECT * FROM public.review_missing_table"),
      /does not exist/
    );
    const result = await client.query("SELECT txid_current_if_assigned() AS txid");
    assert.equal(result.rows[0].txid, null);
    const usable = await client.query("SELECT 1 AS ok");
    assert.equal(usable.rows[0].ok, 1);
  } finally {
    await client.end();
  }
});
