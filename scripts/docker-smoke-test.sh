#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
IMAGE="nissomarket:phase2316e-smoke"
APP_NAME="nissomarket-2316e-smoke-$$"
PG_NAME="nissomarket-2316e-smoke-pg-$$"
NETWORK="nissomarket-2316e-smoke-net-$$"
PG_IMAGE="${PG_IMAGE:-postgres:18}"
DB_NAME="nissomarket_smoke"
ENV_FILE=""
HOST_PORT="$(node -e 'const net=require("net");const s=net.createServer();s.listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close();});')"
CONTAINER_PORT=3100

if ! command -v docker >/dev/null 2>&1; then
  echo "DOCKER_UNAVAILABLE: docker CLI is not installed" >&2
  exit 2
fi
if ! docker info >/dev/null 2>&1; then
  echo "DOCKER_UNAVAILABLE: Docker daemon is not reachable" >&2
  exit 2
fi

cleanup() {
  trap - EXIT INT TERM
  set +e
  docker rm -f "$APP_NAME" >/dev/null 2>&1
  docker rm -f "$PG_NAME" >/dev/null 2>&1
  docker network rm "$NETWORK" >/dev/null 2>&1
  if [ -n "${ENV_FILE:-}" ]; then rm -f "$ENV_FILE"; fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

smoke_secret() {
  node -e 'process.stdout.write(require("node:crypto").randomBytes(24).toString("hex"))'
}

cd "$ROOT"
docker build --tag "$IMAGE" --file Dockerfile .
docker run --rm --entrypoint sh "$IMAGE" -c '
  set -eu
  for file in server.js buyer-access-service.js customer-auth.js customer-identity.js customer-otp-provider.js phone-utils.js argon-worker.js product.html favorites.html admin-settings.html js/admin-settings.js js/product-page.js css/product.css scripts/check-schema.js; do
    test -f "/app/$file" || { echo "missing /app/$file" >&2; exit 1; }
  done
  echo "docker_runtime_files_ok"
'

DB_PASSWORD="$(smoke_secret)"
AUTH_PASSWORD="$(smoke_secret)"
CATALOG_PASSWORD="$(smoke_secret)"

docker network create "$NETWORK" >/dev/null
docker run -d \
  --name "$PG_NAME" \
  --network "$NETWORK" \
  -v "$ROOT:/workspace:ro" \
  -e POSTGRES_USER=postgres \
  -e POSTGRES_PASSWORD="$DB_PASSWORD" \
  -e POSTGRES_DB="$DB_NAME" \
  "$PG_IMAGE" >/dev/null

pg_ready=0
for _ in $(seq 1 90); do
  if docker exec "$PG_NAME" pg_isready -h 127.0.0.1 -p 5432 -U postgres -d "$DB_NAME" >/dev/null 2>&1; then
    pg_ready=1
    break
  fi
  if [ "$(docker inspect -f '{{.State.Running}}' "$PG_NAME" 2>/dev/null || echo false)" != "true" ]; then
    break
  fi
  sleep 1
done
if [ "$pg_ready" -ne 1 ]; then
  echo "DOCKER_SMOKE_FAILED: isolated PostgreSQL did not become ready" >&2
  docker logs "$PG_NAME" 2>&1 | tail -80 >&2 || true
  exit 1
fi

PG_EXEC=(docker exec -i \
  -e PGHOST=127.0.0.1 \
  -e PGPORT=5432 \
  -e PGUSER=postgres \
  -e PGPASSWORD="$DB_PASSWORD" \
  -e PGDATABASE="$DB_NAME")

echo "Preparing isolated smoke schema"
"${PG_EXEC[@]}" "$PG_NAME" bash /workspace/scripts/bootstrap.sh
"${PG_EXEC[@]}" "$PG_NAME" psql -X -v ON_ERROR_STOP=1 -v catalog_password="$CATALOG_PASSWORD" <<'SQL'
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nissomarket_catalog') THEN
    CREATE ROLE nissomarket_catalog NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nissomarket_catalog_login') THEN
    CREATE ROLE nissomarket_catalog_login LOGIN;
  END IF;
END
$$;
ALTER ROLE nissomarket_catalog_login PASSWORD :'catalog_password';
GRANT nissomarket_catalog TO nissomarket_catalog_login WITH INHERIT FALSE, SET TRUE;
SQL
"${PG_EXEC[@]}" "$PG_NAME" bash /workspace/scripts/migrate.sh
"${PG_EXEC[@]}" -e CATALOG_DB_PASSWORD="$CATALOG_PASSWORD" "$PG_NAME" bash /workspace/scripts/provision-catalog-role.sh
"${PG_EXEC[@]}" "$PG_NAME" psql -X -v ON_ERROR_STOP=1 -c "ALTER ROLE nissomarket_auth_login PASSWORD '$AUTH_PASSWORD';"

ENV_FILE="$(mktemp)"
chmod 600 "$ENV_FILE"
{
  echo "NODE_ENV=production"
  echo "PUBLIC_ORIGIN=http://127.0.0.1:${HOST_PORT}"
  echo "PORT=${CONTAINER_PORT}"
  echo "HOST=0.0.0.0"
  echo "COOKIE_SECURE=0"
  echo "STORE_ID=00000000-0000-0000-0000-000000000001"
  echo "STORAGE_DIR=/tmp/nissomarket-smoke/storage"
  echo "DATA_DIR=/tmp/nissomarket-smoke/data"
  echo "AUTH_DB_HOST=${PG_NAME}"
  echo "AUTH_DB_PORT=5432"
  echo "AUTH_DB_NAME=${DB_NAME}"
  echo "AUTH_DB_USER=nissomarket_auth_login"
  echo "AUTH_DB_PASSWORD=${AUTH_PASSWORD}"
  echo "AUTH_DB_ROLE=nissomarket_auth"
  echo "AUTH_DB_SSL_MODE=disable"
  echo "CATALOG_DB_HOST=${PG_NAME}"
  echo "CATALOG_DB_PORT=5432"
  echo "CATALOG_DB_NAME=${DB_NAME}"
  echo "CATALOG_DB_USER=nissomarket_catalog_login"
  echo "CATALOG_DB_PASSWORD=${CATALOG_PASSWORD}"
  echo "CATALOG_DB_ROLE=nissomarket_catalog"
  echo "CATALOG_DB_SSL_MODE=disable"
  echo "AUTH_HMAC_KEY_ID=smoke-key"
  echo "AUTH_HMAC_SECRET=synthetic-smoke-hmac-secret-not-a-real-secret"
  echo "AUTH_RATE_LIMIT_KEY_ID=smoke-rate-limit-v1"
  echo "AUTH_RATE_LIMIT_HMAC_SECRET=synthetic-smoke-rate-limit-secret-not-real"
  echo "ORDER_TOKEN_SECRET=synthetic-smoke-order-token-secret-not-real"
  echo "PUBLIC_RATE_LIMIT_SECRET=synthetic-smoke-public-rate-secret-not-real"
  echo "LOG_LEVEL=error"
} > "$ENV_FILE"

docker run -d --name "$APP_NAME" \
  --network "$NETWORK" \
  -p "127.0.0.1:${HOST_PORT}:${CONTAINER_PORT}" \
  --env-file "$ENV_FILE" \
  "$IMAGE" >/dev/null

HEALTH_URL="http://127.0.0.1:${HOST_PORT}/api/health/ready"
ready=0
for _ in $(seq 1 90); do
  if node -e '
    fetch(process.argv[1])
      .then(async (response) => {
        const body = await response.json();
        process.exit(response.ok && body.ok === true && body.status === "ready"
          && body.checks && body.checks.auth === true && body.checks.db === true
          && body.checks.catalog === true && body.checks.storage === true
          && body.checks.schema === true ? 0 : 1);
      })
      .catch(() => process.exit(1));
  ' "$HEALTH_URL" >/dev/null 2>&1; then
    ready=1
    break
  fi
  if [ "$(docker inspect -f '{{.State.Running}}' "$APP_NAME" 2>/dev/null || echo false)" != "true" ]; then
    break
  fi
  sleep 1
done
if [ "$ready" -ne 1 ]; then
  echo "DOCKER_SMOKE_FAILED: readiness health endpoint did not become ready" >&2
  docker logs "$APP_NAME" 2>&1 | tail -80 >&2 || true
  exit 1
fi
if ! node -e "fetch(process.argv[1]).then(async (r)=>{const body=await r.text();process.exit(r.ok && body.includes('data-pdp') ? 0 : 1)}).catch(()=>process.exit(1))" "http://127.0.0.1:${HOST_PORT}/product.html?id=missing-smoke-product" >/dev/null 2>&1; then
  echo "DOCKER_SMOKE_FAILED: product page was not served" >&2
  docker logs "$APP_NAME" 2>&1 | tail -80 >&2 || true
  exit 1
fi
if ! node -e "fetch(process.argv[1]).then(async (r)=>{const body=await r.text();process.exit(r.ok && body.includes('data-favorites-root') ? 0 : 1)}).catch(()=>process.exit(1))" "http://127.0.0.1:${HOST_PORT}/favorites.html" >/dev/null 2>&1; then
  echo "DOCKER_SMOKE_FAILED: favorites page was not served" >&2
  docker logs "$APP_NAME" 2>&1 | tail -80 >&2 || true
  exit 1
fi

docker stop --time 15 "$APP_NAME" >/dev/null
EXIT_CODE="$(docker inspect -f '{{.State.ExitCode}}' "$APP_NAME")"
if [ "$EXIT_CODE" -ne 0 ] && [ "$EXIT_CODE" -ne 143 ]; then
  echo "DOCKER_SMOKE_FAILED: container exit code ${EXIT_CODE}" >&2
  docker logs "$APP_NAME" 2>&1 | tail -80 >&2 || true
  exit 1
fi

cleanup
echo "DOCKER_SMOKE_OK image=${IMAGE} health=${HEALTH_URL} exit_code=${EXIT_CODE} db=${DB_NAME}"
