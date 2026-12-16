#!/bin/sh
set -eu
# Phase 18.7 mandatory target-start guard: validate target before starting
# the recovered target container. No validation => no start.
TARGET_CONTAINER="${TARGET_CONTAINER:-nissomarket-phase13-pitr}"
: "${RECOVERY_TARGET_TIME:?RECOVERY_TARGET_TIME is required}"
: "${BASE_BACKUP_DIR:?BASE_BACKUP_DIR is required}"
node "$(dirname "$0")/pitr-validate-target.js" >/tmp/pitr-target-validation.json
if [ "${PITR_VALIDATE_ONLY:-0}" = "1" ]; then exit 0; fi
docker start "$TARGET_CONTAINER" >/dev/null
