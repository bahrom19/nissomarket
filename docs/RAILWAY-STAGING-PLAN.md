# Railway staging plan

This is a plan only. No Railway project, service, variable, volume or production database was modified. Practical execution steps are in [`STAGING-EXECUTION-CHECKLIST.md`](STAGING-EXECUTION-CHECKLIST.md).

## 1. Topology

- Separate Railway project/environment for staging.
- Separate PostgreSQL staging instance/database.
- Separate Node service from production.
- Persistent volume mounted at `/app/storage` (`STORAGE_DIR=/app/storage`).
- Staging domain with HTTPS.
- One-off migration job/console using `nissomarket_migrator_login`.
- Initial DBA bootstrap using a provisioning role with `CREATEROLE` (not the app role).

## 2. Variables

Use secret-manager references, never committed values. Required variables are listed in [`STAGING-SECRETS.md`](STAGING-SECRETS.md): `AUTH_DB_*`, `AUTH_HMAC_*`, `PUBLIC_ORIGIN`, `TRUSTED_PROXIES`, `COOKIE_SECURE`, `STORAGE_DIR`.

`COOKIE_SECURE=1` and an exact `PUBLIC_ORIGIN=https://staging.example` are required. Do not use the production origin or production HMAC key.

## 3. Health check

Railway healthcheck path: `/api/health`.

The endpoint returns:

- 200 only when auth is configured, PostgreSQL answers `SELECT 1`, and `DATA_DIR`/`UPLOAD_DIR` are writable;
- 503 if any of those fail.

Railway calls the healthcheck during deployment and does **not** continuously monitor it ([Railway healthchecks](https://docs.railway.com/deployments/healthchecks)). Configure a separate uptime monitor. Attached volumes can cause deployment downtime even with healthchecks.

## 4. Proxy trust — BLOCKED

Railway's public ingress proxy addresses/CIDRs are not safely known from the available project configuration. Do not guess them.

Options until verified:

1. Leave `TRUSTED_PROXIES` empty. This is spoof-safe: there is **no shared client-IP bucket**; account limits remain active and only the separate emergency limit applies to unknown-source traffic. Do not treat the proxy socket as the client IP.
2. Obtain the actual ingress proxy chain from Railway/observability and set exact IPs/CIDRs.
3. Put a controlled reverse proxy in front of the backend with a known address and set that as the trusted proxy.

The second option is required before enabling per-client IP limiting through Railway ingress. This is a **BLOCKED** staging item.

## 5. Migration procedure

1. Restore/verify staging backup.
2. Run `scripts/bootstrap.sh` once with the provisioning role.
3. Verify roles `owner`, `migrator`, `auth`, `app` and login roles.
4. Run `PGUSER=nissomarket_migrator_login scripts/migrate.sh`.
5. Verify `schema_migrations` = 31 and checksums.
6. Run `SELECT` smoke tests and `/api/health`.
7. If a migration fails: transaction rollback is automatic; do not edit an applied migration; restore PITR/backup or write a forward-fix migration.

## 6. Backup / rollback

- Take an encrypted pre-deploy backup and verify restore to a new database.
- Deploy the previous app image for application rollback.
- Database migrations are forward-only; for a failed migration restore backup/PITR or forward-fix.
- Keep the previous staging volume; do not overwrite it.
- Rollback is not complete until login, `/api/health`, migration metadata and a sample catalog read succeed.

## 7. Checklist

- [ ] Separate staging project/DB/domain
- [ ] Separate staging HMAC key and DB credentials
- [ ] `COOKIE_SECURE=1`
- [ ] `PUBLIC_ORIGIN` exact
- [ ] trusted proxy chain verified (BLOCKED until confirmed)
- [ ] volume mounted and healthcheck passes
- [ ] bootstrap and 31 migrations applied
- [ ] backup restored to a new DB
- [ ] rollback rehearsal
- [ ] no production secrets/data used
