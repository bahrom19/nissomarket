# NISSOMARKET — PHASE 1: POSTGRESQL VALIDATION REPORT

Status: **validation executed** on a disposable database. This is not a production migration, application implementation or deployment.

Final verdict: **FAIL** — core schema and concurrency protocols passed, but required migration/rollback and application-level transition/idempotency checks are missing or failed. See §G and §H.

## A. Environment

| Item | Value |
|---|---|
| Date/time | 2026-12-11, 11:00 UTC (recorded during run) |
| Server | PostgreSQL **16.15**, `aarch64-unknown-linux-musl`, Alpine |
| Client | `psql` 19.0 (libpq) |
| Container | `postgres:16-alpine`, disposable Docker container `nissomarket-validation` |
| Database | `nissomarket_validation` (disposable) |
| Encoding | UTF8 |
| Time zone | UTC during validation |
| Extensions | `pgcrypto` **1.3**, `pg_trgm` **1.6** |
| Production access | None. No Railway connection, no production database, no production files, no secrets logged. |

Reproduction shape (password intentionally omitted):

```bash
docker run -d --name nissomarket-validation \
  -e POSTGRES_PASSWORD='<disposable-only>' \
  -e POSTGRES_DB=nissomarket_validation \
  -e TZ=UTC -p 127.0.0.1:55432:5432 postgres:16-alpine

PGPASSWORD='<disposable-only>' PGHOST=127.0.0.1 PGPORT=55432 \
  PGUSER=postgres PGDATABASE=nissomarket_validation \
  validation/postgres/run_validation.sh
```

The validation-only SQL and test harness are in [`validation/postgres/`](../validation/postgres/). They are not production application code.

### Important limitation: no migration set existed

At the start of validation, the repository contained architecture documents but **no SQL migration files and no migration runner**. The DDL in `validation/postgres/migrations/` was reconstructed from `docs/DATABASE-SCHEMA.md` solely to exercise the documented schema and constraints. It is not an approved production migration set, and the result cannot be presented as validation of a real migration implementation.

## B. Migration results

Twelve validation migrations were applied in the documented order against a clean schema:

| Order | File | Result |
|---|---|---|
| 1 | `0001_extensions.sql` | PASS |
| 2 | `0002_stores.sql` | PASS |
| 3 | `0003_identity.sql` | PASS |
| 4 | `0004_customers.sql` | PASS |
| 5 | `0005_catalog.sql` | PASS |
| 6 | `0006_orders_core.sql` | PASS |
| 7 | `0007_inventory.sql` | PASS |
| 8 | `0008_payments_refunds.sql` | PASS |
| 9 | `0009_promotions_audit_integration.sql` | PASS |
| 10 | `0010_indexes_triggers.sql` | PASS |
| 11 | `0011_seed_roles_store.sql` | PASS |
| 12 | `0012_seed_categories.sql` | PASS |

`schema_migrations` recorded all 12 versions and checksums during the runner-based run. A clean schema reset followed by all 12 migrations produced a stable normalized schema hash:

```
d86e220d67ddf020f3333ed2012b815ac744da0a6a0bde4ef8a8f383a27d9f5e
```

The hash excludes `pg_dump`’s random `\restrict`/`\unrestrict` tokens, which differ even when the schema is identical. Two independent clean runs matched exactly.

Seed results:

- 1 store (`satpayev`)
- 16 categories
- 32 category translations (RU + KZ)
- 5 roles
- 29 permissions
- Role/permission mappings applied

## C. Schema verification

Clean-schema inspection (excluding test metadata):

| Object | Count / result |
|---|---|
| Application tables | **34** |
| Total public tables incl. `schema_migrations` | 35 |
| Foreign keys | 65 |
| CHECK constraints | 91 |
| UNIQUE constraints | 31 |
| PRIMARY KEY constraints | 35 |
| Indexes | 121 |
| Non-internal triggers | 12 |
| `inventory` table | **absent** |
| `store_inventory` table | present, authoritative |

