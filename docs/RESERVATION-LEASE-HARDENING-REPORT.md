# NISSOMARKET — RESERVATION LEASE & OWNERSHIP HARDENING

Status: **READY FOR STAGING REVALIDATION**. Not a production deployment claim.

Branch: `feature/reservation-lease-hardening`
Base HEAD: `7993c05f3a5030bcb830d7ef3a7f415e5623cdd6`
Implementation commit: `0d7579a`; final HEAD is this documentation commit

## 1. Reservation ownership

New table `auth_rate_limit_reservations`:

| Column | Meaning |
|---|---|
| `id uuid` | request/scope-specific reservation identity |
| `scope` | `account`, `ip`, or `emergency` |
| `identifier` | HMAC bucket key only |
| `created_at` | original reservation time |
| `lease_expires_at` | live lease deadline |
| `finalized_at` | terminal time, NULL while active |
| `outcome` | `failed`, `succeeded`, `released` |

One login owns one reservation per applied scope. Release/finalize is by UUID, not by aggregate bucket. A second call on the same UUID is a no-op; an unknown or foreign UUID cannot mutate another request. Finalization consumes account/IP/emergency rows in one transaction.

## 2. Lease and heartbeat

- `AUTH_RESERVATION_LEASE_SECONDS` — default 120, valid 5..3600.
- `AUTH_RESERVATION_HEARTBEAT_MS` — default 30000, valid 100..600000; must be less than half the lease.
- Each request has its own heartbeat state/timer; concurrent logins cannot overwrite one another.
- Heartbeat is active while waiting in the Argon FIFO queue and during Argon2 verification.
- It is a standalone short SQL update; it holds no transaction during Argon2.
- Heartbeat is stopped and awaited before finalization.
- Any heartbeat SQL error or missing/expired reservation sets `lease_lost`; the request returns 503 without a session or failure increment.
- After success/failure the heartbeat stops; a killed process stops heartbeating and the lease eventually expires.
- Cleanup uses `lease_expires_at`, never `updated_at` alone.

## 3. Atomic capacity

`auth_rate_limit_reserve_lease` locks the bucket row and computes:

```text
finalized failure_count + active reservation count >= limit
```

then inserts the reservation and updates the aggregate pending count in the same transaction. This prevents both over-admission and the old race where finalizing failures lowered pending count.

Policies unchanged:

- Account: 5 failures / 15 min / 15 min lock.
- Trusted IP: existing limits.
- Emergency: 300 actual failures / 5 min / 60 sec lock.
- Success does not add emergency failures.
- Locked account does not reserve emergency.
- Account keys remain IP-independent.

## 4. Cleanup

`auth_rate_limit_cleanup` now:

- selects only `finalized_at IS NULL AND lease_expires_at <= now()`;
- uses `LIMIT p_batch FOR UPDATE SKIP LOCKED` for concurrent cleanup workers;
- decrements aggregate pending only for expired rows;
- never changes `failure_count`;
- never touches live leases or active locked buckets;
- deletes only old finalized reservations and old empty buckets under retention;
- is idempotent.

Concurrent heartbeat and cleanup test preserves live reservations.

## 5. Changed files

- `auth.js` — UUID reservations, lease/heartbeat, fail-closed finalization.
- `server.js` — 503 mapping for lease failure.
- `migrations/20261211200000__reservation_leases.sql` — table, functions, indexes.
- `tests/backend/lease-safety.test.js`
- `tests/backend/heartbeat-login.test.js`
- updated queue/rate/emergency/failure/proxy/load tests and evidence.
- `docs/RESERVATION-LEASE-HARDENING-REPORT.md`

## 6. Test results

| Category | PASS | FAIL | BLOCKED |
|---|---:|---:|---:|
| Previous pending-safety baseline | 250 | 0 | 0 |
| New lease safety | 13 | 0 | 0 |
| New heartbeat/login | 5 | 0 | 0 |
| **Total** | **268** | **0** | **3** |

Current reruns:

- lease safety: 13
- heartbeat/login: 5
- Argon queue: 7
- emergency: 9
- rate limits: 22
- load/lock: 4
- failure handling: 9
- auth integration: 26
- sessions: 14
- multi-instance: 3
- browser E2E: 13
- proxy/XFF: 10
- migrations/roles: 9

### Lease evidence

- two requests receive distinct UUIDs;
- duplicate release of one UUID decrements once;
- unknown UUID is a no-op;
- fifth active reservation is admitted, sixth denied;
- finalized failure consumes reservation and increments failure once;
- release after finalization cannot double-decrement;
- heartbeat extends a live lease;
- **reservation created 20 minutes ago but with a live lease survives cleanup**;
- expired reservation is removed and pending decremented;
- concurrent heartbeat + repeated cleanup preserves the live row.

### Queue/heartbeat evidence

- 5 queued slow requests keep live rows while waiting;
- lease extension exceeds the initial 5-second lease (`>5.2s` observed);
- `max_active=1`, `max_queued=4` with queue capacity 5;
- queue overflow returns controlled 429 and pending=0;
- heartbeat SQL failure returns 503 and creates no session.

### 100 mixed login load

- p50: **5850.1 ms**
- p95: **9437.4 ms**
- p99: **9742.5 ms**
- max `auth_rate_limits` transaction age: **0.000 s**
- max relation waits: **10** transient
- max total waiting locks: **93**
- server errors: **0**

The high percentile latency is from 100 concurrent requests, 10 Argon slots and test DB pool sizing, not from a global emergency row lock.

## 7. Migration safety

Total production migrations: **31**.

- clean install 31/31;
- rerun;
- checksum mismatch;
- failed migration rollback;
- unknown applied version;
- concurrent runners;
- crash recovery;
- SECURITY DEFINER;
- ACL/role checks;
- indexes:
  - active lease expiration;
  - bucket active lease;
  - finalized retention.

Cleanup timing: **12.962 ms** for the test batch.

## 8. BLOCKED

1. Real Railway ingress proxy IP/CIDR and `TRUSTED_PROXIES`.
2. Actual staging environment/secrets.
3. PITR/off-host backup and production-scale restore.

## 9. Residual risks

- Heartbeat adds a small DB write per login while waiting/verifying; 100 concurrent waiters with a 30s interval are about 3.3 writes/sec.
- Lease duration must exceed heartbeat plus DB/network delays; startup validation enforces heartbeat < half lease.
- A process killed during finalization can leave a lease until expiry; cleanup then recovers it without touching failure counts.
- High p50/p95 under 100-way load requires staging sizing.
- DB/backend-owner compromise remains outside this control.

## 10. Verdict

**READY FOR STAGING REVALIDATION.**
