# NISSOMARKET — EMERGENCY RATE LIMIT HARDENING

Status: **READY FOR STAGING REVALIDATION**. Not a production deployment claim.

Branch: `feature/emergency-rate-limit-hardening`
Base: `8c8ac402e3852357d542a33a3c5ed91bd4dd71f8`
Commit: `898363a` (this report is a follow-up documentation commit)

## 1. Original defect

The old login flow reserved/incremented account, trusted-IP and emergency buckets before password verification:

1. account begin;
2. trusted-IP or emergency begin;
3. password verification;
4. session creation;
5. on success, account/IP cleared.

Consequences:

- successful logins consumed emergency capacity;
- requests for an already account-locked user still reached the emergency increment;
- one client behind a shared unknown proxy could exhaust the global emergency bucket and temporarily block legitimate users.

## 2. New login flow

```
normalize login
→ BEGIN
→ per-account transaction advisory lock
→ account lock status check (no increment)
→ account reservation
→ emergency availability/reservation OR trusted-IP status/reservation
→ verify Argon2
→ on failure: finalize failure counters + audit + COMMIT
→ on success: clear account, release this attempt's IP/emergency reservation,
   create session, audit, COMMIT
```

Any rate-limit/SQL/audit/session error rolls back the whole transaction and returns fail-closed.

## 3. Bucket semantics

### Account

- 5 failures / 15 minutes; 15-minute lock.
- Key independent of IP.
- Account attempts are serialized with `pg_advisory_xact_lock(hashtextextended(accountKey,0))`.
- The fifth failure is recorded, then the next attempt sees the lock.
- A correct fifth attempt is allowed and clears the account counter.
- Locked-account requests return 429 before emergency/IP reservation.

### Trusted IP

- Only for a verified trusted proxy chain and canonical client IP.
- Reservation/status/release/fail functions; success releases one reservation; failures remain and set the IP lock at the threshold.
- No change to XFF trust model or normalization.

### Emergency (unknown/shared mode)

- No client-IP bucket.
- Account limit still applies.
- Emergency reserves before Argon2 for capacity, but:
  - successful login releases its reservation;
  - locked accounts never reach emergency reservation;
  - only real failed attempts remain in the counter.
- Default 300 failures / 5 minutes; 60-second lock; reason `emergency`.
- Global emergency remains a last-resort overload guard; it is intentionally high and is not the primary per-account defense.

## 4. Transaction and locking strategy

- One `pg` client transaction per login.
- Account advisory transaction lock serializes same-account requests across Node instances.
- `auth_rate_limits` row `FOR UPDATE` makes reserve/release/fail atomic.
- User row `FOR UPDATE` protects reset/status changes.
- Session and audit rows are in the same transaction.
- No in-memory authoritative limiter.

## 5. Concurrency evidence

- 100 parallel unsuccessful attempts for one account across two Node instances:
  - account lock engaged;
  - emergency delta limited to the real failures (≤5);
  - unrelated account still returned 401, not 429.
- 100 parallel successful logins across 10 accounts:
  - all 200;
  - emergency counter unchanged.
- Parallel locked-account requests: emergency unchanged.
- Parallel success/failure and multi-instance behavior tested.

## 6. Shared-proxy attack simulation

- Two accounts through the same unknown/shared proxy.
- Account A sends five wrong passwords and becomes locked.
- Further A requests do not increment emergency.
- Account B (owner) logs in successfully through the same unknown proxy.
- B's success does not increment emergency.
- Emergency threshold is reached only by genuine failures from distinct account attempts.
- Emergency lock expires; a subsequent success does not increment the counter.

## 7. Privacy and security

- Rate-limit bucket identifiers remain HMAC hashes.
- Dedicated `AUTH_RATE_LIMIT_HMAC_SECRET`, separate from `AUTH_HMAC_SECRET`.
- No email/IP in rate-limit buckets.
- No passwords/session tokens/HMAC secrets in logs.
- `auth_rate_limit_cleanup(30, batch)` and `auth_event_cleanup(90, batch)` remain bounded.
- DB roles/permissions unchanged; auth role cannot read `auth_keys`; app cannot read users/sessions/auth_keys.

## 8. SQL migrations

- `20261211194000__emergency_rate_limit_semantics.sql` — status/reserve/release/fail functions.
- `20261211195000__fix_rate_limit_function_ambiguity.sql` — forward fix for qualified column references.

Total production migrations: **28**.

Regression:

- clean install 28/28;
- rerun;
- checksum hard stop;
- failed migration rollback;
- unknown applied version hard stop;
- concurrent runner one application;
- crash recovery one application;
- role/permission checks.

## 9. Test results

| Category | PASS | FAIL | BLOCKED |
|---|---:|---:|---:|
| Prior proxy-safe/staging baseline | 222 | 0 | 0 |
| New emergency semantics | 9 | 0 | 0 |
| Expanded failure handling | 2 | 0 | 0 |
| **Total** | **233** | **0** | **3** |

Current reruns: auth integration 26, sessions 14, multi-instance 3, two-admin browser E2E 13, rate limits 22, proxy 10, failure 9, migration 9.

### BLOCKED

1. Real Railway ingress proxy IP/CIDR and `TRUSTED_PROXIES` — unknown mode is safe, but trusted-IP limiting cannot be enabled until confirmed.
2. Actual staging environment/secrets not provisioned.
3. PITR/off-host backup and production-scale restore are outside this test.

## 10. Remaining risks

- The emergency bucket is global in unknown mode; a very large distributed set of genuine failures can still trigger it. It is high and separate from account/IP protection.
- Successful logins briefly reserve emergency capacity; reservation is released in the same transaction, so the final counter is unchanged.
- Correct fifth attempt is allowed; the next attempt is locked.
- Account advisory locks serialize same-account logins; high legitimate concurrency for one account is bounded by Argon2/DB latency.
- Unknown mode cannot provide per-client IP limiting.
- Auth events retain trusted IP/login up to 90 days for audit.

## 11. Verdict

**READY FOR STAGING REVALIDATION.**
The defect is fixed and proven on local PostgreSQL/Node: successful logins and locked-account requests do not consume emergency capacity, real failures still do, and one client behind a shared unknown proxy cannot block legitimate accounts at normal load. Production/staging deployment is not claimed.