All 34 documented tables exist. No documented table is missing. The only extra public table is validation metadata `schema_migrations` (plus the test harness table in the test database, not in the clean schema).

Key required indexes verified present:

- `product_translations_search_idx` (GIN `pg_trgm`)
- `product_variants_store_sku_idx`
- `orders_store_status_placed_idx`
- `inventory_movements_store_variant_created_idx`
- `stock_reservations_status_expires_idx`
- `products_store_legacy_unique` (partial)
- `product_images_one_primary` (partial)
- `payments_idempotency_unique` (partial)
- `refunds_provider_reference_unique` (partial)

Relationship verification:

- Composite FKs for product/category/store, variant/product/store, order item/order/product/variant, reservation/order/item/variant, payment/order, refund/payment/order and refund item/refund/order item were created successfully.
- Cross-store product, variant, order item, reservation, movement and refund inserts were rejected with SQLSTATE `23503`.
- Duplicate SKU within a store was rejected (`23505`); the same SKU in another store was accepted, matching the documented `UNIQUE(store_id, sku)` rule.
- Deleting a product/category/customer/payment referenced by dependent records was rejected (`23503`).

### Validation-only DDL additions / deviations

The reconstructed validation DDL added a few guards to exercise documented intent; these must be reviewed before production:

- `idempotency_keys.order_id` has a composite FK to `orders`. The schema document lists the column but does not require this FK.
- `orders.public_token_hash` has a minimum-length check in addition to the documented pair check.
- `stock_reservations.expires_at > created_at` is enforced; the document describes expiry but not this explicit check.
- `inventory_movements` requires a reason for `adjustment`/`waste`; the document says reason is required, but did not specify the exact check.
- `order_items.line_no > 0` is enforced.

These are validation implementation choices, not silently adopted architectural decisions.

## D. Concurrency tests

### D.1 Last-item checkout

The documented transaction algorithm was implemented in a **validation-only PL/pgSQL function** (`validation_checkout`) because the repository contains no checkout service. The function locks `store_inventory`, computes `on_hand - reserved - safety_stock`, reserves one unit, creates the order/order item/reservation and a reservation movement, and commits.

Scenario:

- Each variant had `on_hand = 1`, `reserved = 0`, `safety_stock = 0`.
- Two independent `psql` sessions called the function with different order numbers/idempotency keys.
- Session A held the row lock for 2 seconds; Session B started 0.4 seconds later.
- Repeated 3 times with distinct variants.

Result:

| Race | Session A | Session B | Final stock / records |
|---|---|---|---|
| 1 | success | `OUT_OF_STOCK` (exit 1) | `on_hand=1`, `reserved=1`, 1 order, 1 reservation, 1 movement |
| 2 | success | `OUT_OF_STOCK` (exit 1) | same |
| 3 | success | `OUT_OF_STOCK` (exit 1) | same |

**Checkout concurrency: PASS (3/3).** No negative stock, no duplicate reservation, no duplicate movement, no partial reservation after the rejected transaction.

### D.2 Refund approval

The documented refund rules at validation time were implemented in a **validation-only** function (`validation_approve_refund`). It locks the refund row and the payment row, sums `approved`/`processing`/`succeeded` refunds, rejects overpayment, and writes status history/audit. After validation, the architecture was tightened so `requested` also reserves balance; the historical harness did not test that newer rule (see §I).

Scenario:

- Payment 100 000 tiyn, status `paid`.
- Two requested refunds of 60 000 each.
- Two sessions approve concurrently; the first holds the payment lock for 2 seconds.
- A repeat approval of the already approved refund was executed.

Result:

- First approval succeeded; second received `REFUND_EXCEEDS_PAYMENT`.
- One refund `approved`, one still `requested`.
- Approved total: 60 000; payment remains `paid`, amount unchanged at 100 000.
- Exactly one refund status-history row for the approved refund; none for the rejected one.
- Repeat approval returned `REFUND_ALREADY_PROCESSED`; no duplicate history or financial row.

