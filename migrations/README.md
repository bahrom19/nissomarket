# Production migration set

These are the Phase 1 production migrations. They are separate from `validation/postgres/migrations/`, which is disposable test DDL.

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
