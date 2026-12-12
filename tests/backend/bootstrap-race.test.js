"use strict";
const { spawn } = require("child_process");
const { Pool } = require("pg");

const envBase = {
  ...process.env,
  AUTH_DB_HOST: process.env.AUTH_DB_HOST,
  AUTH_DB_PORT: process.env.AUTH_DB_PORT,
  AUTH_DB_NAME: process.env.AUTH_DB_NAME,
  AUTH_DB_USER: process.env.AUTH_DB_USER,
  AUTH_DB_PASSWORD: process.env.AUTH_DB_PASSWORD,
  AUTH_DB_ROLE: "nissomarket_auth",
  BOOTSTRAP_ADMIN_PASSWORD: process.env.BOOTSTRAP_ADMIN_PASSWORD,
  BOOTSTRAP_ADMIN_NAME: "Race Admin",
  BOOTSTRAP_ADMIN_STORE_ID: "00000000-0000-0000-0000-000000000001"
};
const admin = new Pool({
  host: process.env.ADMIN_DB_HOST || process.env.AUTH_DB_HOST,
  port: Number(process.env.ADMIN_DB_PORT || process.env.AUTH_DB_PORT || 5432),
  database: process.env.ADMIN_DB_NAME || process.env.AUTH_DB_NAME,
  user: process.env.ADMIN_DB_USER || "postgres",
  password: process.env.ADMIN_DB_PASSWORD,
  max: 3
});
let pass = 0;
function ok(name, condition, detail = "") { if (condition) { pass++; console.log("PASS", name); } else { console.error("FAIL", name, detail); process.exitCode = 1; } }
function run(email) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["scripts/bootstrap-superadmin.js"], {
      cwd: process.cwd(),
      env: { ...envBase, BOOTSTRAP_ADMIN_EMAIL: email },
      stdio: ["ignore", "pipe", "pipe"]
    });
    let output = "";
    child.stdout.on("data", (d) => { output += d; });
    child.stderr.on("data", (d) => { output += d; });
    child.on("close", (code) => resolve({ code, output }));
  });
}
(async () => {
  if (!process.env.BOOTSTRAP_ADMIN_PASSWORD) { console.error("BOOTSTRAP_ADMIN_PASSWORD required"); process.exit(2); }
  const [a, b] = await Promise.all([
    run(`race-a-${Date.now()}@example.invalid`),
    run(`race-b-${Date.now()}@example.invalid`)
  ]);
  const codes = [a.code, b.code].sort();
  ok("exactly one bootstrap succeeds", codes[0] === 0 && codes[1] === 3, JSON.stringify(codes));
  const users = await admin.query("SELECT count(*)::int AS n FROM public.users WHERE is_super_admin");
  ok("exactly one super admin", users.rows[0].n === 1, String(users.rows[0].n));
  const events = await admin.query("SELECT count(*)::int AS n FROM public.auth_events WHERE event='superadmin_bootstrapped'");
  ok("exactly one bootstrap audit event", events.rows[0].n === 1, String(events.rows[0].n));
  const audits = await admin.query("SELECT count(*)::int AS n FROM public.audit_logs WHERE action='employee.bootstrap'");
  ok("exactly one bootstrap audit row", audits.rows[0].n === 1, String(audits.rows[0].n));
  console.log(`RESULT PASS=${pass} FAIL=${process.exitCode ? 1 : 0}`);
  await admin.end();
})().catch(async (e) => { console.error(e); process.exitCode = 1; await admin.end(); });
