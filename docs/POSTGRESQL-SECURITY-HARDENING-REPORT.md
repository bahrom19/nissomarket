# NISSOMARKET — POSTGRESQL SECURITY HARDENING REPORT

Status: **security hardening executed on disposable PostgreSQL 16.15**. The migration-role model was fixed; actor binding was a **critical blocker** at that stage. It is now addressed at the DB layer by `SIGNED-AUTH-CONTEXT-IMPLEMENTATION-REPORT.md`; backend account/session work remains. No staging or production claim is made.

## 1. Scope

Audited and hardened the Phase 1/2 PostgreSQL foundation:

- migration runner/roles;
- concurrent migrations;
- actor binding;
- SECURITY DEFINER functions/triggers;
- status transitions and immutable history;
- refund accounting;
- idempotency.

No production app, Railway, production database, `main` or `docs/phase-2-architecture` was modified.

## 2. Findings and fixes

### 2.1 Migration role model — fixed

**Finding:** `nissomarket_migrator` was `NOLOGIN`, but `migrations/README.md` told operators to use it as `PGUSER`. The functional migration role and the login identity were conflated.

**Fix:**

- Added DBA bootstrap `scripts/bootstrap.sh` for one-time role/schema provisioning.
- Functional roles: `nissomarket_owner` (NOLOGIN), `nissomarket_migrator` (NOLOGIN), `nissomarket_app` (NOLOGIN).
- Login identity: `nissomarket_migrator_login` (LOGIN, no password in repo; credential is set externally).
- Membership chain: `nissomarket_migrator_login → nissomarket_migrator → nissomarket_owner`.
- Runner now explicitly executes `SET ROLE nissomarket_migrator; SET ROLE nissomarket_owner;` before touching metadata/tables.
- `scripts/bootstrap.sh` applies the baseline `20261211170000` as DBA, records its checksum, creates the login identity and grants membership.
- Normal migrations run as `nissomarket_migrator_login`, **not superuser**.
- Added `20261211171400__security_hardening.sql` to revoke direct `app_set_transition_context` execution from the app role.
- Docs updated with the real command.

Verified: `schema_migrations.tableowner = nissomarket_owner`; app has no owner/migrator membership; migrator login is not superuser/CREATEROLE.

### 2.2 Concurrent migration runners — tested

Runner uses a session advisory lock. Tested with two independent runners and a 3-second test migration:

- both exited 0;
- exactly one `schema_migrations` row for the slow version;
- second runner waited for the first, then skipped the applied migration.

Crash test: killed the first runner while it held the lock during a 10-second migration. The second runner acquired the lock, applied the migration, and recorded one row. No duplicate/partial schema.

### 2.3 Actor binding — CRITICAL BLOCKER (not fixed)

**Finding:** `app_transition_order`, `app_transition_payment`, `app_transition_refund`, `app_transition_reservation` and `app_request_refund` accept `p_actor` from the caller. Permission is checked against that UUID. An app-role session can pass a superadmin/staff UUID.

Confirmed impersonation tests:

| Test | Result |
|---|---|
| Regular actor without permission | rejected (`FORBIDDEN`) — PASS |
| App transitions order as superadmin | **succeeded** — FAIL |
| App requests refund as superadmin | **succeeded** — FAIL |
| Audit row attributed to forged superadmin | **found** — FAIL |
| Refund row created under forged actor/request | **found** — FAIL |
| App direct `app_set_transition_context` | denied by revocation — PASS |
| App inserts audit directly | denied — PASS |

Revoking direct context-setting is a defense-in-depth improvement, but **does not prove identity**. The vulnerability remains:

- app can choose any actor UUID;
- app can create audit/history entries attributed to another employee;
- app can execute financial refunds under a superadmin actor;
- `p_actor` is not a security boundary.

**Actor binding is a BLOCKER for staging/refund enablement.** Do not claim it is fixed.

### 2.3.1 Options for owner approval

