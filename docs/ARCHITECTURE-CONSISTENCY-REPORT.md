# NISSOMARKET — PHASE 2: ARCHITECTURE CONSISTENCY REPORT

Status: **documentation review only**, revised 2026-12-11. No database was created, no DDL was executed, no migration was run and no application code was changed. This report validates the documents, not a live system.

## 1. Scope and method

Reviewed files:

- `docs/DATABASE-SCHEMA.md`
- `docs/DATA-MIGRATION-PLAN.md`
- `docs/ORDER-FLOW.md`
- `docs/INVENTORY-DESIGN.md`
- `docs/API-DESIGN.md`
- `docs/STOCKFLOW-INTEGRATION-PLAN.md`
- `docs/IMPLEMENTATION-ROADMAP.md`
- `docs/BACKUP-AND-RECOVERY.md`
- new `docs/ARCHITECTURE-DECISIONS.md`

Method:

1. Compare table/column references across documents.
2. Check every composite foreign key has a matching unique parent key.
3. Trace the order, payment, refund and inventory state machines.
4. Check API paths, response envelopes and pagination.
5. Reconcile migration mapping with the target schema.
6. Check privacy/token handling and PII in logs/Stockflow.
7. Record unresolved risks separately from defects.

This is not a substitute for executing the DDL against PostgreSQL and running constraint/concurrency tests.

## 2. Issues found and corrections

### 2.1 Duplicate stock source of truth — fixed

**Found:** the first draft had both `inventory` (central) and `store_inventory` (store), with instructions to update both in one transaction. The API and order flow locked `store_inventory`, while the schema and inventory design implied a central physical table. This is a duplicate mutable source and could drift.

**Correction:**

- Removed the `inventory` table from the MVP schema.
- `store_inventory` is the single authority for on-hand/reserved/available.
- `inventory_movements` remains append-only.
- Future warehouse model uses `stock_locations`/`location_inventory`; the MVP model is not changed retroactively.
- Updated `DATABASE-SCHEMA.md`, `INVENTORY-DESIGN.md`, `ORDER-FLOW.md`, `DATA-MIGRATION-PLAN.md`, `IMPLEMENTATION-ROADMAP.md`.

### 2.2 Invalid variant SKU uniqueness — fixed

**Found:** `product_variants` did not have `store_id`, yet the text claimed `UNIQUE(store_id, sku)` “via product join or denormalized store_id.” A PostgreSQL unique constraint cannot span that join.

**Correction:**

- Added `store_id` to `product_variants`, with `UNIQUE(store_id, sku)`.
- Added `UNIQUE(id, store_id)` to products and variants.
- Added composite FK `(product_id, store_id) → products(id, store_id)`.
- Added product `UNIQUE(id, store_id)` and category `UNIQUE(id, store_id)`; product-category FK is composite.
- Removed product-level `sku`; the variant is the sellable unit and the only SKU owner.
- Updated API and migration wording. Product responses expose the default variant SKU.

**Residual risk:** migration must generate variant SKUs before inserting; duplicate SKUs fail the run. This is intentional.

### 2.3 Stockflow authority contradiction — fixed

**Found:** the first draft said Stockflow would own physical stock, Nissomarket would own reservations, but also implied an asynchronous snapshot could prevent global overselling. It did not define which number was authoritative during Stockflow outages.

**Correction:**

- MVP: no Stockflow; `store_inventory` is the single authority.
- Future: Stockflow owns physical stock; Nissomarket owns checkout reservations against an exclusive allocation.
- `store_inventory` remains Nissomarket’s authority for available-to-sell, limited by the last allocation.
- Asynchronous mode guarantees no oversell **within Nissomarket**, not across other channels. Global guarantee requires atomic Stockflow reservations or a proven exclusive allocation.
- Offline behavior: continue only within last confirmed allocation, then block; events queue.
- Strong mode: synchronous reservation, fail closed when Stockflow is unavailable. Documented as a separate mode.
- Updated `STOCKFLOW-INTEGRATION-PLAN.md`, `ORDER-FLOW.md`, `INVENTORY-DESIGN.md`, `ARCHITECTURE-DECISIONS.md`.

