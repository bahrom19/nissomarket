# NISSOMARKET — PHASE 2: POSTGRESQL VALIDATION PLAN

Status: **executed in a disposable database on 2026-12-11**. Results are in [`POSTGRESQL-VALIDATION-REPORT.md`](POSTGRESQL-VALIDATION-REPORT.md). The tested DDL was reconstructed because the repository had no SQL migration files; this does not validate a production migration set. Post-remediation service/refund/transition tests are planned in [`IMPLEMENTATION-INTEGRATION-TEST-PLAN.md`](IMPLEMENTATION-INTEGRATION-TEST-PLAN.md) and have **not** been executed.

This plan validates the design in `DATABASE-SCHEMA.md` and the migration approach in `DATA-MIGRATION-PLAN.md`. It does not authorize a production migration.

## 1. Required environment

| Item | Requirement |
|---|---|
| PostgreSQL server | **15 or newer** (16.x recommended for the validation run) |
| `psql` client | Same or newer major version |
| Extensions | `pgcrypto` (required for `gen_random_uuid()`), `pg_trgm` (required for the planned search indexes) |
| Database | Disposable, empty, dedicated to validation; never production |
| Role | Owner of the disposable database, allowed to `CREATE EXTENSION` |
| Time zone | UTC for validation runs; business timestamps remain `timestamptz` |
| OS/locale | UTF-8; test RU/KZ strings explicitly |

Optional: `citext` only if the final DDL uses it for email. The current design stores email in lower-case `text`, so `citext` is not required.

Do not run against the Railway database, a restored production dump, or a database containing real customer data.

## 1.1 Foundation implementation status

The Phase 1/2 database foundation was implemented on 2026-12-11 under `migrations/` and `scripts/migrate.sh`, separate from these validation fixtures. A disposable PostgreSQL 16.15 run applied 15 migrations and executed role/status/refund/idempotency tests; see [`POSTGRESQL-FOUNDATION-IMPLEMENTATION-REPORT.md`](POSTGRESQL-FOUNDATION-IMPLEMENTATION-REPORT.md). The historical validation results in [`POSTGRESQL-VALIDATION-REPORT.md`](POSTGRESQL-VALIDATION-REPORT.md) remain unchanged and FAIL.

## 2. Disposable database procedure

Illustrative commands (not executed):

```bash
export PGHOST=127.0.0.1
export PGPORT=5432
export PGUSER=postgres
export PGDATABASE=nissomarket_validation_$(date +%Y%m%d_%H%M%S)
createdb "$PGDATABASE"
psql -v ON_ERROR_STOP=1 -c 'SELECT version();'
psql -v ON_ERROR_STOP=1 -c 'SHOW server_encoding;'
```

Create a validation log directory outside the app:

```bash
mkdir -p validation-logs
psql -v ON_ERROR_STOP=1 -f migrations/0001_extensions.sql | tee validation-logs/0001.log
```

Every migration runs with `ON_ERROR_STOP=1`. A non-zero exit stops the run immediately.

## 3. Required extensions

```sql
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS pg_trgm;
```

Validation checks:

```sql
SELECT extname, extversion FROM pg_extension
WHERE extname IN ('pgcrypto','pg_trgm') ORDER BY extname;
```

Expected: both rows exist, and `gen_random_uuid()` works:

```sql
SELECT gen_random_uuid();
```

Failure criterion: missing extension, insufficient privilege, or `gen_random_uuid()` undefined.

## 4. Exact migration order

The migration runner must apply files in this order. Each file is one transaction unless a PostgreSQL statement cannot run inside one (extensions are normally safe; index creation may use `CONCURRENTLY` only outside a transaction in a later migration).

| Order | Migration | Creates / does |
|---|---|---|
| 1 | `0001_extensions.sql` | `pgcrypto`, `pg_trgm` |
| 2 | `0002_stores.sql` | `stores` |
| 3 | `0003_identity.sql` | `users`, `roles`, `permissions`, `role_permissions`, `user_store_roles`, `sessions` |
| 4 | `0004_customers.sql` | `customers`, `customer_addresses`, `customer_consents`, `privacy_requests` |
| 5 | `0005_catalog.sql` | `categories`, `category_translations`, `products`, `product_translations`, `product_images`, `product_variants` |
| 6 | `0006_orders_core.sql` | `order_counters`, `orders`, `order_items`, `order_status_history` |
| 7 | `0007_inventory.sql` | `store_inventory`, `inventory_movements`, `stock_reservations` |
| 8 | `0008_payments_refunds.sql` | `payments`, `payment_status_history`, `refunds`, `refund_items`, `refund_status_history` |
| 9 | `0009_promotions_audit_integration.sql` | `promotions`, `promotion_redemptions`, `audit_logs`, `outbox_events`, `idempotency_keys` |
| 10 | `0010_indexes_triggers.sql` | Any non-inline indexes, `set_updated_at()` triggers, append-only protections |
| 11 | `0011_seed_roles_store.sql` | Store, roles, permissions, role-permission mappings; **no product data** |
| 12 | `0012_seed_categories.sql` | The 16 categories + RU/KZ category translations |

