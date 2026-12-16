#!/usr/bin/env bash
set -euo pipefail
# Phase 18.7.1: decrypt and validate an encrypted base-backup archive.
: "${BASE_ENCRYPTED_MANIFEST:?BASE_ENCRYPTED_MANIFEST is required}"
: "${TARGET_BASE_DIR:?TARGET_BASE_DIR is required}"
: "${BASE_ENCRYPTION_KEY_FILE:?BASE_ENCRYPTION_KEY_FILE is required}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
[ -d "$TARGET_BASE_DIR" ] && [ -z "$(ls -A "$TARGET_BASE_DIR" 2>/dev/null || true)" ] || { echo "TARGET_BASE_DIR must be empty" >&2; exit 2; }
python3 - "$BASE_ENCRYPTED_MANIFEST" <<'PY'
import json,sys,os,hashlib
m=json.load(open(sys.argv[1])); d=os.path.dirname(os.path.abspath(sys.argv[1])); f=os.path.join(d,m['file'])
assert m.get('kind')=='encrypted-pg-basebackup'; assert m.get('format')=='NMBK1'; assert os.path.getsize(f)==m['bytes']; assert hashlib.sha256(open(f,'rb').read()).hexdigest()==m['sha256']
PY
enc="$(python3 -c "import json,sys,os;print(os.path.join(os.path.dirname(os.path.abspath(sys.argv[1])),json.load(open(sys.argv[1]))['file']))" "$BASE_ENCRYPTED_MANIFEST")"
tmp_tar="$(mktemp /tmp/phase171-base.XXXXXX.tar.gz)"; trap 'rm -f "$tmp_tar"' EXIT
if [ -s "${BASE_ENCRYPTION_KEY_OLD_FILE:-}" ]; then
  enc_info="$(BACKUP_ENCRYPTION_KEY_FILE="$BASE_ENCRYPTION_KEY_FILE" BACKUP_ENCRYPTION_KEY_ID="${BASE_ENCRYPTION_KEY_ID:-current}" BACKUP_ENCRYPTION_KEY_OLD_FILE="$BASE_ENCRYPTION_KEY_OLD_FILE" BACKUP_ENCRYPTION_KEY_OLD_ID="${BASE_ENCRYPTION_KEY_OLD_ID:-}" node "$ROOT/scripts/backup-crypto.js" decrypt "$enc" "$tmp_tar")"
else
  enc_info="$(BACKUP_ENCRYPTION_KEY_FILE="$BASE_ENCRYPTION_KEY_FILE" BACKUP_ENCRYPTION_KEY_ID="${BASE_ENCRYPTION_KEY_ID:-current}" node "$ROOT/scripts/backup-crypto.js" decrypt "$enc" "$tmp_tar")"
fi
plain_sha="$(node -e "console.log(JSON.parse(process.argv[1]).sha256)" "$enc_info")"
expected="$(python3 -c "import json,sys;print(json.load(open(sys.argv[1])).get('plaintext_sha256',''))" "$BASE_ENCRYPTED_MANIFEST")"
[ -z "$expected" ] || [ "$plain_sha" = "$expected" ] || { echo "plaintext checksum mismatch" >&2; exit 3; }
tar -xzf "$tmp_tar" -C "$TARGET_BASE_DIR"
for f in PG_VERSION global/pg_control backup_label postgresql.conf; do [ -f "$TARGET_BASE_DIR/$f" ] || { echo "missing restored base file: $f" >&2; exit 4; }; done
echo "BASE_DECRYPTED_OK files=$(find "$TARGET_BASE_DIR" -type f | wc -l | tr -d ' ')"
