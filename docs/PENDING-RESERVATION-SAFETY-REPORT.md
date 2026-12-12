# NISSOMARKET — PENDING RESERVATION SAFETY & ARGON QUEUE HARDENING

Status: **READY FOR STAGING REVALIDATION**. Not a production deployment claim.

Branch: `feature/pending-reservation-safety`
Base HEAD: `960338a75bbd13c4d488215b07260de8c2b1d076`
New HEAD: `c7ba31dd19d5098870995dfa63c8c3c8e01f9908`
Implementation commit: `bcd0a5d`

## 1. Fixed lifecycle

Reservation ownership is now unambiguous: **`login()` is the single owner** of the request's pending reservation lifecycle.

- Preflight reserves account/IP/emergency pending attempts and commits.
- `finalizeFailure()` and `finalizeSuccess()` never release reservations in their own error paths.
- The outer `login()` orchestration releases exactly once if finalization returns a non-success result or throws.
- A committed failure/success consumes the reservation exactly once inside finalization.
- Queue overflow runs the same single outer release path.
- A second cleanup/release call cannot be triggered from an inner catch in the same request.

This removes the previous double-release path where `finalizeFailure()`/`finalizeSuccess()` released and `login()` released again.

## 2. Argon queue hardening

- `AUTH_ARGON_MAX_CONCURRENCY` — active Argon2 operations; default 10, valid 1..64.
- `AUTH_ARGON_MAX_QUEUE` — waiting operations; default 100, valid 1..1000.
- Invalid/NaN/zero/negative/excessive values throw at startup (fail closed).
- When the queue is full, login returns controlled `429` with reason `overloaded`.
- The refused request releases its pending reservation exactly once.
- No PostgreSQL locks are held while waiting in the queue; preflight has already committed.
- FIFO handoff is performed by transferring the permit to the next waiter (`shift` + resolve), not creating an extra active permit.
- `/api/health` exposes `authConcurrency` (`argonActive`, `argonQueued`, maxima) without secrets.

## 3. Capacity accounting fix

`auth_rate_limit_reserve` now checks:

```text
attempt_count (pending) + failure_count (finalized) >= limit
```

This prevents a concurrency race where finalizing failures lowered pending count and allowed new attempts to slip past the account/emergency/IP limit. Account remains 5 failures / 15 minutes / 15-minute lock.

## 4. Bounded cleanup

`auth_rate_limit_cleanup` now:

- resets stale pending attempts in a `LIMIT p_batch` CTE;
- never changes finalized `failure_count`;
- never resets active reservations (10-minute stale threshold);
- never touches active locked buckets;
- deletes only old, empty, unlocked buckets in a batch;
- preserves the retention window.

## 5. Changed files

- `auth.js` — single-owner release lifecycle; queue limit; config validation; metrics.
- `server.js` — health concurrency metrics.
- `migrations/20261211198000__bounded_pending_cleanup.sql`
- `migrations/20261211199000__reserve_capacity_includes_failures.sql`
- `tests/backend/argon-queue.test.js`
- `tests/backend/reservation-safety.test.js`
- updated rate/emergency/failure/proxy/load test endpoints and evidence.
- `docs/PENDING-RESERVATION-SAFETY-REPORT.md`

Existing applied migrations were not edited.

## 6. Test results

| Category | PASS | FAIL | BLOCKED |
|---|---:|---:|---:|
| Prior lock-optimization baseline | 237 | 0 | 0 |
| New queue tests | 7 | 0 | 0 |
| New reservation-safety tests | 6 | 0 | 0 |
| **Total** | **250** | **0** | **3** |

Current reruns:

- rate limits: 22
- emergency semantics: 9
- failure handling: 9
- load/lock: 4
- Argon queue: 7
- reservation safety: 6
- auth integration: 26
- sessions: 14
- multi-instance: 3
- browser E2E: 13
- proxy/XFF: 10
- migrations/roles: 9

### Double-release proof

Concurrent same-account test:

1. request 1 uses a temporary `auth_events` trigger to fail audit;
2. request 2 is queued behind it with `AUTH_ARGON_MAX_CONCURRENCY=1`;
3. request 1 returns 500 and releases only its own reservation;
4. while request 2 is still pending, account `attempt_count` is exactly **1**;
5. request 2 succeeds; final pending count is **0**, failure count **0**.

A double release would have made intermediate `attempt_count=0`.

### Queue proof

- queue capacity 1: 3 concurrent requests → one controlled 429 `overloaded`, two 401; pending after = 0.
- queue capacity 5: 5 concurrent requests → all 401; `max_active=1`, `max_queued=4`; pending after = 0.
- invalid `AUTH_ARGON_MAX_QUEUE=0` exits nonzero.

### Cleanup

- stale pending reset while `failure_count=7` preserved;
- active locked bucket unchanged;
- cleanup duration **3.5 ms**;
- batch bounded by `p_batch`.

### 100 mixed login load

- p50: **6006.5 ms**
- p95: **10521.0 ms**
- p99: **10566.7 ms**
- max `auth_rate_limits` transaction age: **0.000 s**
- max relation waits: **13** transient
- max total waiting locks: **87** (account advisory waiters, not global emergency row)
- 0 server errors.

## 7. Migration verification

Total production migrations: **31**.

- clean install 31/31;
- rerun;
- checksum mismatch;
- failed migration rollback;
- unknown applied version;
- concurrent runners;
- crash recovery;
- SECURITY DEFINER/ACL and role checks.

New migrations:

- `20261211198000__bounded_pending_cleanup.sql`
- `20261211199000__reserve_capacity_includes_failures.sql`

## 8. BLOCKED

1. Real Railway ingress proxy IP/CIDR and `TRUSTED_PROXIES`.
2. Actual staging environment/secrets.
3. PITR/off-host backup and production-scale restore.

## 9. Residual risks

- Queue waiters hold pending reservations by design; queue capacity must be sized with account/IP pending limits.
- Per-instance queue bound; total Argon concurrency is instances × `AUTH_ARGON_MAX_CONCURRENCY` and total waiters are instances × `AUTH_ARGON_MAX_QUEUE`.
- Pending reservations from a killed process are recovered by the 10-minute bounded cleanup; until then capacity is reduced, never increased.
- High p50/p95 is dominated by 100 concurrent requests, 10 Argon slots and test DB pool; production sizing remains a staging exercise.
- Backend/DB-owner compromise remains outside this control.

## 10. Verdict

**READY FOR STAGING REVALIDATION.**