Why this order:

- Catalog tables must exist before order items/variants reference them.
- Orders must exist before payments/refunds and inventory movements with `order_id`.
- `stock_reservations` requires orders and order items.
- Promotions/redemptions require orders/customers.
- Seed data is last so constraints catch bad seed rows.

A `schema_migrations` table must record each migration version, checksum, applied timestamp and success. On failure, the transaction rolls back and the runner must not continue.

### 4.1 Preflight checks

Before any DDL:

```sql
SELECT current_database(), current_user, version();
SHOW server_encoding;  -- expect UTF8
SELECT current_setting('TimeZone');  -- expect UTC during validation
```

Abort if the database is not disposable, contains user tables, or is the production connection string.

### 4.2 Post-migration checks

```sql
SELECT tablename FROM pg_tables
WHERE schemaname = 'public'
ORDER BY tablename;
```

Expected: all 34 MVP tables in `DATABASE-SCHEMA.md`, plus the migration metadata table. No `inventory` table (only `store_inventory`).

```sql
SELECT conname, contype
FROM pg_constraint
WHERE connamespace = 'public'::regnamespace
ORDER BY contype, conname;
```

Expected: FK/unique/check constraints from the schema; no missing composite FKs.

## 5. Extension and DDL order tests

1. Fresh database: apply all migrations sequentially. Expected success.
2. Drop and recreate database: reapply all migrations. Expected identical schema hash.
3. Apply migrations out of order. Expected failure or explicitly unsupported; runner must block.
4. Remove `pgcrypto` from the extension migration. Expected `gen_random_uuid()` failure; demonstrates dependency.
5. Make a deliberately invalid FK (wrong parent unique key). Expected PostgreSQL `42830`/`23503`; no partial table left behind.
6. Apply the same migration twice. Expected idempotent skip by migration runner, not duplicate DDL.

## 6. Constraint and foreign-key tests

Run each negative test inside a transaction/savepoint; expected SQLSTATE is in parentheses. Roll back after each test.

### 6.1 Store/catalog relationships

| Test | Expected |
|---|---|
| Product with `category_id` from another store | FK violation (`23503`) |
| Product variant whose `product_id`/`store_id` do not match | Composite FK violation (`23503`) |
| Two variants with same `(store_id, sku)` | Unique violation (`23505`) |
| Product translation slug duplicate per store/locale | Unique violation (`23505`) |
| Category translation slug duplicate per store/locale | Unique violation (`23505`) |
| Category parent from another store | Composite FK violation (`23503`) |
| Two primary images for one product | Partial unique violation (`23505`) |
| Negative `base_price_minor` | Check violation (`23514`) |
| Invalid `sale_unit` | Check violation (`23514`) |
| Product with `legacy_id` duplicate per store | Partial unique violation (`23505`) |

### 6.2 Order and inventory relationships

| Test | Expected |
|---|---|
| Order item with product/variant from another store | Composite FK violation (`23503`) |
| Order item with a variant not belonging to its product | Composite FK violation (`23503`) |
| Two reservations for one order item | Unique violation (`23505`) |
| Reservation whose order/item/variant/store disagree | Composite FK violation (`23503`) |
| Inventory movement with a variant/store mismatch | Composite FK violation (`23503`) |
| Negative `on_hand`/`reserved`/`safety_stock` | Check violation (`23514`) |
| `reserved > on_hand` | Check violation (`23514`) |
| Invalid reservation status | Check violation (`23514`) |

### 6.3 Payments and refunds

| Test | Expected |
|---|---|
| Refund against a payment from another order/store | Composite FK violation (`23503`) |
| Refund item against an order item from another order | Composite FK violation (`23503`) |
| Refund with `amount_minor <= 0` | Check violation (`23514`) |
| Invalid payment/refund status | Check violation (`23514`) |
| Duplicate refund idempotency key per store | Unique violation (`23505`) |
| Duplicate provider reference per store | Unique violation (`23505`) |
| Refund amount exceeding remaining payment balance | **Service-level rejection** (`409` equivalent); not a simple `CHECK`; test the transaction |
| Two approved refunds that together exceed payment | One transaction must fail/serialize; no over-refund |
| Refund for a payment with mismatched currency | Service-level rejection (and/or future check) |

