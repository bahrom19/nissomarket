# Staging secrets and key rotation

Do not commit values. Use the hosting secret manager and inject them at runtime.

## Required staging variables

| Variable | Source | Notes |
|---|---|---|
| `AUTH_DB_HOST` | staging PostgreSQL | different instance from production |
| `AUTH_DB_PORT` | staging PostgreSQL | 5432 unless provider says otherwise |
| `AUTH_DB_NAME` | staging PostgreSQL | separate database |
| `AUTH_DB_USER` | staging roles | `nissomarket_auth_login` |
| `AUTH_DB_PASSWORD` | secret manager | staging only |
| `AUTH_DB_ROLE` | config | `nissomarket_auth` |
| `AUTH_HMAC_SECRET` | secret manager | ≥32 random chars; staging only |
| `AUTH_HMAC_KEY_ID` | config | e.g. `staging-2026-01`; not secret |
| `AUTH_RATE_LIMIT_HMAC_SECRET` | secret manager | separate ≥32-char IP/account HMAC key; staging only |
| `AUTH_RATE_LIMIT_KEY_ID` | config | rotate independently; stale buckets expire |
| `PUBLIC_ORIGIN` | config | exact HTTPS staging origin |
| `TRUSTED_PROXIES` | platform config | exact proxy IP/CIDR; empty = no trusted proxy / unknown shared mode, no per-client IP bucket |
| `COOKIE_SECURE` | config | `1` in staging |
| `STORAGE_DIR` | Railway volume | `/app/storage` |
| `AUTH_ARGON_MAX_CONCURRENCY` | config | per-instance hash limit, default 10 |
| `AUTH_ARGON_MAX_QUEUE` | config | bounded waiting queue, default 100 |
| `AUTH_RESERVATION_LEASE_SECONDS` | config | default 120; heartbeat must be < half |
| `AUTH_RESERVATION_HEARTBEAT_MS` | config | default 30000 |
| `DATA_DIR` | optional | defaults under storage |
| `UPLOAD_DIR` | optional | defaults under storage |

Production and staging must use different database credentials and different HMAC keys. Never reuse a staging key in production or vice versa.

## HMAC key rotation

1. Generate a new random key and choose a new `key_id`.
2. Insert it into `auth_keys` as active with a future/rolling `valid_from`; keep the old key valid until old contexts expire.
3. Deploy the backend with the new `AUTH_HMAC_KEY_ID` and `AUTH_HMAC_SECRET`.
4. Verify login and one signed operation.
5. After the maximum context TTL + session lifetime, set the old key `is_active=false` or `valid_until=now()`.
6. Revoke all sessions if a key is suspected compromised.
7. Record the rotation in the change log; never print either key.

## Backup secret handling

Backups contain password hashes, session hashes and the HMAC key table. Encrypt backups at rest, restrict access to the DBA role, and never commit dumps to Git.

## Rotation of DB credentials

Create a new login role/membership, deploy the new credential, verify sessions/migrations, then revoke the old login. Do not edit an applied migration.

## Rate-limit and login concurrency

- `AUTH_RATE_LIMIT_HMAC_SECRET` / `AUTH_RATE_LIMIT_KEY_ID` are separate from the HMAC auth key.
- `AUTH_ARGON_MAX_CONCURRENCY` bounds per-instance password hashing (default 10).
- `AUTH_DB_POOL_MAX` must be sized with PostgreSQL `max_connections` across all instances.
- Emergency/account/IP pending reservations are cleaned in bounded batches; finalized failure counts are retained for the policy window.
