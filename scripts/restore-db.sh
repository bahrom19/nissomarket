#!/usr/bin/env bash
set -euo pipefail

# Phase 18.3 restore workflow.
# Restore a verified custom-format backup into a new disposable database
# with explicit owner/role mapping. Refuses non-disposable target names.

: "${PGHOST:?PGHOST is required}"
: "${PGPORT:?PGPORT is required}"
: "${PGUSER:?PGUSER is required}"
: "${PGPASSWORD:?PGPASSWORD is required}"
: "${BACKUP_FILE:?BACKUP_FILE is required}"
: "${TARGET_DB:?TARGET_DB is required}"

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PG_RESTORE_BIN="${PG_RESTORE_BIN:-pg_restore}"
PSQL_BIN="${PSQL_BIN:-psql}"
CREATEDB_BIN="${CREATEDB_BIN:-createdb}"
DROPDB_BIN="${DROPDB_BIN:-dropdb}"
TARGET_OWNER_ROLE="${TARGET_OWNER_ROLE:-nissomarket_owner}"
MIGRATOR_USER="${MIGRATOR_USER:-nissomarket_migrator_login}"
sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | awk '{print $1}';
  else shasum -a 256 "$1" | awk '{print $1}'; fi
}
case "$TARGET_DB" in
  nissomarket_restore_*) ;;
  *) echo "Refusing non-disposable TARGET_DB (must start nissomarket_restore_)" >&2; exit 2;;
esac
case "$TARGET_DB" in *[!a-z0-9_]*) echo "Invalid TARGET_DB name" >&2; exit 2;; esac
case "$TARGET_OWNER_ROLE" in *[!A-Za-z0-9_]*) echo "Invalid TARGET_OWNER_ROLE" >&2; exit 2;; esac
[ -f "$BACKUP_FILE" ] || { echo "BACKUP_FILE not found" >&2; exit 3; }
case "$BACKUP_FILE" in
  *.dump.enc) manifest="${BACKUP_FILE%.dump.enc}.manifest.json";;
  *.dump) manifest="${BACKUP_FILE%.dump}.manifest.json";;
  *) echo "Unsupported backup file extension" >&2; exit 3;;
esac
[ -f "$manifest" ] || { echo "Missing backup metadata manifest" >&2; exit 4; }
tmp_plain=""
restore_file="$BACKUP_FILE"

server_version="$("$PSQL_BIN" -X -Atc "show server_version" -d postgres)"
client_version="$("$PG_RESTORE_BIN" --version 2>/dev/null || true)"
server_major="${server_version%%.*}"
client_major="$(printf '%s' "$client_version" | sed -n 's/.* \([0-9][0-9]*\)\..*/\1/p' | head -1)"
if [ -z "$client_major" ] || [ "$client_major" != "$server_major" ]; then
  echo "pg_restore major ($client_major) must match PostgreSQL server major ($server_major)" >&2
  exit 11
fi

python3 - "$BACKUP_FILE" "$manifest" <<'PY'
import json,sys,os,hashlib
backup,manifest=sys.argv[1:]
m=json.load(open(manifest,encoding='utf-8'))
assert m.get('kind')=='postgresql-backup', 'not a postgresql backup manifest'
assert m.get('file')==os.path.basename(backup), 'manifest file mismatch'
assert os.path.getsize(backup)==m.get('bytes'), 'size mismatch'
assert hashlib.sha256(open(backup,'rb').read()).hexdigest()==m.get('sha256'), 'checksum mismatch'
PY
if grep -q '"encrypted"[[:space:]]*:[[:space:]]*true' "$manifest"; then
  tmp_plain="$(mktemp)"; restore_file="$tmp_plain"
  plain_sha="$(python3 -c "import json,sys;print(json.load(open(sys.argv[1])).get('plaintext_sha256',''))" "$manifest")"
  if [ -z "${BACKUP_ENCRYPTION_KEY:-}${BACKUP_ENCRYPTION_KEY_FILE:-}${BACKUP_ENCRYPTION_KEY_OLD:-}${BACKUP_ENCRYPTION_KEY_OLD_FILE:-}" ]; then echo "Missing backup encryption key" >&2; exit 12; fi
  if ! node "$ROOT/scripts/backup-crypto.js" decrypt "$BACKUP_FILE" "$tmp_plain" "$plain_sha" >/dev/null; then echo "Encrypted backup decrypt/validation failed" >&2; exit 13; fi
