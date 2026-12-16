#!/usr/bin/env bash
set -euo pipefail
# Phase 18.5 encrypted PostgreSQL backup wrapper around backup-db.sh.
# Requires external encryption key configuration; plaintext is removed after
# encryption and validation. Existing unencrypted backups are not modified.
: "${BACKUP_DIR:?BACKUP_DIR is required}"
: "${PGHOST:?PGHOST is required}"; : "${PGPORT:?PGPORT is required}"
: "${PGDATABASE:?PGDATABASE is required}"; : "${PGUSER:?PGUSER is required}"; : "${PGPASSWORD:?PGPASSWORD is required}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BACKUP_STATUS_FILE="${BACKUP_STATUS_FILE:-}"
BACKUP_RETENTION="${BACKUP_RETENTION:-7}"
RUN_ID="${BACKUP_RUN_ID:-$(date -u +%Y%m%dT%H%M%SZ)}"
component_status="$(mktemp)"
previous_status="$(mktemp)"
cleanup() { rm -f "$component_status" "$previous_status"; }
trap cleanup EXIT
if [ -n "$BACKUP_STATUS_FILE" ] && [ -f "$BACKUP_STATUS_FILE" ]; then cp "$BACKUP_STATUS_FILE" "$previous_status"; fi

write_final_status() {
  [ -n "$BACKUP_STATUS_FILE" ] || return 0
  python3 - "$BACKUP_STATUS_FILE" "$1" "$2" "$3" "$4" "$5" "$previous_status" "$RUN_ID" <<'PY'
import json,sys,os,datetime
path,status,file,sha,size,keyid,prev_path,run=sys.argv[1:]
prev={}
try: prev=json.load(open(prev_path))
except Exception: pass
if status=='success':
    out={"status":"success","last_status":"success","last_success_at":datetime.datetime.utcnow().replace(tzinfo=datetime.timezone.utc).isoformat().replace('+00:00','Z'),"last_file":file,"last_sha256":sha,"last_bytes":int(size or 0),"last_key_id":keyid,"last_run_id":run}
else:
    out=prev if isinstance(prev,dict) else {}
    out.update({"status":"failed","last_status":"failed","last_failure_at":datetime.datetime.utcnow().replace(tzinfo=datetime.timezone.utc).isoformat().replace('+00:00','Z'),"last_error":"backup_failed","last_run_id":run})
tmp=path+'.tmp'
with open(tmp,'w',encoding='utf-8') as f: json.dump(out,f,indent=2,sort_keys=True); f.write('\n')
os.replace(tmp,path)
PY
}

if ! BACKUP_DIR="$BACKUP_DIR" BACKUP_RUN_RETENTION=0 BACKUP_RUN_ID="$RUN_ID" BACKUP_STATUS_FILE="$component_status" "$ROOT/scripts/backup-db.sh" >/tmp/phase185-last-db-backup.out 2>&1; then
  cat /tmp/phase185-last-db-backup.out
  write_final_status failed "" "" 0 "" || true
  echo "SECURE_BACKUP_FAILED: database backup failed" >&2
  exit 1
fi
out="$(cat /tmp/phase185-last-db-backup.out)"
echo "$out"
file="$(printf '%s' "$out" | sed -n 's/^BACKUP_OK file=\([^ ]*\).*/\1/p' | tail -1)"
[ -n "$file" ] || { write_final_status failed "" "" 0 ""; echo "SECURE_BACKUP_FAILED: no backup file" >&2; exit 1; }
dump="$BACKUP_DIR/$file"
manifest="${dump%.dump}.manifest.json"
[ -f "$dump" ] && [ -f "$manifest" ] || { write_final_status failed "" "" 0 ""; echo "SECURE_BACKUP_FAILED: missing artifacts" >&2; exit 1; }
enc="${dump}.enc"
if ! enc_json="$(node "$ROOT/scripts/backup-crypto.js" encrypt "$dump" "$enc")"; then
  rm -f "$dump" "$manifest" "$enc"
  write_final_status failed "" "" 0 "" || true
  echo "SECURE_BACKUP_FAILED: encryption failed" >&2
  exit 1
fi
enc_sha="$(node -e "console.log(JSON.parse(process.argv[1]).sha256)" "$enc_json")"
enc_bytes="$(node -e "console.log(JSON.parse(process.argv[1]).bytes)" "$enc_json")"
plain_sha="$(node -e "console.log(JSON.parse(process.argv[1]).plaintext_sha256)" "$enc_json")"
plain_bytes="$(node -e "console.log(JSON.parse(process.argv[1]).plaintext_bytes)" "$enc_json")"
key_id="$(node -e "console.log(JSON.parse(process.argv[1]).key_id)" "$enc_json")"
python3 - "$manifest" "${file}.enc" "$enc_bytes" "$enc_sha" "$key_id" "$plain_sha" "$plain_bytes" "$RUN_ID" <<'PY'
import json,sys,os
manifest,file,size,sha,keyid,psha,pbytes,run=sys.argv[1:]
m=json.load(open(manifest,encoding='utf-8'))
m.update({"file":file,"bytes":int(size),"sha256":sha,"encrypted":True,"encryption_algorithm":"aes-256-gcm","key_id":keyid,"plaintext_sha256":psha,"plaintext_bytes":int(pbytes),"run_id":run})
tmp=manifest+'.tmp'
with open(tmp,'w',encoding='utf-8') as f: json.dump(m,f,indent=2,sort_keys=True); f.write('\n')
os.replace(tmp,manifest)
PY
# Validate ciphertext checksum and then remove plaintext. Keep manifest.
python3 - "$manifest" "$enc" <<'PY'
import json,sys,hashlib,os
m=json.load(open(sys.argv[1],encoding='utf-8')); f=sys.argv[2]
assert m['file']==os.path.basename(f)
assert m['bytes']==os.path.getsize(f)
assert m['sha256']==hashlib.sha256(open(f,'rb').read()).hexdigest()
PY
rm -f "$dump"
write_final_status success "${file}.enc" "$enc_sha" "$enc_bytes" "$key_id"
if [ "${BACKUP_RUN_RETENTION:-1}" = "1" ] && [ -x "$ROOT/scripts/backup-retention.sh" ]; then
  BACKUP_DIR="$BACKUP_DIR" BACKUP_RETENTION="$BACKUP_RETENTION" bash "$ROOT/scripts/backup-retention.sh" || echo "WARN retention cleanup failed" >&2
fi
echo "SECURE_BACKUP_OK file=${file}.enc bytes=${enc_bytes} sha256=${enc_sha} key_id=${key_id} run_id=${RUN_ID}"
