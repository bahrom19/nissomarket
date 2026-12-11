# NISSOMARKET — SIGNED AUTH CONTEXT (HMAC) IMPLEMENTATION REPORT

Status: **DB-layer signed auth implemented and tested; backend individual auth is now implemented in `BACKEND-INDIVIDUAL-AUTH-IMPLEMENTATION-REPORT.md`.** This report remains the DB-layer record; staging readiness is still not claimed.

Branch: `feature/postgresql-signed-auth-context`
Implementation commit: `a2790d1` (this report is a follow-up documentation commit)

## 1. Architecture before / after

### Before

- Shared admin password authenticated the browser; PostgreSQL had no proof of the human identity.
- App called `app_transition_order`, `app_request_refund`, etc. with `p_actor` taken from the request.
- Permission was checked against the supplied UUID. An app-role session could pass a superadmin UUID.
- Audit/history and `requested_by` trusted that UUID.

### After

- Backend is expected to authenticate an individual employee, create a server session and sign a short-lived context with an HMAC key.
- PostgreSQL verifies:
  - HMAC-SHA256 over canonical context;
  - key validity;
  - session exists, matches actor/store, is not revoked and has not expired;
  - actor is active;
  - context `issued_at` / `expires_at` (max 15 minutes, 30s skew).
- Only signed wrappers are app-callable for critical operations. Verified actor/store/session are passed to the existing transition functions.
- Audit/history/refund `requested_by` use the verified actor.
- Nonce + `auth_operations` make replay a safe idempotent replay for the same request and a conflict for a different payload.
- Legacy `p_actor` functions are owner-only; app no longer has EXECUTE.
- HMAC keys and session secrets are not readable by `nissomarket_app`.

## 2. Threat model

| Threat | Control | Result |
|---|---|---|
| App passes a superadmin UUID | No actor parameter on signed wrappers; signatures required | Blocked |
| App forges signature | HMAC-SHA256 with owner-only key | Blocked |
| App changes actor/store/session | Signature covers all fields; session binds actor/store | Blocked |
| App reads HMAC secret | `auth_keys` owner-only; app SELECT revoked | Blocked |
| App uses a signing oracle | No signing function; verifier/nonce functions not app-executable | Blocked |
| Expired context | Timestamp + max TTL check | Blocked |
| Revoked session | `sessions.revoked_at` check | Blocked |
| Replay same critical request | `auth_operations` returns stored response | Safe replay |
| Replay with different payload | Request hash conflict | Blocked |
| Stolen signed context for another operation | Request hash/operation/actor/session bound | Blocked |
| Compromised backend | Backend has the signing secret and can sign by design | Residual risk; requires backend hardening/rotation |
| Compromised DB | Owner can read keys and rewrite data | Residual risk; DB compromise is game-over |
| Shared admin password | Legacy auth not removed | **Blocked — backend work remains** |

## 3. Why HMAC rather than Trusted Session Table

A trusted session table would need a separate auth service with a trusted write path and a session lookup on every operation. It gives central revocation, but still requires a trusted component and adds a privileged write role/API.

HMAC was chosen because:

- the existing backend can hold a secret in its deployment secret store;
- PostgreSQL can verify offline without the app writing actor context;
- the app role never needs `INSERT/UPDATE` on sessions or a signing function;
- short-lived signed contexts limit replay;
- a session table is still used for revocation, so revocation is not lost.

The trade-off is explicit: HMAC does not protect against a compromised backend (which holds the key). No mechanism can fully protect against a fully compromised trusted signer; key rotation, short TTL, session revocation and audit limit the window.

## 4. Secret handling

- `auth_keys` stores `key_id`, secret, validity and active flag.
- Table is owned by `nissomarket_owner`; `nissomarket_app` has no SELECT/INSERT/UPDATE.
- Backend receives the same secret from its secret manager/environment, never from the browser or SQL response.
- PostgreSQL has no `auth_sign*` function. The only key use is inside the owner-owned verifier.
- Tests generate a disposable secret in memory and never write it to the repository or output.
- `auth_verify_context`, `auth_consume_nonce` and `auth_request_hash` are not executable by app.
- Key rotation: multiple `auth_keys` rows; sign with current `key_id`; old keys remain valid until `valid_until`. Tested a rotated key.
- Session revocation: `sessions.revoked_at`; verifier rejects; tested.
- Residual: key provisioning/rotation automation and KMS/HSM are not implemented.

## 5. Individual accounts

The existing `users` table is the individual account store (`id`, email/phone, full_name, status, `is_super_admin`, roles/store roles). The `sessions` table is the server-side session store.

