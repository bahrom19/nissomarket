# NISSOMARKET — PHASE 2: IMPLEMENTATION ROADMAP

Status: **plan only**. No phase below has been implemented. Estimates are engineering ranges, not commitments.

## 1. Guiding constraints

- Keep the current storefront and WhatsApp checkout working until the new path is verified.
- No big-bang rewrite. Introduce PostgreSQL behind feature flags and migrate read paths before write paths.
- Every phase must be independently deployable and reversible.
- Preserve current admin product/photo workflows during the transition.
- Do not couple the Stockflow rollout to the order/DB migration; Stockflow is a separate external dependency.
- Production data on the Railway volume is authoritative, not Git.

## 2. Phase overview

| Phase | Outcome | Est. | Depends on |
|---|---|---|---|
| 0 | Baseline, backups, inventory of behavior | 2–3 days | — |
| 1 | PostgreSQL foundation + schema migrations | 3–5 days | 0 |
| 2 | Catalog read path from DB (feature flag) | 5–7 days | 1 |
| 3 | Staff accounts, RBAC, session hardening | 5–7 days | 1 |
| 4 | Product admin on DB + image storage | 5–7 days | 2, 3 |
| 5 | Secure checkout + inventory reservation | 8–12 days | 2, 4 |
| 6 | Order admin, payments recording, notifications | 5–8 days | 5 |
| 7 | Promotions, customers, analytics, audit UI | 7–10 days | 5, 6 |
| 8 | Stockflow contract/shadow integration | external | 5, Stockflow API |

Complexity: S = up to 3 days, M = 3–7, L = 7–12, XL = 12+.

## 3. Phase 0 — Baseline and safety net

**Tasks**

- Tag the current working release.
- Export live `products.json` and uploads from the volume; create checksums.
- Verify Railway volume mount and variables; do not assume from README.
- Document current API, localStorage and WhatsApp behavior.
- Add structured request/error logging (server-side) without PII leakage.
- Define feature-flag mechanism (environment/config).
- Create staging Railway environment and Postgres.
- Establish backup/restore drill for volume + JSON.

**Files likely to change:** `server.js` (logging/flag scaffolding), `README.md`, new `docs/`, `.env.example` (names only), `package.json` scripts. No schema changes yet.

**Acceptance criteria**

- Backup restore succeeds into a scratch environment.
- Current storefront/admin flow passes a regression checklist.
- Feature flag can switch new code paths on/off.
- Volume path/DB target are verified, not assumed.

**Testing:** backup restore, smoke test, log redaction check, deploy rollback.

**Rollback:** remove flag/scaffolding; current code remains default.

**Complexity:** S.

## 4. Phase 1 — PostgreSQL foundation

**Tasks**

- Provision Postgres (staging first, then production).
- Add migration runner and versioned SQL migrations.
- Implement schema from `DATABASE-SCHEMA.md` in incremental migrations.
- Add seed categories, roles, permissions, store, owner user (bootstrap).
- Add DB connection pool with timeouts and health check.
- Add migration status endpoint/CLI.
- Add transactional helpers and repository base.
- Add CI test database.

**Files likely to change:** `package.json`, `src/db/*`, `migrations/*`, `server.js`, `docs/POSTGRESQL-VALIDATION-PLAN.md`, tests.

**Acceptance criteria**

- Clean DB migrates from zero and re-runs safely.
- Schema lints; FK/index/check tests pass.
- `/api/v1/health` reports DB connectivity.
- Seeded 16 categories and permissions are present.
- No app behavior changes; storefront still on JSON.

**Testing:** migration up/down, constraint tests, seed idempotency, connection loss.

**Rollback:** drop staging DB; production DB unused by storefront; revert migration files. Do not run destructive down migrations on production without backup.

**Complexity:** M.

## 5. Phase 2 — Catalog read path

**Tasks**

