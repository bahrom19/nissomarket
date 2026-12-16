#!/bin/sh
set -eu
# Railway volumes may be root-owned. Prepare only an explicitly configured
# persistent root, then drop privileges to the node user. Missing STORAGE_DIR
# is intentionally not defaulted; the app must refuse to start without it.
if [ -n "${STORAGE_DIR:-}" ]; then mkdir -p "$STORAGE_DIR"; chown -R node:node "$STORAGE_DIR" 2>/dev/null || true; fi
if [ -n "${DATA_DIR:-}" ]; then mkdir -p "$DATA_DIR"; chown -R node:node "$DATA_DIR" 2>/dev/null || true; fi
exec gosu node "$@"
