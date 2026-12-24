# Phase 42.7 Variant Cart Maintenance Runbook

> **Status:** prepared, not executed. This document is not a deployment approval.
> **Scope:** Nissomarket Staging only. Database: `railway`. Migration:
> `20261223100000` (atomic Migration 60, including the former Migration 61).
> Application: variant-aware cart/checkout with Service Worker v40. Checkout
> remains disabled.
>
> **Hard stop:** Never use this runbook against Real Production. Never resume
> traffic if any gate below is BLOCKED.

## References

- [Migration rules and runner](../../migrations/README.md)
- [Atomic Migration 60: variant cart and order snapshot](../../migrations/20261223100000__cart_items_variant_schema.sql)
- [Migration checksum manifest](../../migrations/SHA256SUMS.txt)
- Former Migration 61 (`20261223110000__order_items_variant_snapshot.sql`) is folded into Migration 60; it is not a separate migration file.
- [Service Worker v40](../../sw.js)
- [v39 to v40 PWA upgrade test](../../tests/e2e/pwa-variant-upgrade.test.js)
- [Test environment requirements](../../tests/README.md)

## 0. Impossible shortcuts

The following are not safe and must not be used:

- running Migration 60 while any old cart backend can still serve traffic;
- deploying the new backend before Migration 60;
- treating the former Migration 61 as a separate migration or applying its DDL separately;
- using checkout-only maintenance while cart APIs remain public;
- treating a backup as valid without a restore test;
- assuming PITR exists unless availability and restore have been independently
  confirmed;
- rolling back to the old backend after Migration 60 simply because the old
  application image is still available;
- resuming traffic while any client can still use the v40 variant frontend
  against a schema-59/product-cart backend;
- inserting a default variant to make a legacy local cart compatible.

## 1. Roles, approval and maintenance window

Record actual names and timestamps in the sign-off section.

| Role | Responsibility |
|---|---|
| Release approver | Approves the maintenance window and go/no-go gates |
| DB operator | Backup verification, migrations, schema/data checks |
| Application operator | Traffic stop, deployment, health checks |
| Verifier | Independently repeats required checks; records evidence |
| Incident/rollback owner | Owns stop decision, restore/roll-forward decision |

Before starting, record:

```text
Release commit / branch:
Maintenance window start (local + UTC):
Maintenance window end (local + UTC):
Named DB operator:
Named application operator:
Verifier:
Incident/rollback owner:
Backup identifier and restore-test identifier:
```

**PASS:** every role is filled, the window is approved, and the release commit is
frozen.

**BLOCKED:** any role or window is missing, or the release is not frozen.

## 2. Pre-maintenance gates

All pre-window gates must be PASS before traffic is stopped. The final
pre-migration backup is then captured after traffic stop and must be PASS before
Migration 60. A later failure does not retroactively make an earlier gate pass.

### 2.1 Release set

- HEAD, branch and approved commit are recorded.
- The release commit contains all files from the approved local release audit
  plus the documentation files.
- No application code, test, migration or configuration file differs from the
  approved commit.
- The untracked files from the local audit have been intentionally included in
  the release commit; none are omitted.

```text
git status --short
git diff --check
git show --stat <RELEASE_COMMIT>
```

**PASS:** all expected files are present, no unexpected files are present,
`git diff --check` succeeds, and the checksum manifest is current.

**BLOCKED:** missing migration/test files, unexpected source/config changes, or a
failed whitespace check.

### 2.2 Migration checksum

Verify the single atomic Migration 60 against `migrations/SHA256SUMS.txt`:

```text
baa160754a3b5532b926a724a86138b97cbae36ed3e65cf02acd700b467820b2  20261223100000__cart_items_variant_schema.sql
```

The former Migration 61 is folded into this file and must not exist as a separate migration.

**PASS:** hash matches and the separate `20261223110000` file is absent. **BLOCKED:** any hash or manifest mismatch, or a separate Migration 61 remains.

### 2.3 Staging project and schema

Confirm, using the approved Staging connection:

```text
Railway project name: Nissomarket Staging
Database: railway
Current database: railway
Latest migration: 20261222100000
Migration count: 59
checkout_enabled: false
```

The project name must be exactly **Nissomarket Staging**. Do not choose a
project by environment label alone and do not select a Real Production project.

**PASS:** all values match, the connection is read-only for prechecks, and the
project is the intended Staging project.

**BLOCKED:** project/database mismatch, schema not at 59, or checkout already
enabled.

### 2.4 Data preflight

