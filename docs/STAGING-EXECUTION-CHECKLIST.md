# NISSOMARKET — STAGING EXECUTION CHECKLIST

Practical runbook for a **new, separate Railway staging environment**. This is a checklist, not a deployment record.

- Source branch: `feature/staging-execution-checklist`
- Application commit to deploy: `d118953` (reservation-lease hardening)
- Production database is out of scope.
- Do not use production secrets, data, volume, or domain.
- Do not set `TRUSTED_PROXIES` to guessed values.

## 1. Readiness Matrix

| Area | State | Notes |
|---|---|---|
| App code, 31 migrations, auth/rate-limit/lease hardening | Ready | Local validation: 268 PASS / 0 FAIL, 31/31 clean install |
| Docker/runtime entrypoint | Ready | `railway.json` uses `npm start`; no build step |
| Health endpoint | Ready | `/api/health`: auth + PostgreSQL + writable storage, otherwise 503 |
| Staging Railway project/DB/service/volume/domain | **Missing** | Manual provisioning |
| Staging secrets and domain | **Missing** | Manual secret-manager setup |
| `auth_keys` initial row | **Missing** | Manual one-time seed; required for signed order operations |
| Railway ingress proxy exact IP/CIDR | **BLOCKED** | Start with `TRUSTED_PROXIES` empty; per-client IP limiting stays off |
| Automated backup/PITR confirmation | **Unverified** | Confirm Railway plan or schedule logical backups |
| Production/staging isolation | **Manual gate** | Separate project/DB/secrets/volume/domain |

## 2. Railway Resources

Use a **separate Railway project** for staging (strongest isolation). At minimum use a separate environment with no shared variables, database, volume, or domain.

| Resource | Recommended name | Required settings |
|---|---|---|
| Railway project | `nissomarket-staging` | No production resources or variables |
| PostgreSQL | `nissomarket-staging-postgres` | Dedicated staging DB; private networking; note backup/PITR plan |
| Node.js service | `nissomarket-staging-web` | `npm start`; public HTTPS domain; healthcheck `/api/health` |
| Persistent volume | `nissomarket-staging-storage` | Mount `/app/storage`; single service replica |
| Migration runner | trusted shell/CI or temporary service | `psql` + repo checkout; never public |
| Staging domain | `staging.<owned-domain>` | TLS/HTTPS; exact `PUBLIC_ORIGIN` |
| Uptime monitor | external monitor | Railway checks health only at deploy, not continuously |

Railway volume warnings:

- A volume is attached to one service; do not scale the web service to multiple replicas with a local volume.
- `STORAGE_DIR=/app/storage`; `DATA_DIR` defaults to that directory; uploads default to `/app/storage/uploads`.
- Ensure the volume is mounted before first app start, otherwise catalog/uploads can land on ephemeral disk.

## 3. Environment Variables

### 3.1 App runtime — required

| Variable | Value |
|---|---|
| `NODE_ENV` | `production` |
| `AUTH_DB_HOST` | staging PostgreSQL private host |
| `AUTH_DB_PORT` | staging PostgreSQL port |
| `AUTH_DB_NAME` | staging database |
| `AUTH_DB_USER` | `nissomarket_auth_login` |
| `AUTH_DB_PASSWORD` | secret manager value |
| `AUTH_DB_ROLE` | `nissomarket_auth` |
| `AUTH_HMAC_SECRET` | staging-only random ≥32 chars |
| `AUTH_HMAC_KEY_ID` | staging key id, e.g. `staging-2026-01` |
| `AUTH_RATE_LIMIT_HMAC_SECRET` | separate staging-only random ≥32 chars |
| `AUTH_RATE_LIMIT_KEY_ID` | e.g. `staging-rate-2026-01` |
| `PUBLIC_ORIGIN` | exact `https://staging.<domain>` — no trailing slash |
| `COOKIE_SECURE` | `1` |
| `STORAGE_DIR` | `/app/storage` |
| `TRUSTED_PROXIES` | **empty initially** (see proxy gate) |

