#!/usr/bin/env bash
set -euo pipefail

# Phase 18.3 logical backup runner.
# Custom-format pg_dump, atomic temp->final, pg_restore --list validation,
# SHA-256 metadata manifest, and optional retention cleanup.

: "${PGHOST:?PGHOST is required}"
: "${PGPORT:?PGPORT is required}"
: "${PGDATABASE:?PGDATABASE is required}"
: "${PGUSER:?PGUSER is required}"
: "${PGPASSWORD:?PGPASSWORD is required}"
: "${BACKUP_DIR:?BACKUP_DIR is required}"

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PG_DUMP_BIN_EXPLICIT="${PG_DUMP_BIN:-}"
PG_RESTORE_BIN_EXPLICIT="${PG_RESTORE_BIN:-}"
PG_DUMP_BIN="${PG_DUMP_BIN:-pg_dump}"
PG_RESTORE_BIN="${PG_RESTORE_BIN:-pg_restore}"
PSQL_BIN="${PSQL_BIN:-psql}"
RETENTION="${BACKUP_RETENTION:-7}"
MIN_FREE_BYTES="${BACKUP_MIN_FREE_BYTES:-268435456}"
BACKUP_STATUS_FILE="${BACKUP_STATUS_FILE:-}"
backup_finalized=0
umask 077
mkdir -p "$BACKUP_DIR"
BACKUP_DIR="$(cd "$BACKUP_DIR" && pwd)"
if [ "$BACKUP_DIR" = "/" ]; then echo "Refusing to use / as BACKUP_DIR" >&2; exit 2; fi

sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | awk '{print $1}';
  else shasum -a 256 "$1" | awk '{print $1}'; fi
}
safe_db="$(printf '%s' "$PGDATABASE" | tr -c 'A-Za-z0-9_.-' '_' | sed 's/^[-.]/_/')"
stamp="$(date -u +%Y%m%dT%H%M%SZ)"
base="${safe_db}_${stamp}"
final_dump="$BACKUP_DIR/${base}.dump"
final_manifest="$BACKUP_DIR/${base}.manifest.json"
if [ -e "$final_dump" ] || [ -e "$final_manifest" ]; then echo "Backup target already exists: $base" >&2; exit 3; fi

free_bytes="$(df -Pk "$BACKUP_DIR" | awk 'NR==2 {print $4*1024}')"
server_version="$("$PSQL_BIN" -X -Atc "show server_version")"
server_major="${server_version%%.*}"

binary_major() {
  "$1" --version 2>/dev/null | sed -n 's/.* \([0-9][0-9]*\)\..*/\1/p' | head -1
}

resolve_client_bin() {
  local kind="$1" explicit="$2" default="$3" candidate m
  if [ -n "$explicit" ]; then
    m="$(binary_major "$explicit" || true)"
    if [ "$m" = "$server_major" ]; then printf '%s' "$explicit"; return 0; fi
    echo "PostgreSQL $kind client major (${m:-unknown}) must match server major ($server_major); refusing to run backup. Set a matching $kind binary." >&2
    return 1
  fi
  for candidate in "${default}${server_major}" "$default"; do
    if command -v "$candidate" >/dev/null 2>&1; then
      m="$(binary_major "$candidate" || true)"
      if [ "$m" = "$server_major" ]; then printf '%s' "$candidate"; return 0; fi
    fi
  done
  echo "No PostgreSQL $kind client with major $server_major found for server $server_major; install/provide a matching client." >&2
  return 1
}

if ! PG_DUMP_BIN="$(resolve_client_bin pg_dump "$PG_DUMP_BIN_EXPLICIT" pg_dump)"; then
  exit 10
fi
if ! PG_RESTORE_BIN="$(resolve_client_bin pg_restore "$PG_RESTORE_BIN_EXPLICIT" pg_restore)"; then
  exit 10
fi
if [ -z "$free_bytes" ] || [ "$free_bytes" -lt "$MIN_FREE_BYTES" ]; then
  echo "Insufficient free space in $BACKUP_DIR (need $MIN_FREE_BYTES bytes)" >&2
  exit 4
fi