**Refund concurrency: PASS (2/2 checks).** This validates the test harness protocol, not an application service.

### D.3 Idempotency limitation

The database rejects duplicate refund/order/payment idempotency keys (`23505`), which is necessary. The documented behavior of returning the original successful response for a retried request was **not validated**, because no application idempotency service exists. The schema alone cannot prove that behavior.

## E. Integrity tests

A PL/pgSQL harness recorded 42 negative/positive tests. **All 42 passed.**

Coverage included:

- Cross-store product/category relationships.
- Variant product/store mismatch.
- Duplicate SKU within a store; same SKU in another store accepted.
- Duplicate product legacy ID.
- Category parent from another store.
- Duplicate category translation slug.
- Second primary product image.
- Negative product price.
- Invalid sale unit.
- Order item/product/variant/store mismatch.
- Duplicate reservation per order item.
- Reservation store mismatch.
- Inventory movement store mismatch.
- Negative `on_hand`.
- `reserved > on_hand`.
- Invalid reservation status and expiry-before-creation.
- Refund order/payment mismatch.
- Refund amount ≤ 0.
- Invalid payment/refund status values.
- Duplicate refund idempotency key.
- Duplicate payment provider reference.
- Guest-token hash/expiry pair.
- Duplicate order idempotency key.
- Invalid order status value.
- Order total mismatch.
- Negative payment amount.
- Zero order-item quantity and zero inventory movement delta.
- Negative order-item unit price.
- Duplicate payment idempotency key.
- Invalid privacy-request status.
- Append-only protection for `inventory_movements` and `audit_logs` (UPDATE/DELETE rejected with `55000`).
- Deletion constraints for product, category, customer and payment.

### E.1 Transition and over-refund findings (failed)

These required behavior probes were executed in transactions and rolled back:

| Probe | Actual database behavior | Expected by docs/app contract |
|---|---|---|
| `orders.status`: `pending → completed` | **allowed** | should require the documented transition/service |
| `payments.status`: `paid → refunded` | **allowed** | should require refund records/status service |
| `refunds.status`: `requested → succeeded` | **allowed** | should require approval/processing steps |
| Two 60 000 refunds marked `succeeded` on a 100 000 payment | **allowed; total 120 000** | must be rejected by service transaction |
| `order_items.quantity` update after creation | **allowed** | document calls order items immutable snapshots |

The schema constrains status **values**, but does not enforce transitions or cross-row refund sums. The documents assign those rules to the service. Because no service exists, the required application-level behavior is unverified. If database-level enforcement is required, triggers/constraints or an approved service must be added.

### E.2 KZT precision

`1 KZT = 100 tiyn` was checked:

```
1290 × 100 = 129000
990 × 100 = 99000
20000 × 100 = 2000000
```

All values were integer/`bigint`; no floating-point arithmetic was used in DDL. The actual `products.json → PostgreSQL` conversion was **not executed**; only arithmetic and schema types were checked.

## F. Rollback and repeatability

| Check | Result |
|---|---|
| Fresh migration run | PASS |
| Clean schema reset + reapply | PASS; identical normalized hash |
| Failure recovery (DDL + `1/0` in one transaction) | PASS; probe table absent, no migration row |
| Repeated migration execution with the validation runner | Clean runs pass; **skip/idempotent re-run behavior was not tested**; no production runner exists |
| **Documented rollback/down migrations** | **BLOCKED: no down migration files exist** |
| Migration runner in production | **BLOCKED: no production runner/CI exists** |

`DROP SCHEMA public CASCADE; CREATE SCHEMA public;` was used only as a disposable reset. It is **not** a migration rollback and must not be treated as one.

## G. Defects