- Import products into staging, validate, then production with approval.
- Implement `GET /api/v1/products`, `/products/{id}`, `/categories`, `/store`.
- Server-side locale fallback and category mapping.
- Feature flag: JSON vs DB reads.
- Cache public catalog briefly; invalidate on writes.
- Keep `/api/products` compatibility adapter.
- Compare JSON/DB responses in shadow mode.

**Files:** `server.js`/`src/routes/catalog.js`, `src/repositories/products.js`, `src/services/catalog.js`, `js/app.js` (API version), migrations, tests.

**Acceptance criteria**

- 12 products, translations, prices, images and categories match the manifest.
- RU/KZ UI, filters and search work.
- No N+1; p95 latency within agreed budget.
- Kill switch returns to JSON immediately.

**Testing:** contract tests, response diff, image 404 checks, locale tests, cache invalidation, rollback.

**Rollback:** set `CATALOG_SOURCE=json`; no data deletion.

**Complexity:** M/L.

## 6. Phase 3 — Staff auth and RBAC

**Tasks**

- Argon2id password hashing.
- Staff login/logout/session endpoints.
- Persistent sessions (DB), rotation, revocation.
- CSRF tokens.
- Roles/permissions seed and policy checks.
- Replace shared `ADMIN_PASSWORD`; migration path for owner.
- Login rate limiting and lockout.
- Audit login events.

**Files:** `src/auth/*`, `src/middleware/*`, `admin.js/html`, `server.js`, migrations, tests.

**Acceptance criteria**

- Owner can log in with a unique account; shared password disabled.
- Unauthorized/insufficient-permission requests return 401/403.
- Sessions survive restart; logout revokes.
- CSRF blocks forged mutations.
- No password/token in logs.

**Testing:** auth matrix, session expiry/revocation, CSRF, brute force, role escalation.

**Rollback:** keep legacy login behind a flag for a short window; do not delete owner account.

**Complexity:** M.

## 7. Phase 4 — Product admin on DB + image storage

**Tasks**

- Admin product CRUD against DB with translations and variants.
- Image upload to object storage or persistent uploads, checksums/dimensions.
- Admin category management; archive rules.
- Optimistic locking with `version`.
- Preserve existing UI behavior; adapt `admin.js`.
- Audit product/image changes.

**Files:** `src/routes/admin/products.js`, `images.js`, `src/services/images.js`, `admin.html/js`, migrations, tests.

**Acceptance criteria**

- Add/edit/delete/archive product works with 16 categories, RU/KZ fields, price/old price, unit, badge, image.
- Product appears on storefront after publish.
- Image cannot reference another product’s object; checksum verified.
- No orphan images on failed update.

**Testing:** CRUD E2E, upload failure, duplicate SKU, optimistic conflict, permission matrix, image cleanup.

**Rollback:** `CATALOG_SOURCE=json` for reads; keep admin legacy route feature-flagged; do not delete imported rows.

**Complexity:** M/L.

## 8. Phase 5 — Secure checkout and inventory

**Tasks**

- Implement checkout API from `ORDER-FLOW.md`.
- Server-side pricing/delivery/promo calculation.
- Transaction + `store_inventory` reservation (single stock authority in the MVP).
- Order number counter.
- Idempotency and request hash.
- Reservation expiry worker.
- Guest order lookup token.
- Feature flag: new checkout vs legacy WhatsApp.
- Inventory seed/opening stock approval; no invented quantities.

**Files:** `src/routes/checkout.js`, `orders.js`, `src/services/pricing.js`, `inventory.js`, `src/jobs/reservations.js`, `js/app.js` checkout UI, migrations, tests.

**Acceptance criteria**

- Client cannot alter price/total.
- Concurrent last-unit test: one success, one out-of-stock.
- Duplicate submit returns same order.
- Expiry releases stock exactly once.
- Order persists server-side; WhatsApp optional.
- Legacy checkout remains available until owner signs off.