tmp_dump="$(mktemp "$BACKUP_DIR/.${base}.partial.XXXXXX")"
tmp_manifest="$(mktemp "$BACKUP_DIR/.${base}.manifest.XXXXXX")"
cleanup() { rm -f "$tmp_dump" "$tmp_manifest"; }
write_status() {
  [ -n "$BACKUP_STATUS_FILE" ] || return 0
  python3 - "$BACKUP_STATUS_FILE" "$1" "${base}.dump" "${checksum:-}" "${bytes:-}" <<'PY'
import json,sys,os,datetime
path,status,file,sha,size=sys.argv[1:]
existing={}
try: existing=json.load(open(path))
except Exception: existing={}
if status=='success':
    existing.update({"status":"success","last_status":"success","last_success_at":datetime.datetime.utcnow().replace(tzinfo=datetime.timezone.utc).isoformat().replace('+00:00','Z'),"last_file":file,"last_sha256":sha,"last_bytes":int(size or 0)})
else:
    existing.update({"status":"failed","last_status":"failed","last_failure_at":datetime.datetime.utcnow().replace(tzinfo=datetime.timezone.utc).isoformat().replace('+00:00','Z'),"last_error":"backup_failed"})
tmp=path+'.tmp'
with open(tmp,'w',encoding='utf-8') as f: json.dump(existing,f,indent=2,sort_keys=True); f.write('\n')
os.replace(tmp,path)
PY
}
on_exit() { rc=$?; cleanup; if [ "$backup_finalized" != "1" ]; then write_status failed || true; fi; exit "$rc"; }
trap on_exit EXIT

if ! "$PG_DUMP_BIN" -Fc -f "$tmp_dump" "$PGDATABASE"; then
  echo "pg_dump failed; no finalized backup written" >&2
  exit 5
fi
if [ ! -s "$tmp_dump" ]; then echo "pg_dump produced an empty archive" >&2; exit 6; fi
if ! "$PG_RESTORE_BIN" --list "$tmp_dump" >/dev/null 2>&1; then
  echo "pg_restore --list rejected backup archive" >&2
  exit 7
fi

bytes="$(wc -c < "$tmp_dump" | tr -d ' ')"
checksum="$(sha256_file "$tmp_dump")"
pg_version="$("$PSQL_BIN" -X -Atc "show server_version")"
migrations="$("$PSQL_BIN" -X -Atc "select count(*) from public.schema_migrations")"
database_id="$("$PSQL_BIN" -X -Atc "select current_database()||':'||(select oid from pg_database where datname=current_database())")"

python3 - "$tmp_manifest" "$stamp" "$pg_version" "$migrations" "$database_id" "$PGDATABASE" "$bytes" "$checksum" "${base}.dump" "$RETENTION" <<'PY'
import json,sys
out,stamp,ver,mig,dbid,dbname,size,sha,file,keep=sys.argv[1:]
with open(out,'w',encoding='utf-8') as f:
    json.dump({
        "kind":"postgresql-backup",
        "timestamp_utc":stamp,
        "postgres_version":ver,
        "migration_count":int(mig),
        "database_identifier":dbid,
        "database":dbname,
        "file":file,
        "bytes":int(size),
        "sha256":sha,
        "format":"custom",
        "retention_keep":int(keep),
        "role_mapping_note":"Roles are not recreated by pg_restore; pre-provision roles before restore."
    }, f, indent=2, sort_keys=True)
    f.write("\n")
PY

# Validate manifest before making it final.
python3 - "$tmp_manifest" "$tmp_dump" "${base}.dump" <<'PY'
import json,sys,hashlib,os
manifest,dump,expected=sys.argv[1:]
m=json.load(open(manifest,encoding='utf-8'))
assert m["file"]==expected, (m["file"], expected)
assert os.path.getsize(dump)==m["bytes"]
assert hashlib.sha256(open(dump,'rb').read()).hexdigest()==m["sha256"]
PY

# Atomic finalization. Do not replace an existing valid file.
mv -n "$tmp_dump" "$final_dump"
if [ ! -e "$final_dump" ]; then echo "Could not finalize dump without overwrite" >&2; exit 8; fi
mv -n "$tmp_manifest" "$final_manifest"
if [ ! -e "$final_manifest" ]; then rm -f "$final_dump"; echo "Could not finalize manifest" >&2; exit 9; fi
chmod 600 "$final_dump" "$final_manifest"
backup_finalized=1
write_status success
echo "BACKUP_OK file=${base}.dump bytes=${bytes} sha256=${checksum}"

if [ -x "$ROOT/scripts/backup-retention.sh" ] && [ "${BACKUP_RUN_RETENTION:-1}" = "1" ]; then
  if ! BACKUP_DIR="$BACKUP_DIR" BACKUP_RETENTION="$RETENTION" PG_RESTORE_BIN="$PG_RESTORE_BIN" "$ROOT/scripts/backup-retention.sh"; then
    echo "WARN retention cleanup failed; valid backup retained" >&2
  fi
fi
