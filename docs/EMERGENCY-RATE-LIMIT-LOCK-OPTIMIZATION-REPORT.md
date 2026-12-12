# NISSOMARKET — EMERGENCY RATE LIMIT LOCK OPTIMIZATION

Status: **READY FOR STAGING REVALIDATION**. Not a production deployment claim.

Branch: `feature/emergency-rate-limit-lock-optimization`  
Base HEAD: `d4db5267962f69b8647268ac0d460e18674b1c12`  
Commit: `66d548f` (this report is a follow-up documentation commit)

## 1. Defect

Before this change, login held the account advisory lock and the global emergency `auth_rate_limits` row lock across Argon2 verification. Every unknown/shared-proxy login waited on the same emergency row while another login hashed a password. Successful logins did not increase the failure counter, but they still queued behind that global row lock.

## 2. New architecture

### Phase A — preflight (short transaction)

1. Normalize login and derive HMAC account/IP/emergency keys.
2. `BEGIN`.
3. Account-scoped `pg_advisory_xact_lock` to serialize same-account preflight.
4. Reject active account lock before touching emergency.
5. Reserve one account pending attempt.
6. Check/reserve trusted-IP pending attempt, or emergency pending attempt.
7. `COMMIT`.

No lock is retained after preflight.

### Phase B — Argon2 outside a DB transaction

- A process-local bounded semaphore (`AUTH_ARGON_MAX_CONCURRENCY`, default 10) queues verification.
- Argon2 runs with no PostgreSQL transaction/row lock held.
- No global emergency row is locked while hashing.

### Phase C — finalization (short transaction)

- Failure: `auth_rate_limit_fail_attempt` atomically releases the pending reservation and increments `failure_count`; lock is set at the policy threshold; audit event; commit.
- Success: account failure counter cleared, IP/emergency pending reservation released, session and audit created atomically; commit.
- Any failure rolls back and releases reservations; PostgreSQL/SQL/session/audit errors remain fail-closed.

## 3. Bucket model

| Bucket | Pending counter | Failure counter | Success behavior |
|---|---|---|---|
| Account | `attempt_count` | `failure_count` | clear failures |
| Trusted IP | `attempt_count` | `failure_count` | release pending only |
| Emergency unknown | `attempt_count` | `failure_count` | release pending only |

- Account policy remains 5 failures / 15 min / 15 min lock, independent of IP.
- Emergency remains 300 failures / 5 min / 60 sec default.
- Emergency failure count is incremented only for actual failed authentication.
- Locked accounts are rejected at Phase A and never reserve emergency capacity.
- Pending reservations let concurrency be bounded without holding row locks during Argon2.
- A crashed process leaves only a pending reservation; bounded cleanup clears stale pending reservations after 10 minutes without touching finalized failure counts.

## 4. Lock analysis

- Preflight transactions contain only short SQL checks/reservations and commit before Argon2.
- Finalization transactions contain only failure/session/audit writes.
- Account advisory locks are preflight-only and account-scoped; no global emergency row lock is held during Argon2.
- Emergency/IP/account row locks are acquired and released inside the short transactions.
- Process semaphore bounds Argon2 concurrency per Node instance; multiple instances multiply this by instance count. This is a bounded CPU/RAM control, not a rate-limit authority.

## 5. Test results

| Category | PASS | FAIL | BLOCKED |
|---|---:|---:|---:|
| Prior proxy-safe/staging baseline | 233 | 0 | 0 |
| New lock-optimization load/lock test | 4 | 0 | 0 |
| **Total** | **237** | **0** | **3** |

Current reruns (included in the baseline):

- rate limits: 22
- emergency semantics: 9
- failure handling: 9
- proxy/XFF: 10
- auth integration: 26
- sessions: 14
- multi-instance: 3
- browser E2E: 13
- migration/role: 9

### 100 mixed login load

Local Node 22 / PostgreSQL 16.15, pool max 100, Argon max concurrency 10:

- **p50:** 6017.3 ms
- **p95:** 10649.4 ms
- **p99:** 10671.8 ms
- no server errors;
- max observed `auth_rate_limits` transaction age: **0.000 s** (sampler; no long transaction);
- max `auth_rate_limits` relation wait count: **11** transient waits;
- max total waiting locks: **91** — these are account advisory-lock waiters, not a global emergency row held during Argon2.

The high p50/p95 is expected from 100 concurrent requests, 10 Argon2 slots and 20 test accounts holding pending reservations; it is not a production capacity claim.

### Critical invariants

- Wrong password increments account/emergency failure counters.
- Correct password does not increase emergency failure count.
- Locked account does not consume emergency capacity.
- 100 parallel multi-account successes: all 200; emergency failure count unchanged.
- 100 parallel failures for one account: emergency delta ≤ account pending limit (5); unrelated account still logs in.
- Successful login clears account failures.
- Account and emergency locks expire correctly.
- Session/audit/SQL failures roll back/fail closed.
- Account limit cannot be bypassed by concurrent preflight due advisory preflight serialization + pending limit.
- Emergency capacity cannot be consumed by successes/locked accounts.
- Rate-limit identifiers remain keyed HMAC hashes.

## 6. Migration

New forward-only migrations:

- `20261211196000__two_phase_emergency_rate_limit.sql` — `failure_count`, status/reserve/success/fail functions, cleanup.
- `20261211197000__fix_rate_cleanup_timestamp.sql` — preserve timestamps for bounded cleanup.

Total production migrations: **28**.

Verified:

- clean install 28/28;
- rerun;
- checksum mismatch hard stop;
- failed migration rollback;
- unknown applied version;
- concurrent runner one application;
- crash recovery one application;
- role/permission checks.

## 7. Privacy / security review

- No raw email/IP in rate-limit buckets; HMAC with separate `AUTH_RATE_LIMIT_HMAC_SECRET`.
- Retention/cleanup preserved and bounded.
- No password/session/HMAC secret in logs or reports.
- Account limit independent of IP.
- Trusted-proxy/XFF model unchanged.
- No new account enumeration behavior.
- DB roles unchanged; app cannot read users/sessions/auth_keys.
- Backend compromise remains able to sign HMAC contexts; DB owner compromise remains game-over.

## 8. BLOCKED

1. Real Railway ingress proxy IP/CIDR and `TRUSTED_PROXIES` — unknown mode is safe; trusted-IP limiting awaits confirmed topology.
2. Actual staging environment/secrets are not provisioned.
3. PITR/off-host backup and production-scale restore are not in this test.

## 9. Residual risks

- Emergency remains a global high-threshold guard in unknown mode; a very large distributed set of genuine failures can trigger it.
- Pending reservations are cleared on crash by a bounded 10-minute cleanup; until then capacity is reduced, never increased.
- Process semaphore is per instance; total Argon concurrency is bounded by instance count.
- High login concurrency latency is dominated by Argon2/queue; production sizing must be load-tested.
- Auth events retain trusted IP/login for audit retention.

## 10. Verdict

**READY FOR STAGING REVALIDATION.**  
No global emergency row lock is held during Argon2, successful/locked-account requests do not consume emergency failures, and 100-way concurrency tests pass. Staging/production deployment is not claimed.