### 2.4 Refunds/payments model missing — fixed

**Found:** `payments` had a single `refunded`/`partially_refunded` status but no refund table, no partial refunds, no provider refund reference, no refund items, no status history. Multiple payments were not explicitly modeled.

**Correction added to schema:**

- `payments` supports multiple rows per order and a store-scoped idempotency key.
- `payment_status_history`.
- `refunds` (amount, payment, provider, provider reference, status, idempotency, requested/approved by, timestamps).
- `refund_items` (line-level quantity/amount/restock).
- `refund_status_history`.

**Correction added to API/order flow:**

- `POST /payments/{id}/refunds`, `GET /refunds`, approve/process/cancel, refundable balance.
- Refund statuses and transitions aligned with DB.
- Refunds never mutate/delete payments; successful refunds cannot exceed payment amount; service enforces the sum.

**Residual risk:** a cross-row sum cannot be enforced by a simple PostgreSQL `CHECK`; it is a service invariant plus reconciliation query.

### 2.5 Pagination inconsistency — fixed

**Found:** API conventions declared cursor pagination, but the products example used `page`, `total` and `next_cursor`, and admin list endpoints said only “pagination.”

**Correction:**

- Cursor-only: `limit`, `cursor`, `next_cursor`, `has_more`.
- Single collection envelope: `items` + `next_cursor` + `has_more`.
- Removed `page` and `total` from list responses.
- Applied to products, categories, admin lists, orders, payments, refunds, audit.
- Invalid cursor returns `400 INVALID_CURSOR`.

### 2.6 Missing columns referenced by constraints — fixed

| Issue | Correction |
|---|---|
| `product_images` text referenced `is_primary` but the column was absent | Added `is_primary` and partial unique `(product_id) WHERE is_primary` |
| `refunds` constraint referenced `provider` but no column existed | Added `provider` |
| `idempotency_keys` had no store scope | Added `id` PK, `store_id NOT NULL`, `UNIQUE(store_id, scope, key)` |
| `orders` guest token had hash but no expiry/revocation | Added `public_token_expires_at`, `public_token_revoked_at`; check pair and partial unique hash |
| `product_translations` slug uniqueness was described but not enforceable | Added `store_id`; `UNIQUE(store_id, locale, slug)` |
| `category_translations` store scoping was implicit | Added `store_id`; `UNIQUE(store_id, locale, slug)` |
| `orders` child tables needed parent uniqueness for composite FKs | Added `UNIQUE(id, store_id)` to orders, order items, payments, refunds, variants |
| `payments`/`refunds` needed store scope for composite FKs | Added `store_id` to both |

### 2.7 Privacy/token gaps — fixed

**Found:** guest order token was described as “hash stored,” but entropy, expiry, revocation, lookup comparison and log redaction were not specified. Customer access/retention/anonymization rules were absent.

**Correction:**

- 256-bit CSPRNG token, returned once; only SHA-256/HMAC hash stored; expiry (default 30 days); revocation; partial unique hash; constant-time comparison; rate-limited lookup.
- Added `customer_consents` and `privacy_requests`.
- Added access/correction/deletion/anonymization rules.
- Added retention proposals and redaction rules.
- Explicitly prohibited customer PII in Stockflow events and logs.
- Public `POST /api/v1/privacy/requests` intake plus admin workflow.

**Residual risk:** final retention periods require legal/owner approval.

### 2.8 Order/payment status inconsistencies — fixed

**Found:** payment statuses appeared as `refunded`/`partially_refunded` in different places; order status and payment status were sometimes conflated; refund status had no state machine.

**Correction:** one list per concept, repeated in DB/API/ORDER-FLOW:

