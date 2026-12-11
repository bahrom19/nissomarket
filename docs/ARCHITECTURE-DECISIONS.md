# NISSOMARKET — PHASE 2: ARCHITECTURE DECISIONS

Status: **design record**, revised 2026-12-11. No implementation is authorized by this document.

This file records the decisions that resolve conflicts found in the first documentation draft. The other Phase 2 documents are aligned to these decisions.

## 1. Final decisions

### D1 — One stock authority in the MVP

**Decision:** `store_inventory` is the only mutable stock table in the MVP. It stores `on_hand`, `reserved`, `safety_stock`, `version` and `updated_at` per `(store_id, variant_id)`. `inventory_movements` is an append-only ledger. There is no `inventory` table, no duplicated central stock row, and no dual-write.

**Why:** two mutable stock tables create two sources of truth, make reconciliation ambiguous, and would block a correct checkout transaction. A single row can be locked and checked atomically.

**Future:** a central warehouse adds `stock_locations` and `location_inventory` plus transfers/allocations. `store_inventory` remains the store’s sellable allocation. If it later becomes a read-only projection of location stock, that is a separate approved migration with a rebuild/versioning plan.

### D2 — SKU belongs to the variant, and uniqueness is enforceable

**Decision:** `products` has **no** SKU. Every sellable `product_variants` row has `store_id` and `sku`, with `UNIQUE(store_id, sku)`. The product/variant/store relationship is protected by:

- `products UNIQUE(id, store_id)`;
- `product_variants` composite FK `(product_id, store_id) → products(id, store_id)`;
- `product_variants UNIQUE(id, store_id)`;
- product-category composite FK `(category_id, store_id) → categories(id, store_id)`.

**Why:** the previous draft referenced `UNIQUE(store_id, sku)` on a table that did not have `store_id`; it also allowed a product and its variants to drift across stores. A product-level SKU plus variant SKU would create ambiguous ownership. The variant is the sellable unit, so it owns the SKU.

**API consequence:** product responses expose the default variant’s SKU as `sku`; admin product writes accept `sku` per variant.

### D3 — Stockflow: separate physical ownership from checkout reservation ownership

**Decision:** when Stockflow is introduced:

- **Stockflow owns physical stock** (`on_hand`, receipts, transfers, waste, stocktake).
- **Nissomarket owns checkout reservations** (`store_inventory.reserved`, `stock_reservations`).
- Stockflow grants an **exclusive allocation** (`allocated_to_nissomarket`, monotonic `allocation_version`) to the store.
- Nissomarket’s `store_inventory` is the single authority for **Nissomarket available-to-sell**, limited by that allocation.
- Checkout does not wait for Stockflow. Reservation events are sent asynchronously via the outbox.
- If Stockflow is offline, checkout can continue only within the last confirmed allocation; when exhausted it blocks, unless a separately approved backorder policy exists.
- **No global oversell guarantee is claimed** for asynchronous mode. A global guarantee requires an atomic Stockflow reservation API or a contractually exclusive allocation that no other channel can consume.
- Optional **strong mode**: synchronous Stockflow reservation; fail closed when Stockflow is unavailable. It is a separate mode, not a hidden fallback.

**Why:** the first draft mixed asynchronous stock snapshots with local reservations and implied global oversell prevention. That is not provable. Separating physical ownership from reservation ownership gives one authority per question and an explicit failure mode.

### D4 — Refunds are first-class, separate records

**Decision:** an order may have multiple payments. A refund belongs to exactly one payment, may be partial, and may have multiple records. `refunds`, `refund_items`, `payment_status_history` and `refund_status_history` are separate from `payments`; payments are never overwritten or deleted. Successful refunds cannot exceed the payment amount; the remaining balance is computed and enforced transactionally. Refund provider references and idempotency keys are stored. Every transition is audited.

**Why:** a single `payment_status='refunded'` field cannot represent partial refunds, split payments, provider references or audit history. It also loses the original payment record.

### D5 — Cursor pagination only

**Decision:** all collection endpoints use opaque cursor pagination: `limit`, `cursor`, `next_cursor`, `has_more`, and a single `items` envelope. No `page`, `total` or page-based offsets in list responses. Aggregate counts are separate endpoints.

**Why:** the first draft mixed `page` and `cursor` in the same API. Cursor pagination is stable for live orders/catalog and avoids duplicates/skips under inserts.

### D6 — Privacy and retention are explicit

