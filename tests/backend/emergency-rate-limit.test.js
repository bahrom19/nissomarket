"use strict";
const { Pool } = require("pg");
const argon2 = require("argon2");
const admin = new Pool({ host: "127.0.0.1", port: 55442, database: "nissomarket_pending", user: "postgres", password: process.env.ADMIN_DB_PASSWORD, max: 2 });
const OWNER = "owner@example.invalid";
const PASSWORD = process.env.TEST_ADMIN_PASSWORD;
let pass = 0;
function ok(name, condition, detail = "") { if (condition) { pass++; console.log("PASS", name); } else { console.error("FAIL", name, detail); process.exitCode = 1; } }
async function login(base, login, password) {
  const r = await fetch(base + "/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json", Origin: base }, body: JSON.stringify({ login, password }) });
  let data = {};
  try { data = await r.json(); } catch { /* ignore */ }
  return { status: r.status, data };
}
async function emergencyTotal() {
  const r = await admin.query("SELECT COALESCE(sum(failure_count),0)::int AS n FROM public.auth_rate_limits WHERE scope='emergency'");
  return r.rows[0].n;
}
(async () => {
  if (!PASSWORD) { console.error("TEST_ADMIN_PASSWORD required"); process.exit(2); }
  await admin.query("TRUNCATE public.auth_rate_limits");
  const A = "http://127.0.0.1:4240";
  const E = "http://127.0.0.1:4241";
  const S = "http://127.0.0.1:4240";
  const M1 = "http://127.0.0.1:4243";
  const M2 = "http://127.0.0.1:4244";

  // Wrong password consumes one emergency unit.
  let before = await emergencyTotal();
  let r = await login(A, `wrong-${Date.now()}@example.invalid`, "wrong");
  let after = await emergencyTotal();
  ok("wrong password increases emergency counter", r.status === 401 && after === before + 1, `${before}->${after}`);

  // Successful login consumes zero net emergency units.
  before = after;
  r = await login(A, OWNER, PASSWORD);
  after = await emergencyTotal();
  ok("successful login does not increase emergency counter", r.status === 200 && after === before, `${before}->${after}`);

  // Locked account requests consume zero emergency units.
  const locked = `locked-${Date.now()}@example.invalid`;
  for (let i = 0; i < 5; i++) await login(A, locked, "wrong");
  before = await emergencyTotal();
  for (let i = 0; i < 5; i++) {
    r = await login(A, locked, "wrong");
    if (r.status !== 429) break;
  }
  after = await emergencyTotal();
  ok("locked account does not consume emergency capacity", r.status === 429 && after === before, `${before}->${after}`);

  // Another account through the same unknown/shared proxy still logs in.
  r = await login(A, OWNER, PASSWORD);
  ok("legitimate account still works through shared unknown proxy", r.status === 200, String(r.status));

  // Emergency threshold counts only real failures, not successful logins.
  before = await emergencyTotal();
  await login(E, `em-a-${Date.now()}@example.invalid`, "wrong");
  await login(E, OWNER, PASSWORD);
  await login(E, `em-b-${Date.now()}@example.invalid`, "wrong");
  r = await login(E, `em-c-${Date.now()}@example.invalid`, "wrong");
  after = await emergencyTotal();
  ok("emergency threshold reached only by real failures", r.status === 429 && r.data.reason === "emergency" && after === before + 2, JSON.stringify({ r, before, after }));

  // Emergency lock expires, and a success still does not increase it.
  await new Promise((resolve) => setTimeout(resolve, 2300));
  before = await emergencyTotal();
  r = await login(E, OWNER, PASSWORD);
  after = await emergencyTotal();
  ok("emergency lock expires and success does not increase capacity", r.status === 200 && after <= before, `${before}->${after}`);

  // 100 parallel successful logins across multiple accounts do not consume
  // emergency capacity. (Using one account would serialize on its account lock
  // and is a separate throughput test, not the multi-account requirement.)
  const successPassword = "SuccessEmPass!2345";
  const hash = await argon2.hash(successPassword, { type: argon2.argon2id, memoryCost: 65536, timeCost: 3, parallelism: 4 });
  const role = await admin.query("SELECT id FROM public.roles WHERE code='manager'");
  const successEmails = [];
  for (let i = 0; i < 20; i++) {
    const email = `em-success-${Date.now()}-${i}@example.invalid`;
    const user = await admin.query("INSERT INTO public.users(email,full_name,password_hash,status,is_super_admin) VALUES ($1,'Emergency Success',$2,'active',false) RETURNING id", [email, hash]);
    await admin.query("INSERT INTO public.user_store_roles(user_id,store_id,role_id) VALUES ($1,'00000000-0000-0000-0000-000000000001',$2)", [user.rows[0].id, role.rows[0].id]);
    successEmails.push(email);
  }
  before = await emergencyTotal();
  const successes = await Promise.all(Array.from({ length: 100 }, (_, i) => login(A, successEmails[i % successEmails.length], successPassword)));
  after = await emergencyTotal();
  const non200 = successes.filter((x) => x.status !== 200);
  ok("100 parallel multi-account successes do not increase emergency counter", non200.length === 0 && after === before, `${before}->${after} non200=${JSON.stringify(non200.slice(0,3))}`);

  // 100 parallel failures for one account consume at most account limit.
  before = await emergencyTotal();
  const parallel = `parallel-em-${Date.now()}@example.invalid`;
  const attempts = await Promise.all(Array.from({ length: 100 }, (_, i) => login(i % 2 ? M1 : M2, parallel, "wrong")));
  after = await emergencyTotal();
  const limited = attempts.filter((x) => x.status === 429).length;
  ok("100 parallel failures do not over-consume emergency", after - before <= 5 && limited > 0, `delta=${after - before} limited=${limited}`);

  // A second account still logs in after the first is locked.
  r = await login(M1, OWNER, PASSWORD);
  ok("parallel account lock does not block second account", r.status === 200, String(r.status));

  console.log(`RESULT PASS=${pass} FAIL=${process.exitCode ? 1 : 0}`);
  await admin.end();
})().catch(async (e) => { console.error(e); process.exitCode = 1; await admin.end(); });
