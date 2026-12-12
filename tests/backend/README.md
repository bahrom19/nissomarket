# Backend authentication tests

These tests exercise the real local Node server against the disposable PostgreSQL auth database.

Preconditions:

- migrations 1–22 applied;
- `nissomarket_auth_login` credentials and `AUTH_HMAC_*` provisioned in the server environment;
- a Super Admin bootstrapped locally;
- a local test product/order fixture loaded for the signed-operation test.

Run the server with `AUTH_DB_*`, `AUTH_HMAC_KEY_ID`, `AUTH_HMAC_SECRET`, `PUBLIC_ORIGIN`, `COOKIE_SECURE`, then:

```bash
TEST_ADMIN_LOGIN=... TEST_ADMIN_PASSWORD=... AUTH_BASE=http://127.0.0.1:4174 \
  node tests/backend/auth-integration.test.js
```

`session-auth.test.js` additionally uses `AUTH_DB_*` to expire a session and test a corrupt hash. `multi-instance.test.js` starts against two server instances. `store-isolation.test.js` expects a second test store in the DB.

No production passwords/secrets are used or stored here.

## Browser E2E

`tests/e2e/admin-auth.e2e.js` uses Playwright Core with the local Chrome executable. Set `E2E_BASE`, `E2E_ADMIN_LOGIN`, `E2E_ADMIN_PASSWORD`, `ADMIN_DB_*` and optionally `CHROME_PATH`. It creates a second Super Admin and a normal manager through the authenticated API; no production accounts are used.

## Rate limiting tests

`rate-limit.test.js`, `rate-limit-failure.test.js` and `proxy.test.js` require the test server environment to include `AUTH_RATE_LIMIT_HMAC_SECRET` and `AUTH_RATE_LIMIT_KEY_ID`. They exercise account, trusted-IP, unknown/shared, emergency, parallel and fail-closed behavior against real PostgreSQL.

`emergency-rate-limit.test.js` verifies that successes and locked-account requests do not consume emergency capacity, while real failures do. Test servers use distinct `AUTH_RATE_LIMIT_KEY_ID` values to isolate buckets. `AUTH_DB_POOL_MAX` may be raised for 100-way success tests.

`rate-limit-load.test.js` measures 100-way mixed login latency and samples `pg_stat_activity`/`pg_locks`; it reports p50/p95/p99 and confirms no long `auth_rate_limits` transaction is held during Argon2. Argon concurrency is bounded by `AUTH_ARGON_MAX_CONCURRENCY` (default 10).
