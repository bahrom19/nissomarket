"use strict";
const { Pool } = require("pg");
const argon2 = require("argon2");
const admin = new Pool({ host:"127.0.0.1", port:55443, database:"nissomarket_lease", user:"postgres", password:process.env.ADMIN_DB_PASSWORD, max:3 });
const BASE = "http://127.0.0.1:4255";
const PASSWORD = "SlowPass!2345";
let pass = 0;
function ok(name, cond, detail="") { if (cond) { pass++; console.log("PASS", name); } else { console.error("FAIL", name, detail); process.exitCode = 1; } }
async function login(login) {
  const r = await fetch(BASE + "/api/auth/login", { method:"POST", headers:{"Content-Type":"application/json",Origin:BASE}, body:JSON.stringify({login,password:"wrong"}) });
  let d={}; try { d=await r.json(); } catch {}
  return { status:r.status, reason:d.reason };
}
(async () => {
  const hash = await argon2.hash(PASSWORD, { type:argon2.argon2id, memoryCost:65536, timeCost:50, parallelism:4 });
  const role = await admin.query("SELECT id FROM public.roles WHERE code='manager'");
  const users = [];
  for (let i=0;i<5;i++) {
    const email=`slow-heartbeat-${Date.now()}-${i}@example.invalid`;
    const u=await admin.query("INSERT INTO public.users(email,full_name,password_hash,status,is_super_admin) VALUES ($1,'Slow',$2,'active',false) RETURNING id",[email,hash]);
    await admin.query("INSERT INTO public.user_store_roles(user_id,store_id,role_id) VALUES ($1,'00000000-0000-0000-0000-000000000001',$2)",[u.rows[0].id,role.rows[0].id]);
    users.push(email);
  }
  await admin.query("TRUNCATE public.auth_rate_limits, public.auth_rate_limit_reservations");

  const requests = users.map((email)=>login(email));
  await new Promise((r)=>setTimeout(r,2200));
  const live = await admin.query("SELECT count(*)::int AS n, COALESCE(max(extract(epoch from (lease_expires_at-created_at))),0)::float AS extended FROM public.auth_rate_limit_reservations WHERE finalized_at IS NULL");
  ok("queue waiters keep live reservation rows", live.rows[0].n > 0, JSON.stringify(live.rows[0]));
  ok("heartbeat extends leases beyond their initial 5s", live.rows[0].extended > 5.2, String(live.rows[0].extended));
  await Promise.all(requests);
  const after = await admin.query("SELECT count(*)::int AS n FROM public.auth_rate_limit_reservations WHERE finalized_at IS NULL");
  ok("queue completions leave no active reservations", after.rows[0].n === 0, String(after.rows[0].n));

  await admin.query("TRUNCATE public.auth_rate_limits, public.auth_rate_limit_reservations");
  await admin.query("REVOKE EXECUTE ON FUNCTION public.auth_rate_limit_heartbeat(uuid[],integer) FROM nissomarket_auth");
  try {
    const result = await login(users[0]);
    ok("heartbeat SQL failure fails closed", result.status === 503, JSON.stringify(result));
    const sessions = await admin.query("SELECT count(*)::int AS n FROM public.sessions s JOIN public.users u ON u.id=s.user_id WHERE u.email=$1",[users[0]]);
    ok("heartbeat SQL failure creates no session", sessions.rows[0].n === 0, String(sessions.rows[0].n));
  } finally {
    await admin.query("GRANT EXECUTE ON FUNCTION public.auth_rate_limit_heartbeat(uuid[],integer) TO nissomarket_auth");
  }
  console.log(`RESULT PASS=${pass} FAIL=${process.exitCode ? 1 : 0}`);
  await admin.end();
})().catch(async (e)=>{console.error(e);process.exitCode=1;await admin.end();});
