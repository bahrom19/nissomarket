#!/bin/sh
set -eu
# Local disposable PG16 control-data reader for a host base backup directory.
exec docker run --rm -v "$1":/base nissomarket-pg16-pitr:local pg_controldata /base
