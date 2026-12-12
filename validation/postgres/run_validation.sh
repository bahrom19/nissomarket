#!/usr/bin/env bash
set -euo pipefail

# Validation-only runner. Requires a disposable database.
# Required environment: PGHOST, PGPORT, PGUSER, PGDATABASE; PGPASSWORD may be supplied.
# Never point this at production.

: "${PGHOST:?set PGHOST}"
: "${PGPORT:?set PGPORT}"
: "${PGUSER:?set PGUSER}"
: "${PGDATABASE:?set PGDATABASE}"

case "$PGDATABASE" in
  nissomarket_validation*) ;;
  *) echo "Refusing to run outside a nissomarket_validation* database" >&2; exit 2 ;;
esac

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PSQL=(psql -h "$PGHOST" -p "$PGPORT" -U "$PGUSER" -d "$PGDATABASE" -X -v ON_ERROR_STOP=1)
mkdir -p "$ROOT/results"

echo "== resetting validation schema =="
"${PSQL[@]}" -c 'DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;'

for f in "$ROOT"/migrations/*.sql; do
  version="$(basename "$f" .sql)"
  checksum="$(shasum -a 256 "$f" | awk '{print $1}')"
  echo "== $version =="
  "${PSQL[@]}" -1 -f "$f" | tee "$ROOT/results/$version.log"
  "${PSQL[@]}" -c "INSERT INTO schema_migrations(version, checksum) VALUES ('$version', '$checksum') ON CONFLICT (version) DO UPDATE SET checksum=EXCLUDED.checksum, applied_at=now();"
done

echo "== harness/fixture/tests =="
"${PSQL[@]}" -f "$ROOT/tests/00_harness.sql" | tee "$ROOT/results/00_harness.log"
"${PSQL[@]}" -f "$ROOT/tests/10_fixture.sql" | tee "$ROOT/results/10_fixture.log"
"${PSQL[@]}" -f "$ROOT/tests/20_constraints.sql" | tee "$ROOT/results/20_constraints.log"

echo "== results =="
"${PSQL[@]}" -c "SELECT status, count(*) FROM validation_test_results GROUP BY status ORDER BY status;"
"${PSQL[@]}" -c "SELECT test_name, status, expected, actual, detail FROM validation_test_results ORDER BY id;"
