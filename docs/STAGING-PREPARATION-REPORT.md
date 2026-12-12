# NISSOMARKET — STAGING PREPARATION REPORT

Status: **NOT READY FOR STAGING DEPLOYMENT** — local preparation and security checks pass; Railway proxy trust and a real staging environment are still BLOCKED.

Branch: `feature/staging-preparation`
Base HEAD: `baf281897f28e2d3a07464ddc852238dcb45a668`
Commit: `f867441` (this report is a follow-up documentation commit)

No Railway project, production database, production secrets, `main` or `docs/phase-2-architecture` was changed.

## 1. Completed changes

- Browser E2E now uses two independent Super Admin accounts.
- Normal manager cannot revoke another user's sessions.
- Super Admin can revoke the other Super Admin's session.
- Staging secret/key rotation documentation: `docs/STAGING-SECRETS.md`.
- Railway staging plan: `docs/RAILWAY-STAGING-PLAN.md`.
- `/api/health` now fails with 503 unless auth, PostgreSQL and storage are all healthy.
- Staging migration, role/permission and backup/restore checks executed on disposable PostgreSQL.
- Playwright updated to a version compatible with the local Chrome build.

## 2. Browser E2E — two administrators

`tests/e2e/admin-auth.e2e.js` now:

1. logs in owner A;
2. creates a second Super Admin B through the authenticated API;
3. logs in B in a separate browser context;
4. B revokes A's session;
5. A reloads and is returned to login;
6. creates a normal manager C;
7. C cannot revoke B's session (404);
8. still verifies wrong password, CSRF, product management, refresh, expiry and logout.

Result: **13/13 PASS** (11 previous checks plus two-admin authorization checks; the normal-admin denial is one of the 13).

## 3. Staging secrets

Documented in [`STAGING-SECRETS.md`](STAGING-SECRETS.md):

- staging DB credentials and HMAC secret must differ from production;
- `AUTH_HMAC_SECRET` and `AUTH_HMAC_KEY_ID` are injected by secret manager;
- `PUBLIC_ORIGIN` exact HTTPS URL;
- `COOKIE_SECURE=1`;
- `TRUSTED_PROXIES` exact proxy address/CIDR, never guessed;
- `STORAGE_DIR=/app/storage`;
- HMAC rotation keeps old keys until context TTL/session expiry, then disables;
- backups contain hashes/keys and must be encrypted.

No real values are in this report or repository.

## 4. Railway readiness

See [`RAILWAY-STAGING-PLAN.md`](RAILWAY-STAGING-PLAN.md).

- separate staging project/environment;
- separate PostgreSQL and Node service;
- volume at `/app/storage`;
- healthcheck `/api/health` (200 only when auth/DB/storage healthy; Railway checks only at deployment, not continuously);
- HTTPS and `COOKIE_SECURE=1`;
- one-off DBA bootstrap + migration job;
- app rollback to previous deployment; DB forward-only, restore/PITR for failed migration;
- migration and backup verification before traffic.

### BLOCKED: Railway proxy IP/CIDR

Railway's public ingress proxy addresses/CIDRs could not be reliably determined from the available project configuration. They must not be guessed.

If `TRUSTED_PROXIES` is empty, XFF is ignored; the new proxy-safe limiter uses account limits plus a separate emergency bucket and never treats the shared proxy socket as a client IP. This is spoof-safe, but cannot provide per-client IP limiting until the chain is confirmed. If configured incorrectly, it can trust spoofed XFF. Exact proxy identities must be obtained from Railway/observability before enabling per-client IP limiting.

## 5. Migration readiness

Disposable staging DB, PostgreSQL 16.15:

- clean install: 28/28 migrations;
- rerun: exit 0, no duplicates;
- tampered checksum: hard stop;
- intentional failure: exit 3, transaction rollback, no partial probe table;
- unknown applied version: hard stop;
- two runners: advisory lock, one application, no duplicate metadata;
- crash during slow migration: lock released, recovery runner applied once;
- roles: owner/migrator/auth/login/app; app cannot read users/sessions/auth_keys; auth cannot read auth_keys; migration metadata owner is `nissomarket_owner`.

All migration/role checks passed.

## 6. Backup and restore

Actual results on the disposable staging DB:

- `pg_dump -Fc` exit 0, 459 TOC entries, 234,577 bytes;
- `pg_restore -l` exit 0;
- restore to a new empty DB exit 0, single transaction, ~1 second local;
- source/restored counts equal:
  - migrations 28/28;
  - public tables 40/40;
  - constraints 241/241;
  - users 8/8;
  - sessions 11/11;
  - auth_keys 1/1;
  - orders 1/1;
  - refunds 0/0;
- login and `/api/auth/me` against the restored DB: HTTP 200.

This is a **logical backup/restore test only**, not PITR/WAL or a production-scale drill.

## 7. Additional checks

| Check | Result |
|---|---|
| Health with DB + storage | 200, checks all true |
| Storage unwritable | 503, `storage:false` |
| DB unreachable | process fails closed; no server/fallback; `auth.init` error |
| `ADMIN_PASSWORD`/fallback/in-memory sessions | grep: none |
| PUBLIC_ORIGIN/CSRF | API and browser tests pass |
| Rate limiting behind trusted proxy | 5 proxy tests pass (untrusted spoof ignored, trusted XFF, direct, prepended spoof, chain) |
| Secrets/passwords in logs | no real secrets/passwords in committed evidence |
| Session revocation | browser and API tests pass |

## 8. Test results

| Category | PASS | FAIL | BLOCKED |
|---|---:|---:|---:|
| Previous authentication-hardening baseline | 171 | 0 | 0 |
| New two-admin E2E checks | 2 | 0 | 0 |
| Backup/restore checks | 6 | 0 | 0 |
| Health + no-fallback checks | 4 | 0 | 0 |
| **Staging total** | **183** | **0** | **4** |

Migration readiness (26 clean, rerun, checksum, failure, unknown, concurrent, crash, roles) was rerun as regression and passed.

### BLOCKED

1. Railway ingress proxy IP/CIDR and real `TRUSTED_PROXIES` configuration.
2. Actual staging environment/secrets/service/domain are not provisioned.
3. PITR/WAL archive, off-host encrypted backup and production-scale restore drill are not tested.
4. Cross-browser/device E2E (Chrome local only).

## 9. Remaining risks

- A compromised backend can sign HMAC contexts; short TTL/revocation/rotation limit the window.
- DB owner/superuser compromise remains game-over.
- Wrong trusted-proxy configuration can either collapse per-client IP limits or trust spoofed XFF.
- Logical backup without continuous WAL does not meet a low RPO.
- Staging and production must use separate HMAC keys and DB credentials; reuse is prohibited.
- Admin catalog remains JSON-backed; no DB/outbox integration in this phase.
- Railway volume-attached deploys can have downtime even with a healthcheck.

## 10. Future staging deployment instruction

1. Provision separate staging Railway project, PostgreSQL and service.
2. Inject staging-only DB/HMAC secrets through secret manager.
3. Configure `PUBLIC_ORIGIN`, `COOKIE_SECURE=1`, `STORAGE_DIR=/app/storage`.
4. Verify Railway ingress proxy chain; set exact `TRUSTED_PROXIES`; otherwise leave empty and accept coarse IP limits.
5. Run DBA bootstrap, then 28 migrations as `nissomarket_migrator_login`.
6. Verify `/api/health` 200 and migration/role checks.
7. Create encrypted backup, restore to a new DB, verify counts and login.
8. Deploy staging service and run two-admin browser E2E plus smoke catalog/admin tests.
9. Rehearse rollback and document RPO/RTO.
10. Do not promote to production without separate owner approval.

## 11. Verdict

**NOT READY FOR STAGING DEPLOYMENT.** Local staging preparation is substantially complete and 183 executed checks pass, but Railway proxy trust, an actual staging environment, and off-host/PITR backup verification remain blocked. This is not a production readiness claim.

## 12. RPO / RTO targets

Staging target (not demonstrated at production scale):

- **RPO:** 15 minutes using daily logical backups plus continuous WAL/PITR. The local test only proved logical dump/restore; it did not prove WAL/PITR.
- **RTO:** 60 minutes for a full staging restore including role/secret verification and smoke tests.
- Local disposable dump/restore took under 1 second for this tiny dataset; that is not a production RTO estimate.
