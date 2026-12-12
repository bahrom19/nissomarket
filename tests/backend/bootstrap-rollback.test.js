"use strict";
const { spawn } = require("child_process");
const { Pool } = require("pg");
const admin = new Pool({
  host: process.env.ADMIN_DB_HOST || "127.0.0.1",
  port: Number(process.env.ADMIN_DB_PORT || 5432),
  database: process.env.ADMIN_DB_NAME,
  user: process.env.ADMIN_DB_USER || "postgres",
  password: process.env.ADMIN_DB_PASSWORD,
  max: 2
});
let pass = 0;
function ok(name, condition, detail = "") { if (condition) { pass++; console.log("PASS", name); } else { console.error("FAIL", name, detail); process.exitCode = 1; } }
function run() {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["scripts/bootstrap-superadmin.js"], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        AUTH_DB_NAME: process.env.ADMIN_DB_NAME,
        AUTH_DB_USER: "nissomarket_auth_login",
        AUTH_DB_PASSWORD: process.env.AUTH_DB_PASSWORD,
        AUTH_DB_ROLE: "nissomarket_auth",
        BOOTSTRAP_ADMIN_EMAIL: `rollback-${Date.now()}@example.invalid`,
        BOOTSTRAP_ADMIN_NAME: "Rollback Admin",
        BOOTSTRAP_ADMIN_PASSWORD: process.env.BOOTSTRAP_ADMIN_PASSWORD,
        BOOTSTRAP_ADMIN_STORE_ID: "00000000-0000-0000-0000-000000000001"
      },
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
  await admin.query("REVOKE INSERT ON public.auth_events FROM nissomarket_auth");
  let result;
  try {
    result = await run();
  } finally {
    await admin.query("GRANT INSERT ON public.auth_events TO nissomarket_auth");
  }
  ok("bootstrap fails when audit event write fails", result.code !== 0, String(result.code));
  const users = await admin.query("SELECT count(*)::int AS n FROM public.users WHERE is_super_admin");
  ok("user insert rolled back", users.rows[0].n === 0, String(users.rows[0].n));
  const events = await admin.query("SELECT count(*)::int AS n FROM public.auth_events WHERE event='superadmin_bootstrapped'");
  ok("audit event rolled back", events.rows[0].n === 0, String(events.rows[0].n));
  const audits = await admin.query("SELECT count(*)::int AS n FROM public.audit_logs WHERE action='employee.bootstrap'");
  ok("audit log rolled back", audits.rows[0].n === 0, String(audits.rows[0].n));
  console.log(`RESULT PASS=${pass} FAIL=${process.exitCode ? 1 : 0}`);
  await admin.end();
})().catch(async (e) => { console.error(e); process.exitCode = 1; await admin.end(); });
