# NISSOMARKET — PHASE 2: IMPLEMENTATION INTEGRATION TEST PLAN

Status: **plan only**. No application service, migration runner, real payment provider or Stockflow connection exists yet. Tests in this document are not executed unless explicitly marked as already executed in `POSTGRESQL-VALIDATION-REPORT.md`.

This plan validates the contracts defined in:

- `DATABASE-SCHEMA.md` (§8.10 refund accounting, §9.6 transitions/snapshots)
- `ORDER-FLOW.md` (§4.5 checkout service, §9 payments/refunds)
- `API-DESIGN.md` (§3.5 idempotency, §5.7 refunds)
- `ARCHITECTURE-DECISIONS.md` (D10–D14)

## 1. Test environment

| Item | Requirement |
|---|---|
| PostgreSQL | 16.x, disposable database per run |
| Application | Staging-equivalent service build, test feature flags |
| DB roles | separate `nissomarket_app` (restricted) and `nissomarket_migration` (owner) |
| Provider | local mock payment/QR provider; no real money |
| Stockflow | local mock only; `STOCKFLOW_ENABLED=false` |
| Sessions | at least two independent DB connections for concurrency tests |
| Clock | UTC; test-controlled clock where possible |
| Data | synthetic fixtures only; no production PII |
| Isolation | no Railway, no production database, no production credentials |

Each test records: test ID, migration version, service version, fixture IDs, SQL/HTTP requests, DB snapshots, pass/fail, failure reason.

## 2. Fixtures

Use deterministic UUIDs (validation style) for:

- Store `satpayev`, 16 categories, 5 roles, 29 permissions.
- Staff users: owner, manager, fulfillment, support.
- Customer with phone/consent.
- Product + variant with `on_hand`/`reserved`/`safety_stock`.
- Order, order items, payment, requested refunds.
- Mock provider state (pending/paid/refunded/timeout).
- Outbox and idempotency rows.

Fixture rules:

- Reset the disposable database between test groups, or use unique variant/order IDs.
- Do not delete `audit_logs`/`inventory_movements` in a way that hides the test; use a fresh database.
- Each concurrency test uses its own inventory row.
- No real customer phone/address; use documented synthetic values.

## 3. Independent-session harness

- Session A and Session B are separate `psql`/service connections with separate transactions.
- A “hold” hook sleeps after acquiring the lock (e.g. `pg_sleep(2)`) to force overlap.
- The harness records lock waits, SQLSTATE, HTTP status and final rows.
- A test fails if both sessions succeed when only one should, or if the loser leaves a reservation/refund/order row.

## 4. Checkout tests

### CHK-01 — Last item, two sessions

- Fixture: variant `on_hand=1`, `reserved=0`, `safety=0`.
- Both sessions submit a valid checkout for quantity 1 with different idempotency keys.
- Expected: exactly one `201`; one `OUT_OF_STOCK` (409); one order/item/reservation/movement; `on_hand=1`, `reserved=1`, available 0.
- Failure: both succeed, negative stock, duplicate order/reservation, partial rollback.

### CHK-02 — Idempotent retry

- Same key and same payload submitted twice, including after a simulated timeout.
- Expected: same order number, one order/reservation/movement; response identical.
- Failure: second order/reservation, different response.

### CHK-03 — Same key, different payload

- Same key, changed quantity/address.
- Expected: `409 IDEMPOTENCY_CONFLICT`; original order unchanged.
- Failure: second order or silent overwrite.

### CHK-04 — Client price tampering

- Request includes a forged price/subtotal field.
- Expected: ignored/rejected; server price used; totals match DB.
- Failure: client price accepted.

### CHK-05 — Transaction rollback

- Force failure after inventory reservation (e.g. invalid order item insert or injected error).
- Expected: no order, no reservation, no movement, no payment, no outbox; reserved unchanged.
- Failure: partial rows/stock hold.

### CHK-06 — Deterministic lock order

