"use strict";
const { Pool } = require("pg");
const admin = new Pool({ host:"127.0.0.1", port:55443, database:"nissomarket_lease", user:"postgres", password:process.env.ADMIN_DB_PASSWORD, max:4 });
let pass = 0;
function ok(name, cond, detail="") { if (cond) { pass++; console.log("PASS", name); } else { console.error("FAIL", name, detail); process.exitCode = 1; } }
async function reserve(scope, key, limit=5, lease=30) {
  const r = await admin.query("SELECT * FROM public.auth_rate_limit_reserve_lease($1,$2,$3,900,900,$4)", [scope,key,limit,lease]);
  return r.rows[0];
}
async function bucket(scope,key) {
  const r = await admin.query("SELECT attempt_count,failure_count FROM public.auth_rate_limits WHERE scope=$1 AND identifier=$2",[scope,key]);
  return r.rows[0] || {attempt_count:0,failure_count:0};
}
(async () => {
  await admin.query("TRUNCATE public.auth_rate_limits, public.auth_rate_limit_reservations");
  const a = await reserve("account","lease-owner");
  const b = await reserve("account","lease-owner");
  ok("two requests receive distinct reservation IDs", a.allowed && b.allowed && a.reservation_id !== b.reservation_id, JSON.stringify({a,b}));
  ok("aggregate pending counts two active reservations", (await bucket("account","lease-owner")).attempt_count === 2);

  await admin.query("SELECT public.auth_rate_limit_release_reservation($1)",[a.reservation_id]);
  await admin.query("SELECT public.auth_rate_limit_release_reservation($1)",[a.reservation_id]);
  ok("duplicate release of one ID decrements once", (await bucket("account","lease-owner")).attempt_count === 1);
  await admin.query("SELECT public.auth_rate_limit_release_reservation($1)",[b.reservation_id]);
  ok("other reservation remains independently releasable", (await bucket("account","lease-owner")).attempt_count === 0);
  const unknown = await admin.query("SELECT public.auth_rate_limit_release_reservation(gen_random_uuid()) AS ok");
  ok("unknown reservation ID is a no-op", unknown.rows[0].ok === false && (await bucket("account","lease-owner")).attempt_count === 0);

  await admin.query("TRUNCATE public.auth_rate_limit_reservations");
  for (let i=0;i<5;i++) await reserve("account","capacity");
  const sixth = await reserve("account","capacity");
  ok("fifth active reservation admits, sixth is denied", !sixth.allowed, JSON.stringify(sixth));
  const first = await admin.query("SELECT * FROM public.auth_rate_limit_reserve_lease('account','capacity2',5,900,900,30)");
  const id = first.rows[0].reservation_id;
  await admin.query("SELECT public.auth_rate_limit_finalize_failure($1,5,900)",[id]);
  const after = await bucket("account","capacity2");
  ok("finalized failure consumes reservation and increments failure", after.attempt_count === 0 && after.failure_count === 1, JSON.stringify(after));
  const secondRelease = await admin.query("SELECT public.auth_rate_limit_release_reservation($1) AS ok",[id]);
  ok("release after finalization cannot double-decrement", secondRelease.rows[0].ok === false && (await bucket("account","capacity2")).failure_count === 1);

  const h = await reserve("account","heartbeat",5,2);
  const leaseBefore = await admin.query("SELECT lease_expires_at FROM public.auth_rate_limit_reservations WHERE id=$1",[h.reservation_id]);
  await admin.query("SELECT public.auth_rate_limit_heartbeat($1::uuid[],$2)",[[h.reservation_id],30]);
  const leaseAfter = await admin.query("SELECT lease_expires_at FROM public.auth_rate_limit_reservations WHERE id=$1",[h.reservation_id]);
  ok("heartbeat extends a live lease", new Date(leaseAfter.rows[0].lease_expires_at) > new Date(leaseBefore.rows[0].lease_expires_at));

  await admin.query("TRUNCATE public.auth_rate_limit_reservations");
  await admin.query("INSERT INTO public.auth_rate_limits(scope,identifier,window_start,attempt_count,failure_count,updated_at) VALUES ('account','old-but-live',now()-interval '20 minutes',1,0,now()-interval '20 minutes')");
  await admin.query("INSERT INTO public.auth_rate_limit_reservations(scope,identifier,created_at,lease_expires_at) VALUES ('account','old-but-live',now()-interval '20 minutes',now()+interval '1 minute')");
  await admin.query("SELECT public.auth_rate_limit_cleanup(30,1000)");
  const oldLive = await admin.query("SELECT count(*)::int AS n FROM public.auth_rate_limit_reservations WHERE identifier='old-but-live'");
  ok("cleanup preserves a live reservation older than 10 minutes", oldLive.rows[0].n === 1);
  ok("old live bucket pending count remains", (await bucket("account","old-but-live")).attempt_count === 1);

  await admin.query("INSERT INTO public.auth_rate_limit_reservations(scope,identifier,created_at,lease_expires_at) VALUES ('account','expired',now()-interval '20 minutes',now()-interval '1 second')");
  await admin.query("UPDATE public.auth_rate_limits SET attempt_count=1 WHERE scope='account' AND identifier='expired'");
  await admin.query("SELECT public.auth_rate_limit_cleanup(30,1000)");
  const expired = await admin.query("SELECT count(*)::int AS n FROM public.auth_rate_limit_reservations WHERE identifier='expired'");
  ok("cleanup removes expired reservation and decrements pending", expired.rows[0].n === 0 && (await bucket("account","expired")).attempt_count === 0);

  // Concurrent cleanup and heartbeat: the heartbeat keeps the row live while
  // cleanup is repeatedly invoked; no live row may disappear.
  await admin.query("TRUNCATE public.auth_rate_limit_reservations");
  const live = await reserve("account","concurrent-live",5,5);
  const timer = setInterval(() => admin.query("SELECT public.auth_rate_limit_heartbeat($1::uuid[],$2)",[[live.reservation_id],5]).catch(()=>{}), 100);
  for (let i=0;i<10;i++) { await admin.query("SELECT public.auth_rate_limit_cleanup(30,1000)"); await new Promise(r=>setTimeout(r,50)); }
  clearInterval(timer);
  const still = await admin.query("SELECT count(*)::int AS n FROM public.auth_rate_limit_reservations WHERE id=$1",[live.reservation_id]);
  ok("concurrent heartbeat and cleanup preserve live reservation", still.rows[0].n === 1);
  console.log(`RESULT PASS=${pass} FAIL=${process.exitCode ? 1 : 0}`);
  await admin.end();
})().catch(async (e)=>{console.error(e);process.exitCode=1;await admin.end();});
