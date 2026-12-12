"use strict";
const { performance } = require("perf_hooks");
const { Pool } = require("pg");
const argon2 = require("argon2");
const admin = new Pool({ host: "127.0.0.1", port: 55441, database: "nissomarket_lockopt", user: "postgres", password: process.env.ADMIN_DB_PASSWORD, max: 3 });
const BASE = "http://127.0.0.1:4220";
const PASSWORD = process.env.TEST_ADMIN_PASSWORD;
let pass = 0;
function ok(name, cond, detail = "") { if (cond) { pass++; console.log("PASS", name); } else { console.error("FAIL", name, detail); process.exitCode = 1; } }
function pct(values, p) { const sorted = [...values].sort((a,b)=>a-b); return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))]; }
async function login(login, password) {
  const start = performance.now();
  const r = await fetch(BASE + "/api/auth/login", { method:"POST", headers:{ "Content-Type":"application/json", Origin:BASE }, body:JSON.stringify({login,password}) });
  await r.text();
  return { status:r.status, ms: performance.now() - start };
}
(async () => {
  if (!PASSWORD) { console.error("TEST_ADMIN_PASSWORD required"); process.exit(2); }
  await admin.query("TRUNCATE public.auth_rate_limits");
  const hash = await argon2.hash("LoadPass!2345", { type: argon2.argon2id, memoryCost:65536, timeCost:3, parallelism:4 });
  const role = await admin.query("SELECT id FROM public.roles WHERE code='manager'");
  const good = [];
  const bad = [];
  for (let i=0;i<10;i++) {
    const ge=`load-good-${Date.now()}-${i}@example.invalid`; const be=`load-bad-${Date.now()}-${i}@example.invalid`;
    const gu=await admin.query("INSERT INTO public.users(email,full_name,password_hash,status,is_super_admin) VALUES ($1,'Load Good',$2,'active',false) RETURNING id",[ge,hash]);
    const bu=await admin.query("INSERT INTO public.users(email,full_name,password_hash,status,is_super_admin) VALUES ($1,'Load Bad',$2,'active',false) RETURNING id",[be,hash]);
    await admin.query("INSERT INTO public.user_store_roles(user_id,store_id,role_id) VALUES ($1,'00000000-0000-0000-0000-000000000001',$2)",[gu.rows[0].id,role.rows[0].id]);
    await admin.query("INSERT INTO public.user_store_roles(user_id,store_id,role_id) VALUES ($1,'00000000-0000-0000-0000-000000000001',$2)",[bu.rows[0].id,role.rows[0].id]);
    good.push(ge); bad.push(be);
  }
  let maxRateLimitTxSeconds = 0;
  let maxWaitingLocks = 0;
  let maxRateLimitRelationWaits = 0;
  const sampler = setInterval(async () => {
    try {
      const tx = await admin.query("SELECT COALESCE(max(extract(epoch from now()-xact_start)),0)::float AS age FROM pg_stat_activity WHERE datname='nissomarket_lockopt' AND pid <> pg_backend_pid() AND xact_start IS NOT NULL AND query ILIKE '%auth_rate_limits%'");
      const locks = await admin.query("SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted");
      const rateLocks = await admin.query("SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted AND relation='public.auth_rate_limits'::regclass");
      maxRateLimitTxSeconds = Math.max(maxRateLimitTxSeconds, Number(tx.rows[0].age));
      maxWaitingLocks = Math.max(maxWaitingLocks, locks.rows[0].n);
      maxRateLimitRelationWaits = Math.max(maxRateLimitRelationWaits, rateLocks.rows[0].n);
    } catch { /* sampler is diagnostic only */ }
  }, 200);
  const requests = [];
  for (let i=0;i<100;i++) {
    if (i % 2 === 0) requests.push(login(good[(i/2)%10], "LoadPass!2345"));
    else requests.push(login(bad[(Math.floor(i/2))%10], "wrong-password"));
  }
  const results = await Promise.all(requests);
  clearInterval(sampler);
  await new Promise((resolve) => setTimeout(resolve, 250));
  const times = results.map(r=>r.ms);
  const successes = results.filter(r=>r.status===200).length;
  const failures = results.filter(r=>r.status===401).length;
  const limited = results.filter(r=>r.status===429).length;
  const errors = results.filter(r=>r.status>=500).length;
  ok("100 mixed requests complete without server errors", errors === 0, String(errors));
  ok("mixed load has successes and controlled failures", successes > 0 && failures > 0 && limited >= 0, JSON.stringify({successes,failures,limited}));
  console.log(`LATENCY p50=${pct(times,.50).toFixed(1)}ms p95=${pct(times,.95).toFixed(1)}ms p99=${pct(times,.99).toFixed(1)}ms`);
  console.log(`LOCK max_rate_limit_tx=${maxRateLimitTxSeconds.toFixed(3)}s max_waiting_locks=${maxWaitingLocks} max_rate_limit_relation_waits=${maxRateLimitRelationWaits}`);
  ok("no auth_rate_limits transaction held for a long interval", maxRateLimitTxSeconds < 1, String(maxRateLimitTxSeconds));
  const active = await admin.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname='nissomarket_lockopt' AND pid <> pg_backend_pid() AND state='active' AND query ILIKE '%auth_rate_limits%'");
  ok("no long auth_rate_limits transaction after load", active.rows[0].n === 0, String(active.rows[0].n));
  console.log(`RESULT PASS=${pass} FAIL=${process.exitCode ? 1 : 0}`);
  await admin.end();
})().catch(async (e)=>{console.error(e);process.exitCode=1;await admin.end();});
