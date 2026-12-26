"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..", "..");
const script = fs.readFileSync(path.join(root, "scripts", "docker-smoke-test.sh"), "utf8");

test("docker smoke uses an isolated PostgreSQL and applies the real migrations", () => {
  assert.match(script, /PG_IMAGE="\$\{PG_IMAGE:-postgres:18\}"/);
  assert.match(script, /docker network create "\$NETWORK"/);
  assert.match(script, /--name "\$PG_NAME"/);
  assert.match(script, /-v "\$ROOT:\/workspace:ro"/);
  assert.match(script, /bash \/workspace\/scripts\/bootstrap\.sh/);
  assert.match(script, /bash \/workspace\/scripts\/migrate\.sh/);
  assert.match(script, /bash \/workspace\/scripts\/provision-catalog-role\.sh/);
  assert.doesNotMatch(script, /--network host/);
});

test("docker smoke passes real database, auth and schema parameters to the app", () => {
  assert.match(script, /AUTH_DB_HOST=\$\{PG_NAME\}/);
  assert.match(script, /AUTH_DB_USER=nissomarket_auth_login/);
  assert.match(script, /AUTH_DB_ROLE=nissomarket_auth/);
  assert.match(script, /CATALOG_DB_HOST=\$\{PG_NAME\}/);
  assert.match(script, /CATALOG_DB_USER=nissomarket_catalog_login/);
  assert.match(script, /CATALOG_DB_ROLE=nissomarket_catalog/);
  assert.match(script, /AUTH_DB_PASSWORD=\$\{AUTH_PASSWORD\}/);
  assert.match(script, /CATALOG_DB_PASSWORD=\$\{CATALOG_PASSWORD\}/);
  assert.match(script, /\/api\/health\/ready/);
  assert.match(script, /body\.checks\.schema === true/);
  assert.match(script, /body\.checks\.auth === true/);
  assert.match(script, /body\.checks\.db === true/);
  assert.match(script, /docker run -d --name "\$APP_NAME" \\\n  --network "\$NETWORK"/);
});

test("docker smoke cleanup covers app, PostgreSQL, network and env file", () => {
  assert.match(script, /trap cleanup EXIT/);
  assert.match(script, /docker rm -f "\$APP_NAME"/);
  assert.match(script, /docker rm -f "\$PG_NAME"/);
  assert.match(script, /docker network rm "\$NETWORK"/);
  assert.match(script, /rm -f "\$ENV_FILE"/);
  assert.match(script, /trap 'exit 130' INT/);
  assert.match(script, /trap 'exit 143' TERM/);
});
