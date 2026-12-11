# NISSOMARKET — PHASE 2: IMPLEMENTATION READINESS REPORT

Status: **architecture remediation documented; not implemented**. This report does not claim staging or production readiness. The PostgreSQL validation run remains **FAIL** until real migrations, services and the mandated tests are implemented and executed.

## 1. Scope

This report resolves the architecture/test-plan gaps identified in [`POSTGRESQL-VALIDATION-REPORT.md`](POSTGRESQL-VALIDATION-REPORT.md) and prepares a safe staging implementation sequence. No application code, database, Railway setting, production migration or Stockflow integration was changed.

## 2. Resolved findings (design level)

| Validation finding | Resolution | Where defined | Status |
|---|---|---|---|
| Refund over-reservation / missing authoritative balance | One formula: `remaining = payment.amount - SUM(refunds with requested/approved/processing/succeeded)`. Payment row locked first. `processing` stays reserved through provider timeout. | `DATABASE-SCHEMA.md` §8.10, `ORDER-FLOW.md` §9, D10 | Design resolved; implementation pending |
| Invalid status transitions allowed by direct SQL | Hybrid: service validation + restricted DB role + `SECURITY DEFINER` transition functions + triggers/history. | D11, `DATABASE-SCHEMA.md` §9.6, `ORDER-FLOW.md` §9.3 | Design resolved; implementation pending |
| Mutable `order_items` / snapshot discrepancy | `order_items` append-only; order customer/address/price/total snapshots immutable; corrections via cancellation/return + new order. | D12, `DATABASE-SCHEMA.md` §9.6.2 | Design resolved; implementation pending |
| No production migration architecture | Versioned/checksummed/advisory-locked/forward-first migration system; irreversible data migrations use backup/forward-fix, not destructive down. | D13, `DATA-MIGRATION-PLAN.md` §8.1 | Design resolved; real migrations still missing |
| No checkout/refund service contract | `CheckoutService` and `RefundService` interfaces, transaction boundaries, error codes and provider-worker flow. | `ORDER-FLOW.md` §4.5/§9.6, `API-DESIGN.md` §5.7 | Design resolved; implementation pending |
| Idempotency ambiguity | Persisted idempotency row: state/hash/response, same-key replay, different-payload conflict, concurrent wait, 7-day retention. | D14, `API-DESIGN.md` §3.5 | Design resolved; implementation pending |
| Missing integration test plan | Added `IMPLEMENTATION-INTEGRATION-TEST-PLAN.md` with concurrency, transition, idempotency, refund, outbox, security tests. | Test plan | Plan added; not executed |
| Stockflow uncertainty | Integration disabled; mock-only contract, allocation versioning, replay/offline/reconciliation gates. | `STOCKFLOW-INTEGRATION-PLAN.md` | Blocked pending contract/API |

## 3. Unresolved findings / blockers

1. **No approved production migrations.** `validation/postgres/migrations/` is reconstructed test DDL and must not be promoted.
2. **No application service implementation.** Checkout, refund, transition functions/triggers, restricted roles, idempotency and reconciliation are not implemented.
3. **No real migration runner/down strategy.** The architecture is documented, but no code/CI exists.
4. **No service-level revalidation.** The prior 58-test run used validation harnesses; it did not test the real service, the new idempotency state columns, `provider_idempotency_key`, transition triggers/functions or immutable-order enforcement.
5. **No real payment/QR provider.** Provider timeout/retry/webhook behavior is contract-only.
6. **Stockflow remains disabled/unavailable.** Mock contract only; no real API validated.
7. **Railway volume/backup remains unverified.** Out of scope for this disposable validation.
8. **Owner/legal approvals outstanding** (see §4).
9. **No production data migration** has been authorized or performed.
10. **The validation report remains FAIL**; remediation is documentation-only.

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
