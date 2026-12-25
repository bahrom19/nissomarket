# Production migration set

These are the Phase 1 production migrations. They are separate from `validation/postgres/migrations/`, which is disposable test DDL.

## Phase 42.7 mandatory maintenance warning

**Migration 60 is the single atomic migration for the original Phase 42.7 variant-cart release and is not backward-compatible with the current cart backend. It must not be deployed as a rolling migration.**

- `20261223100000__cart_items_variant_schema.sql` (Migration 60) now contains both the cart variant schema changes and the former Migration 61 order-item snapshot changes. It changes `cart_items` to variant identity by `variant_id`, replaces the product-based primary key and adds the historical order snapshot columns/composite FK. It is incompatible with the old cart backend.
- The former separate Migration 61 (`20261223110000__order_items_variant_snapshot.sql`) was retired before first application. At consolidation both files were untracked, no commit contained either one, and the persistent Staging/local test databases were at migration 59. There is no separate Migration 61 in that original release and no schema-60-only migration boundary.
- The later `20261224100000__strict_checkout_enabled_guard.sql` is a separate forward Migration 61 for checkout guard hardening. It replaces only the order-guard function, does not alter tables or data, and keeps the existing trigger binding, advisory lock, owner and grants.
- The old and new backends must not serve traffic at the same time on the target schema. Stop all application/cart/checkout traffic before Migration 60; disabling checkout alone is not enough.
- The required order is: **stop traffic → Migration 60 → verify cart and order constraints → deploy the new application and Service Worker v40 → smoke checks → resume traffic**.
- Migration 60 must be applied as one migration file. Any failure inside it rolls back the whole transaction to schema 59 and writes no `schema_migrations` row.
- After Migration 60 commits, do not resume the old backend.
- Do not enable checkout as part of this migration. Enabling checkout requires a separate decision after the release is verified.
- There are no down migrations. Rollback requires restoring from a restore-verified backup (accepting data loss after the backup point) and redeploying a compatible application version, or applying a forward-fix.
- See the [Phase 42.7 variant-cart maintenance runbook](../docs/release/phase-42-7-variant-cart-maintenance.md) for the full sequence, pass/block criteria, restore procedure and PWA rollback limits.

## Phase 42.7.44 strict checkout guard (Migration 61)

Added `20261224100000__strict_checkout_enabled_guard.sql`. It is a separate forward migration after Migration 60. It replaces only `public.app_guard_checkout_enabled_before_order()` and keeps the existing trigger binding, shared advisory lock, `SECURITY DEFINER`, `search_path`, owner and grants.

The order guard allows `public.orders` INSERT only when `stores.settings.checkout_enabled` is a JSON boolean `true`. `false`, `"true"`, `1`, JSON `null`, missing and every other type/value fail closed with `P0001 CHECKOUT_PAUSED`. No table or data shape is changed. Target schema count becomes `61`, latest version `20261224100000`.


## Variant GTIN and purchase cost

Added `20261225180000__variant_gtin_cost.sql`. It adds nullable `product_variants.gtin` (raw text) and `product_variants.cost_price_minor` (bigint), with only a non-negative cost constraint and a non-unique GTIN lookup index. GTIN normalization, check-digit validation and duplicate resolution remain import/reporting concerns and are intentionally not enforced by the database. Target schema count becomes `63`, latest version `20261225180000`.

## Run

One-time DBA bootstrap (provisioning role with `CREATEROLE`; not the app role):

```bash
PGHOST=... PGPORT=... PGUSER=<provisioning-role> PGDATABASE=... \
  scripts/bootstrap.sh
```

The bootstrap creates the functional roles and the separate login identity
`nissomarket_migrator_login`. Set its password/credential through your secret
manager; no password is stored in this repository. Then run migrations as the
login identity:

```bash
PGHOST=... PGPORT=... PGUSER=nissomarket_migrator_login PGDATABASE=... \
  scripts/migrate.sh
```

The runner:

1. `SET ROLE nissomarket_migrator` then `SET ROLE nissomarket_owner`.
2. Creates `public.schema_migrations` if absent.
3. Takes `pg_advisory_lock(hashtext('nissomarket:migrations'))`.
4. Verifies applied versions/checksums.
5. Applies pending files in lexical timestamp order, each in a transaction.
6. Records version/name/checksum metadata.
7. Releases the lock.

Do not connect as `nissomarket_migrator` directly: it is `NOLOGIN`. Do not
grant `nissomarket_migrator_login`, `nissomarket_migrator` or
`nissomarket_owner` to the app role.

## Packaging a migration-runner archive

Do not tar a macOS checkout with a broad glob: AppleDouble `._*` resource-fork
entries can be extracted alongside the SQL files and were previously treated as
migrations. Use the dedicated packager:

```bash
scripts/package-migration-runner.sh /tmp/nissomarket-migration-runner.tar
```

The packager copies only `scripts/migrate.sh` and canonical
`[0-9]{14}__*.sql` migration files, disables AppleDouble/extended-attribute
metadata, verifies the resulting archive and refuses to publish it if hidden
metadata is present. `scripts/migrate.sh` also ignores hidden `._*` files when
scanning a directory and rejects unexpected non-hidden `.sql` names instead of
recording them in `schema_migrations`.

## Rules