**Testing:** transaction/concurrency, idempotency, expiry job, price/delivery rules, E2E.

**Rollback:** `CHECKOUT_MODE=legacy`; keep reservations untouched for audit; release via approved job.

**Complexity:** L/XL.

## 9. Phase 6 — Order operations and notifications

**Tasks**

- Admin order list/detail/status transitions.
- Payment recording (cash/remote/QR), multiple payments per order, no card data.
- Partial/full refunds with provider references, statuses, idempotency and audit history.
- Cancellation/return flows with stock rules.
- Outbox worker for WhatsApp (optional) and stock events.
- Customer order status page.
- Operational alerts and metrics.

**Files:** `src/routes/admin/orders.js`, `payments.js`, `refunds.js`, `src/services/payments.js`, `refunds.js`, `src/jobs/outbox.js`, `src/services/notifications.js`, `admin.html/js`, `orders.html/js`, migrations, tests.

**Acceptance criteria**

- Staff can process an order through valid statuses only.
- Cancellation before/after deduction follows inventory design.
- Multiple payments per order and partial/full refunds are recorded without mutating original payments.
- Refund limits, idempotency and provider references are enforced; every transition is audited.
- Payment state and order state are independent.
- WhatsApp failure does not lose the order.
- Duplicate worker delivery is idempotent.

**Testing:** transition matrix, payment reconciliation, outbox retry/dead-letter, E2E.

**Rollback:** disable outbox worker; keep order state; manual status via audited endpoint.

**Complexity:** L.

## 10. Phase 7 — Customers, promotions, analytics, audit

**Tasks**

- Customer profiles/addresses with PII controls, consent records and privacy requests.
- Retention/anonymization workflow and redacted logs.
- Promo codes and redemption limits.
- Dashboard/analytics with clearly defined revenue.
- Audit log viewer.
- Employee management UI.
- Export/retention policies.

**Files:** admin routes/UI, services, migrations, docs.

**Acceptance criteria**

- Promo limits enforced under concurrency.
- Customer PII access audited; consent, retention and anonymization workflows tested.
- Revenue definitions documented and tested.
- Audit entries for all privileged actions.

**Testing:** promo concurrency, analytics fixtures, PII access, audit completeness.

**Rollback:** feature flags per module; no destructive data changes.

**Complexity:** L.

## 11. Phase 8 — Stockflow readiness

**Tasks**

- Agree the allocation-mode contract from `STOCKFLOW-INTEGRATION-PLAN.md`, including exclusive allocation semantics.
- Build mock Stockflow and contract tests.
- Shadow allocation/reconciliation reports.
- Feature-flagged reservation integration.
- Retry/dead-letter/replay tooling.

**Acceptance criteria**

- Contract tests pass; signature/replay protection.
- 7 days shadow reconciliation with zero unexplained drift.
- Rollback to local inventory tested.
- Owner/Stockflow sign-off.

**Testing:** contract, failure injection, offline mode, drift, replay.

**Rollback:** disable integration flag; local stock remains authoritative.

**Complexity:** XL, external dependency.

## 11.1 Foundation implementation status (2026-12-11)

Implemented and tested on disposable PostgreSQL 16.15:

- Production `migrations/` with 24 timestamped migrations (separate from validation fixtures).
- `scripts/migrate.sh` with advisory lock, checksums, applied verification, per-migration transactions and rerun behavior.
- Roles `nissomarket_owner`, `nissomarket_migrator`, `nissomarket_app`.
- Status functions/triggers for orders, payments, refunds, reservations.
- Immutable `order_items` and protected order snapshots.
- Refund balance guard/request/transition functions with payment-row locking.
- Idempotency begin/complete/cleanup functions with 7-day retention.

Evidence: [`POSTGRESQL-FOUNDATION-IMPLEMENTATION-REPORT.md`](POSTGRESQL-FOUNDATION-IMPLEMENTATION-REPORT.md).
Remaining: backend staging/browser E2E and key provisioning automation (individual auth/session layer implemented), checkout/outbox service, provider worker/reconciliation, inventory expiry, real provider/Stockflow, staging migration credentials.

