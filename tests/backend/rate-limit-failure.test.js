"use strict";
const { Pool } = require("pg");
const admin = new Pool({ host: "127.0.0.1", port: Number(process.env.ADMIN_DB_PORT || 55439), database: process.env.ADMIN_DB_NAME || "nissomarket_proxy_safe", user: "postgres", password: process.env.ADMIN_DB_PASSWORD, max: 2 });
let pass = 0;
function ok(name, condition, detail = "") { if (condition) { pass++; console.log("PASS", name); } else { console.error("FAIL", name, detail); process.exitCode = 1; } }
async function login(base, login, xff) {
  const headers = { "Content-Type": "application/json", Origin: base };
  if (xff) headers["X-Forwarded-For"] = xff;
  const r = await fetch(base + "/api/auth/login", { method: "POST", headers, body: JSON.stringify({ login, password: "wrong" }) });
  try { await r.json(); } catch { /* ignore */ }
  return r.status;
}
(async () => {
  const beforeSessions = await admin.query("SELECT count(*)::int AS n FROM public.sessions");
  await admin.query("REVOKE EXECUTE ON FUNCTION public.auth_rate_limit_reserve_lease(text,text,integer,integer,integer,integer) FROM nissomarket_auth");
  let status;
  try {
    status = await login("http://127.0.0.1:4250", `dbfail-${Date.now()}@example.invalid`, "203.0.113.250");
  } finally {
    await admin.query("GRANT EXECUTE ON FUNCTION public.auth_rate_limit_reserve_lease(text,text,integer,integer,integer,integer) TO nissomarket_auth");
  }
  ok("rate-limit SQL failure fails closed", status >= 500, String(status));
  const sessionRows = await admin.query("SELECT count(*)::int AS n FROM public.sessions");
  ok("failed limiter creates no session", sessionRows.rows[0].n === beforeSessions.rows[0].n, `${beforeSessions.rows[0].n}/${sessionRows.rows[0].n}`);

  const badLogin = `badcfg-${Date.now()}@example.invalid`;
  status = await login("http://127.0.0.1:4257", badLogin, "203.0.113.251");
  ok("corrupt TRUSTED_PROXIES is fail-safe", status === 401, String(status));
  const event = await admin.query("SELECT host(ip) AS ip, detail->>'ip_mode' AS mode FROM public.auth_events WHERE login=$1 ORDER BY id DESC LIMIT 1", [badLogin]);
  ok("corrupt config never becomes trusted IP", event.rows[0] && event.rows[0].ip === null && event.rows[0].mode === "unknown", JSON.stringify(event.rows[0]));
  status = await login("http://127.0.0.1:4257", `badcfg-other-${Date.now()}@example.invalid`, "203.0.113.252");
  ok("corrupt config does not globally block others", status === 401, String(status));

  // Session insert failure after all successful checks must roll back.
  const beforeSessions2 = await admin.query("SELECT count(*)::int AS n FROM public.sessions");
  await admin.query("REVOKE INSERT ON public.sessions FROM nissomarket_auth");
  let sessionFailure;
  try {
    const r = await fetch("http://127.0.0.1:4250/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json", Origin: "http://127.0.0.1:4250" }, body: JSON.stringify({ login: "owner@example.invalid", password: process.env.TEST_ADMIN_PASSWORD }) });
    sessionFailure = r.status;
    await r.text();
  } finally {
    await admin.query("GRANT INSERT ON public.sessions TO nissomarket_auth");
  }
  const afterSessions2 = await admin.query("SELECT count(*)::int AS n FROM public.sessions");
  ok("session creation failure fails closed", sessionFailure >= 500 && afterSessions2.rows[0].n === beforeSessions2.rows[0].n, `${sessionFailure} ${beforeSessions2.rows[0].n}/${afterSessions2.rows[0].n}`);

  // Audit failure during a failure path must roll back rate-limit increments.
  const beforeEmergencyEvents = await admin.query("SELECT COALESCE(sum(attempt_count),0)::int AS n FROM public.auth_rate_limits WHERE scope='emergency'");
  await admin.query("REVOKE INSERT ON public.auth_events FROM nissomarket_auth");
  let auditFailure;
  try {
    const r = await fetch("http://127.0.0.1:4250/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json", Origin: "http://127.0.0.1:4250" }, body: JSON.stringify({ login: `audit-fail-${Date.now()}@example.invalid`, password: "wrong" }) });
    auditFailure = r.status;
    await r.text();
  } finally {
    await admin.query("GRANT INSERT ON public.auth_events TO nissomarket_auth");
  }
  const afterEmergencyEvents = await admin.query("SELECT COALESCE(sum(attempt_count),0)::int AS n FROM public.auth_rate_limits WHERE scope='emergency'");
  ok("audit failure rolls back rate-limit counters", auditFailure >= 500 && afterEmergencyEvents.rows[0].n === beforeEmergencyEvents.rows[0].n, `${auditFailure} ${beforeEmergencyEvents.rows[0].n}/${afterEmergencyEvents.rows[0].n}`);

  let cleanupError = null;
  try { await admin.query("SELECT public.auth_rate_limit_cleanup(0,1000)"); } catch (error) { cleanupError = error; }
  ok("invalid cleanup parameters fail closed", Boolean(cleanupError), String(cleanupError));

  await admin.query("INSERT INTO public.auth_events(event,login,ip,detail,created_at) VALUES ('cleanup-test','cleanup@example.invalid','203.0.113.99','{}',now()-interval '100 days')");
  await admin.query("SELECT public.auth_event_cleanup(90,1000)");
  const oldEvent = await admin.query("SELECT count(*)::int AS n FROM public.auth_events WHERE event='cleanup-test'");
  ok("bounded auth-event retention cleanup", oldEvent.rows[0].n === 0, String(oldEvent.rows[0].n));
  console.log(`RESULT PASS=${pass} FAIL=${process.exitCode ? 1 : 0}`);
  await admin.end();
})().catch(async (e) => { console.error(e); process.exitCode = 1; await admin.end(); });
