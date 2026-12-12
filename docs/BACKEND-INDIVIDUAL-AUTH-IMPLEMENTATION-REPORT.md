# NISSOMARKET — BACKEND INDIVIDUAL AUTH & SESSION MANAGEMENT

Status: **READY FOR LOCAL INTEGRATION TESTING**. Not staging/production ready.

Branch: `feature/backend-individual-auth`
Implementation commit: `232dee4` (this report is a follow-up documentation commit)

## 1. Architecture

```
Browser
  │  login (email/phone + password)
  ▼
Node backend
  │  Argon2id verify, status/store checks
  │  DB rate limits (shared table, multi-instance)
  │  session token (256-bit random; DB stores SHA-256)
  │  HMAC-SHA256 signed context (actor/store/session/exp/nonce/request)
  ▼
PostgreSQL
  │  auth role: users/sessions/password hashes only for auth
  │  app role: still no sessions/password hashes/auth_keys
  │  signed wrappers verify HMAC + session + nonce + operation hash
  ▼
status/refund/reservation changes + audit/history with verified actor
```

The browser never receives the HMAC secret or the session token in JSON; the session token is an HttpOnly cookie. CSRF uses a separate double-submit cookie plus a per-session hash in PostgreSQL.

## 2. DB credentials model

- General application identity: `nissomarket_app` (NOLOGIN, no sessions/users/auth_keys).
- Backend auth identity: `nissomarket_auth_login` → `nissomarket_auth`.
- `nissomarket_auth` can read users/sessions/password hashes, create/revoke sessions, update safe user fields, call signed wrappers, and write auth/audit events.
- It **cannot** read `auth_keys`, `auth_nonces` or `auth_operations`; it cannot direct-update order/payment/refund status tables.
- HMAC secret is held by the backend environment/secret manager and by the owner-only `auth_keys` table. PostgreSQL has no signing function.
- Normal migrations run as `nissomarket_migrator_login`; the bootstrap DBA creates roles.

## 3. Authentication

- Individual login by email or phone.
- Argon2id: memory 64 MiB, timeCost 3, parallelism 4.
- Wrong password, unknown user, inactive/suspended user and corrupt hash all return the same generic 401.
- Unknown users are checked against a dummy Argon2 hash to reduce timing/enumeration differences.
- Status and active store membership are checked before session creation.
- No plaintext password storage, no password logs, no hash in API responses.
- Password change requires the current password and revokes other sessions.
- Super Admin can create employees, suspend them, and reset passwords; all actions are audited.
- First Super Admin is created only by `scripts/bootstrap-superadmin.js`; repeat bootstrap is rejected; no HTTP endpoint and no default credentials.

## 4. Sessions

- 32 random bytes (256 bits) for the session token.
- PostgreSQL stores only SHA-256(token).
- Session bound to `user_id` and `store_id`, with expiry and `revoked_at`.
- Logout sets `revoked_at`; a revoked session cannot be reused.
- Multiple devices are allowed and listed per user.
- Password change/reset/suspension revokes other/all sessions.
- Authoritative sessions are in PostgreSQL, not a Node.js Map.
- Cookie: `HttpOnly`, `SameSite=Lax`, `Path=/`, `Max-Age=8h`, `Secure` in production.
- CSRF: non-HttpOnly random token cookie + `X-CSRF-Token`; server compares against a per-session hash and checks Origin/Host.

## 5. Rate limiting

- Persistent `auth_rate_limits` table, not a process-local Map.
- Account key = normalized login + client IP; IP key = client IP.
- Defaults: 5 account/IP failures per 15 min, 30 IP failures per 15 min, 15-minute lock.
- Atomic `auth_rate_limit_begin` row lock prevents parallel bypass.
- Successful login clears both keys.
- A single IP cannot globally lock an account for other IPs; this reduces cross-IP account-lockout DoS.
- Automatic recovery occurs when the lock expires. An explicit admin unlock endpoint is not implemented.

## 6. HMAC integration

- Canonical context exactly matches PostgreSQL:
  `v1|key_id|actor_id|store_id|session_id|issued_at|expires_at|nonce|request_id`
- Backend signs only after successful login/session lookup.
- Context TTL is 300 seconds (max 900), bounded by session expiry.
- PostgreSQL verifies HMAC, key validity, session binding/expiry/revocation, actor status.
- Nonce consumed after a successful critical operation; repeated same request returns `auth_operations` response; different payload conflicts.
- Tested through `POST /api/admin/orders/:id/status` against the real PostgreSQL signed wrapper.
- Signing key is never exposed to frontend or app role; no signing oracle.

## 7. Admin integration

