# NISSOMARKET — POSTGRESQL FOUNDATION IMPLEMENTATION REPORT

Status: **Phase 1/2 database foundation implemented and tested on disposable PostgreSQL 16.15**. This is not a staging or production readiness claim. The production app, `main`, Railway and production data remain untouched.

## 1. What was actually implemented

| Component | Status |
|---|---|
| Production migration directory | `migrations/` with 28 timestamped migrations |
| Migration runner | `scripts/migrate.sh` |
| Migration metadata | `schema_migrations` with version/name/checksum/applied_by |
| Advisory lock | `pg_advisory_lock(hashtext('nissomarket:migrations'))` |
| Checksums | SHA-256 verified on every applied migration |
| Database roles | `nissomarket_owner`, `nissomarket_migrator`, `nissomarket_migrator_login`, `nissomarket_app` |
| Status functions | Orders, payments, refunds, reservations |
| Status triggers | Matrix enforcement, history/audit |
| Immutable order lines | `order_items` update/delete blocked |
| Order snapshot protection | Customer/address/price/total/idempotency fields immutable |
| Refund balance guard | Payment row lock + reserved/consumed status set |
| Refund service functions | Request, transition, refundable balance |
| Idempotency functions | Begin/complete/cleanup with 7-day retention |
| Role restrictions | App no direct status/order-item updates; no migration metadata access |

No production application code or dependencies were changed.

## 2. Files created / changed

Created:

- `migrations/20261211170000__extensions_metadata_roles.sql`
- `migrations/20261211170100__stores.sql`
- `migrations/20261211170200__identity.sql`
- `migrations/20261211170300__customers.sql`
- `migrations/20261211170400__catalog.sql`
- `migrations/20261211170500__orders_core.sql`
- `migrations/20261211170600__inventory.sql`
- `migrations/20261211170700__payments_refunds.sql`
- `migrations/20261211170800__promotions_audit_integration.sql`
- `migrations/20261211170900__indexes_triggers.sql`
- `migrations/20261211171000__seed_reference.sql`
- `migrations/20261211171010__seed_categories.sql`
- `migrations/20261211171100__status_transition_security.sql`
- `migrations/20261211171200__refund_accounting_security.sql`
- `migrations/20261211171300__idempotency_and_privileges.sql`
- `migrations/20261211171400__security_hardening.sql`
- `migrations/20261211171500__least_privilege_app.sql`
- `migrations/20261211171600__signed_auth_context.sql`
- `migrations/20261211171700__argon2id_password_check.sql`
- `migrations/20261211171800__auth_service.sql`
- `migrations/20261211171900__auth_sequence_grants.sql`
- `migrations/20261211171910__allow_auth_service_caller.sql`
- `scripts/migrate.sh`
- `tests/postgres/fixtures.sql`
- `tests/postgres/concurrency_fixtures.sql`
- `tests/postgres/run_security_tests.sh`
- `tests/postgres/run_concurrency.sh`

Updated documentation:

- `docs/IMPLEMENTATION-ROADMAP.md`
- `docs/POSTGRESQL-VALIDATION-PLAN.md`
- `docs/IMPLEMENTATION-READINESS-REPORT.md`

## 3. Migrations applied

All 28 migrations applied successfully on a disposable PostgreSQL 16.15 database (`nissomarket_foundation`, Docker `postgres:16-alpine`). `schema_migrations` records all 28 production versions. The disposable test DB additionally contains two test-only migration rows from concurrency/crash tests.

Production migration names are timestamped and distinct from `validation/postgres/migrations/`. The validation fixtures remain test-only.

## 4. Database roles

| Role | Login | Purpose |
|---|---|---|
| `nissomarket_owner` | no | Owns schema/tables/functions; migration target |
| `nissomarket_migrator` | no | Functional migration role; may `SET ROLE` owner |
| `nissomarket_migrator_login` | yes | Separate login identity; member of `nissomarket_migrator`; provisioning credential external |
| `nissomarket_auth` | no | Auth-service functional role: users/sessions only; no auth_keys |
| `nissomarket_auth_login` | yes | Backend auth-service login; member of `nissomarket_auth` |
| `nissomarket_app` | no | Application role: SELECT and function EXECUTE; no direct operational INSERT/UPDATE/DELETE |

Privilege checks:

- App cannot UPDATE/DELETE `orders` or `order_items`.
- App cannot read `schema_migrations`.
- App cannot INSERT `refunds` directly.
- Owner cannot bypass order-item/order-snapshot immutability triggers.
- Migrator can `SET ROLE nissomarket_owner`.

## 5. Functions/triggers implemented

- `app_assert_caller`, `app_has_permission`
- `order_transition_allowed`, `payment_transition_allowed`, `refund_transition_allowed`, `reservation_transition_allowed`
- `app_transition_order`, `app_transition_payment`, `app_transition_reservation`, `app_transition_refund`
- `app_request_refund`, `app_refundable_balance`
- `app_idempotency_begin`, `app_idempotency_complete`, `app_cleanup_idempotency`
- `orders_before_insert`, `orders_before_status`, `orders_after_status`, `orders_protect_snapshot`
- `payments_before_insert`, `payments_before_status`, `payments_after_status`
- `refunds_balance_guard`, `refunds_before_insert`, `refunds_before_status`, `refunds_after_insert`, `refunds_after_status`
- `reservations_before_status`, `reservations_after_status`
- Immutable triggers on `order_items`, order deletion, inventory movements, audit logs

All SECURITY DEFINER functions use a fixed `search_path = pg_catalog, pg_temp`, schema-qualified objects, owner `nissomarket_owner`, and no `PUBLIC` EXECUTE.

## 6. Test results

