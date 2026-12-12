# NISSOMARKET — AUTHENTICATION HARDENING REPORT

Status: **READY FOR STAGING PREPARATION**. Not staging or production ready.

Branch: `feature/authentication-hardening`
Implementation commit: `702bccc` (this report is a follow-up documentation commit)

## 1. Fixed problems

### Bootstrap race — fixed

`scripts/bootstrap-superadmin.js` now:

- hashes the password before the DB transaction;
- opens one dedicated PostgreSQL client;
- executes `BEGIN`;
- takes `pg_advisory_xact_lock(hashtext('nissomarket:bootstrap_superadmin'))`;
- checks for an existing Super Admin **inside the lock/transaction**;
- inserts user, store role, auth event and audit row in the same transaction;
- commits only after all rows succeed;
- rolls back on any error.

Two simultaneous processes produced exactly one Super Admin, one `auth_events` bootstrap row and one `audit_logs` bootstrap row. A forced audit-event failure rolled back the user and all audit rows.

### Employee operation transactions — fixed

`auth.js` now uses one dedicated client transaction for:

- `createUser`: role/store validation, user insert, role assignment, audit event.
- `changePassword`: `SELECT ... FOR UPDATE` user row, Argon2 verify, hash update, revoke other sessions, audit.
- `resetUserPassword`: hash update, revoke all sessions, audit.
- `setUserStatus`: status update, revoke sessions, audit.

Any error rolls back the entire operation. Tests force audit failures and a role-assignment failure; no partial user/status/hash/session changes remain.

Login also uses a transaction and locks the user row while verifying/creating a session, so reset/disable and login serialize safely. Tested concurrent reset + old-password login and concurrent suspension + active-session request.

### Trusted proxy policy — fixed

`server.js` now supports an explicit `TRUSTED_PROXIES` allowlist (exact IPs or IPv4 CIDR). X-Forwarded-For is used only when the immediate socket peer is trusted. It is parsed right-to-left; spoofed leftmost values are ignored. Invalid entries fall back to the socket address. No production proxy configuration is enabled or assumed.

Tested: spoofed XFF from an untrusted peer, trusted peer, direct request, prepended spoof, and multiple-proxy chain.

### Browser E2E — added

Playwright (system Chrome, `playwright-core`) covers:

1. Admin page without session.
2. Correct login.
3. Current employee displayed.
4. Wrong password error.
5. Browser state change without CSRF rejected.
6. CSRF-protected product creation through the UI.
7. Session survives refresh.
8. Another administrator revokes the session; old browser is logged out.
9. Expired DB session returns to login.
10. Logout returns to login.
11. Subsequent admin access requires login.

All 11 E2E tests passed on local backend + PostgreSQL.

## 2. Transaction guarantees

- One PostgreSQL client per employee operation.
- `BEGIN`/`COMMIT`/`ROLLBACK` explicitly managed.
- User row locks for password/status changes and login.
- Audit insert failure causes rollback.
- Role assignment failure causes rollback.
- No partial user/role/session/audit state.
- Passwords and HMAC secrets never appear in errors/logs.

## 3. Bootstrap concurrency results

| Test | Result |
|---|---|
| Two simultaneous bootstrap processes | exactly one success |
| Super Admin count | 1 |
| Bootstrap `auth_events` count | 1 |
| Bootstrap `audit_logs` count | 1 |
| Forced audit failure | user + events + audit rolled back |

## 4. Proxy policy

- `TRUSTED_PROXIES` empty → socket `remoteAddress`.
- Immediate peer not trusted → ignore XFF.
- Immediate peer trusted → parse right-to-left, skip trusted proxies, use first untrusted address.
- Invalid XFF → socket address.
- IPv4/IPv6 exact entries and IPv4 CIDR supported.
- Local tests only; actual Railway proxy IPs must be configured and verified separately.

## 5. Security test results

Local PostgreSQL 16.15 + local Node 22 + local Chrome.

| Category | PASS | FAIL | BLOCKED |
|---|---:|---:|---:|
| Backend auth integration | 26 | 0 | 0 |
| Session/password/Argon2/session-fixation | 14 | 0 | 0 |
| Multi-instance session/rate-limit | 3 | 0 | 0 |
| Store isolation | 4 | 0 | 0 |
| Bootstrap success + repeat rejection | 2 | 0 | 0 |
| Bootstrap race | 4 | 0 | 0 |
| Bootstrap rollback | 4 | 0 | 0 |
| Employee-operation transactions | 18 | 0 | 0 |
| Trusted proxy policy | 5 | 0 | 0 |
| Browser E2E | 11 | 0 | 0 |
| PostgreSQL Signed Auth Context | 27 | 0 | 0 |
| Previous status/refund/idempotency/role tests | 31 | 0 | 0 |
| Refund concurrency | 3 | 0 | 0 |
| Legacy p_actor impersonation closure | 10 | 0 | 0 |
| Migration/role tests (clean 22, negative, concurrent, crash, unauthorized) | 9 | 0 | 0 |
| **Total** | **171** | **0** | **7** |

Previously reported 128 tests continue to pass; 43 new hardening tests were added.

## 6. Blocked / known limitations

1. Production/Railway proxy IPs and `TRUSTED_PROXIES` are not configured or verified.
2. MFA/SSO, self-service email-based forgot-password and full Super Admin credential recovery are not implemented.
3. HMAC key provisioning/rotation automation, KMS/HSM and secret-manager integration are manual.
4. Staging secret separation, backup/restore drill and staging migration run are not performed.
5. Browser E2E is local Chrome only; Firefox/WebKit and real-device testing are not done.
6. Explicit admin unlock after login lockout is not implemented; automatic expiry is used.
7. Catalog remains JSON-backed; this phase protects authentication, not catalog storage/outbox.

## 7. Risks

- A compromised backend can sign HMAC contexts; short TTL, revocation and key rotation limit the window.
- DB owner/superuser compromise remains game-over.
- Trusted-proxy misconfiguration can either ignore the real client IP or trust spoofable headers; production values must be exact.
- Login rate limiting uses the resolved client IP; the account key is account+IP to avoid cross-IP account-lockout DoS.
- Argon2id check on legacy password hashes is `NOT VALID`; the auth service must re-hash/verify after successful login.
- Local tests use disposable credentials and secrets only.

## 8. Files changed

- `scripts/bootstrap-superadmin.js`
- `auth.js`
- `server.js`
- `README.md`
- `package.json`, `package-lock.json`
- `tests/backend/bootstrap-race.test.js`
- `tests/backend/bootstrap-rollback.test.js`
- `tests/backend/transaction.test.js`
- `tests/backend/proxy.test.js`
- `tests/backend/session-auth.test.js`
- `tests/backend/auth-integration.test.js` (evidence refresh)
- `tests/e2e/admin-auth.e2e.js`
- `tests/backend/results/*`
- `docs/AUTHENTICATION-HARDENING-REPORT.md`

No production backend, frontend, Railway config, production DB or main branch was changed.

## 9. Verdict

**READY FOR STAGING PREPARATION.**
Local security baseline passes 171/171 executed tests. Staging/production is not claimed; proxy topology, secret separation, recovery/MFA, key management and restore drills remain before deployment.
