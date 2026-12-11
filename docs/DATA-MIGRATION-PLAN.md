# NISSOMARKET — PHASE 2: DATA MIGRATION PLAN

Status: **plan only**. This document does not authorize or perform a migration. No database was created, no files were copied and no production data was modified.

## 1. What exists today

The repository contains:

- `data/products.json` — 12 seed products, tracked in Git.
- `js/products.js` — the fallback/seed catalog and the 16-category list.
- `js/product-translations.js` — KZ translations keyed by product `id`.
- `assets/img/*.jpg` — committed seed product images, hero and about photos.
- `assets/uploads/` — runtime uploads; only `.gitkeep` is tracked locally.
- `server.js` — reads/writes `products.json` and accepts images through the admin API.
- `localStorage` — current cart and customer order history; not server-authoritative.

Production data may differ from Git because the Railway volume is the live source after admin edits. **Do not assume the Git copy is production.** Export the live `products.json` and uploads from the mounted volume before planning any migration.

The local snapshot audited on 2026-12-11 had 12 products in 7 active categories. The category model now has 16 categories; empty categories are valid.

## 2. Migration principles

1. **No big-bang migration.** Preserve the current storefront and admin while introducing PostgreSQL behind feature flags.
2. **One-way, repeatable, idempotent imports.** Every run can be replayed into a clean staging schema without duplicating rows.
3. **Freeze writes for the final cutover.** Run a short read-only maintenance window; do not import while admins edit products.
4. **Back up before touching anything.** Source JSON, images, database and configuration must be restorable independently.
5. **Reconcile before cutover.** Counts, prices, images, translations and category assignments must match a signed-off manifest.
6. **Keep the old source untouched.** Do not delete `products.json` or uploads until the new system has been stable through an agreed retention period.
7. **No destructive “fix” on mismatch.** Stop and report; never auto-delete or auto-merge ambiguous records.

## 3. Source-to-target mapping

### 3.1 Product fields

| Source (`products.json`) | Target | Transformation |
|---|---|---|
| `id` (e.g. `tomatoes-cherry`) | `products.legacy_id` | Copy exactly; also create `products.id uuid`; keep a `legacy_product_map` for verification |
| `name` | `product_translations(locale='ru').name` | Trim; required minimum 2 chars |
| `description` | `product_translations(locale='ru').description` | Trim; preserve line breaks as text |
| `details` | `product_translations(locale='ru').details` | JSON array of strings; cap 10 entries, 200 chars each |
| `nameKz`/descriptionKz/detailsKz from `product-translations.js` | `product_translations(locale='kk')` | Merge by product id; report missing |
| `category` | `categories` + `products.category_id` | Exact match against 16 category codes; apply legacy aliases only if explicitly listed |
| `price` (integer tenge) | `products.base_price_minor` | Multiply by 100 (`1 KZT = 100 tiyn`); reject non-integers |
| `oldPrice` | `products.compare_at_price_minor` | Multiply by 100; nullable |
| `badge` | `products.badge_code` | Map `Хит→hit`, `New→new`, `Сезон→season`, `Свежее→fresh`, unknown → null + report |
| `color` (unit label) | `products.package_label` / `net_content_*` | Parse labels such as `500 г`, `1 л`, `10 шт`, `20 пакетиков` |
| `image` | `product_images.storage_key` | Preserve relative path; verify file exists and checksum |
| `sizes` | `product_variants` | `[]` → one `default` variant; values → one variant per size; preserve labels |
| `sizes` / default | `product_variants.sku` | Generate `NS-<legacy_id>` for the default variant and `NS-<legacy_id>-<variant_key>` for other variants; `UNIQUE(store_id, sku)` catches collisions |
| — | `products.status` | `active` for imported products; archival is a later admin action |

### 3.2 Unit parsing

The existing `color` field mixes package size and unit. The importer must not guess silently. Use an explicit parser with a report:

| Example | `sale_unit` | `package_label` | `net_content_amount` | `net_content_unit` |
|---|---|---|---|---|
| `500 г` | `package` | `500 г` | 500 | `g` |
| `1 кг` | `kilogram` | `1 кг` | 1 | `kg` |
| `1 л` | `litre` | `1 л` | 1 | `l` |
| `1 шт` | `piece` | `1 шт` | 1 | `piece` |
| `10 шт` | `package` | `10 шт` | 10 | `piece` |
| `20 пакетиков` | `package` | `20 пакетиков` | 20 | `piece` |
| `250 г` | `package` | `250 г` | 250 | `g` |