Use the read-only queries in [Appendix A](#appendix-a-read-only-preflight-sql).
Record the results. The last approved Staging baseline after the 74-cart cleanup
was:

```text
carts = 15
active carts = 12
converted carts = 3
active carts with items = 12
active empty carts = 0
cart_items = 15
customers = 3
orders = 3
order_items = 3
payments = 0
```

If current values differ, stop and re-audit. Do not silently accept new test
data.

Required results:

- every cart item maps to an existing product/store and exactly one default;
- every product has exactly one active default variant;
- no missing/default-inactive variants for cart items;
- no duplicate future key `(cart_id, variant_id)`;
- no product/store/variant mismatch;
- existing order_items all have valid variant/product/store links;
- cart count, quantity sum and snapshot total are unchanged.

**PASS:** all preflight results match the approved conditions.

**BLOCKED:** any count change is unexplained, any guard would fail, or any
variant/order mismatch exists. Do not repair data during this runbook.

### 2.5 Backup and restore verification

A backup is not verified until it has been successfully restored in an isolated
environment. Before the window:

- confirm the approved backup method and retention;
- confirm the backup covers the pre-migration database state;
- perform a restore test in an isolated environment and record the result;
- identify the exact backup recovery target, or a PITR target only when PITR
  availability and restore have been independently confirmed;
- do not assume PITR is available; if PITR availability is not independently
  confirmed and restore-tested, plan for full-backup restore only.

After traffic is stopped, take the final pre-migration backup. Record its
identifier and, only if PITR has been independently confirmed, its recovery
target. Do not start migrations while the final backup is unverified.

**PASS:** restore test is documented, the final backup is captured after traffic
stop, and the recovery target is recorded.

**BLOCKED:** no restore-tested backup, no final backup, or PITR is being assumed
without confirmation.

### 2.6 Maintenance window and traffic plan

- maintenance window approved;
- public Staging traffic will be stopped, including cart and checkout APIs;
- operator access remains available through the approved path;
- no real customer orders or payments will be created for smoke tests;
- checkout remains off for the entire window.

**PASS:** window and stop plan are approved. **BLOCKED:** only checkout is being
disabled, traffic remains public, or checkout is enabled.

## 3. Stop application/cart traffic

Stop all application traffic that can reach the old cart/checkout backend, not
only the checkout button. The old backend is incompatible with schema 60+.

The stop must be confirmed from the public edge and from the application process
or platform. Do not rely on cache or a UI flag as a traffic stop.

**PASS:** no public cart/checkout requests can reach the old backend; the site is
in the approved maintenance state; operators can still reach the deployment and
database operations path.

**BLOCKED:** any old backend instance can still serve a cart/checkout request,
or the stop is only a UI-level checkout disable.

**After this point, do not resume traffic until every remaining gate is PASS.**

## 4. Re-run preflight after traffic stop

Repeat the read-only checks from section 2.4 and Appendix A after traffic is
stopped and the final backup is recorded. Confirm there was no intervening
change.

**PASS:** schema 59, migration count 59, all data checks unchanged, backup
identifier recorded, old backend unreachable publicly.

**BLOCKED:** schema/count/data changed, backup failed, or traffic is still
active. Keep traffic stopped.

## 5. Atomic Migration 60 (includes former Migration 61)

Migration 60 is destructive at the schema level: it replaces the cart primary key,
makes `variant_id` mandatory, and adds the historical order snapshot columns and
composite FK. The former Migration 61 DDL is contained in this same file and is
applied in the same transaction. There is no separate Migration 61 execution.

Migration 60 also grants the catalog role read access to
`public.schema_migrations`; the new backend startup guard uses that ledger to
verify count 60, latest version `20261223100000` and the applied checksum before
opening its HTTP port. The grant is part of the same atomic transaction.

Apply the release migration set once with the migration runner:

```bash
cd <RELEASE_CHECKOUT>
MIGRATIONS_DIR=<RELEASE_CHECKOUT>/migrations \
PGHOST=<staging-host> \
PGPORT=<staging-port> \
PGUSER=nissomarket_migrator_login \
PGDATABASE=railway \
scripts/migrate.sh
```

Do not apply any part manually with `psql`. A failure anywhere in Migration 60
must roll back the complete transaction to schema 59, with no `schema_migrations`
row for 60 and no partially created columns, constraints or indexes.

**PASS:**

- runner exits 0;
- `schema_migrations` count = 60 and latest = 60; there is no separate 61 row;
- `cart_items.variant_id` exists, is `NOT NULL`, and 15/15 rows have a value;
- no duplicate `(cart_id, variant_id)` and no product/store/variant mismatches;
- new PK `(cart_id, variant_id)`, composite FK and `cart_items_variant_idx` exist;
- `product_variants(id, product_id, store_id)` composite unique exists;
- the cart backfill count, quantity sum and snapshot total are unchanged;
- no cart/order/payment data was deleted;
- the former 61 order snapshot columns/composite FK checks in section 6 pass;
- old backend remains unreachable publicly.

**BLOCKED:** any migration error, guard failure, count/hash mismatch, or data
change. If Migration 60 fails, the transaction must leave schema 59 with no 60
row. Do not resume an old backend. Keep traffic stopped and follow the restore /
forward-fix procedure in section 13.

## 6. Former Migration 61 checks (inside Migration 60)

There is no separate Migration 61 command. After Migration 60 exits successfully,
verify the order snapshot section of the same migration:

```text
order_items.size_label / package_label: nullable and present
order_items variant/product/store composite FK: present
schema_migrations: count = 60, latest = 60, no separate 61 row
```

**PASS:**

- `order_items.size_label` and `order_items.package_label` are nullable and
  present;
- composite FK `(variant_id, product_id, store_id)` exists;
- all 3 historical order_items still exist and match product/variant/store;
- no historical order data, cart data or product prices were rewritten;
- the target schema is fully applied before any new application traffic.

**BLOCKED:** any missing object, drift, count mismatch, or separate 61 migration
state. If the combined migration did not apply, no partial Migration 60 state is
acceptable; keep traffic stopped and follow the restore / forward-fix procedure
in section 13.

## 7. Deploy the compatible application and Service Worker v40

Deploy only the approved release commit that contains:

- variant-aware cart/checkout backend;
- backend startup schema guard (`schema-compatibility.js`) that requires schema
  version `20261223100000`, migration count 60 and the applied checksum, and
  exits before listening on any mismatch or check error;
- all frontend variant-aware assets;
- atomic Migration 60 (including the former Migration 61 SQL) and its tests in
  the release commit;
- `sw.js` with `CACHE_VERSION = "v40"`;
- checkout configured disabled.

Do not enable checkout during this deployment. Do not mix old and new
application instances behind public traffic.

**PASS:** deployment completes with the approved commit, all instances are on the
new code, the new backend passes its schema startup guard, checkout remains
disabled, and public ingress is still closed.

**BLOCKED:** mixed old/new instances, checkout enabled, missing Release assets,
or failed deployment while public traffic is open. Keep traffic stopped.

## 8. Health checks

Run the approved health checks before public smoke tests:

```text
GET /api/health/live
GET /api/health/ready
```

The new backend must pass its schema guard before it opens the HTTP port. The
`/api/health` and `/api/health/ready` payloads include `checks.schema`, and ready
also re-checks the schema compatibility state. If the startup guard fails, the
process exits before listening; health endpoints are then intentionally
unreachable rather than reporting ready.

Also confirm the public shell loads and the process is serving the new build.

**PASS:** both health endpoints succeed, `checks.schema=true`, the public shell
loads, and logs show no startup/database failures.

**BLOCKED:** any failed health check, schema check failure, error loop, missing
assets or database failure. Keep traffic stopped.

### 8.1 Startup/guard failure after Migration 60

Confirmed locally in isolated Phase 42.7.18 failure injection:

- schema 59: the backend process exited with code 1 before opening the HTTP port;
- schema 60: the backend started and `/api/health/live` and `/api/health/ready`
  returned `200` with `checks.schema=true`;
- catalog DB unavailable at startup: the process exited with code 1 before
  listening; no health endpoint was served;
- unknown schema version, or loss of ledger read access: the process exited with
  code 1 before listening;
- after a successful startup, an unknown schema ledger entry made
  `/api/health/live` remain `200` while `/api/health/ready` returned `503` with
  `checks.schema=false`;
- schema remained at Migration 60 in all of these local checks;
- no old backend was started in these failure scenarios.

The earlier Phase 42.7.17 result where an unreachable catalog database still
produced `live=200`/`ready=503` was before the startup guard existed and is
superseded by the fail-before-listen behavior above.

Safe order when the new backend fails after Migration 60:

1. Keep public traffic stopped.
2. Keep schema 60. A new-application startup or health failure is not a migration
   failure and does not justify returning to schema 59.
3. Do not start the old backend as a fallback. The old backend can start on
   schema 60 but is unsafe there; see section 13.3.
4. If the process exited before listening, treat that as fail-closed and do not
   expect health endpoints. If it is running but ready reports
   `checks.schema=false`, stop and remove the unhealthy new instance.
5. Correct the configuration or database connectivity and redeploy the new
   backend; verify `/api/health/live`, `/api/health/ready`, the public shell and
   smoke checks before traffic.
6. If the new backend cannot be fixed forward, section 13 restore and section 14
   client transition remain required. Both are currently **BLOCKED**; there is no
   tested old-backend fallback on schema 60.

**PASS:** the failure is fail-closed, schema remains 60, traffic stays stopped,
and the new backend is not replaced by the old backend. Redeployment and recovery
still receive the normal deployment gates.

**BLOCKED:** returning to schema 59 because only the new application failed,
starting the old backend on schema 60, opening traffic during a failed new
deployment, or relying on an untested restore/client bridge.

## 9. Smoke checks

Use the Staging test catalog and operator-controlled browser profiles. Do not
create real customer orders or payments. Checkout remains disabled.

Required smoke checks:

1. Public product variants API returns the active variants and a default only as
   selected product metadata, not as a fallback for a lost cart variant.
2. Add and update a cart line using an explicit `variantId`; observe the request
   contains `variantId` and the server cart stores that selected variant.
3. Verify a non-default selected variant is not replaced by the default.
4. Verify an invalid/missing `variantId` is rejected rather than defaulted.
5. PWA v39-to-v40 smoke in an isolated browser profile:
   - v39 cache is removed;
   - v40 is installed;
   - no infinite reload occurs;
   - local cart retains the selected `variantId`;
   - the server cart retains the selected variant;
   - no v39 cached frontend continues issuing variantless requests.
6. Read order history and confirm historical snapshots are intact.
7. Confirm checkout remains blocked by the `checkout_enabled=false` guard.
8. Confirm no new orders, payments, reservations or stock movements were created
   by smoke activity.
9. Verify the cart contract gate: a request without
   `X-Cart-Contract-Version` or with an unsupported version returns `426`
   (`CART_CONTRACT_REQUIRED` / `CART_CONTRACT_UNSUPPORTED`) and does not create or
   modify cart data; the new frontend with version `2` succeeds. This behavior was
   confirmed locally in Phase 42.7.17, but the Staging smoke still must verify it
   against the deployed instance.

The last approved Staging catalog had 12 products with one active default variant
each. Do not create additional variants/products during this runbook without a
separate approved test-data change; existing automated suites cover
multi-variant behavior.

**PASS:** all checks pass, no checkout/order/payment creation occurs, no
`VARIANT_REQUIRED`/variant-contract failures appear for new clients, and legacy
cart requests without a supported contract version are rejected with `426`
without changing cart data.

**BLOCKED:** any failed object, any default substitution, any checkout creation,
any lost local variant, any legacy/unsupported cart request that mutates data, or
any unresolved old-client variantless request. Keep traffic stopped.

### PWA forced-reload risk

The v40 Service Worker force-navigates open windows once after activating a new
app cache. This preserves `localStorage`/cart, but may discard unsaved form input
and an open checkout modal. Checkout is disabled for this release, so this risk is
accepted only for the maintenance window. Re-evaluate before checkout is ever
enabled.

A tab left open without a browser Service Worker update check may remain on the
old client until its next update check/navigation.

## 10. Confirm checkout is disabled

Confirm directly from store settings and from the running application:

```sql
SELECT settings->>'checkout_enabled'
  FROM public.stores
 WHERE id = '00000000-0000-0000-0000-000000000001';
```

Expected result: `false`.

Also verify the UI and the checkout safety guard reject order creation while
disabled. Do not use this step to create an order.

**PASS:** database flag is exactly `false` and checkout guard blocks creation.

**BLOCKED:** flag is true, unknown, or any order/payment was created. Do not
resume traffic.

## 11. Resume public traffic

Resume only when:

- Atomic Migration 60 (including the former Migration 61 SQL) is applied and verified;
- public traffic has remained stopped through the entire sequence;
- the new application and Service Worker v40 are deployed;
- health checks and smoke checks pass;
- `checkout_enabled` is exactly `false`;
- no old v39 clients are known to be issuing variantless cart requests;
- final backup and restore path are recorded;
- sign-off is complete.

**PASS:** all conditions above are true and the release approver authorizes
traffic resumption.

**BLOCKED:** any condition is false. Keep traffic stopped.

## 12. Post-deployment monitoring

During the approved observation period:

- monitor 5xx responses, cart errors, `VARIANT_REQUIRED`, and checkout-paused
  responses;
- watch for clients still requesting the old v39 cache or variantless cart
  contract;
- verify Service Worker v40 cache activation and absence of reload loops;
- keep `checkout_enabled=false`;
- do not create real orders or payments for monitoring.

**PASS:** no new errors, no variantless cart traffic from active clients, no
reload loop, checkout remains false.

**BLOCKED:** new contract failures, widespread failures, or checkout enabled.
Owners must stop traffic and follow the rollback/forward-fix decision.

## 13. Restore and rollback

There are no down migrations. Migration 60 replaces the cart primary key; after
variant data is created, a safe automatic downgrade does not exist.

### 13.1 Restore from backup

1. Keep public traffic stopped.
2. Confirm the incident/rollback owner and the selected recovery point.
3. Restore from the verified backup (or a confirmed, restore-tested PITR target,
   if one actually exists).
4. Accept that data written after the backup/recovery point is lost.
5. Verify schema 59 and the application's database identity.
6. Deploy a compatible application version against schema 59.
7. Do not resume traffic until the client/PWA rollback requirements in section 14
   are satisfied.

**PASS:** restore succeeds, schema 59 is verified, data loss is explicitly
accepted and recorded, and compatible application validation passes.

**BLOCKED:** restore fails or cannot be verified, unknown data loss, schema 59
not restored, or traffic must remain off.

### 13.2 Rollback vs forward-fix

- If the combined Migration 60 fails, the whole transaction rolls back to schema 59
  and no separate schema-60-only state should exist. Keep traffic stopped and either
  restore or fix forward.
- Once variant cart/order data exists, forward-fix is preferred.
- A simple application rollback without schema restore cannot work.
- A schema restore plus old backend still faces the v40 PWA client problem in
  section 14.

**BLOCKED:** any attempt to resume the old backend after Migration 60 or to
return to schema 59 while v40 clients can still send variant requests.

### 13.3 Old backend on schema 60 — locally confirmed unsafe

Phase 42.7.17 ran the unmodified `HEAD` old backend against an isolated schema-60
database. It is not a safe fallback:

- `/api/health/live` and `/api/health/ready` returned `200`;
- `GET /api/cart` returned `200`, but the response omitted `variantId` and
  presented default/product metadata for a selected non-default variant;
- `DELETE /api/cart` returned `200` and removed the selected variant cart line;
- a product-based add failed with `400`, but that does not make the backend safe;
- there is no automatic startup guard that stops the old backend on schema 60.

Therefore returning the old backend to schema 60 is prohibited by procedure, not
prevented by the old code. The failure-injection and health-check scenarios did
not start the old backend; the compatibility run above was isolated and deliberate.

The Phase 42.7.18 startup schema guard is implemented in the new backend. It does
not apply to the old backend and does not make the old backend safe.

**BLOCKED:** automatic prevention of old-backend startup on schema 60. A
deployment owner must not run the old backend; this runbook does not claim a
technical enforcement that does not exist.

**BLOCKED:** using old-backend `GET`/`DELETE` behavior on schema 60 as a recovery
or rollback mechanism.

## 14. PWA rollback bridge

### Current-build status: BLOCKED

The current release does not contain a tested safe rollback path for v40 clients
against a schema-59/product-based cart backend. Restoring the database and
redeploying the old backend alone is not a safe rollback.

Phase 42.7.17 confirmed that the new schema-60 backend rejects legacy Cart API
requests without a supported contract version with `426` and no cart mutation.
The Phase 42.7.18 startup schema guard is likewise implemented only in the new
backend. Neither gate is a rollback bridge: after a schema 59 restore and
old-backend deployment both are absent, and v40 clients that send contract
version `2` are not protected by them. Section 14 therefore remains **BLOCKED**.

Reasons:

- A v40 client may still serve `app.js`/`server-cart.js` from its v40 cache and
  send `variantId` cart requests to a product-based backend.
- The old backend does not understand the schema-60 cart contract.
- Deploying old application assets does not guarantee that an open v40 tab leaves
  its v40 cache.
- The existing v39 Service Worker does not provide the same automatic
  open-window navigation guarantee as v40.
- There is no tested rollback maintenance surface that serves the rollback
  Service Worker and static frontend while denying cart/order APIs. A fully
  closed ingress prevents v40 clients from receiving the rollback update.
- A v40 cart POST includes both product identity and `variantId`. A product-based
  backend that ignores `variantId` can operate on the product and silently
  substitute default behavior.
- The current build has no server-side or edge enforcement that rejects a
  v40/variant client before it reaches a schema-59 product-based cart API.
- A v40 local cart may contain `variantId` values that the old product-based
  backend cannot represent.
- Clearing caches/local storage to force compatibility would violate the cart
  preservation requirement.
- Choosing a default variant to satisfy the old backend is forbidden.

### Required separate change

A safe rollback bridge requires a separately approved code/test change. It is
not implemented by this runbook. At minimum it must:

1. Keep cart/order APIs blocked and provide a controlled rollback surface that
   serves only the rollback Service Worker, maintenance/static assets and any
   approved client-update endpoint.
2. Provide a dedicated rollback Service Worker with a distinct cache version that
   removes the v40 app cache, claims clients, and performs a bounded one-time
   transition without a reload loop.
3. Serve a frontend compatible with schema 59/product carts.
4. Preserve local cart data without clearing storage and without replacing a
   `variantId` with a default.
5. Prevent checkout/order submission while a variant cart cannot be safely
   represented by the old backend.
6. Include automated coverage for v40-to-rollback-client transition, no variant
   requests to schema 59, no default substitution and local cart preservation.
7. Include a verification method proving that all clients that will receive
   traffic have left the v40 contract.
8. Include server-side or edge enforcement that prevents any v40/variant client
   from reaching a schema-59 product-based cart/order API until that client has
   completed the rollback transition. Telemetry alone is not an enforcement
   control.

Possible safe sequence **only after such a bridge exists**:

```text
traffic stopped for cart/order APIs
→ restore schema 59 from verified backup
→ expose only the controlled rollback surface; deny /api/cart and /api/orders
→ deploy old backend behind that surface
→ deploy approved rollback frontend + rollback Service Worker
→ verify all controlled clients leave v40 cache
→ verify server-side/edge enforcement prevents any untransitioned v40 client
  from reaching schema-59 cart/order APIs
→ verify local cart retained without default substitution and checkout blocked
→ verify no variantId requests reach schema 59
→ only then resume public traffic
```

### Mandatory checks before traffic resumption (future bridge only)

- Every client that will receive traffic has left the v40 cache/frontend, or is
  blocked by server/edge enforcement before it can call schema-59 cart/order APIs.
- No `/api/cart` item request with a `variantId` reaches the schema-59 backend.
- No old variant PATCH/DELETE route or product/default substitution occurs.
- Local cart data is retained; no cart is cleared and no `variantId` is replaced
  by a default.
- Checkout remains blocked for any cart that cannot be represented safely.
- Health, cart, order-history and inventory smoke checks pass.
- The release approver and incident/rollback owner sign off that the old API
  cannot be reached by an unverified v40 client.

**PASS:** all checks are proven by evidence, not assumption.

**BLOCKED:** any untransitioned v40 client can reach schema 59, any variant
request/default substitution occurs, any cart is lost, or the enforcement cannot
be proven. Keep traffic stopped.

**Current-build PASS condition:** none — the bridge is not present. Mark
**BLOCKED**.

**BLOCKED:** deploying old backend while v40 clients remain, relying on manual
cache clearing for users, clearing local storage, or defaulting variants.

**BLOCKED:** a full-stop ingress with no controlled rollback surface capable of
serving the rollback Service Worker/static update; v40 clients could not receive
the compatibility transition.

**BLOCKED:** resuming traffic without proving that no v40 client can send a
variant request to schema 59.

## 15. Sign-off

| Gate | PASS/BLOCKED | Evidence reference | Name | Timestamp |
|---|---|---|---|---|
| Release set and checksums |  |  |  |  |
| Staging project/database |  |  |  |  |
| Preflight data |  |  |  |  |
| Restore-verified backup |  |  |  |  |
| Traffic stopped |  |  |  |  |
| Atomic Migration 60 (cart + order snapshot) |  |  |  |  |
| Application/SW v40 deployed |  |  |  |  |
| Health checks |  |  |  |  |
| Smoke checks |  |  |  |  |
| `checkout_enabled=false` |  |  |  |  |
| Traffic resumed |  |  |  |  |

**Deployment approval:** `________________` (`PASS` / `BLOCKED`)

**Checkout enablement:** not included in this approval; requires a separate
decision.

## Appendix A: Read-only preflight SQL

Run with a read-only session and record results. Do not modify data.

```sql
-- A.1 Staging schema
SELECT max(version) AS latest_migration, count(*) AS migration_count
  FROM public.schema_migrations;
-- Expected before Migration 60: 20261222100000 / 59

-- A.2 Checkout flag
SELECT settings->>'checkout_enabled' AS checkout_enabled
  FROM public.stores
 WHERE id = '00000000-0000-0000-0000-000000000001';
-- Expected: false

-- A.3 Expected base counts
SELECT
  (SELECT count(*) FROM public.carts) AS carts,
  (SELECT count(*) FROM public.carts WHERE status='active') AS active_carts,
  (SELECT count(*) FROM public.carts WHERE status='converted') AS converted_carts,
  (SELECT count(*) FROM public.carts c
    WHERE c.status='active'
      AND EXISTS (SELECT 1 FROM public.cart_items ci WHERE ci.cart_id=c.id)) AS active_with_items,
  (SELECT count(*) FROM public.cart_items) AS cart_items,
  (SELECT count(*) FROM public.customers) AS customers,
  (SELECT count(*) FROM public.orders) AS orders,
  (SELECT count(*) FROM public.order_items) AS order_items,
  (SELECT count(*) FROM public.payments) AS payments;
-- Expected baseline:
-- 15 / 12 / 3 / 12 / 15 / 3 / 3 / 3 / 0

-- A.4 Products and default variants
WITH d AS (
  SELECT p.id AS product_id,
         count(v.id) FILTER (WHERE v.is_default) AS default_count,
         count(v.id) FILTER (WHERE v.is_default AND v.is_active) AS active_default_count,
         count(v.id) AS variant_count
    FROM public.products p
    LEFT JOIN public.product_variants v
      ON v.product_id=p.id AND v.store_id=p.store_id
   GROUP BY p.id
)
SELECT count(*) AS products,
       count(*) FILTER (WHERE default_count=0) AS products_without_default,
       count(*) FILTER (WHERE default_count>1) AS products_multiple_defaults,
       count(*) FILTER (WHERE default_count=1 AND active_default_count=0) AS products_default_inactive,
       count(*) FILTER (WHERE variant_count=0) AS products_without_variants
  FROM d;
-- Expected: 0 for every issue column

-- A.5 Cart-item mapping to default variants
WITH mapped AS (
  SELECT ci.cart_id, ci.store_id, ci.product_id, ci.quantity, ci.unit_price_minor,
         v.id AS variant_id, v.is_active,
         v.store_id AS variant_store, v.product_id AS variant_product
    FROM public.cart_items ci
    LEFT JOIN public.product_variants v
      ON v.product_id=ci.product_id
     AND v.store_id=ci.store_id
     AND v.is_default=true
)
SELECT
  (SELECT count(*) FROM mapped) AS cart_items,
  (SELECT count(*) FROM mapped WHERE variant_id IS NULL) AS missing_default_variant,
  (SELECT count(*) FROM mapped WHERE variant_id IS NOT NULL AND is_active=false) AS inactive_default_variant,
  (SELECT count(*) FROM mapped WHERE variant_id IS NOT NULL AND variant_store<>store_id) AS store_mismatch,
  (SELECT count(*) FROM mapped WHERE variant_id IS NOT NULL AND variant_product<>product_id) AS product_mismatch,
  (SELECT count(*) FROM (
     SELECT cart_id, variant_id FROM mapped WHERE variant_id IS NOT NULL
      GROUP BY cart_id, variant_id HAVING count(*)>1
   ) x) AS duplicate_future_key;
-- Expected: 15 / 0 / 0 / 0 / 0 / 0

-- A.6 Cart totals
SELECT count(*) AS cart_items,
       count(DISTINCT cart_id) AS carts,
       sum(quantity)::bigint AS quantity_sum,
       sum(unit_price_minor::numeric * quantity) AS snapshot_total_minor
  FROM public.cart_items;
-- Expected baseline: 15 / 15 / 18 / 2322000

-- A.7 Historical order-item compatibility
SELECT count(*) AS order_items,
       count(*) FILTER (WHERE v.id IS NULL) AS variant_product_store_mismatch,
       count(*) FILTER (WHERE v.is_default=false) AS non_default_order_items
  FROM public.order_items oi
  LEFT JOIN public.product_variants v
    ON v.id=oi.variant_id
   AND v.product_id=oi.product_id
   AND v.store_id=oi.store_id;
-- Expected: 3 / 0 / 0
```

If any value differs from the approved baseline, stop and re-audit. Do not
"fix" data as part of the migration window.

## Appendix B: PWA and application evidence

- v40 cache name: `nissomarket-static-v40`.
- v39 cache must be absent after activation.
- Critical cart assets in precache: `/js/app.js`, `/js/server-cart.js`,
  `/js/order-store.js`.
- Unrelated caches must survive activation.
- The transition test is
  [tests/e2e/pwa-variant-upgrade.test.js](../../tests/e2e/pwa-variant-upgrade.test.js).
- Confirmed last test results (Phase 42.7.18, isolated schema-60 database):
  `npm test` 462/462; `npm run test:e2e` 211/211.

## Appendix C: Documentation status

- Migration rules updated with the mandatory maintenance warning.
- This runbook documents the controlled order and all stop conditions.
- Phase 42.7.17 added the isolated failure-injection findings and the old-backend
  warning to this runbook. It did not change application code, tests, migrations,
  checkout or any persistent DB/Staging; the local temporary test DB was created
  from the schema-59 dump and removed after verification.
- Phase 42.7.18 implemented the new-backend startup schema guard, added the
  catalog SELECT grant to Migration 60, and added startup/health tests. It was
  verified only on temporary local databases; Staging, Production, Railway,
  persistent databases and checkout were not changed.
- **PWA rollback bridge to schema 59 remains BLOCKED until a separate tested
  code change is implemented.**
- No commit, push or deployment is part of this document.

## Appendix D: Phase 42.7.17 isolated failure-injection evidence

All evidence below was produced locally on a temporary database created from the
verified schema-59 dump (`nissomarket_test_phase37_schema59.dump`). The temporary
database and its migration copies were removed after verification. No Staging,
Production, Railway, remote database or persistent test database was used.

**Phase 42.7.18 note:** Migration 60 was later extended with the catalog ledger
SELECT grant; rollback, checksum-mismatch and repeat-run checks were repeated with
the current file and are recorded in Appendix E. The old-backend result in D.6 is
unchanged.

Baseline after restoring the dump: schema 59, 1 synthetic cart line (quantity 2,
snapshot total 24690) and 1 synthetic order/order item.

### D.1 Deliberate Migration 60 failure

- A temporary copy of Migration 60 was made to fail after all combined DDL.
- Runner exit: `3`; error: `P42717_DELIBERATE_MIGRATION_FAILURE`.
- Schema remained `59`; `schema_migrations` count 59 and no 60 row.
- `cart_items.variant_id` and both order snapshot columns were absent.
- The product-variant composite unique and order-item composite FK were absent.
- The cart primary key remained `(cart_id, product_id)`.
- Synthetic cart/order data and snapshot total were unchanged.

### D.2 Successful Migration 60 and repeat run

- Clean Migration 60 applied with runner exit `0`.
- `schema_migrations` count 60, latest 60, no separate 61 row.
- `cart_items.variant_id` is `NOT NULL`; the synthetic line was backfilled.
- Both order snapshot columns and the order-item composite FK were present.
- Cart quantity/snapshot total and order/order-item counts were unchanged.
- A second runner invocation exited `0` and left count 60, no 61 row and the same
  cart/order counts.

### D.3 Checksum mismatch

- A temporary migration copy had its Migration 60 content changed after application.
- Runner exit: `3`; error: `MIGRATION_CHECKSUM_MISMATCH: 20261223100000`.
- Schema count stayed 60 and cart/order data stayed unchanged.

### D.4 New backend on schema 60 and cart contract

- New backend process started on the isolated schema-60 database.
- `/api/health/live` = `200`, `/api/health/ready` = `200`, public shell = `200`.
- Legacy request without `X-Cart-Contract-Version`:
  - `POST /api/cart` = `426`, code `CART_CONTRACT_REQUIRED`;
  - `GET /api/cart` with an existing cart token = `426`,
    code `CART_CONTRACT_REQUIRED`;
  - cart count before/after legacy create remained 1.
- New client with `X-Cart-Contract-Version: 2`:
  - create = `201`;
  - add non-default variant = `200`;
  - read = `200` with the selected `variantId` and quantity 2.

### D.5 New-backend health failure

- New backend was started with an intentionally unreachable catalog database.
- Process started; `/api/health/live` = `200`.
- `/api/health/ready` = `503` with `catalog=false`; auth/db/storage remained true.
- Schema remained at Migration 60, count 60.
- The old backend was not started in this failure scenario.
- Safe operating order is recorded in section 8.1.

**Phase 42.7.18 update:** this observation was made before the new backend startup
schema guard existed. With the current backend, an unreachable catalog database at
startup causes the process to exit before listening; `/api/health/live` is not
served in that startup-failure case. The current behavior is recorded in section
8.1 and Appendix E.

### D.6 Old backend on schema 60

The unmodified old `HEAD` backend was run deliberately against the isolated
schema-60 database to test whether it could be a fallback:

- `/api/health/live` = `200` and `/api/health/ready` = `200`.
- Legacy product-cart `GET` = `200` but omitted `variantId` and returned
  product/default variant metadata for a selected non-default line.
- Legacy `DELETE /api/cart` = `200` and removed the selected variant cart line
  (cart items 2 -> 1).
- Product-based add = `400`; this does not make the old backend safe.
- There is no automatic startup guard on schema 60.

The old backend is therefore not an allowed fallback. This evidence is limited to
the isolated database; no Staging run occurred. Automatic prevention of
old-backend startup is **BLOCKED** and must be handled procedurally as stated in
section 13.3.

### D.7 Re-run verification results

- `npm test`: 448/448.
- `npm run test:e2e`: 211/211.
- `git diff --check`: exit 0.
- Temporary isolated schema-60 database was used for these suites and removed
  after verification.

### D.8 BLOCKED / not proven by this phase

- Staging/Production deployment, real traffic, ingress/edge and load balancing.
- Restore from backup or PITR, restore duration/RPO, and data-loss acceptance.
- PWA rollback bridge to schema 59; section 14 remains **BLOCKED**.
- Automatic prevention of old-backend startup on schema 60.
- Any promise of a safe rollback while v40/v2 clients can send variant requests.
- Deploying Staging from this local evidence without repeating the runbook gates.

## Appendix E: Phase 42.7.18 backend schema compatibility guard

### E.1 Implemented guard

- New module: `schema-compatibility.js`.
- Expected state: latest version `20261223100000`, migration count `60`, applied
  Migration 60 checksum
  `baa160754a3b5532b926a724a86138b97cbae36ed3e65cf02acd700b467820b2`.
- The guard validates the migration ledger read through the catalog role:
  - schema 59 or another version → exit;
  - unknown version or wrong migration count → exit;
  - missing/invalid ledger state or wrong checksum → exit;
  - database/query error → exit.
- `server.js` calls the guard before `startHttpServer()` and before any HTTP
  listener. A failed guard logs `startup_schema_guard_failed` and exits with code
  1. `/api/health/live` is not served in that case.
- Successful startup exposes `checks.schema` in `/api/health` and
  `/api/health/ready`; ready re-evaluates schema compatibility and becomes `503`
  when it cannot verify the supported schema.
- Migration 60 includes `GRANT SELECT ON TABLE public.schema_migrations TO
  nissomarket_catalog`, because the catalog role previously could not read the
  ledger. The grant is in the same atomic Migration 60; no new migration version
  was added and the version remains 60.

### E.2 Isolated local evidence

All checks used temporary local databases created from the schema-59 dump; they
were removed after verification. No Staging, Production, Railway or persistent
database was changed.

- Actual schema 59: process exited with code 1 before listening; log
  `startup_schema_guard_failed`, `SCHEMA_CHECK_FAILED`, cause `42501` because the
  catalog role has no ledger grant on schema 59. Schema remained 59.
- Schema 60: normal startup; `/api/health/live` = 200, `/api/health/ready` = 200,
  `checks.schema=true`.
- Unknown schema version: process exited with code 1 before listening;
  `SCHEMA_VERSION_MISMATCH`; no listening log.
- Catalog DB unavailable at startup: process exited with code 1 before listening;
  no health endpoint was served.
- Ledger read unavailable (SELECT grant revoked in the isolated test): process
  exited with code 1 before listening; `SCHEMA_CHECK_FAILED`.
- After successful startup, an inserted unknown migration row made live remain
  200 while ready returned 503 with `checks.schema=false`; after cleanup ready
  returned 200.
- With the new grant in Migration 60, a deliberately failing Migration 60 still
  exited 3, rolled back to schema 59, left no grant, no version-60 row and no
  variant/snapshot columns. Checksum drift exited 3 and left schema 60 unchanged;
  a repeated run exited 0.

### E.3 Old backend protection

The startup guard is in the new backend only. It does not protect old artifacts:

- the old backend does not call the guard;
- old and new backends use the same database roles and schema;
- old health checks do not inspect the migration ledger;
- Phase 42.7.17 observed the old backend starting with health 200 on schema 60 and
  its legacy `GET`/`DELETE` behavior losing variant identity/clearing the
  selected line.

A reliable technical prevention without changing old artifacts or adding an
infrastructure gateway is **BLOCKED**. Database-only constraints cannot
distinguish old SQL from new SQL because both use the same roles and tables.
The runbook control is procedural: never deploy the old backend on schema 60.

### E.4 Test results and limits

- `npm test`: 462/462.
- `npm run test:e2e`: 211/211.
- `git diff --check`: exit 0.
- New automated coverage:
  - `tests/unit/schema-compatibility.test.js`
  - `tests/api/schema-startup.test.js`
  - `tests/api/health-schema.test.js`
- BLOCKED / not proven: Staging or Production deployment, real ingress, restore
  from backup/PITR, RPO/RTO, PWA rollback bridge, and automatic prevention of
  old-backend startup on schema 60.
