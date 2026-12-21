#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
IMAGE="nissomarket:phase2316e-smoke"
NAME="nissomarket-2316e-smoke-$$"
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
  docker rm -f "$NAME" >/dev/null 2>&1 || true
}
trap cleanup EXIT

cd "$ROOT"
docker build --tag "$IMAGE" --file Dockerfile .
docker run --rm --entrypoint sh "$IMAGE" -c '
  set -eu
  for file in server.js buyer-access-service.js customer-auth.js customer-identity.js customer-otp-provider.js phone-utils.js argon-worker.js product.html favorites.html admin-settings.html js/admin-settings.js js/product-page.js css/product.css; do
    test -f "/app/$file" || { echo "missing /app/$file" >&2; exit 1; }
  done
  echo "docker_runtime_files_ok"
'

docker run -d --name "$NAME" \
  -p "127.0.0.1:${HOST_PORT}:${CONTAINER_PORT}" \
  -e NODE_ENV=production \
  -e PUBLIC_ORIGIN="http://127.0.0.1:${HOST_PORT}" \
  -e PORT="$CONTAINER_PORT" \
  -e HOST=0.0.0.0 \
  -e COOKIE_SECURE=0 \
  -e STORE_ID=00000000-0000-0000-0000-000000000001 \
  -e STORAGE_DIR=/tmp/nissomarket-smoke/storage \
  -e DATA_DIR=/tmp/nissomarket-smoke/data \
  -e AUTH_HMAC_KEY_ID=smoke-key \
  -e AUTH_HMAC_SECRET=synthetic-smoke-hmac-secret-not-a-real-secret \
  -e AUTH_RATE_LIMIT_KEY_ID=smoke-rate-limit-v1 \
  -e AUTH_RATE_LIMIT_HMAC_SECRET=synthetic-smoke-rate-limit-secret-not-real \
  -e ORDER_TOKEN_SECRET=synthetic-smoke-order-token-secret-not-real \
  -e PUBLIC_RATE_LIMIT_SECRET=synthetic-smoke-public-rate-secret-not-real \
  -e LOG_LEVEL=error \
  "$IMAGE" >/dev/null

HEALTH_URL="http://127.0.0.1:${HOST_PORT}/api/health/live"
ready=0
for _ in $(seq 1 60); do
  if node -e "fetch(process.argv[1]).then((r)=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" "$HEALTH_URL" >/dev/null 2>&1; then
    ready=1
    break
  fi
  if [ "$(docker inspect -f '{{.State.Running}}' "$NAME" 2>/dev/null || echo false)" != "true" ]; then
    break
  fi
  sleep 1
done
if [ "$ready" -ne 1 ]; then
  echo "DOCKER_SMOKE_FAILED: health endpoint did not become ready" >&2
  docker logs "$NAME" 2>&1 | tail -80 >&2 || true
  exit 1
fi
if ! node -e "fetch(process.argv[1]).then(async (r)=>{const body=await r.text();process.exit(r.ok && body.includes('data-pdp') ? 0 : 1)}).catch(()=>process.exit(1))" "http://127.0.0.1:${HOST_PORT}/product.html?id=missing-smoke-product" >/dev/null 2>&1; then
  echo "DOCKER_SMOKE_FAILED: product page was not served" >&2
  docker logs "$NAME" 2>&1 | tail -80 >&2 || true
  exit 1
fi
if ! node -e "fetch(process.argv[1]).then(async (r)=>{const body=await r.text();process.exit(r.ok && body.includes('data-favorites-root') ? 0 : 1)}).catch(()=>process.exit(1))" "http://127.0.0.1:${HOST_PORT}/favorites.html" >/dev/null 2>&1; then
  echo "DOCKER_SMOKE_FAILED: favorites page was not served" >&2
  docker logs "$NAME" 2>&1 | tail -80 >&2 || true
  exit 1
fi

docker stop --time 15 "$NAME" >/dev/null
EXIT_CODE="$(docker inspect -f '{{.State.ExitCode}}' "$NAME")"
if [ "$EXIT_CODE" -ne 0 ] && [ "$EXIT_CODE" -ne 143 ]; then
  echo "DOCKER_SMOKE_FAILED: container exit code ${EXIT_CODE}" >&2
  docker logs "$NAME" 2>&1 | tail -80 >&2 || true
  exit 1
fi
docker rm "$NAME" >/dev/null
trap - EXIT
echo "DOCKER_SMOKE_OK image=${IMAGE} health=${HEALTH_URL} exit_code=${EXIT_CODE}"
