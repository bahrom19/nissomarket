# NISSOMARKET — PHASE 2: IMPLEMENTATION READINESS REPORT

Status: **architecture remediation documented; not implemented**. This report does not claim staging or production readiness. The historical PostgreSQL validation report remains **FAIL**. Phase 1/2 foundation components are implemented and tested, but service-level staging integration is not.

## 1. Scope

This report resolves the architecture/test-plan gaps identified in [`POSTGRESQL-VALIDATION-REPORT.md`](POSTGRESQL-VALIDATION-REPORT.md) and prepares a safe staging implementation sequence. No application code, database, Railway setting, production migration or Stockflow integration was changed.

## 2. Resolved findings

| Validation finding | Resolution | Where defined | Status |
|---|---|---|---|
| Refund over-reservation / missing authoritative balance | One formula: `remaining = payment.amount - SUM(refunds with requested/approved/processing/succeeded)`. Payment row locked first. `processing` stays reserved through provider timeout. | `DATABASE-SCHEMA.md` §8.10, `ORDER-FLOW.md` §9, D10; `app_request_refund`/`refund_balance_guard` | **DB implemented + tested**; provider worker pending |
| Invalid status transitions allowed by direct SQL | Hybrid: service validation + restricted DB role + `SECURITY DEFINER` transition functions + triggers/history. | D11, `DATABASE-SCHEMA.md` §9.6; `app_transition_*` + triggers | **DB implemented + tested** |
| Mutable `order_items` / snapshot discrepancy | `order_items` append-only; order customer/address/price/total snapshots immutable; corrections via cancellation/return + new order. | D12; immutability triggers/privileges | **DB implemented + tested** |
| No production migration architecture | Versioned/checksummed/advisory-locked/forward-first migration system; irreversible data migrations use backup/forward-fix, not destructive down. | D13, `DATA-MIGRATION-PLAN.md` §8.1; `migrations/`, `scripts/migrate.sh` | **Implemented + tested**; staging credentials pending |
| No checkout/refund service contract | `CheckoutService` and `RefundService` interfaces, transaction boundaries, error codes and provider-worker flow. | `ORDER-FLOW.md` §4.5/§9.6, `API-DESIGN.md` §5.7 | Design resolved; checkout service pending; refund DB functions implemented |
| Idempotency ambiguity | Persisted idempotency row: state/hash/response, same-key replay, different-payload conflict, concurrent wait, 7-day retention. | D14, `API-DESIGN.md` §3.5; `app_idempotency_*` | **DB implemented + tested**; service wiring pending |
| Missing integration test plan | Added `IMPLEMENTATION-INTEGRATION-TEST-PLAN.md` with concurrency, transition, idempotency, refund, outbox, security tests. | Test plan | Plan added; not executed |
| Stockflow uncertainty | Integration disabled; mock-only contract, allocation versioning, replay/offline/reconciliation gates. | `STOCKFLOW-INTEGRATION-PLAN.md` | Blocked pending contract/API |

## 3. Unresolved findings / blockers

1. **Individual backend auth and DB actor binding are implemented for local integration.** HMAC Signed Auth Context, Argon2id login, DB-backed sessions, multi-instance rate limits, CSRF, worker-compatible auth role and Super Admin bootstrap are tested. Remaining blockers are staging secret separation, browser E2E, proxy/IP policy, explicit account-unlock/recovery, key provisioning automation and backup/restore; see `BACKEND-INDIVIDUAL-AUTH-IMPLEMENTATION-REPORT.md`.
2. **No application service implementation.** Checkout/order creation, provider worker, reconciliation and outbox are not implemented. Refund/status/idempotency DB functions exist, but no service invokes them end-to-end.
3. **No real provider or Stockflow.** Provider timeout/retry/webhook/reconciliation and Stockflow mock/contract tests are not executed.
4. **No inventory expiry/cancellation/return orchestration.**
5. **No staging/production migration run.** The 28 production migrations ran only on disposable PostgreSQL; Railway credentials/secrets were not used.
6. **Migration login credential provisioning and real role separation in staging are not tested.**
7. **Railway volume/backup remains unverified.**
8. **Owner/legal approvals outstanding** (see §4).
9. **No production data migration** has been authorized or performed.
10. **The historical validation report remains FAIL.** The foundation tests pass, but they do not constitute staging readiness.

## 4. Architecture decisions requiring owner approval

