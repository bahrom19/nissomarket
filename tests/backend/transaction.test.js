"use strict";
const { Pool } = require("pg");
const BASE = process.env.AUTH_BASE || "http://127.0.0.1:4180";
const LOGIN = process.env.TEST_ADMIN_LOGIN || "owner@example.invalid";
const PASSWORD = process.env.TEST_ADMIN_PASSWORD;
const STORE = "00000000-0000-0000-0000-000000000001";
if (!PASSWORD) { console.error("TEST_ADMIN_PASSWORD required"); process.exit(2); }
const admin = new Pool({
  host: process.env.ADMIN_DB_HOST || "127.0.0.1",
  port: Number(process.env.ADMIN_DB_PORT || 55437),
  database: process.env.ADMIN_DB_NAME || "nissomarket_auth_main",
  user: process.env.ADMIN_DB_USER || "postgres",
  password: process.env.ADMIN_DB_PASSWORD,
  max: 3
});
let pass = 0;
function ok(name, condition, detail = "") { if (condition) { pass++; console.log("PASS", name); } else { console.error("FAIL", name, detail); process.exitCode = 1; } }
function jar() { return new Map(); }
function apply(jar, res) { const vs = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [res.headers.get("set-cookie")].filter(Boolean); for (const v of vs) { const f=v.split(";")[0], i=f.indexOf("="); if(i>0) jar.set(f.slice(0,i), f.slice(i+1)); } }
async function req(jar, path, { method="GET", body, csrf=true } = {}) { const h={ "Content-Type":"application/json", "X-Requested-With":"nissomarket-admin", Origin:BASE }; const c=Array.from(jar.entries()).map(([k,v])=>`${k}=${v}`).join("; "); if(c) h.Cookie=c; const t=jar.get("nissomarket_csrf"); if(csrf&&t&&method!=="GET") h["X-CSRF-Token"]=t; const r=await fetch(BASE+path,{method,headers:h,body:body===undefined?undefined:JSON.stringify(body)}); apply(jar,r); let d={}; try{d=await r.json();}catch{} return {status:r.status,data:d}; }
async function login(jar, login=LOGIN, password=PASSWORD) { return req(jar, "/api/auth/login", { method:"POST", body:{ login, password } }); }
async function revokeAudit() { await admin.query("REVOKE INSERT ON public.auth_events FROM nissomarket_auth"); }
async function restoreAudit() { await admin.query("GRANT INSERT ON public.auth_events TO nissomarket_auth"); }
async function createStaff(owner, email, password, roleCode = "manager") {
  return req(owner, "/api/auth/users", { method:"POST", body:{ email, fullName:"Transaction Staff", password, storeId:STORE, roleCode } });
}
(async () => {
  const owner = jar();
  let r = await login(owner);
  ok("owner login", r.status === 200, String(r.status));

  const email = `tx-create-${Date.now()}@example.invalid`;
  await revokeAudit();
  r = await createStaff(owner, email, "TxCreatePass!2345");
  await restoreAudit();
  ok("createUser fails when audit fails", r.status >= 500, String(r.status));
  const created = await admin.query("SELECT count(*)::int AS n FROM public.users WHERE email=$1", [email]);
  ok("createUser partial user rolled back", created.rows[0].n === 0, String(created.rows[0].n));

  // Force a post-insert role-assignment failure and verify full rollback.
  const failRole = `failrole-${Date.now()}`;
  const role = await admin.query("INSERT INTO public.roles(code,name,is_system) VALUES ($1,'Fail Role',false) RETURNING id", [failRole]);
  const failRoleId = role.rows[0].id;
  await admin.query(`CREATE OR REPLACE FUNCTION public.test_fail_role_assign() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.role_id = '${failRoleId}'::uuid THEN RAISE EXCEPTION 'TEST_ROLE_ASSIGNMENT_FAILURE'; END IF; RETURN NEW; END; $$`);
  await admin.query("CREATE TRIGGER test_fail_role_assign BEFORE INSERT ON public.user_store_roles FOR EACH ROW EXECUTE FUNCTION public.test_fail_role_assign()");
  const failEmail = `tx-failrole-${Date.now()}@example.invalid`;
  try {
    r = await createStaff(owner, failEmail, "TxFailRolePass!2345", failRole);
  } finally {
    await admin.query("DROP TRIGGER IF EXISTS test_fail_role_assign ON public.user_store_roles");
    await admin.query("DROP FUNCTION IF EXISTS public.test_fail_role_assign()");
    await admin.query("DELETE FROM public.roles WHERE id=$1", [failRoleId]);
  }
  ok("role assignment failure rolls back createUser", r.status >= 500, String(r.status));
  const failUser = await admin.query("SELECT count(*)::int AS n FROM public.users WHERE email=$1", [failEmail]);
  ok("role assignment failure leaves no user", failUser.rows[0].n === 0, String(failUser.rows[0].n));

  const changePassword = "TxChangedPass!2345";
  await revokeAudit();
  r = await req(owner, "/api/auth/password", { method:"POST", body:{ currentPassword:PASSWORD, newPassword:changePassword } });
  await restoreAudit();
  ok("changePassword fails when audit fails", r.status >= 500, String(r.status));
  const oldLogin = jar();
  r = await login(oldLogin, LOGIN, PASSWORD);
  ok("changePassword hash/session rolled back", r.status === 200, String(r.status));

  const staffEmail = `tx-reset-${Date.now()}@example.invalid`;
  const staffPassword = "TxStaffPass!2345";
  r = await createStaff(owner, staffEmail, staffPassword);
  ok("staff create for reset", r.status === 201, JSON.stringify(r.data));
  const staffId = r.data.id;
  const staff = jar();
  r = await login(staff, staffEmail, staffPassword);
  ok("staff login", r.status === 200, String(r.status));
  await revokeAudit();
  r = await req(owner, `/api/auth/users/${staffId}/password`, { method:"POST", body:{ password:"TxResetPass!2345" } });
  await restoreAudit();
  ok("resetUserPassword fails when audit fails", r.status >= 500, String(r.status));
  const staffOld = jar();
  r = await login(staffOld, staffEmail, staffPassword);
  ok("reset password rolled back", r.status === 200, String(r.status));

  await revokeAudit();
  r = await req(owner, `/api/auth/users/${staffId}/status`, { method:"PATCH", body:{ status:"suspended" } });
  await restoreAudit();
  ok("setUserStatus fails when audit fails", r.status >= 500, String(r.status));
  const status = await admin.query("SELECT status FROM public.users WHERE id=$1", [staffId]);
  ok("status change rolled back", status.rows[0].status === "active", status.rows[0].status);

  // Concurrent reset and old-password login: final state must be safe.
  const resetLogin = await Promise.all([
    req(owner, `/api/auth/users/${staffId}/password`, { method:"POST", body:{ password:"TxConcurrent!2345" } }),
    login(jar(), staffEmail, staffPassword)
  ]);
  const afterReset = jar();
  r = await login(afterReset, staffEmail, staffPassword);
  ok("old password fails after concurrent reset", r.status === 401, String(r.status));
  const newAfterReset = jar();
  r = await login(newAfterReset, staffEmail, "TxConcurrent!2345");
  ok("new password accepted after concurrent reset", r.status === 200, String(r.status));
  r = await req(staff, "/api/auth/me");
  ok("pre-reset session revoked", r.status === 401, String(r.status));

  // Concurrent suspension and an authenticated request: final state must be revoked.
  const concurrent = await Promise.all([
    req(owner, `/api/auth/users/${staffId}/status`, { method:"PATCH", body:{ status:"suspended" } }),
    req(newAfterReset, "/api/auth/me")
  ]);
  r = await req(newAfterReset, "/api/auth/me");
  ok("session rejected after concurrent suspension", r.status === 401, String(r.status));
  const finalStatus = await admin.query("SELECT status FROM public.users WHERE id=$1", [staffId]);
  ok("status committed to suspended", finalStatus.rows[0].status === "suspended", finalStatus.rows[0].status);

  console.log(`RESULT PASS=${pass} FAIL=${process.exitCode ? 1 : 0}`);
  await admin.end();
})().catch(async (e) => { console.error(e); process.exitCode = 1; await admin.end(); });