- Order: `pending`, `confirmed`, `preparing`, `ready`, `out_for_delivery`, `completed`, `cancelled`, `expired`.
- Order payment aggregate: `unpaid`, `pending`, `partially_paid`, `paid`, `partially_refunded`, `refunded`, `failed`.
- Payment row: `pending`, `authorized`, `paid`, `failed`, `cancelled`, `partially_refunded`, `refunded`.
- Refund: `requested`, `approved`, `processing`, `succeeded`, `failed`, `cancelled`.
- Invalid order transition → `409 INVALID_TRANSITION`.

### 2.9 Order number collisions across stores — fixed

**Found:** order number `NS-YYYYMMDD-NNNNNN` with a global unique constraint could collide when a second store starts its own daily counter.

**Correction:** format includes store code (`NS-SAT-...`); `order_number` is globally unique, while the counter remains per store/day. This also makes public lookup unambiguous.

### 2.10 Migration/schema mismatch — fixed

**Found:** migration still generated a product-level SKU and initialized `inventory/store_inventory`; schema no longer has `products.sku` or central inventory.

**Correction:** migration now generates variant SKUs, inserts `store_id` on translations/variants, initializes only `store_inventory`, and verifies `UNIQUE(store_id, sku)` duplicates before insert.

### 2.11 API/migration ambiguity — fixed

**Found:** API product create body had a product-level `sku`; migration and schema disagreed on where SKU lives.

**Correction:** removed product-level `sku` from the create body; variants supply `sku`. Product responses expose the default variant SKU for display.

## 3. Database relationship validation

Legend: ✅ has a documented constraint; ⚠️ service-only invariant or requires DDL test; ❌ not enforceable as documented.

| Relationship | Enforced by | Status |
|---|---|---|
| Product → store | `products.store_id` FK; store-scoped queries | ✅ |
| Product → category same store | `products (category_id, store_id) → categories (id, store_id)`; both parents unique | ✅ (DDL must be tested) |
| Variant → product same store | `product_variants (product_id, store_id) → products (id, store_id)` | ✅ |
| Variant SKU unique per store | `UNIQUE(store_id, sku)` on `product_variants` | ✅ |
| Product translation → product/store | `store_id` + composite FK; `UNIQUE(store_id, locale, slug)` | ✅ |
| Category translation → category/store | `store_id` + `UNIQUE(store_id, locale, slug)` | ✅ |
| Image → product | `product_id` FK; product UUID globally unique | ✅ (no store_id needed) |
| Order item → order/product/variant | `store_id` + three composite FKs to `UNIQUE(id, store_id)` parents | ✅ |
| Reservation → order/item/variant | three composite FKs; `UNIQUE(order_item_id)` | ✅ |
| Payment → order | `store_id` + composite FK; `UNIQUE(id, store_id)` | ✅ |
| Refund → order/payment | `store_id` + two composite FKs | ✅ |
| Refund item → refund/order item | `store_id` + composite FKs | ✅ |
| Inventory row → store/variant | `(store_id, variant_id)` PK; store/variant FKs | ✅ |
| Stock movement → store/variant/order | FKs; order nullable; `store_id` required | ✅ |
| Customer address → customer | FK + partial default unique | ✅ |
| Consent → customer | FK; newest row rule is service-read | ⚠️ |
| Promotion redemption → promotion/order | FKs; unique `(promotion_id, order_id)` | ✅ |
| Payment/refund sum ≤ amount | No declarative cross-row check | ⚠️ service + reconciliation |
| Order total arithmetic | `CHECK` with exact formula | ✅ |
| Line total arithmetic | `CHECK` described; exact expression must be in DDL | ⚠️ verify DDL |
| Guest token hash pair/unique | Check + partial unique | ✅ |
| One primary image | Partial unique | ✅ |

### 3.1 Composite FK parent uniqueness check

