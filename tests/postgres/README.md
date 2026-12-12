# PostgreSQL foundation tests

Disposable-database tests for the Phase 1/2 foundation.

## Prerequisites

- PostgreSQL 16 (the validation used 16.15).
- A disposable database; never production.
- Roles created by migration `20261211170000`.
- `psql`/`PGHOST`, `PGPORT`, `PGUSER`, `PGDATABASE`; credentials via environment.

## Run

```bash
PGPASSWORD='<disposable-only>' PGHOST=... PGPORT=... PGUSER=<provisioning-role> \
  PGDATABASE=nissomarket_foundation scripts/bootstrap.sh
PGPASSWORD='<disposable-only>' PGHOST=... PGPORT=... PGUSER=nissomarket_migrator_login \
  PGDATABASE=nissomarket_foundation scripts/migrate.sh

PGPASSWORD='<disposable-only>' ... psql ... -f tests/postgres/fixtures.sql
PGPASSWORD='<disposable-only>' ... psql ... -f tests/postgres/concurrency_fixtures.sql
PGPASSWORD='<disposable-only>' ... tests/postgres/run_security_tests.sh
PGPASSWORD='<disposable-only>' ... tests/postgres/run_actor_tests.sh
PGPASSWORD='<disposable-only>' ... tests/postgres/run_signed_auth_tests.sh
PGPASSWORD='<disposable-only>' ... tests/postgres/run_concurrency.sh
PGPASSWORD='<disposable-only>' ... tests/postgres/run_migration_concurrency.sh
```

The scripts use superuser `SET SESSION AUTHORIZATION` to exercise `nissomarket_app`; production must use separate login credentials. No credentials are stored here.

`results/` contains sanitized evidence from the 2026-12-11 disposable run.

Signed auth tests generate a disposable HMAC secret in memory, seed `auth_keys`/`sessions` as DBA, and never log the secret. Do not reuse that secret outside the disposable test.