- Never edit an applied migration. Add a new forward migration.
- `.down.sql` is allowed only for safely reversible changes; do not create a fake down for destructive/data changes.
- Irreversible data changes require a verified backup/PITR and a forward-fix plan.
- A checksum mismatch is a hard stop; do not delete metadata to force a rerun.
- A failed migration transaction rolls back; no success row is written. Restore/fix forward before retrying.
- Do not use `validation/postgres/migrations/` for staging or production.
- Do not run without a disposable/staging backup and a named operator.

## Recovery

1. Stop the application deploy; keep writes off.
2. Read the failing version/SQLSTATE and confirm no partial DDL.
3. Restore the pre-migration backup/PITR if data/schema is unsafe.
4. Fix with a new migration (forward-fix); never edit the failed file if it was distributed.
5. Re-run with an advisory lock; verify `schema_migrations`, constraints and smoke tests.

## Signed auth keys

`migrations/20261211171600__signed_auth_context.sql` creates `auth_keys`. It contains HMAC secrets and is owner-only.

- Do not expose `auth_keys` to `nissomarket_app`.
- Provision the secret through the same secret-management path used by the trusted backend; do not commit it.
- Sign with the current `key_id`; keep old keys until `valid_until` for rotation.
- Revoke sessions by setting `sessions.revoked_at`; the verifier checks it.
- There is deliberately no signing function in PostgreSQL.

## Auth-service identity

`scripts/bootstrap.sh` also creates `nissomarket_auth` (NOLOGIN) and `nissomarket_auth_login` (LOGIN, credential external).

- Backend auth service connects as `nissomarket_auth_login` with `-c role=nissomarket_auth`.
- It may read users/sessions/password hashes and create/revoke sessions, but **not** read `auth_keys`.
- `nissomarket_app` remains unable to read sessions/users/password hashes/auth_keys.
- The HMAC secret is provisioned separately (owner-only `auth_keys` + backend secret manager); never in a migration or repository.
- `scripts/bootstrap-superadmin.js` is the only first-admin path; it refuses a second bootstrap.

## Rate-limit keys

`AUTH_RATE_LIMIT_HMAC_SECRET` is a separate keyed-hash secret for account/IP bucket identifiers; never reuse `AUTH_HMAC_SECRET`. `AUTH_RATE_LIMIT_KEY_ID` versions the namespace and may be rotated with a controlled bucket reset. Old buckets are removed by `auth_rate_limit_cleanup`; auth audit events by `auth_event_cleanup`.


## Phase 16 additions

Added `20261212100000` plus grant migrations for cart/order catalog role. Existing 31 migrations are unchanged.

## Phase 42.7.3 additions

Added `20261223100000__cart_items_variant_schema.sql`. It expands `cart_items` to use `variant_id`, backfills the default variant, adds the composite variant/product/store FK, and replaces the product-based cart item PK. Cart API, checkout, order logic and frontend are not changed by this migration; deploy the schema only after the variant-aware cart backend/frontend phases are ready.

## Phase 42.7.6B additions

The former `20261223110000__order_items_variant_snapshot.sql` added nullable historical order-item snapshot columns `size_label` and `package_label` and the composite variant/product/store FK. Existing order rows are not rewritten; preflight stops on historical variant/product/store mismatches.

## Phase 42.7.15 atomic consolidation

The former Migration 61 was folded into `20261223100000__cart_items_variant_schema.sql` before first application. The original files were untracked, no commit contained them, and no persistent environment had applied 60 or 61. Migration 60 therefore commits the cart variant schema, historical cart backfill, order snapshot columns, both composite constraints and the final order-item FK in one transaction. There is no separate Migration 61 and a failed Migration 60 must leave schema 59 with no migration record.

## Phase 42.7.18 backend schema guard support

Migration 60 now also grants `SELECT` on `public.schema_migrations` to `nissomarket_catalog`. The new backend startup guard needs to read the migration ledger as its catalog role; before this grant the app roles could not query that table. The grant is inside atomic Migration 60, so the schema version remains 60 and a failed Migration 60 rolls the grant back with everything else. Schema 59 has no such grant and cannot satisfy the guard. This change was made before first application against any persistent environment; Staging remained at 59.

## Phase 42.7.79 pending order expiry

Added `20261224160000__pending_order_expiry.sql`. It creates the internal `order_expiry_worker` service principal with only `orders.update` and `inventory.adjust` (needed by the existing reservation-release path) and a non-human Argon2 password hash, plus `app_expire_stale_orders()`. The function uses a transaction-scoped advisory lock, locks each order with `FOR UPDATE`, rechecks status/payment/age after the lock, and transitions eligible unpaid `pending` orders through the existing `app_transition_order()` path. Cash orders expire after 60 minutes; remote/QR orders after 30 minutes; authorized/paid/partially-paid payments and confirmed/preparing/ready/out_for_delivery/completed/cancelled/expired orders are excluded. Reservation release remains the existing `orders_release_inventory_on_cancel` trigger.

The existing `server.js` process starts an in-process 60-second scheduler after authentication initializes and stops it during graceful shutdown; it does not require a new Railway service, cron job, or external infrastructure. The scheduler calls the DB function through the auth DB role. Set `ORDER_EXPIRY_INTERVAL_MS=0` only to disable it for local test runs; production uses the 60000 ms default.

The scheduler requires an explicit `ORDER_EXPIRY_ROLLOUT_CUTOFF` timestamp (ISO-8601 with timezone, for example `2026-12-25T05:00:00Z`). Only orders with `placed_at` strictly after this cutoff are eligible for automatic expiry. If the variable is absent or invalid, the scheduler is not started and no orders are expired. This rollout gate is separate from the 60/30-minute TTL rules.