fi
if ! "$PG_RESTORE_BIN" --list "$restore_file" >/dev/null 2>&1; then echo "pg_restore --list rejected backup" >&2; exit 5; fi

# Refuse to touch a non-disposable database. Existing target requires explicit opt-in.
exists="$("$PSQL_BIN" -X -Atc "select 1 from pg_database where datname='$TARGET_DB'" -d postgres)"
if [ -n "$exists" ]; then
  if [ "${ALLOW_DROP_TARGET:-0}" != "1" ]; then
    echo "Target exists; set ALLOW_DROP_TARGET=1 to replace a disposable target" >&2
    exit 6
  fi
  "$DROPDB_BIN" --maintenance-db=postgres --if-exists "$TARGET_DB"
fi

created=0
cleanup_failed() {
  rm -f "$tmp_plain" 2>/dev/null || true
  if [ "$created" = "1" ] && [ "${RESTORE_DROP_ON_FAIL:-1}" = "1" ]; then
    "$DROPDB_BIN" --maintenance-db=postgres --if-exists "$TARGET_DB" >/dev/null 2>&1 || true
  fi
}
trap cleanup_failed EXIT
"$CREATEDB_BIN" --maintenance-db=postgres --owner="$TARGET_OWNER_ROLE" "$TARGET_DB"
created=1
if ! "$PG_RESTORE_BIN" --no-owner --role="$TARGET_OWNER_ROLE" --exit-on-error --dbname="$TARGET_DB" "$restore_file"; then
  echo "pg_restore failed; target was not accepted as restored" >&2
  exit 7
fi
# Explicit ownership mapping; roles themselves are global and must be pre-provisioned.
"$PSQL_BIN" -X -v ON_ERROR_STOP=1 -d "$TARGET_DB" -c "ALTER DATABASE \"$TARGET_DB\" OWNER TO \"$TARGET_OWNER_ROLE\"; ALTER SCHEMA public OWNER TO \"$TARGET_OWNER_ROLE\";" >/dev/null

if [ "${RESTORE_VERIFY_MIGRATIONS:-1}" = "1" ]; then
  if [ -z "${MIGRATOR_PASSWORD:-}" ]; then echo "MIGRATOR_PASSWORD required for migration verification" >&2; exit 8; fi
  PGPASSWORD="$MIGRATOR_PASSWORD" PGUSER="$MIGRATOR_USER" PGDATABASE="$TARGET_DB" MIGRATIONS_DIR="$ROOT/migrations" bash "$ROOT/scripts/migrate.sh" >/dev/null
fi

psql_target() { "$PSQL_BIN" -X -d "$TARGET_DB" -Atc "$1"; }
migrations="$(psql_target "select count(*) from public.schema_migrations")"
tables="$(psql_target "select count(*) from information_schema.tables where table_schema='public'")"
active="$(psql_target "select count(*) from products where status='active'")"
orders="$(psql_target "select count(*) from orders")"
order_items="$(psql_target "select count(*) from order_items")"
idem="$(psql_target "select count(*) from order_idempotency")"
sessions="$(psql_target "select count(*) from sessions")"
keys="$(psql_target "select count(*) from auth_keys")"
schema_owner="$(psql_target "select nspowner::regrole::text from pg_namespace where nspname='public'")"
snapshot="$(psql_target "select oi.name_ru||'|'||oi.unit_price_minor||'|'||oi.line_total_minor from order_items oi join orders o on o.id=oi.order_id where o.total_minor=116500 limit 1")"
catalog_usage="$(psql_target "select has_schema_privilege('nissomarket_catalog','public','USAGE')")"
auth_usage="$(psql_target "select has_schema_privilege('nissomarket_auth','public','USAGE')")"
app_super="$(psql_target "select count(*) from pg_roles where rolname in ('nissomarket_auth','nissomarket_auth_login','nissomarket_catalog','nissomarket_catalog_login','nissomarket_owner') and rolsuper")"
echo "RESTORE_OK db=$TARGET_DB migrations=$migrations tables=$tables active=$active orders=$orders order_items=$order_items idempotency=$idem sessions=$sessions auth_keys=$keys schema_owner=$schema_owner catalog_usage=$catalog_usage auth_usage=$auth_usage app_roles_superuser=$app_super snapshot=$snapshot"
# Mark successful restore so the failure trap does not drop the target.
rm -f "$tmp_plain" 2>/dev/null || true
created=0
trap - EXIT
