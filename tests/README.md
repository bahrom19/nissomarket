# Nissomarket 2.0 — isolated automated tests

The suites require Node.js 22 (local test runner; no Node runtime/Dockerfile change) and
run only against a dedicated local test PostgreSQL database. They never
read the generic `DATABASE_URL`, never use Railway credentials and never target
Staging/Production. All application data created by tests is synthetic.

## Required test environment

The test runner requires a PostgreSQL 18 database that has been prepared for tests
with the normal migration/bootstrap chain, the reference roles/permissions/store,
and `test_environment_marker` = `nissomarket_test`.

Set these variables for the current shell (never commit the generated credentials):

```sh
export TEST_ENV=local-test
export TEST_DATABASE_NAME=nissomarket_test_22b3
export TEST_DB_PORT=55470
export TEST_DATABASE_URL='postgresql://nissomarket_test_admin:<test-password>@127.0.0.1:55470/nissomarket_test_22b3'
export TEST_AUTH_DATABASE_URL='postgresql://nissomarket_auth_login:<test-password>@127.0.0.1:55470/nissomarket_test_22b3'
export TEST_CATALOG_DATABASE_URL='postgresql://nissomarket_catalog_login:<test-password>@127.0.0.1:55470/nissomarket_test_22b3'
```

`tests/support/test-db.js` fails closed unless all of the following hold:

- `TEST_ENV=local-test`, `NODE_ENV` is not `production`;
- all three URLs use localhost/loopback, the configured port and a database name
  matching `nissomarket_test_[a-z0-9_]+`;
- the URLs use the dedicated test identities
  (`nissomarket_test_admin`, `nissomarket_auth_login`, `nissomarket_catalog_login`);
- `current_database()` and `current_user` match the guard;
- `public.test_environment_marker` contains `kind=nissomarket_test`.

The test application server receives a minimal environment built from those URLs;
`DATABASE_URL` and Railway variables are not passed to it.

## Commands

```sh
npm test              # unit + auth + API + orders; no browser required
npm run test:unit     # dictionary, storage and database guard tests
npm run test:customer-auth # buyer auth core/OTP/session tests
npm run test:auth     # real login/session/CSRF/RBAC/rate-limit tests
npm run test:api      # public/admin Products API tests
npm run test:orders   # cart, checkout, totals, idempotency and price-change tests
npm run test:e2e      # real headless browser E2E; requires CHROME_PATH
npm run test:all      # npm test followed by test:e2e
```

Each Node test command prints tests/pass/fail/cancelled/skipped counts and duration.
Tests are executed with `--test-concurrency=1` because they share one isolated
database.

### E2E browser

`playwright-core` is already a dev dependency. A matching headless Chromium binary
must be available. Point `CHROME_PATH` at it:

```sh
export CHROME_PATH='/path/to/chrome/Chromium'
npm run test:e2e
```

The E2E command fails (does not silently skip) when `CHROME_PATH` is missing.

## Test data isolation

Each database suite starts by verifying the test database marker and then resets the
dedicated test data tables inside that database before creating its own fixtures.
At suite end it resets them again. The reset preserves only the store/reference
roles, permissions, schema migrations and the test environment marker.

Orders, order items and audit logs are intentionally immutable in the application
schema. They are never deleted by application code; the isolated test database uses
`TRUNCATE` only after the guard has proven the target is the dedicated test database.
No Staging or Production database is ever touched.

Tests generate all passwords, sessions, customers, products, orders and HMAC keys
at runtime. No test credential or production secret is committed. The order-token
authorization regression is enforced by the Orders suite; the Phase 22B.3 P0 public
order lookup finding was fixed in Phase 22B.4 and is no longer skipped.