### 3.2 App runtime — tuning / optional

| Variable | Staging recommendation | Notes |
|---|---|---|
| `AUTH_DB_POOL_MAX` | `20` | Must stay below PostgreSQL connection budget |
| `AUTH_DB_CONNECT_TIMEOUT_MS` | `15000` | Fail closed |
| `AUTH_ARGON_MAX_CONCURRENCY` | `10` | 1..64 |
| `AUTH_ARGON_MAX_QUEUE` | `100` | 1..1000 |
| `AUTH_RESERVATION_LEASE_SECONDS` | `120` | 5..3600 |
| `AUTH_RESERVATION_HEARTBEAT_MS` | `30000` | Must be < half lease |
| `AUTH_CONTEXT_TTL_SECONDS` | `300` | Capped at 900 |
| `AUTH_SESSION_TTL_SECONDS` | `28800` | 8 hours |
| `AUTH_ACCOUNT_LIMIT` | default `5` | Do not weaken |
| `AUTH_LOCK_SECONDS` | default `900` | Do not weaken |
| `AUTH_EMERGENCY_LIMIT` | default `300` | Emergency unknown-mode guard |
| `AUTH_IP_LIMIT` | default `30` | Active only with verified trusted proxy |
| `DATA_DIR` / `UPLOAD_DIR` | leave unset | Default under `STORAGE_DIR` |
| `HOST` / `PORT` | leave unset | Railway supplies/`0.0.0.0` default |

### 3.3 One-time bootstrap / migration only

Never add these to the long-running web service.

| Variable | Purpose |
|---|---|
| `PGHOST`, `PGPORT`, `PGDATABASE`, `PGUSER`, `PGPASSWORD` | `bootstrap.sh` (admin) and `migrate.sh` (migrator login) |
| `BOOTSTRAP_ADMIN_EMAIL`, `BOOTSTRAP_ADMIN_NAME`, `BOOTSTRAP_ADMIN_PASSWORD`, `BOOTSTRAP_ADMIN_STORE_ID` | one-time Super Admin creation |
| `AUTH_DB_*` | used by `bootstrap-superadmin.js` |
| `AUTH_HMAC_KEY_ID`, `AUTH_HMAC_SECRET` | one-time `auth_keys` seed; must match app runtime |

Secret rules:

- Use Railway secret variables or an external secret manager; never commit values.
- Staging and production **must** have different DB credentials, `AUTH_HMAC_SECRET`, `AUTH_RATE_LIMIT_HMAC_SECRET`, and `AUTH_HMAC_KEY_ID`.
- Do not print secrets in CI logs; use `read -s` or secret-manager injection.
- Store the Super Admin initial password in the secret manager and rotate it after first login.

## 4. Isolation Gate

Before creating anything:

- [ ] Separate Railway project (preferred) or fully separate environment.
- [ ] Separate staging PostgreSQL; no production connection string.
- [ ] Separate staging volume; no production uploads/catalog.
- [ ] Separate staging domain and `PUBLIC_ORIGIN`.
- [ ] Separate staging HMAC keys/key IDs.
- [ ] No production variables copied into the staging service.
- [ ] No production data restored into staging unless explicitly sanitized/approved.
- [ ] Production access is not required from staging.

## 5. Initial Run Order