- Two carts with multiple variants in different order.
- Expected: both lock variants by ascending ID; no deadlock; both succeed or one cleanly fails.
- Failure: deadlock/partial reservation.

## 5. Refund tests

Authoritative rule: `requested`, `approved`, `processing` reserve; `succeeded` consumes; `failed`/`cancelled` release. Payment row is locked first.

### REF-01 — Two simultaneous approvals

- Payment 100 000; two requested refunds 60 000.
- Both sessions approve simultaneously (Session A holds payment lock for 2s).
- Expected: one `approved`, one rejected `REFUND_EXCEEDS_PAYMENT`; one history row; payment remains `paid`; approved total 60 000.
- Failure: both approved, total 120 000, duplicate history.

### REF-02 — Multiple partial refunds

- Payment 100 000; refunds 30 000, 30 000, then 40 000.
- Expected: all three can reserve/approve/succeed in sequence; total 100 000; payment `refunded`; no fourth refund >0.
- Failure: over/under count, payment status wrong.

### REF-03 — Failed refund releases balance

- Payment 100 000; refund 60 000 reaches `processing`; provider reports definitive failure → `failed`.
- Expected: reserved balance released; a new 60 000 refund can be requested/approved; original remains failed.
- Failure: failed still reserves, or retry creates duplicate while old remains reserved.

### REF-04 — Cancelled refund releases balance

- Requested/approved 60 000 cancelled before provider dispatch.
- Expected: released; new 60 000 allowed; history/audit present.
- Failure: balance still reserved; cancel after provider success allowed (must be rejected).

### REF-05 — Provider timeout then retry

- Process a 60 000 refund; mock provider times out.
- Expected: refund stays `processing`; balance stays reserved; retry uses same `provider_idempotency_key`; provider dedupes; only one success/financial row.
- Failure: refund marked failed and balance released, second refund created, duplicate provider payout.

### REF-06 — Duplicate webhook delivery

- Same provider success webhook delivered twice.
- Expected: first moves `processing→succeeded`; second is a no-op; one status history/audit; no duplicate refund/movement.
- Failure: double success/history or payment status corruption.

### REF-07 — Refund exceeds payment

- Payment 100 000; request 100 001 or a second 60 000 after 60 000 reserved.
- Expected: `422 REFUND_EXCEEDS_PAYMENT`; no refund row.
- Failure: over-refund row/reserved total > payment.

### REF-08 — Provider definitive failure

- Provider returns a definitive failure; `processing→failed`; release.
- Expected: one failure history/audit; retry/new refund allowed; old failed not reused.
- Failure: failure without release, or failure after success.

### REF-09 — Reconciliation

- Local `processing`; provider says succeeded; stale local failure; duplicate event.
- Expected: reconcile sets `succeeded` only with valid transition; recomputes payment status; alerts on ambiguity; no duplicate.
- Failure: silent overwrite/duplicate.

## 6. Status transition matrix tests

### STA-01 — Orders

Allowed: `pending→confirmed|cancelled|expired(system)`, `confirmed→preparing|cancelled`, `preparing→ready|cancelled`, `ready→out_for_delivery|completed(pickup)|cancelled`, `out_for_delivery→completed|cancelled`.
Rejected: `pending→completed`, `completed→pending`, `cancelled→confirmed`, any terminal→non-terminal.
Expected: allowed writes one `order_status_history`; rejected returns `409 INVALID_TRANSITION`; direct service-role status update is denied.

### STA-02 — Payments

Allowed: `pending→authorized|paid|failed|cancelled`, `authorized→paid|failed|cancelled`, `paid→partially_refunded|refunded`, `partially_refunded→partially_refunded|refunded`.
Rejected: `pending→refunded`, `failed→paid`, `refunded→paid`.
Expected: one `payment_status_history`; refund-driven transitions only.

### STA-03 — Refunds

Allowed: `requested→approved|cancelled`, `approved→processing|cancelled`, `processing→succeeded|failed`.
Rejected: `requested→succeeded`, `succeeded→processing`, `failed→succeeded`, `cancelled→approved`.
Expected: one `refund_status_history`; direct status update denied.

