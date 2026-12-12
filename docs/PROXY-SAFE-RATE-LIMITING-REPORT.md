# NISSOMARKET — PROXY-SAFE RATE LIMITING REPORT

Status: **READY FOR STAGING REVALIDATION**. Not a production deployment claim.

Branch: `feature/proxy-safe-rate-limiting`
Base: `4d7c12b320db2e9f80dbe2019135fa6d87feaa79`
Commit: `035b936` (this report is a follow-up documentation commit)

## 1. Original problem

The previous limiter used:

- account key = `login + "|" + ip`;
- IP key = `socket.remoteAddress` when `TRUSTED_PROXIES` was empty;
- `socket.remoteAddress` as a global IP bucket.

Behind a shared proxy, one client could therefore consume the IP bucket and block unrelated users. Account limiting was also partially IP-dependent.

## 2. New model

Three independent levels:

### A. Account

- 5 failed attempts / 15 minutes.
- Lockout 15 minutes.
- **No IP in the key**.
- Successful login clears the account bucket.
- Key = HMAC-SHA256(`account|normalized_login`) with a dedicated rate-limit secret.
- The attempt that reaches the threshold is still verified, so a correct fifth attempt is not rejected before Argon2; the next attempt is blocked.

### B. Trusted client IP

- Applied only when the immediate peer is in `TRUSTED_PROXIES` and a valid XFF chain yields a client.
- XFF is parsed right-to-left; trusted proxies are skipped; the first untrusted address is the client.
- IPv4, IPv6, IPv4-mapped IPv6 and IPv4/IPv6 CIDRs are supported.
- Addresses are canonicalized before hashing.
- IP key = HMAC-SHA256(`ip|canonical_ip`), separate from account keys.

### C. Unknown/shared proxy mode

- Used when:
  - `TRUSTED_PROXIES` is empty;
  - the immediate peer is not trusted;
  - XFF is missing, malformed, empty, too long (>1024 bytes), >20 entries, or all-trusted.
- **No client-IP bucket is created.**
- The account limit remains active.
- A separate global emergency bucket applies:
  - default 300 failures / 5 minutes;
  - 60-second lock;
  - reason code `emergency`.
- Emergency is intentionally high so one client's normal failures do not block others; it remains a last-resort overload guard. The account limit is the primary protection.

## 3. IPC algorithm

1. Validate/parse `TRUSTED_PROXIES` at startup.
2. Canonicalize socket peer and XFF entries.
3. If config invalid/empty, return unknown.
4. If peer is not a trusted proxy, return unknown.
5. If no valid XFF, return unknown.
6. Walk XFF from right to left, skipping trusted proxies; first untrusted is the client.
7. If no untrusted address is found, return unknown.
8. Never use the shared proxy peer as a client IP.

Malformed configuration is fail-safe: it never becomes a trusted chain.

## 4. Privacy and retention

- Rate-limit identifiers are HMAC hashes, never raw login or IP.
- `AUTH_RATE_LIMIT_HMAC_SECRET` is separate from `AUTH_HMAC_SECRET`; `AUTH_RATE_LIMIT_KEY_ID` versions the bucket namespace.
- Rotating the rate key changes bucket keys; old buckets naturally expire and are cleaned.
- `auth_rate_limit_cleanup(30, batch)` deletes old buckets in bounded batches.
- `auth_event_cleanup(90, batch)` deletes old auth audit events in bounded batches.
- `auth_events` retains login/IP for security audit for up to 90 days; it is database audit data, not application logs. Unknown mode stores no client IP.
- Session rows store the trusted client IP for session audit; unknown sessions store `NULL`.
- No passwords, session tokens or HMAC secrets are logged.

## 5. SQL atomicity

`auth_rate_limit_begin`:

- inserts bucket if absent;
- locks the row with `FOR UPDATE`;
- resets an expired lock to a fresh counter;
- increments and sets `locked_until` atomically;
- returns the lock timestamp.

One PostgreSQL row is the source of truth across Node instances. No in-memory limiter is authoritative.

## 6. Concurrency / functional results

Rate-limit suite: **22 PASS**:

- 5 account failures; next attempt locked;
- account lock independent of IP;
- account lock does not block another account;
- successful login clears account failures;
- trusted IP limit (different accounts, same IP);
- IPv4-mapped IPv6 shares the same bucket;
- unknown mode keeps account lock and does not block other accounts;
- malformed/oversized XFF is unknown;
- emergency reason and expiry;
- account lock expiry;
- 100 parallel attempts across two Node instances cannot bypass the account lock;
- parallel account block does not block unrelated account;
- identifiers are 64-hex keyed hashes, not raw login/IP;
- unknown mode stores no shared proxy IP;
- bounded cleanup.