| Child FK | Parent unique key required | Documented? |
|---|---|---|
| `categories(parent_id, store_id)` | `categories(id, store_id)` | Yes |
| `products(category_id, store_id)` | `categories(id, store_id)` | Yes |
| `product_variants(product_id, store_id)` | `products(id, store_id)` | Yes |
| `product_translations(product_id, store_id)` | `products(id, store_id)` | Yes |
| `order_items(order_id, store_id)` | `orders(id, store_id)` | Yes |
| `order_items(product_id, store_id)` | `products(id, store_id)` | Yes |
| `order_items(variant_id, store_id)` | `product_variants(id, store_id)` | Yes |
| `stock_reservations(order_id, store_id)` | `orders(id, store_id)` | Yes |
| `stock_reservations(order_item_id, order_id, store_id)` | `order_items(id, order_id, store_id)` | Yes |
| `stock_reservations(variant_id, store_id)` | `product_variants(id, store_id)` | Yes |
| `inventory_movements(variant_id, store_id)` | `product_variants(id, store_id)` | Yes |
| `inventory_movements(order_id, store_id)` | `orders(id, store_id)` | Yes (nullable order) |
| `store_inventory(variant_id, store_id)` | `product_variants(id, store_id)` | Yes |
| `payments(order_id, store_id)` | `orders(id, store_id)` | Yes |
| `refunds(order_id, store_id)` | `orders(id, store_id)` | Yes |
| `refunds(payment_id, order_id, store_id)` | `payments(id, order_id, store_id)` | Yes |
| `refund_items(refund_id, order_id, store_id)` | `refunds(id, order_id, store_id)` | Yes |
| `refund_items(order_item_id, order_id, store_id)` | `order_items(id, order_id, store_id)` | Yes |

All parent keys are documented as unique in `DATABASE-SCHEMA.md`; the actual DDL must be executed to prove PostgreSQL accepts them.

### 3.2 Referential-integrity caveats

- Composite FKs require the referenced columns to have a unique constraint. The schema now adds these, but the actual DDL must be tested; PostgreSQL will reject the migration if any `(id, store_id)` duplicate exists (unlikely with UUID PKs).
- A nullable `categories.parent_id` with a composite `(parent_id, store_id)` FK passes when parent is null; when set, it must match the same store.
- `product_images` has no `store_id`; this is safe because `product_id` is globally unique. It does not allow a store mismatch.
- `product_translations`/`category_translations` now carry `store_id` for scoped slugs; the service must keep it consistent with the parent (the composite FK does).
- `refunds.provider_reference` uniqueness is partial and only meaningful when `provider` is non-null; the service must require a provider for external references.
- `idempotency_keys` is store-scoped (`store_id NOT NULL`); checkout/payment/refund keys must use the active store. There are no global keys.

## 4. Order/payment/inventory lifecycle validation

### 4.1 Order lifecycle

| Transition | Allowed? | Notes |
|---|---|---|
| pending → confirmed | Yes | Staff/system confirmation |
| pending → cancelled | Yes | Release active reservation |
| pending → expired | Yes | Expiry worker |
| confirmed → preparing | Yes |  |
| confirmed → cancelled | Yes | Release reservation |
| preparing → ready | Yes |  |
| preparing → cancelled | Yes | Release; if deducted, return flow |
| ready → out_for_delivery | Yes | Delivery only |
| ready → completed | Yes | Pickup only |
| ready → cancelled | Yes | Release/return |
| out_for_delivery → completed | Yes | Deduct stock exactly once |
| out_for_delivery → cancelled | Yes | Return flow if deducted |
| completed → any order status | No | Refund is a payment/refund action |
| cancelled/expired → completed | No | Must create a new order |

### 4.2 Payment/refund lifecycle

- Multiple payments are allowed; `orders.payment_status` is derived, not an override.
- Payment row transitions are explicit; refunds reference one payment.
- A refund can be partial; multiple refunds per payment are allowed.
- `requested`, `approved` and `processing` reserve refundable balance; `succeeded` consumes it; `failed`/`cancelled` release it. Only `succeeded` changes payment status to partially/refunded.
- A refund cannot exceed the payment’s remaining balance; service transaction + reconciliation.
- Refund after handover requires return policy; inventory restock is explicit, not automatic.
- Order status does not become “refunded”; payment/refund records carry that state.