### STA-04 — Reservations

Allowed: `active→released|consumed|expired`; terminal states otherwise.
Rejected: `released→active`, `consumed→active`, `expired→consumed`.
Expected: movement/audit record; stock counters remain consistent.

### STA-05 — Atomic history

- Inject failure after status update but before history insert (test hook).
- Expected: transaction rollback; status unchanged; no history.
- Failure: status changed without history.

## 7. Immutability tests

### IMM-01 — `order_items` update/delete

- App role attempts `UPDATE order_items SET quantity=...` and `DELETE`.
- Expected: permission denied/trigger rejection; row unchanged.
- Failure: mutation succeeds.

### IMM-02 — Order snapshot fields

- Attempt update of customer/address/price/total.
- Expected: rejected; allowed fields only status/timestamps/reason/version.
- Failure: snapshot mutates.

### IMM-03 — Corrections

- Cancel/return an item and create a new order; refund references original `order_item_id`.
- Expected: original item unchanged; new order/item IDs; refund item FK valid.
- Failure: editing original item.

## 8. Idempotency tests

### IDM-01 — Same key, same payload

- Repeat checkout/payment/refund request.
- Expected: same status/body/resource; no new rows.

### IDM-02 — Same key, different payload

- Expected: `409 IDEMPOTENCY_CONFLICT`; no side effect.

### IDM-03 — Concurrent same key

- Two simultaneous requests.
- Expected: one effect; second waits and replays; no duplicate.

### IDM-04 — Persistence/restart

- Kill/restart service between request and retry.
- Expected: stored response replays; no duplicate.

### IDM-05 — Expiry/cleanup

- Expired key older than 7 days.
- Expected: cleanup removes it; a new use is a new request; expired in-flight key is not deleted.

## 9. Inventory, cancellation and outbox

### INV-01 — Reservation expiry

- Pending order passes `reserved_until`; worker runs with `SKIP LOCKED`.
- Expected: `active→expired`, reserved released once, order `expired`, movement once.

### INV-02 — Cancellation before deduction

- Expected: reservation released; `cancelled`; no sale movement.

### INV-03 — Cancellation after deduction

- Expected: return movement + explicit return/refund; no silent `on_hand` increment.

### OUT-01 — Outbox retry

- Worker fails transiently then succeeds.
- Expected: at-least-once delivery, idempotent consumer, `done`; no duplicate business effect.

### OUT-02 — Dead letter/replay

- Exhaust retries; event `dead`; replay with audit.
- Expected: operator can replay; no duplicate order/refund.

## 10. Security and authorization

- SEC-01: Staff without `refunds.approve` gets 403.
- SEC-02: Cross-store access gets 404/403; no data leak.
- SEC-03: CSRF missing/invalid on mutation gets 403.
- SEC-04: Rate limits for checkout/refund/login.
- SEC-05: App DB role cannot update status columns or mutate `order_items` directly.
- SEC-06: Audit/history rows record actor/request ID; no PII in logs.
- SEC-07: Guest order lookup without token gets 404/403; token hash only.
- SEC-08: Provider webhook signature/replay rejected when invalid.

## 11. Test result criteria

Each test records expected/actual. A test fails if any invariant or atomicity requirement is violated. A suite PASS requires:

- 0 failed critical/high tests;
- no duplicate financial/stock records in negative tests;
- all allowed transitions produce exactly one history row;
- all rejected transitions leave state/history unchanged;
- no direct status/order-item mutation path for the app role;
- idempotent replay returns the original result.

## 12. Execution order

1. Schema + migration clean run.
2. Fixtures + role/privilege checks.
3. Status matrix/immutability.
4. Checkout/idempotency.
5. Refund accounting/idempotency/provider mocks.
6. Inventory expiry/cancellation/outbox.
7. Security/auth.
8. Reconciliation/load.

No production or real-provider testing is part of this plan. Stockflow remains a mock-only boundary.
