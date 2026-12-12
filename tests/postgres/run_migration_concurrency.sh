#!/usr/bin/env bash
set -uo pipefail
: "${PGHOST:?}"; : "${PGPORT:?}"; : "${PGUSER:?}"; : "${PGDATABASE:?}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
PSQL=(psql -h "$PGHOST" -p "$PGPORT" -U "$PGUSER" -d "$PGDATABASE" -X -At)
admin_query() { "${PSQL[@]}" -c "SET ROLE nissomarket_migrator; SET ROLE nissomarket_owner; $1" 2>/dev/null | tail -1; }
TMPDIR="$(mktemp -d)"
trap 'rm -rf "$TMPDIR"' EXIT
cp -R "$ROOT/migrations" "$TMPDIR/migrations"
cat > "$TMPDIR/migrations/20261211179900__slow_lock_test.sql" <<'SQL'
SELECT pg_sleep(3);
SQL

echo '== two concurrent migration runners =='
MIGRATIONS_DIR="$TMPDIR/migrations" "$ROOT/scripts/migrate.sh" > "$TMPDIR/runner-a.log" 2>&1 & p1=$!
sleep 0.5
MIGRATIONS_DIR="$TMPDIR/migrations" "$ROOT/scripts/migrate.sh" > "$TMPDIR/runner-b.log" 2>&1 & p2=$!
set +e; wait "$p1"; e1=$?; wait "$p2"; e2=$?; set -e
echo "runner A exit=$e1"; tail -4 "$TMPDIR/runner-a.log"
echo "runner B exit=$e2"; tail -4 "$TMPDIR/runner-b.log"
echo "slow_rows=$(admin_query "SELECT count(*) FROM public.schema_migrations WHERE version='20261211179900';")"
[ "$e1" -eq 0 ] && [ "$e2" -eq 0 ] && echo 'RESULT concurrent runners: PASS' || echo 'RESULT concurrent runners: FAIL'

echo '== crash recovery: first runner killed while holding lock =='
cat > "$TMPDIR/migrations/20261211179901__crash_lock_test.sql" <<'SQL'
SELECT pg_sleep(10);
SQL
MIGRATIONS_DIR="$TMPDIR/migrations" "$ROOT/scripts/migrate.sh" > "$TMPDIR/crash-a.log" 2>&1 & cp=$!
sleep 1
child="$(pgrep -P "$cp" | head -1 || true)"
if [ -n "$child" ]; then kill -TERM "$child" 2>/dev/null || true; fi
kill -TERM "$cp" 2>/dev/null || true
set +e
wait "$cp"; ec=$?
set -e
echo "crash runner exit=$ec (expected nonzero)"
sleep 1
MIGRATIONS_DIR="$TMPDIR/migrations" "$ROOT/scripts/migrate.sh" > "$TMPDIR/crash-b.log" 2>&1; e3=$?
echo "recovery runner exit=$e3"; tail -4 "$TMPDIR/crash-b.log"
echo "crash_rows=$(admin_query "SELECT count(*) FROM public.schema_migrations WHERE version='20261211179901';")"
[ "$e3" -eq 0 ] && echo 'RESULT crash recovery: PASS' || echo 'RESULT crash recovery: FAIL'