Implemented DB controls:

- `users_password_argon2id` check: new/changed password hashes must start with `$argon2id$`.
- Sessions have expiry/revocation and are not readable by app (revoked app SELECT).
- App cannot read `password_hash`.
- App cannot read `auth_keys`, `auth_nonces`, `auth_operations`.

Not implemented (BLOCKED):

- Argon2id hashing/verification in a backend auth service (PostgreSQL has no Argon2id built-in);
- individual login UI/API, password reset, MFA;
- login rate limiting and account lockout orchestration (`failed_login_count`/`locked_until` columns exist but no service);
- session issuance/logout API (DB revocation is tested, but no auth endpoint);
- removal of the legacy shared-password auth.

The `$argon2id$` check is format enforcement, not proof that the hash is valid; the trusted auth service must generate and verify it.

## 6. Migrations and files

New migrations:

- `migrations/20261211171600__signed_auth_context.sql` — `auth_keys`, `auth_nonces`, `auth_operations`, verifier, nonce consumer, signed wrappers, revokes.
- `migrations/20261211171700__argon2id_password_check.sql` — Argon2id prefix check (`NOT VALID` for legacy rows).

Total production migrations: **22**.

Changed/added:

- `migrations/README.md`
- `tests/postgres/run_signed_auth_tests.sh`
- `tests/postgres/run_security_tests.sh` (legacy DB logic runs as owner; app signed path covered separately)
- `tests/postgres/run_actor_tests.sh` (legacy p_actor closure)
- `tests/postgres/README.md`
- `docs/SIGNED-AUTH-CONTEXT-IMPLEMENTATION-REPORT.md`
- `docs/POSTGRESQL-FOUNDATION-IMPLEMENTATION-REPORT.md`
- `docs/IMPLEMENTATION-READINESS-REPORT.md`
- `docs/IMPLEMENTATION-ROADMAP.md`
- test evidence under `tests/postgres/results/`

## 7. Test results

Disposable PostgreSQL 16.15, local only. No production/Railway connection.

| Category | PASS | FAIL | BLOCKED |
|---|---:|---:|---:|
| Signed Auth Context suite (secret/oracle, identity, refund, reservation, expiry, rotation, revocation) | 27 | 0 | 0 |
| Existing status/refund/idempotency/immutability tests (owner-level DB logic; legacy app p_actor entry revoked) | 31 | 0 | 0 |
| Existing refund concurrency tests | 3 | 0 | 0 |
| Legacy p_actor impersonation closure | 10 | 0 | 0 |
| Migration/role tests (clean 22, rerun, checksum, failed, unknown, concurrent, crash, unauthorized login, role attrs) | 9 | 0 | 0 |
| Blocked end-to-end items (not executed) | 0 | 0 | 6 |
| **Total** | **80** | **0** | **6** |

Blocked/not implemented end-to-end:

1. Backend individual password authentication + Argon2id hashing/verification.
2. Login rate limiting/account lockout.
3. Session issuance/logout API (revocation verified at DB).
4. HMAC key provisioning/rotation automation (manual `auth_keys` row tested).
5. Staging/production secret separation, restore drill.
6. Provider timeout/reconciliation.

### Impersonation results

- App calling legacy `app_transition_order` with superadmin UUID: **denied** (function not app-executable).
- App calling legacy `app_request_refund` with superadmin UUID: **denied**.
- App forging HMAC signature: **rejected** (`AUTH_SIGNATURE_INVALID`).
- App changing store: **rejected** (`AUTH_SESSION_INVALID`).
- App changing actor: **rejected** (`AUTH_SESSION_INVALID`).
- App changing signed context: signature mismatch.
- App reading HMAC keys: **permission denied**.
- App reading sessions/password hashes: **permission denied**.
- App calling verifier/nonce consumer/signing oracle: **permission denied/no function**.
- Valid signed action: history and refund `requested_by` use verified actor.
- Expired/revoked contexts: rejected.
- Replay same request: returns stored response; different payload: conflict.

### Migration concurrency

Two independent runners: both exited 0, one slow migration row, no duplicates. Crash test killed the first runner while holding the advisory lock; recovery runner applied once. **PASS**.

## 8. Verdict

**NOT READY** for staging/production.

The DB signed-auth layer passes 80/80 executed security/migration tests and closes the prior `p_actor` impersonation path. The task is not complete because individual account authentication, rate limiting, session issuance/logout, and key provisioning/rotation automation are backend work that has not been implemented or tested end-to-end.

No production or `main` changes were made.