### 4.3 Inventory lifecycle

- Reservation: lock `store_inventory`, check `on_hand - reserved - safety_stock`, increment `reserved`, insert reservation + movement.
- Expiry/release: decrement `reserved`, mark reservation, movement; idempotent.
- Deduction: `reserved` and `on_hand` decrease, reservation consumed, movement idempotent.
- Cancellation after deduction: return movement, not a silent increment.
- No negative on_hand/reserved; `reserved <= on_hand`.
- Piece/package integer quantities; kg/litre 3 decimals.
- MVP guarantees only Nissomarket-local oversell prevention; Stockflow global guarantees are conditional.

### 4.4 Idempotency

| Operation | Key | Unique scope |
|---|---|---|
| Checkout | client UUID | `orders(store_id, idempotency_key)` |
| Payment | client/provider key | `payments(store_id, idempotency_key)` |
| Refund | client UUID | `refunds(store_id, idempotency_key)` |
| Stock movement | order/item/action key | `inventory_movements(store_id, idempotency_key)` |
| Outbox | event ID | unique event ID |
| Stockflow requests | reservation/event ID | provider contract |

Gaps closed: refund idempotency, payment idempotency, stock movement idempotency, store-scoped key uniqueness. Cross-row financial sums remain service invariants.

## 5. Cross-document endpoint/status check

| Item | Result |
|---|---|
| Checkout endpoint `POST /api/v1/checkout` | Consistent in API/ORDER-FLOW |
| Public order lookup | `GET /api/v1/orders/{order_number}?token=`; hash/expiry consistent |
| Admin orders path | `/api/v1/admin/orders`; `/orders/{id}` relative in admin tables |
| Refund endpoints | Present in API; tables present in DB; lifecycle in ORDER-FLOW |
| Payment endpoints | Multiple payments; list/detail/refundable present |
| Pagination | Cursor only; product/category examples use `items`/`next_cursor` |
| Order number | `NS-<STORE>-YYYYMMDD-NNNNNN` in DB/flow |
| Payment statuses | DB/API/flow aligned |
| Refund statuses | DB/API/flow aligned |
| Inventory authority | `store_inventory` only in MVP; all docs aligned |
| Stockflow | Allocation/strong modes explicit; no global claim |
| Privacy | Consent/request tables, token rules, redaction aligned |

## 6. Remaining inconsistencies / non-blocking gaps

1. **Actual production migrations do not exist.** Validation-only DDL reconstructed from this design was executed on PostgreSQL 16.15. The repository still lacks production up/down migrations and an application service; see `POSTGRESQL-VALIDATION-REPORT.md`.
2. **Cross-row refund/payment sums** are not declarative; service tests and a reconciliation query are required.
3. **Line-total check expression** must be written carefully to avoid rounding mismatches; test with decimals.
4. **`idempotency_keys` is store-scoped** (`store_id NOT NULL`, `UNIQUE(store_id, scope, key)`); global keys are intentionally not supported. The service must always bind the active store.
5. **`refunds.provider_reference` uniqueness** only applies with a non-null provider; service must enforce provider presence for external refunds.
6. **`product_images` has no store_id**; safe today, but a future shared-image feature would need review.
7. **Order payment status aggregate** is service-derived; concurrent payments require order row locking and reconciliation.
8. **Stockflow allocation exclusivity** is a contract property, not something these docs can enforce. Without it, no global oversell claim.
9. **Privacy retention periods** are proposals, not legal advice.
10. **Railway volume configuration remains unverified**; see BACKUP audit. The docs describe code behavior, not the live mount.

## 6.1 ER diagram audit

The MVP ER diagram was replaced and checked mechanically against schema table headings:

- 34 entities in the diagram; 34 table definitions in the document.
- No entity in the diagram is missing from the schema.
- No schema table is missing from the diagram.
- The obsolete `INVENTORY` entity was removed; `STORE_INVENTORY` is the only stock entity.
- Relationships match the documented parent/child FKs: products/categories/variants, order items, payments/refunds, reservations/movements, customers/privacy and staff/RBAC.
- `OUTBOX_EVENTS` is intentionally standalone (polymorphic aggregate, no FK).
- Optional actor links are shown as optional; full columns are in the table definitions.

