#!/usr/bin/env bash
set -euo pipefail

# Phase 18.3 upload/storage backup. This is a separate operation from the
# database backup; no atomic cross-system snapshot is claimed.
: "${STORAGE_DIR:?STORAGE_DIR is required}"
: "${BACKUP_DIR:?BACKUP_DIR is required}"
[ -d "$STORAGE_DIR" ] || { echo "STORAGE_DIR not found" >&2; exit 2; }
[ -d "$STORAGE_DIR/uploads" ] || { echo "STORAGE_DIR/uploads not found" >&2; exit 2; }
if [ "$BACKUP_DIR" = "/" ]; then echo "Refusing / as BACKUP_DIR" >&2; exit 2; fi
mkdir -p "$BACKUP_DIR"
BACKUP_DIR="$(cd "$BACKUP_DIR" && pwd)"
STORAGE_DIR="$(cd "$STORAGE_DIR" && pwd)"
stamp="$(date -u +%Y%m%dT%H%M%SZ)"
base="uploads_${stamp}"
final_tar="$BACKUP_DIR/${base}.tar.gz"
final_manifest="$BACKUP_DIR/${base}.manifest.json"
final_files="$BACKUP_DIR/${base}.files.sha256"
for f in "$final_tar" "$final_manifest" "$final_files"; do [ ! -e "$f" ] || { echo "Backup target already exists: $f" >&2; exit 3; }; done
umask 077
tmp_tar="$(mktemp "$BACKUP_DIR/.${base}.tar.XXXXXX")"
tmp_manifest="$(mktemp "$BACKUP_DIR/.${base}.manifest.XXXXXX")"
tmp_files="$(mktemp "$BACKUP_DIR/.${base}.files.XXXXXX")"
cleanup() { rm -f "$tmp_tar" "$tmp_manifest" "$tmp_files"; }
trap cleanup EXIT
# Deterministic file checksum manifest for the uploads directory.
( cd "$STORAGE_DIR" && find uploads -type f -print0 | sort -z | xargs -0 sha256sum ) > "$tmp_files"
if ! tar -czf "$tmp_tar" -C "$STORAGE_DIR" uploads; then echo "tar uploads backup failed" >&2; exit 4; fi
[ -s "$tmp_tar" ] || { echo "empty uploads backup" >&2; exit 5; }
tar -tzf "$tmp_tar" >/dev/null
bytes="$(wc -c < "$tmp_tar" | tr -d ' ')"
sha="$(if command -v sha256sum >/dev/null 2>&1; then sha256sum "$tmp_tar"|awk '{print $1}'; else shasum -a 256 "$tmp_tar"|awk '{print $1}'; fi)"
files_sha="$(if command -v sha256sum >/dev/null 2>&1; then sha256sum "$tmp_files"|awk '{print $1}'; else shasum -a 256 "$tmp_files"|awk '{print $1}'; fi)"
count="$(find "$STORAGE_DIR/uploads" -type f | wc -l | tr -d ' ')"
python3 - "$tmp_manifest" "$stamp" "$bytes" "$sha" "$count" "$files_sha" "${base}.tar.gz" "${base}.files.sha256" <<'PY'
import json,sys
out,stamp,size,sha,count,files_sha,tar_name,files_name=sys.argv[1:]
with open(out,'w',encoding='utf-8') as f:
    json.dump({
        "kind":"uploads-backup",
        "timestamp_utc":stamp,
        "file":tar_name,
        "bytes":int(size),
        "sha256":sha,
        "file_count":int(count),
        "file_manifest":files_name,
        "file_manifest_sha256":files_sha,
        "storage_prefix":"uploads/",
        "coordination_note":"Uploads backup is separate from PostgreSQL backup; restore both to a compatible point."
    }, f, indent=2, sort_keys=True)
    f.write("\n")
PY
mv -n "$tmp_tar" "$final_tar"; mv -n "$tmp_manifest" "$final_manifest"; mv -n "$tmp_files" "$final_files"
chmod 600 "$final_tar" "$final_manifest" "$final_files"
echo "UPLOAD_BACKUP_OK file=${base}.tar.gz bytes=${bytes} files=${count} sha256=${sha}"
