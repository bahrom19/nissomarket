# Validation-only PostgreSQL artifacts

These files are **not production migrations**. They were created solely to execute the Phase 1 validation plan against a disposable PostgreSQL 16.15 database.

The repository did not contain a SQL migration set at the start of validation. The DDL in `migrations/` was reconstructed from `docs/DATABASE-SCHEMA.md` so the documented constraints, relationships and transaction protocols could be tested. It must not be used as the production migration implementation without review and a proper migration runner/down-migration strategy.

## Layout

- `migrations/` — validation DDL in the documented order.
- `tests/` — harness, fixtures, negative/positive constraint tests, and checkout/refund concurrency harnesses.
- `results/` — sanitized psql output from the validation run.
- `run_validation.sh` — resets a `nissomarket_validation*` database, applies migrations, records checksums, runs the constraint suite.

## Safety

- Requires an explicitly disposable database whose name starts with `nissomarket_validation`.
- Never run against Railway, production, or any database containing real customer data.
- Credentials are supplied through the environment; none are committed.
- The checkout/refund PL/pgSQL functions are validation harnesses, not application code.

See `docs/POSTGRESQL-VALIDATION-REPORT.md` for results and limitations.
