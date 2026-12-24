#!/usr/bin/env bash
set -euo pipefail

# Build a portable migration-runner archive with only the runner and canonical
# migration SQL files. This intentionally does not use a glob over all files:
# macOS tar can add AppleDouble ._* entries for extended attributes, and those
# entries must never be extracted next to migrations or reach the runner.
#
# Usage: scripts/package-migration-runner.sh [OUTPUT_TAR]
# Optional: SOURCE_ROOT=/path/to/repo scripts/package-migration-runner.sh OUTPUT

ROOT="${SOURCE_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
ROOT="$(cd "$ROOT" && pwd)"
MIGRATOR="$ROOT/scripts/migrate.sh"
MIGRATIONS_DIR="$ROOT/migrations"
OUTPUT="${1:-/tmp/nissomarket-migration-runner.tar}"

export COPYFILE_DISABLE=1

if [ ! -f "$MIGRATOR" ]; then
  echo "Missing migration runner: $MIGRATOR" >&2
  exit 2
fi
if [ ! -d "$MIGRATIONS_DIR" ]; then
  echo "Missing migrations directory: $MIGRATIONS_DIR" >&2
  exit 2
fi

SAFE_FILES=()
while IFS= read -r f; do
  base="$(basename "$f")"
  case "$base" in
    .*) continue ;;
  esac
  if [[ ! "$base" =~ ^[0-9]{14}__[A-Za-z0-9._-]+\.sql$ ]]; then
    echo "Unrecognized migration filename: $base" >&2
    exit 2
  fi
  SAFE_FILES+=("$f")
done < <(find "$MIGRATIONS_DIR" -maxdepth 1 -type f -name '*.sql' ! -name '*.down.sql' ! -name '.*' | LC_ALL=C sort)

if [ "${#SAFE_FILES[@]}" -eq 0 ]; then
  echo "No canonical migrations found in $MIGRATIONS_DIR" >&2
  exit 2
fi

STAGE="$(mktemp -d "${TMPDIR:-/tmp}/nissomarket-migrations.XXXXXX")"
TMP_OUTPUT="${OUTPUT}.tmp.$$"
trap 'rm -rf "$STAGE" "$TMP_OUTPUT"' EXIT

mkdir -p "$STAGE/scripts" "$STAGE/migrations" "$(dirname "$OUTPUT")"
cp "$MIGRATOR" "$STAGE/scripts/migrate.sh"
for f in "${SAFE_FILES[@]}"; do
  cp "$f" "$STAGE/migrations/$(basename "$f")"
done

TAR_OPTS=()
if tar --version 2>/dev/null | head -n 1 | grep -qi 'bsdtar'; then
  TAR_OPTS+=(--no-xattrs --no-mac-metadata)
fi
tar "${TAR_OPTS[@]}" -cf "$TMP_OUTPUT" -C "$STAGE" scripts/migrate.sh migrations

# Refuse to publish an archive that contains macOS service metadata.
if tar -tf "$TMP_OUTPUT" | grep -Eq '(^|/)(\._|__MACOSX)(/|$)|(^|/)\.'; then
  echo "Archive contains hidden/AppleDouble metadata; refusing to publish" >&2
  exit 2
fi
if ! tar -tf "$TMP_OUTPUT" | grep -qx 'scripts/migrate.sh'; then
  echo "Archive is missing scripts/migrate.sh" >&2
  exit 2
fi
ACTUAL_COUNT="$(tar -tf "$TMP_OUTPUT" | grep -Ec '^migrations/[0-9]{14}__[^/]+\.sql$' || true)"
if [ "$ACTUAL_COUNT" -ne "${#SAFE_FILES[@]}" ]; then
  echo "Archive migration count mismatch: expected ${#SAFE_FILES[@]}, got $ACTUAL_COUNT" >&2
  exit 2
fi
mv -f "$TMP_OUTPUT" "$OUTPUT"
echo "Packaged $(basename "$MIGRATOR") and ${#SAFE_FILES[@]} migrations into $OUTPUT"