- `admin.html` now has email/phone + password login.
- `js/admin.js` uses `/api/auth/login`, `/api/auth/logout`, `/api/auth/me`, sends CSRF, displays current employee, handles 401/revoked sessions.
- Admin product APIs require the server session; state changes require CSRF.
- Existing product management behavior preserved.
- Old `ADMIN_PASSWORD`, fallback `nissomarket`, in-memory sessions and in-memory loginAttempts are removed.

## 8. API endpoints

- `POST /api/auth/login`
- `POST /api/auth/logout`
- `GET /api/auth/me`
- `POST /api/auth/password`
- `GET /api/auth/sessions`
- `POST /api/auth/sessions/:id/revoke`
- `POST /api/auth/users` (Super Admin)
- `PATCH /api/auth/users/:id/status` (Super Admin)
- `POST /api/auth/users/:id/password` (Super Admin reset)
- `POST /api/admin/orders/:id/status` (signed HMAC operation)
- Existing `/api/admin/products`, `/api/admin/upload` now use the new session/CSRF guard.

## 9. PostgreSQL changes

- `20261211171800__auth_service.sql` — `nissomarket_auth` grants, `auth_rate_limits`, `auth_events`, rate-limit functions.
- `20261211171900__auth_sequence_grants.sql` — auth sequence grants.
- `20261211171910__allow_auth_service_caller.sql` — auth login may call signed wrappers; app still cannot read closed tables.
- Total production migrations: **30**.
- Existing signed-auth wrapper/HMAC logic remains unchanged and is still verified.

## 10. Dependencies

- `pg` — PostgreSQL client.
- `argon2` — Argon2id hashing/verification.
- No other runtime dependencies added.

## 11. Test results

Local PostgreSQL 16.15 + local Node server(s). No Railway/production connection.

| Category | PASS | FAIL | BLOCKED |
|---|---:|---:|---:|
| Backend auth integration | 26 | 0 | 0 |
| Session/password/Argon2 tests | 13 | 0 | 0 |
| Multi-instance session/rate-limit | 3 | 0 | 0 |
| Store isolation | 4 | 0 | 0 |
| Super Admin bootstrap (success + repeat rejection) | 2 | 0 | 0 |
| PostgreSQL Signed Auth Context | 27 | 0 | 0 |
| Previous status/refund/idempotency/role tests | 31 | 0 | 0 |
| Refund concurrency | 3 | 0 | 0 |
| Legacy p_actor impersonation closure | 10 | 0 | 0 |
| Migration/role tests (clean 22, negative, concurrent, crash, unauthorized) | 9 | 0 | 0 |
| **Total** | **128** | **0** | **7** |

Blocked/known limitations:

1. Browser E2E for the new admin login has not been run (API/static checks only).
2. Self-service forgotten-password/email reset and MFA/SSO are not implemented.
3. Super Admin recovery if all Super Admin credentials are lost is not implemented.
4. IP rate limiting behind Railway/proxy uses `remoteAddress`; trusted-proxy/XFF policy is not configured/tested.
5. HMAC key provisioning/rotation automation and KMS/HSM are manual; `auth_keys` rows are provisioned by DBA.
6. Explicit admin unlock after lockout is not implemented (automatic expiry is).
7. Staging secret separation, backup/restore drill and production rollout are not performed.

## 12. Changed files

- `auth.js`
- `server.js`
- `admin.html`
- `js/admin.js`
- `css/admin.css`
- `README.md`
- `package.json`, `package-lock.json`
- `scripts/bootstrap.sh`
- `scripts/bootstrap-superadmin.js`
- `migrations/20261211171800__auth_service.sql`
- `migrations/20261211171900__auth_sequence_grants.sql`
- `migrations/20261211171910__allow_auth_service_caller.sql`
- `tests/backend/auth-integration.test.js`
- `tests/backend/session-auth.test.js`
- `tests/backend/multi-instance.test.js`
- `tests/backend/store-isolation.test.js`
- `tests/postgres/*` compatibility updates and result evidence

## 13. Risks

- A compromised backend can sign contexts (HMAC trusted-signer limitation). Short TTL/session revocation/rotation limit window.
- A compromised DB superuser/owner can read HMAC keys; DB compromise remains game-over.
- Local tests use a disposable password/secret; no production secret is present.
- Rate limiting behind a proxy may collapse all clients to one IP unless trusted-proxy policy is configured.
- `users.password_argon2id` check is `NOT VALID` for legacy rows; auth service must re-hash/verify on next login.
- Existing admin product data remains JSON; this phase changes auth, not catalog storage.
- Admin UI E2E/browser testing is still required.

## 14. Verdict

**READY FOR LOCAL INTEGRATION TESTING.**
Not staging/production ready. All executed tests pass; remaining items are operational/security hardening (proxy policy, browser E2E, recovery, key management, staging drill) rather than known impersonation or session bypass defects.
