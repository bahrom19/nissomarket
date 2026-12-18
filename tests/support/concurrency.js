"use strict";

const HOLD_STATE = Symbol("nissomarketHoldState");

async function beginHold(client, sql, params = []) {
  await client.query("BEGIN");
  try {
    await client.query(sql, params);
    const pidResult = await client.query("SELECT pg_backend_pid()::int AS pid");
    const pid = pidResult.rows[0].pid;
    const held = await client.query(
      `SELECT locktype, database, relation, page, tuple,
              classid, objid, objsubid, mode
         FROM pg_locks
        WHERE pid = $1 AND granted`,
      [pid]
    );
    const kind = String(sql).includes("pg_advisory_xact_lock")
      ? "advisory"
      : /FOR\s+UPDATE/i.test(String(sql))
        ? "row"
        : "unknown";
    const state = {
      pid,
      kind,
      advisoryLocks: held.rows.filter((row) => row.locktype === "advisory"),
      relationIds: held.rows
        .filter((row) => row.relation !== null)
        .map((row) => row.relation)
    };
    client[HOLD_STATE] = state;
    return { ...state, heldLocks: held.rows };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    client[HOLD_STATE] = null;
    throw error;
  }
}

function blockedBy(blockersByPid, pid, targetPid, seen = new Set()) {
  if (seen.has(pid)) return false;
  seen.add(pid);
  for (const blocker of blockersByPid.get(pid) || []) {
    if (blocker === targetPid) return true;
    if (blockedBy(blockersByPid, blocker, targetPid, seen)) return true;
  }
  return false;
}

async function waitForLockWaiters(client, expected, timeoutMs = 5000) {
  const state = client[HOLD_STATE];
  if (!state) throw new Error("waitForLockWaiters requires an active beginHold transaction");
  const expectedTypes = state.kind === "advisory"
    ? ["advisory"]
    : state.kind === "row"
      ? ["tuple", "transactionid"]
      : ["advisory", "tuple", "transactionid"];
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await client.query(
      `SELECT a.pid,
              a.wait_event_type, a.wait_event,
              l.locktype, l.database, l.relation, l.page, l.tuple,
              l.classid, l.objid, l.objsubid, l.mode,
              pg_blocking_pids(a.pid) AS blockers
         FROM pg_stat_activity a
         JOIN LATERAL (
           SELECT *
             FROM pg_locks gl
            WHERE gl.pid = a.pid
              AND NOT gl.granted
              AND gl.locktype = ANY($2::text[])
            ORDER BY gl.locktype
            LIMIT 1
         ) l ON true
        WHERE a.datname = current_database()
          AND a.pid <> $1
          AND (
            $3 <> 'advisory'
            OR EXISTS (
              SELECT 1
                FROM pg_locks held
               WHERE held.pid = $1
                 AND held.granted
                 AND held.locktype = 'advisory'
                 AND held.classid = l.classid
                 AND held.objid = l.objid
                 AND held.objsubid = l.objsubid
            )
          )`,
      [state.pid, expectedTypes, state.kind]
    );
    const blockers = await client.query(
      "SELECT pid, pg_blocking_pids(pid) AS blockers FROM pg_stat_activity"
    );
    const blockersByPid = new Map(
      blockers.rows.map((row) => [Number(row.pid), (row.blockers || []).map(Number)])
    );
    const targetRows = result.rows.filter((row) => blockedBy(blockersByPid, Number(row.pid), Number(state.pid)));
    if (targetRows.length >= expected) {
      return {
        pids: targetRows.map((row) => row.pid),
        waits: targetRows,
        hold: state
      };
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${expected} blocked PostgreSQL transactions`);
}

async function releaseHold(client) {
  try {
    await client.query("ROLLBACK");
  } finally {
    client[HOLD_STATE] = null;
  }
}

async function warmPool(pool, count = 2) {
  const clients = [];
  try {
    for (let i = 0; i < count; i += 1) clients.push(await pool.connect());
  } finally {
    for (const client of clients) client.release();
  }
}

module.exports = { beginHold, waitForLockWaiters, releaseHold, warmPool };