The diagram is a design artifact, not proof that PostgreSQL accepts the DDL. Constraint execution is covered by `POSTGRESQL-VALIDATION-PLAN.md`.

## 6.2 Money precision audit

Decision: **1 KZT = 100 tiyn**, all money columns are integer minor units (`bigint`). Checked:

- `DATABASE-SCHEMA.md`: convention and `products.base_price_minor`, `orders.*_minor`, `payments.amount_minor`, `refunds.amount_minor`.
- `DATA-MIGRATION-PLAN.md`: tenge values multiply by 100.
- `ORDER-FLOW.md`: 990 ₸ → 99 000; 20 000 ₸ → 2 000 000.
- `API-DESIGN.md`: `*_minor` fields and no float.
- `INVENTORY-DESIGN.md`: unit price example 1 290 ₸ → 129 000 minor units.

No remaining document proposes whole-tenge storage. The only remaining precision work is to implement and test the exact DDL/rounding rules.

## 6.3 Stockflow quantity semantics audit

`STOCKFLOW-INTEGRATION-PLAN.md` now uses explicit fields:

- `physical_on_hand` — all physical stock in Stockflow.
- `physical_reserved_total` + `physical_reserved_by_channel` — all known channel reservations, with Nissomarket/other breakdown.
- `allocated_to_nissomarket` — exclusive sellable cap; not reduced by local reservations.
- `nissomarket_local_reserved` — authoritative local reservations.
- `nissomarket_available_to_sell` — local available-to-sell.

The doc states that Stockflow’s “reserved” must include all integrated channels and expose a breakdown; if it only knows its own system, it cannot be used for allocation-mode availability. Nissomarket never subtracts `physical_reserved_total` from local availability. No global oversell guarantee is claimed.

## 7. Blockers before implementation

1. **Verify production storage** (Railway `STORAGE_DIR`, volume mount, live `products.json`/uploads) and take a verified backup. Do not migrate based on Git seed data.
2. **Approve the storage/recovery design** (RPO/RTO, retention, offsite backups, restore drill, fallback fail-closed behavior).
3. **Approve the inventory/Stockflow mode**: exclusive allocation with offline capability or strong synchronous reservations. Confirm Stockflow contract or defer integration.
4. **Approve refund/payment policy**: approval limits, provider, manual vs API, return/restock, reconciliation owner.
5. **Approve privacy/retention** with legal review, including guest-token lifetime and anonymization triggers.
6. **Approve launch scope**: guest checkout only vs accounts, and multi-store timing.
7. **Author the real migration set and revalidate it.** Validation-only DDL passed core tests; production up/down migrations and a runner are still missing. See [POSTGRESQL-VALIDATION-REPORT.md](POSTGRESQL-VALIDATION-REPORT.md).
8. **Establish feature flags and rollback**: catalog source, checkout mode, auth mode, notifications, Stockflow.
9. **Replace shared admin password** with staff accounts/RBAC before order/payment data is exposed.
10. **No production migration or deployment** until the above are signed off.

## 8. Validation result

The revised documents are internally consistent on the major architecture questions: one MVP stock authority, variant-level SKU uniqueness, separated physical/reservation ownership, first-class refunds, cursor pagination, and privacy/token rules.

Core DDL/constraint and concurrency tests were executed on PostgreSQL 16.15 against reconstructed validation-only DDL. The design is **not yet implementation-ready**: see [`POSTGRESQL-VALIDATION-REPORT.md`](POSTGRESQL-VALIDATION-REPORT.md) for the FAIL findings and [`IMPLEMENTATION-READINESS-REPORT.md`](IMPLEMENTATION-READINESS-REPORT.md) for the remediation status, owner decisions and staging gates. The ER diagram and document-level relationships remain consistent.
