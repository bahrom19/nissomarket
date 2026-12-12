"use strict";
const { Pool } = require("pg");
const { spawn } = require("child_process");
const admin = new Pool({ host: "127.0.0.1", port: 55442, database: "nissomarket_pending", user: "postgres", password: process.env.ADMIN_DB_PASSWORD, max: 3 });
let pass = 0;
function ok(name, condition, detail = "") { if (condition) { pass++; console.log("PASS", name); } else { console.error("FAIL", name, detail); process.exitCode = 1; } }
async function login(base, login) {
  const r = await fetch(base + "/api/auth/login", { method:"POST", headers:{ "Content-Type":"application/json", Origin:base }, body:JSON.stringify({login,password:"wrong"}) });
  let data={}; try { data=await r.json(); } catch { /* ignore */ }
  return { status:r.status, reason:data.reason };
}
async function metrics(base) {
  const r = await fetch(base + "/api/health");
  const d = await r.json();
  return d.authConcurrency || {};
}
(async () => {
  await admin.query("TRUNCATE public.auth_rate_limits");
  let maxActive = 0, maxQueued = 0;
  const sampler = setInterval(async () => {
    try {
      const m = await metrics("http://127.0.0.1:4246");
      maxActive = Math.max(maxActive, m.argonActive || 0);
      maxQueued = Math.max(maxQueued, m.argonQueued || 0);
    } catch { /* diagnostic */ }
  }, 20);
  const overflow = await Promise.all([1,2,3].map((i)=>login("http://127.0.0.1:4245", `queue1-${Date.now()}-${i}@example.invalid`)));
  const overflow429 = overflow.filter((r)=>r.status===429 && r.reason==="overloaded").length;
  ok("queue overflow is controlled", overflow429 === 1, JSON.stringify(overflow));
  const pending1 = await admin.query("SELECT COALESCE(sum(attempt_count),0)::int AS n FROM public.auth_rate_limits");
  ok("queue overflow leaves no pending reservation", pending1.rows[0].n === 0, String(pending1.rows[0].n));

  const handoff = await Promise.all(Array.from({length:5}, (_,i)=>login("http://127.0.0.1:4246", `queue5-${Date.now()}-${i}@example.invalid`)));
  clearInterval(sampler);
  await new Promise((resolve)=>setTimeout(resolve,100));
  ok("queue handoff completes all admitted requests", handoff.every((r)=>r.status===401), JSON.stringify(handoff));
  ok("queue bounded active concurrency", maxActive === 1, String(maxActive));
  ok("queue bounded waiting size", maxQueued <= 5, String(maxQueued));
  console.log(`QUEUE max_active=${maxActive} max_queued=${maxQueued}`);
  const pending2 = await admin.query("SELECT COALESCE(sum(attempt_count),0)::int AS n FROM public.auth_rate_limits");
  ok("queue handoff leaves no pending reservation", pending2.rows[0].n === 0, String(pending2.rows[0].n));

  const child = spawn(process.execPath, ["-e", "require('./auth')"], {
    cwd: process.cwd(),
    env: { ...process.env, AUTH_ARGON_MAX_QUEUE: "0", AUTH_HMAC_SECRET: "x".repeat(32), AUTH_HMAC_KEY_ID: "k", AUTH_RATE_LIMIT_HMAC_SECRET: "y".repeat(32), AUTH_DB_HOST: "127.0.0.1" },
    stdio: ["ignore", "pipe", "pipe"]
  });
  const code = await new Promise((resolve)=>child.on("close", resolve));
  ok("invalid queue configuration fails closed", code !== 0, String(code));
  console.log(`RESULT PASS=${pass} FAIL=${process.exitCode ? 1 : 0}`);
  await admin.end();
})().catch(async (e)=>{console.error(e);process.exitCode=1;await admin.end();});