**Decision:** collect minimal customer data, record consent, support access/correction/deletion/anonymization requests, keep financial records under an approved retention policy, and anonymize identifiers rather than hard-deleting order history. Guest tokens are 256-bit CSPRNG values; only a SHA-256/HMAC hash and expiry are stored. Logs and Stockflow events exclude names, phones, addresses, emails and free-text comments.

**Why:** the first draft mentioned hashes but did not define token entropy, expiry, access, retention or redaction. These are required before production.

### D7 — Database constraints protect relationships, not just the service

**Decision:** use composite foreign keys and scoped unique constraints for store-owned relationships:

- product/category/store;
- variant/product/store;
- order item/order/variant/store;
- reservation/order/item/store;
- payment/order/store;
- refund/order/payment/store;
- refund item/refund/order item/store.

The service still enforces business invariants (totals, refund sums, transitions), but cross-store mixing is rejected by the database.

### D8 — Order/payment statuses are separate and explicit

**Decision:**

- Order status: `pending`, `confirmed`, `preparing`, `ready`, `out_for_delivery`, `completed`, `cancelled`, `expired`.
- Order payment status: `unpaid`, `pending`, `partially_paid`, `paid`, `partially_refunded`, `refunded`, `failed`.
- Payment row status: `pending`, `authorized`, `paid`, `failed`, `cancelled`, `partially_refunded`, `refunded`.
- Refund status: `requested`, `approved`, `processing`, `succeeded`, `failed`, `cancelled`.

Order state never encodes “refunded”; refunds live on payment/refund records. Invalid transitions return `409 INVALID_TRANSITION`.

### D9 — Currency precision is fixed

**Decision:** KZT is stored as integer minor units, where `1 KZT = 100 tiyn`. All `*_minor` columns are tiyn; UI/API input in tenge is multiplied by 100 exactly once. No floating point is used.

**Why:** the schema already defines this convention and the migration/order examples use it. Leaving it as an owner decision caused contradictory “whole tenge” wording and risked a 100× pricing error. Whole-tenge storage is rejected.

### D10 — Refundable balance is reserved at request time

**Decision:** `requested`, `approved` and `processing` refunds reserve refundable balance; `succeeded` consumes it; `failed` and `cancelled` release it. Every refund mutation locks the payment row and computes `payment.amount - SUM(status IN requested,approved,processing,succeeded)` before proceeding. Payment status changes to `partially_refunded`/`refunded` only after `succeeded`.

**Why:** reservation at request time prevents two staff members from requesting/approving the same remaining amount. Keeping `processing` reserved through provider timeouts avoids releasing money that may already have been paid out. The rule has one formula and one status set across all documents.

**Owner approval:** required for the business choice to reserve at `requested`; see §3.

### D11 — Hybrid status-transition enforcement

**Decision:** application services validate transitions, but ordinary application DB credentials cannot update status columns directly. Status changes go through `SECURITY DEFINER` transition functions; database triggers enforce the same matrix and write history/audit atomically. The migration/owner role is separate.

**Comparison:**

| Strategy | Security | Maintainability | Testing | Operational complexity |
|---|---|---|---|---|
| A. App-only + restricted privileges | Medium; depends on every code path and DB grants | Simple code, but transitions duplicated | Good unit tests; direct SQL bypass possible if grants slip | Low |
| B. Trigger-only | High at DB layer | Harder to evolve; PL/pgSQL logic and error mapping | DB tests good; service errors need mapping | Medium/high |
| C. Hybrid (selected) | High: service + DB defence | Two layers to keep in sync; shared transition table/reference tests | Service tests + DB tests; supports `409` mapping | Medium |

**Why selected:** pure application validation can be bypassed by SQL/ad-hoc admin access; pure triggers are harder to evolve and produce poor API errors. The hybrid gives defense in depth, testable service behavior and atomic history.

**Rejected:** app-only with broad UPDATE privileges; trigger-only with no service validation.

### D12 — Order snapshots are immutable

**Decision:** `order_items` is append-only (no UPDATE/DELETE); order customer/address/price/total snapshots are immutable. Only status/payment status, timestamps, cancellation reason, version and updated_at may change on `orders`. Corrections use cancellation/return plus a new order; refunds/returns reference original `order_item_id`.

**Enforcement:** restricted app privileges + immutability trigger; integration tests must attempt direct updates/deletes and expect rejection.