| # | Decision | Why owner input is required |
|---|---|---|
| 1 | Reserve refundable balance at `requested` (D10) | Business policy: a pending request blocks balance; owner must accept/cancel discipline. |
| 2 | Hybrid status enforcement (D11) and separate app/migration DB roles | Operational/security change; requires role provisioning and migration ownership. |
| 3 | Immutable order snapshots and correction policy (D12) | No order-item edits; corrections via cancellation/return + new order. |
| 4 | Forward-only migrations for irreversible data (D13) | Backup/PITR commitment; destructive down is not promised. |
| 5 | Idempotency retention 7 days (D14) | Storage/abuse trade-off; cleanup policy. |
| 6 | Status transition matrices and approver permissions | Refund approval limits and who may override. |
| 7 | Payment/QR provider, reconciliation owner and refund API | Provider behavior and financial accountability. |
| 8 | Stockflow mock-only boundary; integration remains disabled | No real contract; allocation/offline policy. |
| 9 | Privacy retention/anonymization periods | Legal/regulatory review. |
| 10 | Staging target, migration window and cutover plan | Operational scheduling and risk acceptance. |
| 11 | **Actor binding end-to-end** | HMAC DB verifier is implemented; owner must still approve backend Argon2id login, session issuance/revocation and secret/key provisioning before staging. |

## 5. Required implementation phases

### Phase 0 — Owner sign-off and environment

- Approve D10–D14, DB role model, refund policy and retention.
- Verify Railway volume/backups separately.
- Prepare disposable staging PostgreSQL and mock provider/Stockflow.
- Exit: signed decisions and a tested restore.

### Phase 1 — Real migration system

- Author versioned migrations from the schema (not validation DDL).
- Add checksums, advisory lock, metadata, runner, CI clean run.
- Add down migrations only for safely reversible changes; document irreversible ones.
- Exit: clean CI run twice with identical schema hash; failure recovery tested.

### Phase 2 — Roles, transitions and immutability

- Add app/migration/read-only roles.
- Add transition functions/triggers and history/audit atomicity.
- Add `order_items`/order snapshot immutability enforcement.
- Exit: direct app-role status/item updates rejected; allowed transitions write one history row.

### Phase 3 — Checkout and idempotency

- Implement `CheckoutService` with server pricing, deterministic locks, reservations, snapshots, payments, outbox.
- Implement persisted idempotency replay/conflict.
- Exit: last-item race, rollback, price tamper and same-key tests pass.

### Phase 4 — Refund accounting and provider worker

- Implement refund request/approve/process/cancel with payment lock and reserved-balance rule.
- Implement provider worker, idempotency key, timeout/retry, webhook dedupe, reconciliation.
- Exit: concurrent approvals, partial/failed/cancelled, timeout, duplicate webhook, over-refund tests pass.

### Phase 5 — Integration and operations

- Run `IMPLEMENTATION-INTEGRATION-TEST-PLAN.md` against service.
- Validate outbox retries, expiry, cancellation, authz, audit.
- Add dashboards/alerts for refund/stock/reconciliation.

### Phase 6 — Staging migration and pilot

- Apply real migrations to staging with backup/lock.
- Run smoke tests and controlled orders/refunds.
- Keep Stockflow disabled; use mock provider.
- Exit: staging entry criteria met; owner approves pilot.

## 6. Staging entry criteria

All must be true:

1. Real migrations authored/reviewed; clean apply twice; rollback/forward-fix documented.
2. App/migration/read-only roles provisioned; app cannot bypass status/immutability controls.
3. Checkout/refund/idempotency services implemented.
4. Integration test plan executed with zero critical/high failures.
5. Concurrent checkout/refund tests pass against the real service.
6. Refundable-balance rule verified under concurrent requests/approvals.
7. Provider mock timeout/retry/webhook replay tests pass.
8. Backup/restore drill passed; volume/DB recovery documented.
9. Owner approvals recorded.
10. Stockflow remains disabled/mock-only.
11. No production data or Railway changes without a separate approved cutover plan.

## 7. Production cutover blockers

- No approved production migrations/runner.
- No implemented service or transition/immutability enforcement.
- No passing service-level integration suite.
- No verified production backup/restore and volume procedure.
- Provider/payment reconciliation not operational.
- Privacy/retention not legally approved.
- Real Stockflow not validated; integration must stay disabled.
- Migration window and rollback/forward-fix owner not assigned.

## 8. Recommended next step

Implement **Phase 1 (real migration system)** and **Phase 2 (roles/transitions/immutability)** on staging first, then Phase 3/4 services. Do not promote `validation/postgres/migrations` or enable Stockflow. Re-run `POSTGRESQL-VALIDATION-REPORT` tests and the new integration plan after the real implementation; only then can the validation verdict move beyond FAIL.
