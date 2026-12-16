#!/bin/sh
set -eu
# Phase 18.7: authenticated WAL archive encryption using the Phase 18.5
# NMBK1 AES-256-GCM codec (key id + random nonce + auth tag).
# Legacy CBC archives are left untouched and are handled by restore-wal.
ARCHIVE_DIR="${WAL_ARCHIVE_DIR:-/var/lib/postgresql/pitr/wal_archive}"
KEY="${WAL_ARCHIVE_KEY_FILE:-/run/secrets/wal.key}"
KEY_ID_FILE="${WAL_ARCHIVE_KEY_ID_FILE:-/run/secrets/wal.key.id}"
CRYPTO="${WAL_CRYPTO_JS:-/var/lib/postgresql/pitr/backup-crypto.js}"
src="${1:?source WAL path}"; f="${2:?WAL segment name}"
[ -d "$ARCHIVE_DIR" ] || exit 1
[ -s "$KEY" ] || exit 1
command -v node >/dev/null 2>&1 || exit 1
target="$ARCHIVE_DIR/$f.enc"
# Unique segment handling: never overwrite an existing archive.
if [ -e "$target" ]; then
  [ -s "$target.sha256" ] && exit 0
  exit 1
fi
tmp="$ARCHIVE_DIR/.$f.enc.partial.$$"
key_id="$(cat "$KEY_ID_FILE")"
if ! BACKUP_ENCRYPTION_KEY_FILE="$KEY" BACKUP_ENCRYPTION_KEY_ID="$key_id" node "$CRYPTO" encrypt "$src" "$tmp" >/dev/null 2>&1; then
  rm -f "$tmp"; exit 1
fi
# Keep a ciphertext checksum for archive monitoring; GCM is the authentication.
sha256sum "$tmp" | awk '{print $1}' > "$tmp.sha256"
mv "$tmp" "$target"
mv "$tmp.sha256" "$target.sha256"
printf '%s\n' "$key_id" > "$target.keyid"
echo "$(date -u +%FT%TZ) archived $f gcm" >> "$ARCHIVE_DIR/archive.log"
exit 0
