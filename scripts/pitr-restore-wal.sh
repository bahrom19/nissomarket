#!/bin/sh
set -eu
# Phase 18.7: restore NMBK1 AES-256-GCM archives and legacy Phase 18.6 CBC
# archives. Format is detected by magic; key rotation is supported.
ARCHIVE_DIR="${WAL_ARCHIVE_DIR:-/var/lib/postgresql/pitr/wal_archive}"
KEY="${WAL_ARCHIVE_KEY_FILE:-/run/secrets/wal.key}"
KEY_OLD="${WAL_ARCHIVE_KEY_OLD_FILE:-/run/secrets/wal.key.old}"
KEY_ID_FILE="${WAL_ARCHIVE_KEY_ID_FILE:-/run/secrets/wal.key.id}"
KEY_OLD_ID_FILE="${WAL_ARCHIVE_KEY_OLD_ID_FILE:-/run/secrets/wal.key.old.id}"
CRYPTO="${WAL_CRYPTO_JS:-/var/lib/postgresql/pitr/backup-crypto.js}"
f="${1:?WAL segment name}"; dest="${2:?destination path}"
enc="$ARCHIVE_DIR/$f.enc"
[ -s "$enc" ] || exit 1
[ -s "$KEY" ] || exit 1
magic="$(head -c 5 "$enc" 2>/dev/null || true)"
tmp="$dest.partial.$$"
if [ "$magic" = "NMBK1" ]; then
  command -v node >/dev/null 2>&1 || exit 1
  key_id=""; [ -s "$KEY_ID_FILE" ] && key_id="$(cat "$KEY_ID_FILE")"
  old_id=""; [ -s "$KEY_OLD_ID_FILE" ] && old_id="$(cat "$KEY_OLD_ID_FILE")"
  # NMBK1 carries key_id in the header; old key falls back through the codec.
  if [ -s "$KEY_OLD" ]; then
    ok=1
    BACKUP_ENCRYPTION_KEY_FILE="$KEY" BACKUP_ENCRYPTION_KEY_ID="$key_id" \
      BACKUP_ENCRYPTION_KEY_OLD_FILE="$KEY_OLD" BACKUP_ENCRYPTION_KEY_OLD_ID="$old_id" \
      node "$CRYPTO" decrypt "$enc" "$tmp" >/dev/null 2>&1 || ok=0
  else
    ok=1
    BACKUP_ENCRYPTION_KEY_FILE="$KEY" BACKUP_ENCRYPTION_KEY_ID="$key_id" \
      node "$CRYPTO" decrypt "$enc" "$tmp" >/dev/null 2>&1 || ok=0
  fi
  if [ "$ok" != "1" ]; then rm -f "$tmp"; exit 1; fi
  mv "$tmp" "$dest"
  exit 0
fi
# Legacy Phase 18.6: OpenSSL AES-256-CBC + SHA-256 sidecar.
[ -s "$enc.sha256" ] || exit 1
expected="$(cat "$enc.sha256")"
actual="$(sha256sum "$enc" | awk '{print $1}')"
[ "$expected" = "$actual" ] || exit 1
keyid=""; [ -s "$enc.keyid" ] && keyid="$(cat "$enc.keyid")"
use="$KEY"
if [ -s "$KEY_OLD" ] && [ -s "$KEY_OLD.id" ]; then
  oldid="$(cat "$KEY_OLD.id")"
  if [ -n "$keyid" ] && [ "$keyid" = "$oldid" ]; then use="$KEY_OLD"; fi
fi
if ! openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -pass "file:$use" -in "$enc" -out "$tmp" >/dev/null 2>&1; then
  rm -f "$tmp"; exit 1
fi
mv "$tmp" "$dest"
exit 0
