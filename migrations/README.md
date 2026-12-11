# Production migration set

These are the Phase 1 production migrations. They are separate from `validation/postgres/migrations/`, which is disposable test DDL.

## Run

```bash
PGHOST=... PGPORT=... PGUSER=nissomarket_migrator PGDATABASE=... \
  scripts/migrate.sh
```

The runner:

1. Creates `public.schema_migrations` if absent.
2. Takes `pg_advisory_lock(hashtext('nissomarket:migrations'))`.
3. Verifies applied versions/checksums.
4. Applies pending files in lexical timestamp order, each in a transaction.
5. Records version/name/checksum metadata.
6. Releases the lock.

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