Ambiguous values (e.g. `большая`, `1`, empty) are **blocked for manual classification**, not defaulted to kilograms.

### 3.3 Category mapping

Current 16 canonical categories are the target roots:

1. Овощи, фрукты, зелень
2. Молоко, сыр, яйца
3. Мясо, птица, фарш
4. Рыба и морепродукты
5. Колбасы, сосиски, деликатесы
6. Хлеб и выпечка
7. Готовая еда и кулинария
8. Замороженные продукты
9. Напитки
10. Бакалея
11. Консервы, соусы, кетчупы
12. Чай, кофе, какао
13. Сладости, снеки, чипсы
14. Здоровое питание (ЗОЖ / ПП)
15. Детские товары и питание
16. Бытовая химия и товары для дома

Legacy aliases are limited to the known historical names (`Овощи и фрукты`, `Молочное и яйца`, `Молочные продукты`). Any other category is a hard error requiring owner input.

### 3.4 Images

Current paths:

- Seed images: `assets/img/<name>.jpg` (tracked).
- Runtime uploads: `uploads/<name>.jpg` resolved by the current server from `UPLOAD_DIR`.
- Existing legacy path `assets/uploads/<name>.jpg` may exist from earlier versions.

For each image:

1. Resolve the physical file from the exported volume, not from Git.
2. Validate MIME by magic bytes, size, dimensions and readable decode.
3. Compute SHA-256 and size.
4. Copy to the target object storage/volume with a stable key (`products/<product_uuid>/<hash>.<ext>`).
5. Insert `product_images` only after upload succeeds.
6. Keep a mapping `source_path → target_key → checksum` for verification.
7. Do not delete source images during migration.

If an image is missing, fail that product into a quarantine report. Do not create a product with a broken image.

## 4. Pre-migration backup and freeze

Before the final run:

1. Announce a maintenance window; make the storefront read-only for writes (or stop admin writes).
2. Export the live `products.json` from the mounted volume using a read-only command.
3. Copy the entire live uploads directory; record file count and SHA-256 manifest.
4. Take a PostgreSQL base backup/snapshot (after the target DB exists) and record the timestamp.
5. Export current Git commit, `railway.json`, environment-variable names (not secret values) and server version.
6. Store backups off the application volume, encrypted, with at least two copies.
7. Verify the backup by restoring JSON and one image into a scratch environment.

Do not proceed if the export or checksum verification fails.

## 5. Staging schema and load process

Recommended approach: load into a dedicated staging schema, validate, then promote in one transaction.

```text
staging.import_runs
staging.legacy_products_raw
staging.legacy_product_translations
staging.legacy_images
staging.category_map
staging.product_map
staging.issues
```

### 5.1 Import run record

```
id uuid
source_checksum_sha256 text
source_path text
source_bytes bigint
started_at timestamptz
finished_at timestamptz
status text  -- running | validated | failed | promoted
counts jsonb
report jsonb
```

### 5.2 Load steps

1. Compute SHA-256 of the exported `products.json`.
2. Validate JSON syntax and array shape.
3. Insert raw products into `legacy_products_raw` without transformation.
4. Load translations from `product-translations.js` through a small read-only extractor; do not execute untrusted code in a privileged process. Prefer reviewing a generated JSON file.
5. Build category map; fail on unknown categories.
6. Parse units; quarantine ambiguous rows.
7. Validate image references and hashes.
8. Insert categories and category translations with the target `store_id`.
9. Insert products with new UUIDs, `legacy_id` and `store_id`.
10. Insert product translations (RU required, KK optional but reported) with the same `store_id`; enforce unique slug.
11. Insert images, exactly one `is_primary=true` per product, with checksum.
12. Insert one or more variants with explicit `store_id`, SKU and variant key.
13. Initialize only `store_inventory` to `0` or an explicit opening quantity; **never invent stock**. There is no second central inventory table in the MVP.
14. Run validation queries; write a report.

### 5.3 Suggested SQL patterns

All inserts use `ON CONFLICT` on natural keys so reruns are safe:

```sql
INSERT INTO products (id, store_id, category_id, legacy_id, status, sale_unit,
                      package_label, base_price_minor, compare_at_price_minor,
                      currency)
VALUES (...)
ON CONFLICT (store_id, legacy_id) DO UPDATE
SET category_id = EXCLUDED.category_id,
    package_label = EXCLUDED.package_label,
    base_price_minor = EXCLUDED.base_price_minor,
    compare_at_price_minor = EXCLUDED.compare_at_price_minor,
    updated_at = now();
```