## 11.2 Remediation overlay (after validation FAIL)

The validation report remains FAIL until the remediation phases in [`IMPLEMENTATION-READINESS-REPORT.md`](IMPLEMENTATION-READINESS-REPORT.md) are implemented and re-tested.

| Overlay | Work | Dependency |
|---|---|---|
| R1 | Real versioned migrations, checksums, advisory lock, forward-fix policy | Implemented (24 migrations) |
| R2 | App/migration/read-only roles; transition functions/triggers; immutable `order_items` | Implemented (DB) |
| R3 | Persisted idempotency; real checkout service | Idempotency implemented; checkout service missing |
| R4 | Refund accounting (requested/approved/processing reserve; succeeded consumes; failed/cancelled release), provider worker, reconciliation | DB accounting implemented; provider/reconciliation missing |
| R5 | Service-level integration suite from `IMPLEMENTATION-INTEGRATION-TEST-PLAN.md` | R3, R4 |
| R6 | Staging pilot, backup/restore drill, owner sign-off | R5 |

Do not promote `validation/postgres/migrations/`; it is reconstructed test DDL.

## 12. Cross-cutting testing strategy

- Unit tests for money, units, delivery, stock rules, status transitions.
- Integration tests with real Postgres (not mocks) for transactions/constraints.
- Service-level tests from [`IMPLEMENTATION-INTEGRATION-TEST-PLAN.md`](IMPLEMENTATION-INTEGRATION-TEST-PLAN.md), including concurrent checkout/refund, status transitions, idempotency, immutability, expiry, outbox and authz.
- Contract tests for public/admin APIs.
- Playwright E2E for storefront/admin flows.
- Migration replay from live export (anonymized) on staging.
- Load tests on checkout/stock contention.
- Security tests: authz matrix, CSRF, rate limit, upload abuse, SQL injection.
- Backup restore drill before each write-path release.

## 13. Release and rollback principles

- Deploy backward-compatible migrations first (expand), then code, then contract (contract).
- Keep old JSON and uploads for the agreed rollback window.
- Use feature flags for catalog source, checkout mode, auth mode, notifications, Stockflow.
- Never delete old data in the same release that introduces the new path.
- Rollback is a flag change first; database restore only when data integrity is compromised.
- Every release has a named owner, smoke checklist and rollback owner.

## 14. Preserving the working store

During Phases 0–4:

- The storefront continues to read JSON.
- Admin continues to write JSON until DB admin is proven.
- WhatsApp checkout remains the fallback.

During Phase 5:

- New checkout runs in shadow/percentage mode for staff/test orders.
- Legacy checkout remains available.
- Stock is not enforced for live traffic until opening stock is approved.

Only after a successful pilot does the DB checkout become default.

## 15. Decisions requiring owner approval

1. PostgreSQL hosting/plan, backup/PITR level and retention periods.
2. Whether Phase 2 includes customer accounts or guest checkout only.
3. Opening stock quantities and who enters them.
4. Reservation TTL (15/20/30 min).
5. Refund approval policy, provider refund flow and who reconciles payments.
6. Whether orders can be cancelled after handover and the return/restock policy.
7. Staff roles and who gets owner/manager access.
8. Whether migration of device-local order history is required.
9. Stockflow authority model: exclusive allocation with local reservations (offline-capable, no global guarantee) or strong synchronous reservations (fail closed).
10. Privacy retention/anonymization periods and launch criteria/downtime window.
11. Refund balance reservation at `requested` and approval limits.
12. Hybrid DB status enforcement and separate app/migration roles; DB signed-auth context is implemented, but backend individual-account/session work remains.
13. Forward-only migration policy and irreversible data backup/PITR.
14. Immutable order snapshot/correction policy.