### 6.4 Privacy and token constraints

| Test | Expected |
|---|---|
| Order with token hash but no expiry (or vice versa) | Check violation (`23514`) |
| Duplicate guest token hash | Partial unique violation (`23505`) |
| Raw token accidentally stored in `public_token_hash` | Application test: must reject/normalize; hash length/format check |
| Consent type empty | Service validation; add check if implemented |
| Privacy request with unknown status | Check if implemented; otherwise service validation |

### 6.5 Financial checks

```sql
-- totals must match
SELECT count(*) FROM orders
WHERE total_minor <> subtotal_minor - discount_minor + delivery_minor;
-- expect 0

SELECT count(*) FROM order_items
WHERE line_total_minor <> line_subtotal_minor - line_discount_minor;
-- expect 0

SELECT count(*) FROM payments WHERE amount_minor <= 0;
SELECT count(*) FROM refunds WHERE amount_minor <= 0;
-- expect 0

SELECT count(*) FROM store_inventory
WHERE on_hand < 0 OR reserved < 0 OR safety_stock < 0 OR reserved > on_hand;
-- expect 0
```

## 7. Concurrent checkout for the last item

### 7.1 Seed

Use a disposable store/product/variant, for example:

```sql
-- illustrative IDs; use literal UUIDs in the test
INSERT INTO stores (id, code, name, city, address, currency)
VALUES ('00000000-0000-0000-0000-000000000001', 'test', 'Test', 'Test', 'Test', 'KZT');

INSERT INTO categories (id, store_id, code, sort_order)
VALUES ('00000000-0000-0000-0000-000000000010',
        '00000000-0000-0000-0000-000000000001', 'test-category', 0);

INSERT INTO products (id, store_id, category_id, legacy_id, status, sale_unit,
                      base_price_minor, currency)
VALUES ('00000000-0000-0000-0000-000000000020',
        '00000000-0000-0000-0000-000000000001',
        '00000000-0000-0000-0000-000000000010',
        'test-product', 'active', 'piece', 100000, 'KZT');

INSERT INTO product_variants (id, store_id, product_id, variant_key, sku, is_default)
VALUES ('00000000-0000-0000-0000-000000000030',
        '00000000-0000-0000-0000-000000000001',
        '00000000-0000-0000-0000-000000000020',
        'default', 'NS-TEST-1', true);

INSERT INTO store_inventory (store_id, variant_id, on_hand, reserved, safety_stock)
VALUES ('00000000-0000-0000-0000-000000000001',
        '00000000-0000-0000-0000-000000000030', 1, 0, 0);
```

### 7.2 Two sessions

Session A:

```sql
BEGIN;
SELECT on_hand, reserved, safety_stock
FROM store_inventory
WHERE store_id = '...' AND variant_id = '...'
FOR UPDATE;

UPDATE store_inventory
SET reserved = reserved + 1, version = version + 1, updated_at = now()
WHERE store_id = '...' AND variant_id = '...'
  AND on_hand - reserved - safety_stock >= 1;

-- expect UPDATE 1
-- insert order/order_item/reservation in the same transaction
COMMIT;
```

Session B, started while A holds the lock:

```sql
BEGIN;
SELECT ... FOR UPDATE;  -- blocks until A commits
UPDATE store_inventory
SET reserved = reserved + 1, version = version + 1, updated_at = now()
WHERE store_id = '...' AND variant_id = '...'
  AND on_hand - reserved - safety_stock >= 1;

-- expect UPDATE 0
ROLLBACK;
```

Expected final state:

- Exactly one order and one active reservation.
- `on_hand = 1`, `reserved = 1`, `available = 0`.
- The second transaction returns `OUT_OF_STOCK` / `UPDATE 0`; no negative stock.
- If the order is completed, `on_hand = 0`, `reserved = 0`, reservation `consumed` exactly once.

Failure criteria: both updates succeed, negative stock, two orders, or a lock timeout that is not handled.

### 7.3 Idempotent retry

Repeat the winning checkout with the same `Idempotency-Key` and payload. Expected: same order number, no second order, no second reservation. Same key + different payload: `409 IDEMPOTENCY_CONFLICT`.

## 8. Concurrent refund approval

### 8.1 Seed

- Order total 100 000 minor units.
- One successful payment of 100 000.
- Two refund requests of 60 000 each, status `requested`.

### 8.2 Two approver sessions

Each approver runs:

```sql
BEGIN;
SELECT id, amount_minor, status
FROM payments
WHERE id = '...' AND store_id = '...'
FOR UPDATE;

SELECT coalesce(sum(amount_minor), 0)
FROM refunds
WHERE payment_id = '...'
  AND status IN ('approved','processing','succeeded');
-- Do not use FOR UPDATE with an aggregate; the payment row lock above serializes approvers.

UPDATE refunds
SET status = 'approved', approved_by = '...', updated_at = now()
WHERE id = '...' AND status = 'requested';

-- insert refund_status_history, audit_logs
COMMIT;
```

Expected:

- The first approval succeeds (60 000).
- The second sees 60 000 already approved, remaining 40 000, and **rejects** 60 000.
- No two approvals exceed 100 000.
- A second request for 40 000 may succeed; total succeeded/approved ≤ 100 000.
- Same idempotency key returns the same refund; no duplicate provider call.

Failure criteria: both 60 000 approvals succeed, sum > payment, negative refundable balance, duplicate provider reference, or missing audit rows.

## 9. Migration rollback and clean re-run

### 9.1 Down migrations

Create paired down migrations for every up migration (or use a tested snapshot/restore for the validation DB). Apply down in reverse order:

```
0012 → 0011 → ... → 0001
```

Expected: no dependent table blocks the drop; extensions may remain (do not drop extensions if shared, but in a disposable DB dropping them is acceptable).

Failure criteria: FK dependency prevents rollback, data loss without backup, or a down migration drops a table still referenced by a later unapplied object.

### 9.2 Failure injection

- Introduce an invalid FK in the middle of a migration; expected transaction rollback, no partially created table.
- Kill the migration process mid-run; expected no committed partial migration; migration table has no success row.
- Re-run after failure; expected it resumes cleanly or requires a documented repair, never silently skips.

### 9.3 Clean re-run

1. Drop and recreate the disposable database.
2. Apply all up migrations.
3. Apply seed roles/store/categories.
4. Run all constraint tests.
5. Run both concurrency tests.
6. Record the schema hash/checksum.

Expected: identical schema hash and zero failures on two consecutive clean runs.

## 10. Migration data tests (after product import)

On a **copy** of the live export, not production:

```sql
SELECT count(*) FROM products WHERE store_id = :store;
SELECT count(*) FROM product_translations WHERE locale = 'ru';
SELECT count(*) FROM product_translations WHERE locale = 'kk';
SELECT count(*) FROM product_variants;
SELECT count(*) FROM product_images;
SELECT store_id, sku, count(*) FROM product_variants
GROUP BY store_id, sku HAVING count(*) > 1;  -- expect 0
SELECT count(*) FROM products p
LEFT JOIN product_translations t
  ON t.product_id = p.id AND t.locale = 'ru'
WHERE t.product_id IS NULL;  -- expect 0
```

Also compare sums:

```sql
SELECT sum(base_price_minor) FROM products;
-- must equal the sum of source integer tenge × 100
```

Expected: counts, sums, image checksums and category assignments match the approved manifest. Failure blocks cutover.

## 11. Expected results and failure criteria

| Area | Pass condition |
|---|---|
| Extensions | `pgcrypto`, `pg_trgm` present; UUID generation works |
| Migration order | Fresh and repeat runs complete with identical schema hash |
| DDL | All 34 tables and constraints exist; no obsolete `inventory` table |
| Composite FKs | Cross-store product/variant/order/refund rows rejected |
| Unique constraints | Duplicate SKU, slugs, token hashes, primary images, idempotency keys rejected |
| Checks | Negative money/quantity, bad statuses, invalid token pairs rejected |
| Last-item checkout | Exactly one reservation/order; no negative stock |
| Refund approval | Total approved/succeeded never exceeds payment |
| Rollback | Down migrations and clean re-run succeed |
| Data migration | Counts/sums/images/translations match manifest |
| Privacy | Raw guest token absent; hash/expiry/revocation enforced |

Any failure is a blocker. Do not mark the schema PostgreSQL-validated or start cutover until the failure is fixed and the full suite is rerun.

## 12. Evidence to record

For each run, store outside the production environment:

- PostgreSQL version, extension versions, database name/timestamp.
- Migration versions and checksums.
- Full `psql` output and SQLSTATEs.
- Schema hash (`pg_dump --schema-only` checksum).
- Test fixture IDs and cleanup confirmation.
- Concurrency logs from both sessions.
- Pass/fail table with the runner's name and timestamp.
- Any deviations from this plan.

A successful run on one version does not validate another major version. Re-run on the production-equivalent PostgreSQL version before cutover.

## 13. Explicit non-claims

- This document is a plan, not a test report.
- The schema has **not** been executed or validated.
- No production database or data was touched.
- Passing these tests proves database-level constraints and the described transaction protocols; it does not prove application code, UI, WhatsApp, Railway storage or Stockflow integration.