| # | Step | Command / action | Gate |
|---:|---|---|---|
| 1 | Create project/env | Railway UI/CLI; name `nissomarket-staging` | No production resource linked |
| 2 | Create PostgreSQL | Dedicated staging DB; private networking | Record host/port/db; confirm backup plan |
| 3 | Create volume | Mount `/app/storage` | Volume visible to web service |
| 4 | Add secrets | App runtime variables from §3.1 | `COOKIE_SECURE=1`, exact origin |
| 5 | Add service | Repo, `npm start`, healthcheck `/api/health` | Do not deploy yet |
| 6 | Verify DB reachability | Trusted shell with `psql`; private host | `SELECT 1` succeeds |
| 7 | DBA bootstrap | `PGUSER=<provisioning role> ... scripts/bootstrap.sh` | Roles/baseline created; one-time |
| 8 | Set login passwords | `ALTER ROLE nissomarket_migrator_login PASSWORD ...`; `nissomarket_auth_login` | Passwords in secret manager only |
| 9 | Seed auth key | One-time `auth_keys` insert (below) | `key_id` active; matches env |
| 10 | Run migrations | `PGUSER=nissomarket_migrator_login ... scripts/migrate.sh` | **31** rows; no errors |
| 11 | Bootstrap Super Admin | `node scripts/bootstrap-superadmin.js` with one-time env | User + owner role created; store `000...001` exists |
| 12 | Deploy app | Deploy `d118953` / branch artifact | Service healthy |
| 13 | Health gate | `GET https://staging.<domain>/api/health` | 200; auth/db/storage true |
| 14 | Smoke | §6 | All checks pass |
| 15 | Pre-traffic backup | §7 | Restore verified |
| 16 | Enable monitor | Point uptime monitor at health | 200 |

### Step 7 notes — bootstrap

