#!/usr/bin/env bash
set -euo pipefail

# One-time DBA bootstrap for the migration role chain.
# Run with a privileged provisioning role (CREATEROLE); do NOT use this as the app role.
# No secrets are stored in this repository.

: "${PGHOST:?set PGHOST}"
: "${PGPORT:?set PGPORT}"
: "${PGUSER:?set PGUSER}"
: "${PGDATABASE:?set PGDATABASE}"

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BASE_VERSION="20261211170000"
BASE_FILE="$ROOT/migrations/${BASE_VERSION}__extensions_metadata_roles.sql"
PSQL=(psql -h "$PGHOST" -p "$PGPORT" -U "$PGUSER" -d "$PGDATABASE" -X -v ON_ERROR_STOP=1)
TMP="$(mktemp)"
trap 'rm -f "$TMP"' EXIT

checksum() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | awk '{print $1}';
  else shasum -a 256 "$1" | awk '{print $1}'; fi
}

HAS_METADATA="$("${PSQL[@]}" -Atc "SELECT to_regclass('public.schema_migrations') IS NOT NULL;")"
if [ "$HAS_METADATA" != "t" ]; then
  echo "Applying bootstrap baseline $BASE_VERSION as DBA"
  "${PSQL[@]}" -1 -f "$BASE_FILE"
  "${PSQL[@]}" -c "INSERT INTO public.schema_migrations(version, name, checksum_sha256, applied_by) VALUES ('$BASE_VERSION', 'extensions metadata roles', '$(checksum "$BASE_FILE")', 'bootstrap');"
else
  echo "Metadata exists; verifying bootstrap baseline"
  "${PSQL[@]}" -c "DO \$\$ BEGIN IF NOT EXISTS (SELECT 1 FROM public.schema_migrations WHERE version='$BASE_VERSION') THEN RAISE EXCEPTION 'BOOTSTRAP_BASELINE_MISSING'; END IF; IF (SELECT checksum_sha256 FROM public.schema_migrations WHERE version='$BASE_VERSION') <> '$(checksum "$BASE_FILE")' THEN RAISE EXCEPTION 'BOOTSTRAP_CHECKSUM_MISMATCH'; END IF; END \$\$;"
fi

# Separate login identity from functional migration identity.
"${PSQL[@]}" -c "DO \$\$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='nissomarket_migrator_login') THEN CREATE ROLE nissomarket_migrator_login LOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='nissomarket_auth') THEN CREATE ROLE nissomarket_auth NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='nissomarket_auth_login') THEN CREATE ROLE nissomarket_auth_login LOGIN; END IF;
END \$\$;"
"${PSQL[@]}" -c "GRANT nissomarket_migrator TO nissomarket_migrator_login WITH INHERIT FALSE, SET TRUE;"
"${PSQL[@]}" -c "GRANT nissomarket_auth TO nissomarket_auth_login WITH INHERIT FALSE, SET TRUE;"

echo "Bootstrap complete. Migrate as nissomarket_migrator_login; backend auth uses nissomarket_auth_login."
