"use strict";
const assert = require("assert");
const A = process.env.AUTH_BASE || "http://127.0.0.1:4174";
const B = process.env.AUTH_BASE2 || "http://127.0.0.1:4175";
const LOGIN = process.env.TEST_ADMIN_LOGIN || "owner@example.invalid";
const PASSWORD = process.env.TEST_ADMIN_PASSWORD;
if (!PASSWORD) { console.error("TEST_ADMIN_PASSWORD required"); process.exit(2); }
let pass = 0;
function ok(name, condition, detail = "") { if (condition) { pass++; console.log("PASS", name); } else { console.error("FAIL", name, detail); process.exitCode = 1; } }
async function login(base) {
  const r = await fetch(base + "/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json", Origin: base }, body: JSON.stringify({ login: LOGIN, password: PASSWORD }) });
  const cookie = (r.headers.getSetCookie ? r.headers.getSetCookie() : [r.headers.get("set-cookie")]).map((v) => v.split(";")[0]).join("; ");
  return { status: r.status, cookie };
}
(async () => {
  const a = await login(A);
  ok("login on instance A", a.status === 200);
  const me = await fetch(B + "/api/auth/me", { headers: { Cookie: a.cookie, Origin: B } });
  ok("session valid on instance B", me.status === 200);
  const name = `multi-${Date.now()}@example.invalid`;
  let last = 0;
  for (let i = 0; i < 3; i++) {
    const r = await fetch(A + "/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json", Origin: A }, body: JSON.stringify({ login: name, password: "wrong" }) });
    last = r.status;
  }
  for (let i = 0; i < 3; i++) {
    const r = await fetch(B + "/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json", Origin: B }, body: JSON.stringify({ login: name, password: "wrong" }) });
    last = r.status;
  }
  ok("DB rate limit shared across instances", last === 429, String(last));
  console.log(`RESULT PASS=${pass} FAIL=${process.exitCode ? 1 : 0}`);
})().catch((e) => { console.error(e); process.exitCode = 1; });