Proxy suite: **10 PASS**:

- untrusted/no-config ignores XFF;
- trusted proxy resolves client;
- trusted proxy without XFF is unknown;
- leftmost spoof ignored;
- IPv6 canonical normalization;
- IPv4-mapped IPv6;
- malformed XFF;
- oversized XFF;
- multi-proxy chain;
- all-trusted chain is unknown.

Failure suite: **7 PASS**:

- rate-limit SQL failure fails closed and creates no session;
- corrupt `TRUSTED_PROXIES` is fail-safe and not trusted;
- corrupt config does not block others;
- invalid cleanup parameters fail;
- bounded auth-event retention cleanup.

## 7. Migration / regression

New migrations:

- `20261211192000__proxy_safe_rate_limits.sql` — emergency scope, bounded cleanup functions, rate-limit function.
- `20261211193000__rate_limit_lock_semantics.sql` — forward fix so the threshold attempt can be verified and the next attempt is blocked.
- `20261211194000__emergency_rate_limit_semantics.sql` — reservation/status/release/fail functions for failure-only emergency accounting.
- `20261211195000__fix_rate_limit_function_ambiguity.sql` — forward fix for qualified PL/pgSQL column references.
- `20261211196000__two_phase_emergency_rate_limit.sql` — pending/failure split and two-phase functions.
- `20261211197000__fix_rate_cleanup_timestamp.sql` — bounded cleanup timestamp fix.
- `20261211198000__bounded_pending_cleanup.sql` — batch-bounded stale pending recovery.
- `20261211199000__reserve_capacity_includes_failures.sql` — capacity counts finalized failures plus pending attempts.

Total production migrations: **31**.

Regression on disposable PostgreSQL 16.15:

- clean install 31/31;
- rerun no duplicates;
- checksum mismatch hard stop;
- failed migration rollback;
- unknown applied version hard stop;
- concurrent runners one application;
- crash recovery one application;
- roles/permissions unchanged (app cannot read users/sessions/auth_keys).

## 8. Tests summary

| Category | PASS | FAIL | BLOCKED |
|---|---:|---:|---:|
| Prior staging baseline | 183 | 0 | 0 |
| Proxy-safe rate limits | 22 | 0 | 0 |
| Trusted proxy / XFF | 10 | 0 | 0 |
| Failure handling | 7 | 0 | 0 |
| **Total** | **222** | **0** | **3** |

Existing auth, session, multi-instance and two-admin browser E2E checks were rerun and remain green.

### BLOCKED

1. Real Railway ingress proxy IP/CIDR and real `TRUSTED_PROXIES` configuration — unknown mode is safe but trusted-IP limiting cannot be enabled until the chain is confirmed.
2. Actual staging environment/secrets are not provisioned.
3. PITR/off-host backup and production-scale restore are outside this rate-limit test.

## 9. Risks / limitations

- The emergency bucket is global in unknown mode. A very large distributed attack can still trigger it; it is intentionally high and returns a distinct reason. Do not lower it to the point where a single client can block others.
- Unknown mode cannot provide per-client IP limiting by definition.
- A compromised backend can still generate login attempts; account limits and DB concurrency protections are the primary defense.
- `auth_events` retains raw trusted IP/login for 90-day audit; this is a documented privacy trade-off.
- Rate-key rotation resets buckets; rotate during a controlled window and clean old rows.
- IPv6 privacy addresses naturally create new buckets; account limits remain effective.
- No in-memory limiter is used.

## 10. Deployment configuration

```text
AUTH_RATE_LIMIT_HMAC_SECRET=<separate 32+ random secret>
AUTH_RATE_LIMIT_KEY_ID=<version>
AUTH_ACCOUNT_LIMIT=5
AUTH_IP_LIMIT=30
AUTH_EMERGENCY_LIMIT=300
AUTH_EMERGENCY_WINDOW_SECONDS=300
AUTH_EMERGENCY_LOCK_SECONDS=60
TRUSTED_PROXIES=<exact proxy IP/CIDR or empty>
```

Empty `TRUSTED_PROXIES` means unknown mode: no shared IP bucket, account + emergency only. Exact proxy values must not be guessed.

## 11. Verdict

**READY FOR STAGING REVALIDATION.**
The local implementation passes 222/222 executed checks and proves that one account/client behind a shared unknown proxy does not create a global client-IP bucket. Staging revalidation still requires the actual proxy topology and staging environment; production/deployment is not claimed.
