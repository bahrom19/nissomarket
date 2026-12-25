"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "../..");

test("Dockerfile copies all buyer-auth runtime modules required by server.js", () => {
  const dockerfile = fs.readFileSync(path.join(ROOT, "Dockerfile"), "utf8");
  const copyLines = dockerfile
    .split(/\r?\n/)
    .filter((line) => /^\s*COPY\s+/.test(line))
    .join("\n");
  const required = [
    "server.js",
    "schema-compatibility.js",
    "customer-auth.js",
    "customer-identity.js",
    "customer-otp-provider.js",
    "phone-utils.js",
    "argon-worker.js",
    "order-expiry-scheduler.js"
  ];
  for (const file of required) {
    assert.match(copyLines, new RegExp(`(^|\\s)${file.replace(".", "\\.")}(\\s|$)`), file);
  }

  const server = fs.readFileSync(path.join(ROOT, "server.js"), "utf8");
  const auth = fs.readFileSync(path.join(ROOT, "customer-auth.js"), "utf8");
  assert.match(server, /require\("\.\/schema-compatibility"\)/);
  assert.match(server, /require\("\.\/customer-auth"\)/);
  assert.match(server, /require\("\.\/order-expiry-scheduler"\)/);
  assert.match(auth, /require\("\.\/phone-utils"\)/);
  assert.match(auth, /require\("\.\/customer-otp-provider"\)/);
  assert.match(auth, /require\("\.\/customer-identity"\)/);
  assert.match(auth, /join\(__dirname, "argon-worker\.js"\)/);
});
