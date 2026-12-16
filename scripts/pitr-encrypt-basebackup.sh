#!/usr/bin/env bash
set -euo pipefail
# Phase 18.7.1: authenticated encrypted base-backup archive (NMBK1 AES-256-GCM).
: "${BASE_BACKUP_DIR:?BASE_BACKUP_DIR is required}"
: "${BASE_ARCHIVE_DIR:?BASE_ARCHIVE_DIR is required}"
: "${BASE_ENCRYPTION_KEY_FILE:?BASE_ENCRYPTION_KEY_FILE is required}"
: "${BASE_ENCRYPTION_KEY_ID:?BASE_ENCRYPTION_KEY_ID is required}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BASE_BACKUP_DIR="$(cd "$BASE_BACKUP_DIR" && pwd)"
mkdir -p "$BASE_ARCHIVE_DIR"; BASE_ARCHIVE_DIR="$(cd "$BASE_ARCHIVE_DIR" && pwd)"
stamp="$(date -u +%Y%m%dT%H%M%SZ)"; base="nissomarket_base_${stamp}"
tar_tmp="$BASE_ARCHIVE_DIR/.${base}.tar.gz.partial.$$"
enc="$BASE_ARCHIVE_DIR/${base}.tar.gz.enc"
manifest="$BASE_ARCHIVE_DIR/${base}.manifest.json"
cleanup() { rm -f "$tar_tmp" "$enc" "$manifest"; }
trap cleanup EXIT
# tar preserves the verified base directory; plaintext archive is removed after
# encryption and is never left in the archive directory.
tar -czf "$tar_tmp" -C "$BASE_BACKUP_DIR" .
plain_sha="$(sha256sum "$tar_tmp" | awk '{print $1}')"; plain_bytes="$(wc -c < "$tar_tmp" | tr -d ' ')"
enc_json="$(BACKUP_ENCRYPTION_KEY_FILE="$BASE_ENCRYPTION_KEY_FILE" BACKUP_ENCRYPTION_KEY_ID="$BASE_ENCRYPTION_KEY_ID" node "$ROOT/scripts/backup-crypto.js" encrypt "$tar_tmp" "$enc")"
enc_sha="$(node -e "console.log(JSON.parse(process.argv[1]).sha256)" "$enc_json")"
enc_bytes="$(node -e "console.log(JSON.parse(process.argv[1]).bytes)" "$enc_json")"
key_id="$(node -e "console.log(JSON.parse(process.argv[1]).key_id)" "$enc_json")"
python3 - "$manifest" "${base}.tar.gz.enc" "$enc_bytes" "$enc_sha" "$key_id" "$plain_sha" "$plain_bytes" "$BASE_BACKUP_DIR" "$ROOT/backups/phase186/base.manifest.json" <<'PY'
import json,sys,os
mp,file,size,sha,keyid,psha,pbytes,base,tm=sys.argv[1:]
meta={}
try: meta=json.load(open(tm))
except Exception: pass
data={"schema_version":1,"kind":"encrypted-pg-basebackup","format":"NMBK1","cipher":"AES-256-GCM","file":file,"bytes":int(size),"sha256":sha,"key_id":keyid,"plaintext_sha256":psha,"plaintext_bytes":int(pbytes),"encrypted":True,"created_at":__import__('datetime').datetime.utcnow().replace(tzinfo=__import__('datetime').timezone.utc).isoformat().replace('+00:00','Z'),"base":meta}
tmp=mp+'.tmp'
with open(tmp,'w') as f: json.dump(data,f,indent=2,sort_keys=True); f.write('\n')
os.replace(tmp,mp)
PY
rm -f "$tar_tmp"
trap - EXIT
echo "BASE_ENCRYPTED_OK file=$(basename "$enc") bytes=$enc_bytes sha256=$enc_sha key_id=$key_id"