| Option | How identity is proven | Strengths | Threats / costs |
|---|---|---|---|
| Per-staff DB identity | Each staff/session connects with a DB login; actor = `session_user` | Strongest DB-level identity; no caller-supplied actor | Credential/session management, connection pooling, staff offboarding; app must not share one login |
| Signed auth context (HMAC/JWT) | Trusted auth service signs `{actor, store, session, exp}`; SECURITY DEFINER verifies signature and expiry | App DB role cannot forge; short-lived/replay-limited | Key management/rotation; database needs verification secret or public key; replay/clock handling; service compromise |
| Trusted backend session table | Auth service writes a session/actor row; app passes opaque session ID; DB joins it | Central revocation/audit; app cannot choose UUID | Requires separate trusted write path/role; session table security, expiry, replay |
| Current `p_actor` | Caller supplies UUID; DB checks permissions for it | Simple | **Broken:** app can impersonate any actor/superadmin; rejected |

Do not implement a new model without owner approval. The current `p_actor` table row is not a security boundary.

### 2.4 SECURITY DEFINER audit — pass with the actor caveat

All 26 SECURITY DEFINER functions:

- owned by `nissomarket_owner`;
- have `search_path=pg_catalog, pg_temp`;
- use schema-qualified objects;
- have no `PUBLIC` EXECUTE (app grants are explicit);
- app has no direct status/order-item/refund table mutation.

Entry points `app_assert_caller`, `app_has_permission`, transition functions and trigger functions were inspected. The remaining weakness is the trust placed in `p_actor`, not SQL injection or search-path hijacking.

## 3. New tests

Added:

- `tests/postgres/run_actor_tests.sh` — role isolation and impersonation probes.
- `tests/postgres/run_migration_concurrency.sh` — two runners, crash recovery, row-count checks.
- `tests/postgres/actor_fixtures.sql`.
- Sanitized evidence in `tests/postgres/results/`.

Test counts:

| Category | PASS | FAIL | BLOCKED |
|---|---:|---:|---:|
| Migration runner/roles (clean install 17, rerun, checksum, failed, unknown, concurrent, crash, unauthorized login, role attrs) | 9 | 0 | 0 |
| Existing status/refund/idempotency/immutability/role tests | 31 | 0 | 0 |
| Actor isolation (no owner/migrator, no direct context/audit) | 7 | 0 | 0 |
| Impersonation controls (superadmin/order/refund/audit) | 0 | 4 | 0 |
| Refund concurrency (request race, approval race, idempotency race) | 3 | 0 | 0 |
| Successful refund/payment history | 1 | 0 | 0 |
| History/audit presence | 1 | 0 | 0 |
| **Total** | **52** | **4** | **8** |

Blocked (not executed): provider timeout/retry, duplicate provider webhook, provider reconciliation, checkout/outbox service, inventory expiry worker, real Stockflow mock/contract, staging credential separation, staging migration/restore.

## 4. Actual connection/role scheme

DBA bootstrap:

```bash
PGUSER=<provisioning-role-with-CREATEROLE> scripts/bootstrap.sh
```

Normal migrations:

```bash
PGUSER=nissomarket_migrator_login scripts/migrate.sh
```

The runner sets role chain `login → migrator → owner`. `nissomarket_owner`/`nissomarket_migrator` are NOLOGIN. The login role's password/credential is external and never committed. The app role is neither member of owner nor migrator.

The app role has broad SELECT but no direct INSERT/UPDATE/DELETE on operational tables; checkout/outbox functions are not implemented. SELECT/PII minimization still needs review before staging.

## 5. Remaining architectural decisions

1. **Actor binding model (critical):**
   - per-staff DB login identities (strongest, complex connection/credential management);
   - signed auth context verified by the DB (HMAC/JWT; key management, rotation, replay);
   - trusted backend session table/context populated by a separate auth service (requires a trusted write path);
   - current `p_actor` is not acceptable.
2. Provider timeout/retry/reconciliation and webhook dedupe.
3. Checkout/outbox/expiry service integration.
4. Staging migration credential separation and restore drill.
5. Whether app role SELECT/INSERT grants can be narrowed further.

## 6. Verdict

**FAIL / BLOCKED for staging.** Migration roles, concurrency and SECURITY DEFINER configuration are hardened and tested. Actor impersonation is proven and unresolved. Phase 3 must not start until the owner approves and implements an actor-binding mechanism and impersonation tests pass.
