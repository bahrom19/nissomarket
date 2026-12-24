#!/usr/bin/env bash
set -euo pipefail

# Forward-only PostgreSQL migration runner.
# Usage: PGHOST=... PGPORT=... PGUSER=... PGDATABASE=... scripts/migrate.sh
# Optional: MIGRATIONS_DIR=/path/to/migrations
# No credentials are stored in this repository.

: "${PGHOST:?set PGHOST}"
: "${PGPORT:?set PGPORT}"
: "${PGUSER:?set PGUSER}"
: "${PGDATABASE:?set PGDATABASE}"

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MIGRATIONS_DIR="${MIGRATIONS_DIR:-$ROOT/migrations}"
PSQL=(psql -h "$PGHOST" -p "$PGPORT" -U "$PGUSER" -d "$PGDATABASE" -X -v ON_ERROR_STOP=1)
TMP="$(mktemp)"
trap 'rm -f "$TMP"' EXIT

if [ ! -d "$MIGRATIONS_DIR" ]; then
  echo "MIGRATIONS_DIR not found: $MIGRATIONS_DIR" >&2
  exit 2
fi

FILES=()
while IFS= read -r f; do
  base="$(basename "$f")"
  # macOS AppleDouble/resource-fork files (._*.sql) and other hidden files
  # are archive metadata, not migrations. They must never enter the ledger.
  case "$base" in
    .*) continue ;;
  esac
  if [[ ! "$base" =~ ^[0-9]{14}__[A-Za-z0-9._-]+\.sql$ ]]; then
    echo "Unrecognized migration filename: $base" >&2
    exit 2
  fi
  FILES+=("$f")
done < <(find "$MIGRATIONS_DIR" -maxdepth 1 -type f -name '*.sql' ! -name '*.down.sql' ! -name '.*' | LC_ALL=C sort)
if [ "${#FILES[@]}" -eq 0 ]; then
  echo "No migrations found" >&2
  exit 2
fi

checksum() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | awk '{print $1}';
  else shasum -a 256 "$1" | awk '{print $1}'; fi
}
version_of() { basename "$1" | sed -E 's/__.*//; s/\.sql$//'; }
name_of() { basename "$1" | sed -E 's/^[^_]+__//; s/\.sql$//; s/_/ /g'; }

{
  echo '\set ON_ERROR_STOP on'
  echo '\set QUIET on'
  echo 'SET ROLE nissomarket_migrator;'
  echo 'SET ROLE nissomarket_owner;'
  echo "CREATE TABLE IF NOT EXISTS public.schema_migrations ("
  echo "  version text PRIMARY KEY, name text NOT NULL, checksum_sha256 char(64) NOT NULL,"
  echo "  applied_at timestamptz NOT NULL DEFAULT now(), applied_by text NOT NULL DEFAULT session_user,"
  echo "  execution_ms integer, success boolean NOT NULL DEFAULT true);"
  echo "SELECT pg_advisory_lock(hashtext('nissomarket:migrations'));"
  # Reject applied versions that are not present in the directory.
  IN_LIST=""
  for f in "${FILES[@]}"; do IN_LIST+="'$(version_of "$f")',"; done
  IN_LIST="${IN_LIST%,}"
  echo "DO \$\$ BEGIN IF EXISTS (SELECT 1 FROM public.schema_migrations WHERE version NOT IN ($IN_LIST)) THEN RAISE EXCEPTION 'UNKNOWN_APPLIED_MIGRATION'; END IF; END \$\$;"
  for f in "${FILES[@]}"; do
    v="$(version_of "$f")"; c="$(checksum "$f")"; n="$(name_of "$f")"
    echo "\\echo '== $v =='"
    echo "SELECT count(*) AS applied FROM public.schema_migrations WHERE version = '$v' \\gset"
    echo "\\if :applied"
    echo "DO \$\$ BEGIN IF (SELECT checksum_sha256 FROM public.schema_migrations WHERE version = '$v') <> '$c' THEN RAISE EXCEPTION 'MIGRATION_CHECKSUM_MISMATCH: $v'; END IF; END \$\$;"
    echo "\\else"
    echo "BEGIN;"
    printf "\\i '%s'\n" "$f"
    echo "INSERT INTO public.schema_migrations(version, name, checksum_sha256) VALUES ('$v', '$n', '$c');"
    echo "COMMIT;"
    echo "\\endif"
  done
  echo "RESET ROLE;"
  echo "SELECT pg_advisory_unlock(hashtext('nissomarket:migrations'));"
} > "$TMP"

echo "Database: $PGDATABASE"
echo "Migrations: ${#FILES[@]}"
"${PSQL[@]}" -f "$TMP"