`scripts/bootstrap.sh` must run with a privileged provisioning role that can create roles/extensions (Railway's database admin role is acceptable for this one-time step). It creates the role chain and applies the bootstrap baseline. Do not expose this credential to the web service.

### Step 8 notes — role passwords

`bootstrap.sh` creates login roles but does not set passwords. Run as the DB admin:

```sql
ALTER ROLE nissomarket_migrator_login PASSWORD '<generated>';
ALTER ROLE nissomarket_auth_login PASSWORD '<generated>';
```

Store both in the secret manager. The app uses only `nissomarket_auth_login`.

### Step 9 notes — initial `auth_keys` row

This is required for HMAC-signed order status operations. Login alone can work without it, but signed SQL wrappers reject the key. Run once as DB admin/owner, injecting values from the secret manager (do not paste them into shell history if avoidable):

```sql
INSERT INTO public.auth_keys(key_id, secret, valid_from, is_active)
VALUES (:'key_id', :'secret', now(), true)
ON CONFLICT (key_id) DO UPDATE
SET secret = EXCLUDED.secret, valid_from = now(), is_active = true;
```

Use `psql -v key_id="$AUTH_HMAC_KEY_ID" -v secret="$AUTH_HMAC_SECRET"`. The row must use the **same** key ID/secret as the app runtime.

### Step 10 notes — migration runner

The Node image may not contain `psql`. Run migrations from a trusted shell/CI with network access, or a temporary Railway service with a PostgreSQL client. Do **not** expose a public migration service.

```bash
PGHOST=<staging-host> PGPORT=<port> PGDATABASE=<staging-db> \
PGUSER=nissomarket_migrator_login PGPASSWORD=<secret> \
scripts/migrate.sh
```

Expected: `Migrations: 31`; `schema_migrations` has exactly 31 production versions.

### Step 11 notes — store

Migrations seed the reference store `00000000-0000-0000-0000-000000000001`. Verify it exists and `is_active` before bootstrap. The Super Admin bootstrap refuses to run twice.

## 6. Minimum Smoke Tests

Run from a trusted machine; do not put passwords in command history.

| Check | Expected |
|---|---|
| `GET /api/health` | 200, `checks.auth/db/storage=true`, `authConcurrency` present |
| `GET /admin.html` | 200 HTML |
| `GET /api/auth/me` unauthenticated | 200, `authenticated=false` |
| `POST /api/auth/login` wrong password | 401, generic error |
| Owner login | 200, session + CSRF cookies |
| Cookie attributes | `Secure`, `HttpOnly`, `SameSite=Lax` |
| `GET /api/auth/me` authenticated | 200, correct user/store |
| `GET /api/products` | 200, catalog non-empty |
| `GET /api/admin/products` unauthenticated | 401 |
| `GET /api/admin/products` authenticated + CSRF token | 200 |
| Logout | 200; subsequent `/api/auth/me` unauthenticated |
| DB metadata | `SELECT count(*) FROM schema_migrations` = 31 |
| Auth key | exactly one active staging key with expected `key_id` |
| Volume | product catalog and upload path remain after service restart |
| Signed operation | after first real order, verify one signed order-status transition; no staging order → mark as post-first-order check |

Do not run destructive product/order mutations merely to smoke-test. Read-only auth/catalog checks are sufficient for the initial gate.

## 7. Backup / Restore Checklist

Staging target: **RPO 15 min / RTO 60 min** (not demonstrated at production scale).

- [ ] Confirm whether the Railway PostgreSQL plan provides automated backups/PITR; record retention.
- [ ] If not, schedule encrypted logical backups at least every 15 minutes (or accept a documented higher RPO).
- [ ] Take a pre-deploy `pg_dump -Fc` from staging using a PostgreSQL 16 client.
- [ ] Encrypt the dump (age/GPG/KMS); store off-host; record SHA-256.
- [ ] Back up the Railway volume (`/app/storage`: catalog JSON + uploads) separately.
- [ ] Restore the dump into a **new empty staging-restore DB**.
- [ ] Verify restored counts: 31 migrations, public tables, users, sessions, auth_keys, orders/refunds.
- [ ] Run login + `/api/health` against the restored DB (temporary service or local).
- [ ] Measure restore time; record actual RTO for staging.
- [ ] Keep the previous app image and volume snapshot for rollback.
- [ ] Never commit dumps or secrets; dumps contain password/session hashes and `auth_keys`.

Rollback:

1. Roll back the web service to the previous deployment/image.
2. Keep the database forward-only; for a failed migration restore the pre-deploy backup/PITR or write a forward fix.
3. Restore the previous volume if catalog/uploads were affected.
4. Verify health, login, migration count, and one catalog read before reopening traffic.

## 8. Staging Readiness Criteria

Staging is ready for revalidation when all are true:

- [ ] Separate staging project/env, DB, service, volume, domain, and secrets.
- [ ] `COOKIE_SECURE=1`; exact HTTPS `PUBLIC_ORIGIN`; no production origin.
- [ ] `TRUSTED_PROXIES` empty with documented coarse-IP limitation, or exact verified Railway chain.
- [ ] Bootstrap complete; 31 migrations applied; roles verified.
- [ ] `auth_keys` seeded with the same staging key ID/secret as the app.
- [ ] Super Admin created; initial password rotated.
- [ ] `/api/health` 200 with auth/db/storage true.
- [ ] §6 smoke tests pass.
- [ ] Pre-deploy backup restored to a new DB and verified.
- [ ] Uptime monitor configured.
- [ ] No production data or secrets present.

## 9. Real Blockers / Decisions

1. **Railway ingress proxy CIDR is unknown.** Start with `TRUSTED_PROXIES` empty. This is spoof-safe but disables per-client IP limiting; account and emergency limits remain. Do not guess proxy addresses. Enabling trusted IP limiting requires exact Railway/observability data or a controlled reverse proxy.
2. **Staging resources/domain/secrets do not exist.** Manual provisioning required.
3. **Backup/PITR is unverified.** Confirm Railway plan or schedule encrypted off-host logical backups before calling staging ready.
4. **Public database endpoint + SSL:** use Railway private networking. The current app config does not define a DB SSL option; do not expose PostgreSQL publicly as a workaround.
5. **Initial `auth_keys` row and role passwords are manual one-time steps.** Missing them causes signed operations to fail or the app to be unable to connect.

## 10. Go / No-Go

**Can staging environment creation start now? YES**, with `TRUSTED_PROXIES` empty and the manual steps above. Do not claim staging ready until all §8 criteria and the backup restore are checked.