Environment: PostgreSQL 16.15, UTF8, disposable Docker database, independent psql sessions. No production connection.

| Category | PASS | FAIL | BLOCKED |
|---|---:|---:|---:|
| Migration foundation (clean install, rerun, checksum mismatch, failed migration, unknown applied version, concurrent runners, crash recovery) | 7 | 0 | 0 |
| Roles/privileges and status transitions (`run_security_tests.sh`) | 31 | 0 | 0 |
| Refund concurrency (`run_concurrency.sh`: request race, approval race, idempotency race) | 3 | 0 | 0 |
| Successful refund/payment status history | 1 | 0 | 0 |
| Migrator role `SET ROLE owner` | 1 | 0 | 0 |
| History/audit presence check | 1 | 0 | 0 |
| **Executed total (foundation)** | **44** | **0** | **0** |

### 6.1 Blocked / not executed

| Test | PASS | FAIL | BLOCKED | Reason |
|---|---:|---:|---:|---|
| Provider timeout/retry | 0 | 0 | 1 | No provider worker/mock |
| Duplicate provider webhook | 0 | 0 | 1 | No webhook endpoint/event dedupe |
| Provider reconciliation | 0 | 0 | 1 | No reconciliation job |
| Checkout/order-creation service | 0 | 0 | 1 | No application service; DB primitives only |
| Inventory reservation expiry worker | 0 | 0 | 1 | No worker |
| Outbox retry/dead-letter worker | 0 | 0 | 1 | No worker |
| Concurrent migration runners | 0 | 0 | 1 | Advisory lock present; contention not tested |
| Real Stockflow mock/contract | 0 | 0 | 1 | Mock contract only; integration disabled |
| **Blocked total** | **0** | **0** | **8** | |

Key verified results:

- Clean install: 28/28 migrations; clean DB bootstrap + login-role runner verified.
- Rerun: no duplicate application.
- Tampered checksum: `MIGRATION_CHECKSUM_MISMATCH`; no migration applied.
- Failed migration: transaction rolled back; no probe table; no metadata row.
- Unknown applied migration version: `UNKNOWN_APPLIED_MIGRATION`; no migrations applied.
- App direct status/order-item updates: permission denied.
- App direct refund insert: permission denied.
- Owner direct order-item update/delete: blocked.
- Owner order snapshot mutation: `IMMUTABLE_ORDER_SNAPSHOT`.
- Order deletion: blocked.
- Invalid order/payment/reservation/refund transitions: rejected.
- Successful transitions: history/audit rows written.
- Two simultaneous 60k refund requests on 100k: one succeeds, one `REFUND_EXCEEDS_PAYMENT`; reserved total 60k.
- Two simultaneous approvals of one refund: one succeeds, one `REFUND_ALREADY_PROCESSED`; one approval history.
- Successful refund: payment `partially_refunded`; payment history written.
- Cancel/failed refund: balance returns to full payment.
- Direct over-refund insert: blocked.
- Same idempotency key/hash replays; different hash conflicts; concurrent same-key request replays completed response; expired cleanup works.

## 7. Still blocked / not implemented

- **Provider timeout/reconciliation:** no real/mock payment provider worker; only status functions. `processing` remains reserved by design, but timeout polling, webhook dedupe and reconciliation jobs are not implemented.
- **Duplicate provider webhook:** no provider webhook endpoint/event table handler; contract only.
- **Checkout service/outbox:** no application checkout service, reservation expiry worker, cancellation/return orchestration or outbox worker. Database primitives exist, service integration does not.
- **Inventory expiry worker:** not implemented.
- **Migration runner concurrent-run lock test:** runner holds a session advisory lock, but two-runner contention was not executed.
- **Down migrations:** not authored; forward-only is the approved default. Irreversible migrations require backup/PITR/forward-fix.
- **Real Stockflow:** disabled; mock contract only.
- **Real payment/QR provider:** unavailable.
- **Production migration application:** not done and not authorized.
- **Railway backup/volume verification:** out of scope and unverified.

## 8. Risks remaining

- The app role cannot set transition context or read HMAC keys; actor binding is enforced through backend signed contexts. Staging/browser E2E and key provisioning remain pending.
- The app role has broad SELECT; fine for a single service but needs review for least privilege.
- Refund provider timeout/reconciliation is the largest financial risk; do not enable real provider refunds until implemented.
- Checkout/order creation is not protected by a service function in this phase; app INSERT is limited but not a full checkout contract.
- Idempotency cleanup must run reliably; expired in-flight rows are not deleted.
- Migration runner is shell/psql based; production packaging and advisory-lock contention still need a deployment test.
- Validation/security tests use synthetic actors and superuser `SET SESSION AUTHORIZATION`; production login/credential separation needs testing.
- The schema includes validation-only assumptions (e.g., all new fields) that must be revalidated with the real service.

## 9. Next stage

1. Implement checkout/order creation service and outbox worker (or explicitly scope it out of Phase 1/2).
2. Implement provider worker, timeout/reconciliation and webhook dedupe; re-run refund lifecycle tests.
3. Add inventory expiry/cancellation/return orchestration.
4. Test migration runner under concurrent runners and staging-like credentials.
5. Run the full integration plan against the service and then update readiness.
6. Keep Stockflow disabled.

Actor binding remains a critical blocker: application functions accept `p_actor` from the caller, and the app role can pass a superadmin UUID. The direct context setter was revoked, but impersonation is not fixed. See `POSTGRESQL-SECURITY-HARDENING-REPORT.md`.

Signed Auth Context (HMAC) is implemented and tested in `SIGNED-AUTH-CONTEXT-IMPLEMENTATION-REPORT.md`; backend individual account/session issuance remains blocked.

No claim is made that the architecture is staging/production ready.
