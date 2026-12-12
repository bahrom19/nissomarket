"use strict";
const { Pool } = require("pg");
const admin = new Pool({ host: "127.0.0.1", port: 55442, database: "nissomarket_pending", user: "postgres", password: process.env.ADMIN_DB_PASSWORD, max: 2 });
const BASE = "http://127.0.0.1:4245";
const OWNER = "owner@example.invalid";
const PASSWORD = process.env.TEST_ADMIN_PASSWORD;
let pass = 0;
function ok(name, condition, detail = "") { if (condition) { pass++; console.log("PASS", name); } else { console.error("FAIL", name, detail); process.exitCode = 1; } }
async function login(login, password, userAgent) {
  const r = await fetch(BASE + "/api/auth/login", { method:"POST", headers:{ "Content-Type":"application/json", "User-Agent": userAgent, Origin:BASE }, body:JSON.stringify({login,password}) });
  let d={}; try { d=await r.json(); } catch { /* ignore */ }
  return { status:r.status, data:d };
}
(async () => {
  if (!PASSWORD) { console.error("TEST_ADMIN_PASSWORD required"); process.exit(2); }
  await admin.query("TRUNCATE public.auth_rate_limits");
  await admin.query("CREATE OR REPLACE FUNCTION public.test_fail_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.user_agent = 'FAILAUDIT' THEN RAISE EXCEPTION 'TEST_AUDIT_FAILURE'; END IF; RETURN NEW; END; $$");
  await admin.query("CREATE TRIGGER test_fail_audit BEFORE INSERT ON public.auth_events FOR EACH ROW EXECUTE FUNCTION public.test_fail_audit()");
  try {
    const first = login(OWNER, "wrong-password", "FAILAUDIT");
    const second = login(OWNER, PASSWORD, "SECOND");
    const r1 = await first;
    ok("audit-failing request fails closed", r1.status >= 500, String(r1.status));
    // The second request was queued behind the first Argon permit. The failed
    // request must release exactly its own reservation, leaving one pending.
    const pending = await admin.query("SELECT COALESCE(sum(attempt_count),0)::int AS n FROM public.auth_rate_limits WHERE scope='account'");
    ok("failed finalization releases exactly one reservation", pending.rows[0].n === 1, String(pending.rows[0].n));
    const r2 = await second;
    ok("successful request still completes after the failed finalization", r2.status === 200, JSON.stringify(r2.data));
    const after = await admin.query("SELECT COALESCE(sum(attempt_count),0)::int AS n, COALESCE(sum(failure_count),0)::int AS f FROM public.auth_rate_limits WHERE scope='account'");
    ok("all reservations are consumed after success", after.rows[0].n === 0 && after.rows[0].f === 0, JSON.stringify(after.rows[0]));
  } finally {
    await admin.query("DROP TRIGGER IF EXISTS test_fail_audit ON public.auth_events");
    await admin.query("DROP FUNCTION IF EXISTS public.test_fail_audit()");
  }

  // Stale pending cleanup must not touch finalized failures or active locks.
  await admin.query("TRUNCATE public.auth_rate_limits");
  await admin.query("INSERT INTO public.auth_rate_limits(scope,identifier,window_start,attempt_count,failure_count,updated_at) VALUES ('account','stale-pending',now()-interval '20 minutes',1,7,now()-interval '20 minutes')");
  await admin.query("INSERT INTO public.auth_rate_limits(scope,identifier,window_start,attempt_count,failure_count,updated_at,locked_until) VALUES ('account','active-lock',now(),1,5,now(),now()+interval '5 minutes')");
  const cleanupStart = performance.now();
  await admin.query("SELECT public.auth_rate_limit_cleanup(30,1000)");
  console.log(`CLEANUP_MS=${(performance.now()-cleanupStart).toFixed(1)}`);
  const stale = await admin.query("SELECT attempt_count,failure_count FROM public.auth_rate_limits WHERE identifier='stale-pending'");
  const active = await admin.query("SELECT attempt_count,failure_count FROM public.auth_rate_limits WHERE identifier='active-lock'");
  ok("stale pending is reset but finalized failures preserved", stale.rows[0] && stale.rows[0].attempt_count === 0 && stale.rows[0].failure_count === 7, JSON.stringify(stale.rows[0]));
  ok("active locked bucket is untouched", active.rows[0] && active.rows[0].attempt_count === 1 && active.rows[0].failure_count === 5, JSON.stringify(active.rows[0]));
  console.log(`RESULT PASS=${pass} FAIL=${process.exitCode ? 1 : 0}`);
  await admin.end();
})().catch(async (e)=>{console.error(e);process.exitCode=1;await admin.end();});