| # | Severity | Defect | Reproduction | Recommended correction |
|---|---|---|---|---|
| 1 | **High** | No SQL migration set, down migrations or production migration runner exists in the repository. Validation used reconstructed DDL. | Inspect repo; only docs existed before validation. | Author/review versioned migrations, down migrations, checksums, runner and CI gate. Do not treat `validation/postgres/migrations` as production. |
| 2 | **High** | No checkout/refund application service exists; concurrency was tested with validation-only PL/pgSQL harnesses. Idempotent response replay is unverified. | Compare `js/app.js` and `server.js`: no server order/refund transaction. | Implement the service transaction and integration tests against this schema; test same-key replay and conflict. |
| 3 | **High** | Database allows invalid order/payment/refund status transitions. | `BEGIN; UPDATE orders SET status='completed' ...; ROLLBACK;` succeeds. | Implement a DB transition trigger or prove service-only enforcement with integration tests. |
| 4 | **High** | Database allows refunds whose successful total exceeds the payment; no declarative sum constraint. | Mark two 60 000 refunds succeeded on a 100 000 payment; sum is 120 000. | Enforce with a transaction/lock in the service; add trigger or materialized balance if DB enforcement is required. Add regression tests. |
| 5 | **Medium** | `order_items` is mutable despite being described as an immutable snapshot. | `UPDATE order_items SET quantity=999 ...` succeeds. | Add immutability trigger/privileges or revise the document to mark it service-enforced. |
| 6 | **Medium** | Guest-token raw-format/hash-generation behavior is not enforced by the schema; only the hash/expiry pair and minimum length are checked. | Insert a non-hash 32+ character string; schema accepts it. | Application must generate 256-bit CSPRNG and hash; add service tests. |
| 7 | **Medium** | No migration down path and no production migration tracking/runner. | No `*down*` files; only validation runner. | Add reversible migrations and a tested runner with checksum/skip policy. |
| 8 | **Blocked** | Stockflow API does not exist; only documentation assumptions were checked. | No endpoint/credentials/contract. | Do not enable integration; finalize contract and mock/server tests first. |
| 9 | **Low** | Validation DDL added a few guards not explicitly in the schema document (idempotency order FK, token length, reservation expiry check). | Compare `validation/postgres/migrations` with `DATABASE-SCHEMA.md`. | Decide whether to adopt; document in schema if accepted. |
| 10 | **Out of scope** | Railway volume/backup behavior was not touched or validated. | Not applicable to this disposable DB. | Validate separately; see `BACKUP-AND-RECOVERY.md`. |

No **Critical** defect was found in the reconstructed DDL itself. The High defects are integration/migration blockers, not necessarily DDL syntax failures.

## H. Test summary and final verdict

### Counts

| Category | Executed | Pass | Fail | Blocked |
|---|---:|---:|---:|---:|
| Constraint/append-only/integrity tests | 42 | 42 | 0 | 0 |
| Last-item checkout races | 3 | 3 | 0 | 0 |
| Refund concurrency/repeat checks | 2 | 2 | 0 | 0 |
| Clean migration/repeatability checks | 1 | 1 | 0 | 0 |
| Failure recovery | 1 | 1 | 0 | 0 |
| Schema/extension verification | 1 | 1 | 0 | 0 |
| KZT precision check | 1 | 1 | 0 | 0 |
| Transition/over-refund probes | 4 | 0 | 4 | 0 |
| Order-item immutability probe | 1 | 0 | 1 | 0 |
| Rollback/down migration test | 1 | 0 | 0 | 1 |
| Stockflow real integration | 1 | 0 | 0 | 1 |
| **Total** | **58** | **51** | **5** | **2** |

Twelve migration executions were also performed successfully.

### Final verdict

**FAIL**

The reconstructed schema creates successfully, constraints behave correctly, and the last-item and refund concurrency protocols pass under the validation harness. However:

- the repository has no real migration set or down migrations;
- no application checkout/refund/idempotency service was validated;
- database-level status-transition and over-refund protections fail when exercised directly;
- rollback and real Stockflow integration are blocked.

Therefore the architecture is **not ready for staging implementation** as-is. It is a useful validated blueprint, but not a production-ready migration/service package.

### Exact next steps

1. Author and review real versioned up/down migrations and a production migration runner.
2. Implement the checkout/refund service transactions and idempotency behavior; run the same concurrency tests against the service.
3. Either add DB transition/refund-sum enforcement or explicitly document that only the service enforces it and add integration tests proving it.
4. Add an order-item immutability mechanism or update the “immutable” claim.
5. Add automated migration rollback/clean-run CI using the validation plan.
6. Confirm Stockflow’s contract and test against a mock/real API before enabling allocation mode.
7. Re-run this suite on the production-equivalent PostgreSQL version and record the results before any cutover.

## Appendix: evidence files

- `validation/postgres/results/0001_extensions.log` … `0012_seed_categories.log`
- `validation/postgres/results/20_constraints.log` (42 tests)
- `validation/postgres/results/checkout/race-*.log`
- `validation/postgres/results/refund/refund-*.log`
- Disposable database name: `nissomarket_validation` (not production)

## I. Post-validation remediation (documentation only)

This section was added after the validation run. It does not change the historical test results above. The validation remains **FAIL** because no new application/migration code was implemented or re-tested.

### Resolved in architecture documents

| Finding | Resolution | Status |
|---|---|---|
| Refund over-reservation (#4) | One authoritative refundable-balance rule: `requested`/`approved`/`processing` reserve; `succeeded` consumes; `failed`/`cancelled` release. Payment row lock; no release on provider timeout. See `DATABASE-SCHEMA.md` §8.10, `ORDER-FLOW.md` §9, `ARCHITECTURE-DECISIONS.md` D10. | Design resolved; implementation pending |
| Status transitions bypassed by SQL (#3) | Hybrid enforcement selected: service validation + restricted app role + SECURITY DEFINER transition functions + triggers/history. See `ARCHITECTURE-DECISIONS.md` D11 and `DATABASE-SCHEMA.md` §9.6. | Design resolved; implementation pending |
| Mutable `order_items` (#5) | Append-only `order_items`; immutable order snapshots; corrections via cancellation/return + new order. See D12 and `DATABASE-SCHEMA.md` §9.6.2. | Design resolved; implementation pending |
| Missing production migration system (#1) | Versioned, checksummed, advisory-locked, forward-only-by-default migration architecture with CI/staging procedure. See `DATA-MIGRATION-PLAN.md` §8.1 and D13. | Design resolved; real migrations still missing |
| Missing service contracts (#2) | `CheckoutService`/`RefundService` interfaces, transaction boundaries and error codes added to `ORDER-FLOW.md` §4.5/§9.6. | Design resolved; implementation pending |
| Idempotency ambiguity (#6) | Persisted idempotency contract with state/hash/response, same-key replay, conflict, retention and cleanup. See `API-DESIGN.md` §3.5 and D14. | Design resolved; implementation pending |
| Missing test plan | Added `IMPLEMENTATION-INTEGRATION-TEST-PLAN.md`. | Plan added; tests not executed |
| Stockflow uncertainty (#8) | Stockflow remains disabled; mock-only contract and offline behavior retained. | Blocked pending contract |

### Still unresolved

- The repository still has no approved production up/down migrations or production runner.
- No application checkout/refund service, transition functions/triggers, restricted roles or idempotency implementation exists.
- The validation-only harness has not been replaced by service-level integration tests.
- Real payment/QR provider and Stockflow APIs are unavailable.
- Owner approvals listed in `IMPLEMENTATION-READINESS-REPORT.md` are outstanding.
- The architecture is **not** ready for staging until the above are implemented and revalidated.

The next validation run must target the real migrations and service implementation, not `validation/postgres/migrations/`.