### D13 — Forward-only production migrations by default

**Decision:** production migrations are versioned, checksummed and locked with an advisory lock. Reversible schema changes may have tested down migrations; irreversible data transformations are forward-fix only and require backup/PITR. Destructive down migrations are not required when reversal is unsafe.

**Why:** a down migration that drops a column cannot restore data; pretending it is reversible is dangerous. Staging and CI must run clean migrations, checksums and failure recovery.

### D14 — Idempotency is persisted, not best-effort

**Decision:** `idempotency_keys` stores state, request hash and response in the same transaction as the effect. Same key + same hash replays; same key + different hash conflicts; concurrent same-key requests wait on the row. Retention is 7 days; cleanup only expired non-in-use rows. Orders/payments/refunds also have unique idempotency constraints.

**Why:** in-memory or client-only deduplication cannot survive retries, restarts or multiple instances.

## 2. Rejected alternatives and reasons

| Rejected alternative | Reason |
|---|---|
| Keep both `inventory` and `store_inventory` in the MVP | Duplicate mutable state; reconciliation and lock ordering become ambiguous; no MVP benefit for one store. |
| Make `store_inventory` a projection of `inventory` immediately | Requires a warehouse/location model and rebuild jobs that do not exist; adds risk before the first order is server-side. |
| Product-level SKU plus variant SKU | Ambiguous ownership; invalid constraint in the first draft; makes uniqueness depend on a join. |
| Only `UNIQUE(product_id, sku)` on variants | Allows the same SKU in two products of the same store; operations need store-wide uniqueness. |
| Asynchronous Stockflow events as the authority for available stock | Cannot guarantee no oversell; creates silent conflicts with reservations; violates one-authority-per-question. |
| Claiming global oversell prevention with allocation mode | Only true if allocation is exclusive and no other channel can consume it; that is not proven today. |
| Synchronous Stockflow reservation as the default | Makes checkout dependent on a not-yet-existing API and fails during outages; owner has not accepted fail-closed checkout. |
| One `payment_status` field for refunds | Cannot represent partial refunds, multiple payments, provider references or audit history. |
| Refund by editing/deleting the original payment | Destroys financial history; blocks reconciliation. |
| Page-based pagination | Mixed with cursor in draft; unstable with live inserts; inconsistent envelopes. |
| Whole-tenge money storage | A 100× precision/rounding error risk; conflicts with existing `*_minor` semantics and migration ×100. |
| Reserve refund balance only at approval | Two simultaneous 60 000 approvals on a 100 000 payment can both pass if the check is not serialized; request-time reservation is safer. |
| Release balance on provider timeout | Provider may have already paid; releasing would permit over-refund. Keep `processing` reserved until reconciliation. |
| Application-only status enforcement with broad UPDATE grants | Any direct SQL/admin path can bypass transitions. |
| Trigger-only status enforcement without service validation | Poor error messages, harder to test, and history/actor context is awkward; hybrid is preferable. |
| Mutable order_items with audit correction | Historical prices/names would change; refunds/returns need immutable original lines. |
| Requiring destructive down migrations for every change | Cannot restore deleted data; creates false rollback safety. |
| In-memory idempotency cache | Lost on restart/multiple replicas; cannot prevent duplicate orders/refunds. |
| Storing raw guest order tokens | A database/log leak would allow order access; only hashes should be stored. |
| Hard-deleting customers with orders | Breaks accounting/audit and foreign keys; anonymize instead. |
| Sending customer PII to Stockflow | Unnecessary for stock; expands privacy/security scope. |
| Letting Stockflow create products in Nissomarket | Catalog ownership becomes ambiguous; unknown SKUs must be quarantined. |
| Relying on Railway volume alone for production backup | No verified snapshot/restore and no offsite copy; order data would still be browser-only. |

## 3. Remaining owner decisions

These are not resolved by engineering and must be approved before implementation:

1. **PostgreSQL hosting and recovery:** managed plan, PITR window, offsite backup retention, RPO/RTO.
2. **Launch scope:** guest checkout only, or customer accounts in Phase 2.
3. **Opening stock:** quantities, who enters them, and the approval record.
4. **Reservation TTL:** 15, 20 or 30 minutes; behavior on expiry.
5. **Stockflow mode:** allocation mode (offline-capable, no global guarantee) or strong synchronous mode (fail closed).
6. **Stockflow contract:** exclusive allocation semantics, decimal units, webhook/polling, auth, and whether it can meet the latency budget.
7. **Refunds:** who may approve, whether refunds are manual or provider API, return/restock policy, and who reconciles payments.
8. **Privacy retention:** legal periods for orders, customer identifiers, audit logs, logs and backups; anonymization trigger; lawful basis for marketing.
9. **Multi-store timing:** whether Satpayev is the only store at launch and how staff roles are assigned.
10. **Legacy orders:** whether browser-local order history must be imported (recommended: no, unless the owner accepts it as unverified data).
11. **Maintenance/rollback window:** acceptable downtime for final migration and how long JSON/uploads remain available.
12. **Refund reservation at request:** approve reserving balance at `requested` (selected) vs only at `approved`.
13. **Status enforcement privileges:** approve hybrid D11 and the separate app/migration DB roles.
14. **Order correction policy:** confirm cancellation/return + new order, with no order-item edits.
15. **Migration tooling:** approve the forward-only migration runner and advisory-lock behavior.
16. **Idempotency retention:** approve 7 days (or a different period) and cleanup policy.

## 4. Explicit assumptions

- PostgreSQL 15+ is available before any server-side order implementation.
- The first deployment has one store (`satpayev`) and one currency (`KZT`), stored as tiyn (`×100`).
- Products are sold as variants; a product with no size gets one default variant.
- Existing product IDs remain available through `products.legacy_id`; internal UUIDs are new.
- The current JSON catalog contains 12 seed products; production may contain more and must be exported from the volume.
- Railway variables and volume mount path are **not verified** by this documentation. The audit describes code behavior, not the live configuration.
- The current app has no server-side orders; localStorage orders are not financial records.
- WhatsApp is optional; an order must exist without it.
- Stockflow API, payment provider API and QR reconciliation are not available yet.
- No PII is sent to Stockflow; only SKU, quantity and internal order reference.
- Backups are encrypted and access-controlled; a restore drill is required before cutover.
- The service is allowed to fail closed for checkout if the stock authority is unavailable; it must not silently oversell.
- Owner/legal approval is required for retention periods; the values in the docs are proposals.

## 5. Unresolved risks

| Risk | Impact | Mitigation / owner action |
|---|---|---|
| Railway volume/path configuration is unverified | Data can appear lost; fallback writes are ephemeral | Verify dashboard/volume; export live JSON/uploads now; fix fallback to fail closed before production |
| Silent fallback to `/app` storage | Writes succeed but disappear on restart; health stays green | Treat as incident; block admin writes in fallback; add health/storage-mode alert |
| No automated backup/restore drill | Unrecoverable corruption or volume loss | Implement backup schedule, offsite copies and tested restore before migration |
| Stockflow contract absent | Allocation/strong mode cannot be validated | Do not enable integration until contract tests and exclusivity proof exist |
| Asynchronous Stockflow + other channels | Global oversell possible | Exclusive allocation or strong mode; no global claim otherwise |
| Payment/QR provider not specified | Refund/status reconciliation is manual and error-prone | Define provider, references, webhook signatures and reconciliation owner |
| Refund policy not approved | Staff may refund incorrectly; accounting mismatch | Owner policy, approval limits, audit and reconciliation |
| Privacy retention not legally reviewed | Compliance risk and over-retention | Legal review; implement retention/anonymization jobs |
| Current orders in localStorage | No server record; cannot be audited/refunded reliably | Move checkout to server; do not treat localStorage as financial truth |
| Migration of production volume not exercised | Data loss or price/image mismatch | Dry-run on exported live data; checksum manifest; rollback window |
| Single shared admin password today | No individual accountability | Replace with staff accounts, Argon2id, sessions, RBAC and audit |
| Upload files lack checksums and atomic writes | Corrupt/orphan images; backup mismatch | Object storage, temp+rename, checksum, cleanup |
| Multi-replica deployment with in-memory sessions/limits | Auth/rate-limit inconsistency | DB-backed sessions and shared rate limiting before scaling |
| Cursor pagination requires stable sort keys | Duplicates/skips if sort changes | Bind cursor to sort/filter; opaque signed cursor; tests |
| Composite FKs require unique parent keys | Migration may fail if duplicates exist | Validate duplicate `(id, store_id)`/SKU/category data before DDL |

## 6. Decision status

Adopted for design: D1–D14.
Not implemented: all of them.
Not approved: items in §3.
No production data, database or Railway setting was changed.