Product translation upsert (the `store_id` is required by the schema and composite FK):

```sql
INSERT INTO product_translations (product_id, store_id, locale, name, slug, description, details)
VALUES (...)
ON CONFLICT (product_id, locale) DO UPDATE
SET name = EXCLUDED.name,
    description = EXCLUDED.description,
    details = EXCLUDED.details;
```

Use a transaction per batch; do not hold a single transaction open for the entire image upload.

## 6. Duplicate detection

Run these checks before insert and again after:

| Check | Action |
|---|---|
| Duplicate `legacy_id` | Hard fail; source is corrupt |
| Duplicate normalized `(name_ru, package_label, category)` | Report; require owner decision, do not auto-merge |
| Duplicate image checksum across products | Report; could be intentional shared image, but review |
| Duplicate variant SKU within a store | Fail; `UNIQUE(store_id, sku)` is the enforcement point; generate a unique candidate only with owner approval |
| Duplicate category code/name | Fail; categories must be unique per store |
| Same phone as multiple customers | Merge only through an explicit customer-merge procedure; never silently |
| Missing RU translation | Fail product import |
| Missing KK translation | Warning; fallback to RU |
| Ambiguous unit | Quarantine |
| Missing image | Quarantine |

## 7. Validation and reconciliation

### 7.1 Counts

```sql
SELECT count(*) FROM products WHERE store_id = :store_id;           -- expected 12 (or live count)
SELECT count(*) FROM product_translations WHERE locale = 'ru';      -- at least product count
SELECT count(*) FROM product_variants;                              -- >= product count
SELECT store_id, sku, count(*) FROM product_variants
GROUP BY store_id, sku HAVING count(*) > 1;                        -- must return zero
SELECT count(*) FROM product_images;                                -- equals resolved image count
SELECT category_id, count(*) FROM products GROUP BY category_id;    -- compare to manifest
```

### 7.2 Financial checks

```sql
SELECT sum(base_price_minor) FROM products;                         -- compare to sum(price)*100
SELECT count(*) FROM products
WHERE base_price_minor < 0 OR compare_at_price_minor < base_price_minor;
```

Assert zero rows for invalid prices and invalid units.

### 7.3 Translation checks

- Every product has `ru` name and description.
- No empty strings after trim.
- `kk` coverage is reported; current seed expects 12/12.
- `details` is a JSON array, not a string or object.

### 7.4 Image checks

- Every `product_images.checksum_sha256` matches the uploaded object.
- Every product has exactly one primary image.
- No file path contains `..`, absolute paths or unexpected schemes.
- Public URL `/uploads/<key>` returns 200 in staging.

### 7.5 API parity

Run the existing storefront against staging and compare:

- catalog count and category counts;
- every product name, description, details and unit;
- RU and KZ rendering;
- price display and old price;
- product modal and cart;
- image rendering.

A JSON diff tool should report zero unexpected differences.

## 8. Cutover plan

1. Freeze writes; announce read-only.
2. Re-export products/uploads and verify checksums.
3. Run final staging import.
4. Validate and obtain owner sign-off on the report.
5. Run the promotion transaction:
   - insert categories/products/translations/images/variants;
   - initialize `store_inventory` with approved quantities;
   - verify constraints.
6. Switch the application feature flag from JSON to PostgreSQL for reads.
7. Test read-only storefront, admin read, and image URLs.
8. Re-enable admin writes only after the DB read path passes.
9. Keep JSON/uploads unchanged for the agreed rollback window.
10. Monitor errors, order creation and stock for at least 48 hours.

## 8.1 Production migration architecture

The validation files in `validation/postgres/migrations/` are **not** approved production migrations. They were reconstructed to test the design. The production foundation now has `migrations/` (26 timestamped migrations) and `scripts/migrate.sh` (checksum/advisory lock); see `POSTGRESQL-FOUNDATION-IMPLEMENTATION-REPORT.md`. Staging/production credentials and migration application remain unperformed.

### 8.1.1 Naming and ordering

- File: `YYYYMMDDHHMMSS__short_description.sql` (UTC timestamp, lowercase snake case).
- One concern per migration; never edit an applied migration.
- Ordering is lexical by timestamp; timestamps must be unique.
- Include a paired `*.down.sql` only where the change is safely reversible.
- Mark irreversible/data migrations with a header comment and a forward-fix plan.

### 8.1.2 Metadata

Production `schema_migrations` should record:

| Column | Purpose |
|---|---|
| `version` | Timestamp/name; PK |
| `name` | Human-readable description |
| `checksum_sha256` | Hash of the exact file |
| `applied_at` | Commit time |
| `execution_ms` | Duration |
| `applied_by` | Migration runner/operator |
| `success` | Must be true for an applied migration |

Applied migration verification compares the checksum of every file to metadata. A mismatch is a hard stop; do not auto-repair.

### 8.1.3 Locking and concurrency

Before reading pending migrations, the runner acquires a session-level advisory lock:

```sql
SELECT pg_advisory_lock(hashtext('nissomarket:migrations'));
```

Only one runner may hold the lock. Use `pg_try_advisory_lock` for a fail-fast CI/staging run. Always release in `finally`/connection close. Do not use a table-row lock that is lost on crash without cleanup.

### 8.1.4 Transactions

- Each migration runs in its own transaction by default, including its metadata insert.
- Statements that cannot run inside a transaction (`CREATE INDEX CONCURRENTLY`, some extension/operational changes) must be a separate migration marked `-- migrate:no-transaction`, with idempotent guards and explicit failure handling.
- If a migration fails, its transaction rolls back; no success row is written; the runner stops.
- DDL and metadata are committed atomically where possible.

### 8.1.5 Failure and recovery

- Fail fast; never continue after a failed migration.
- Record the failure outside the transaction (operator log/alert) with version, checksum, SQLSTATE and request ID.
- For a failed reversible migration: fix forward with a new migration or restore the pre-migration backup.
- For an irreversible data migration: stop writes, restore the pre-migration backup/PITR, fix the transformation, rerun.
- Never edit an applied migration; never delete a migration row to force a re-run.
- `DROP SCHEMA`/destructive resets are prohibited outside disposable validation databases.

### 8.1.6 Reversible vs irreversible

| Class | Examples | Down migration? |
|---|---|---|
| Reversible schema | add nullable column, add index/table | Tested down allowed |
| Destructive schema | drop column/table | Do **not** pretend reversible; forward-fix/backup |
| Data transformation | price conversion, category remap, dedupe | No down; backup + reconciliation + forward-fix |
| Constraint tightening | add FK/unique after cleanup | Down may be possible but data cleanup is not reversible |

A down migration must be tested on a disposable database. It must not drop data that cannot be reconstructed.

### 8.1.7 CI validation

On every change:

1. Start a clean PostgreSQL 16 container/database.
2. Apply all pending migrations from zero.
3. Verify metadata/checksums.
4. Run schema/constraint/concurrency/integration tests.
5. Run a second clean apply and compare normalized schema hash.
6. Test failure injection and migration lock behavior.
7. Confirm no production credentials are available to the job.

### 8.1.8 Staging procedure

1. Freeze writes or use a maintenance flag.
2. Take a verified backup/PITR marker.
3. Run the migration with the advisory lock; capture logs/checksums.
4. Verify tables/constraints/indexes and row counts.
5. Run read-only smoke tests and a controlled test order/refund.
6. Re-enable writes; monitor.
7. Keep the old JSON/uploads and pre-migration backup for the rollback window.
8. Record the migration version and operator.

### 8.1.9 Validation artifact boundary

`validation/postgres/migrations/` remains a test fixture. It must not be copied into production migration history, and its checksums are not production migration checksums.

## 9. Rollback plan

Rollback is required if validation fails, prices differ, images are missing or checkout errors exceed the agreed threshold.

1. Disable writes and the DB feature flag.
2. Point reads back to `products.json` and the previous upload path.
3. Keep the PostgreSQL schema and imported rows untouched for diagnosis.
4. Restore the pre-cutover JSON and uploads snapshot only if the old source was modified.
5. Re-enable the old admin and WhatsApp checkout.
6. Record the failed run in `staging.import_runs` and publish a postmortem.
7. Do not delete imported DB rows until the cause is understood and a cleanup plan is approved.

Data migration is reversible only if the old JSON and images remain intact. That is why no destructive cleanup is allowed during the transition.

## 10. Explicit non-goals

- Migrating browser `localStorage` orders into financial orders.
- Importing order history from customers’ devices.
- Deduplicating customers without an approved identity rule.
- Creating opening stock automatically from product availability assumptions.
- Migrating old customer PII beyond what is required and consented to.

## 11. Approval gates

The migration must not run until the owner approves:

1. The source export (live volume, not Git).
2. The unit-classification report.
3. The image manifest and storage target.
4. Opening stock quantities.
5. The rollback window and responsible person.
6. The final reconciliation report.
