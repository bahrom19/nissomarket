"use strict";
const { Pool } = require("pg");
const BASE = process.env.AUTH_BASE || "http://127.0.0.1:4174";
const LOGIN = process.env.TEST_ADMIN_LOGIN || "owner@example.invalid";
const PASSWORD = process.env.TEST_ADMIN_PASSWORD;
const STORE2 = "00000000-0000-0000-0000-000000000002";
const EMAIL = `store2-${Date.now()}@example.invalid`;
const PASS = "StoreTwoPass!2345";
if (!PASSWORD) { console.error("TEST_ADMIN_PASSWORD required"); process.exit(2); }
const pool = new Pool({ host: process.env.AUTH_DB_HOST, port: Number(process.env.AUTH_DB_PORT || 5432), database: process.env.AUTH_DB_NAME, user: process.env.AUTH_DB_USER, password: process.env.AUTH_DB_PASSWORD, max: 2, options: `-c role=${process.env.AUTH_DB_ROLE || "nissomarket_auth"}` });
let pass = 0;
function ok(name, condition, detail = "") { if (condition) { pass++; console.log("PASS", name); } else { console.error("FAIL", name, detail); process.exitCode = 1; } }
function jar() { return new Map(); }
function apply(jar, res) { const vs = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [res.headers.get("set-cookie")].filter(Boolean); for (const v of vs) { const f=v.split(";")[0], i=f.indexOf("="); if(i>0) jar.set(f.slice(0,i), f.slice(i+1)); } }
async function req(jar, path, { method="GET", body, csrf=true } = {}) { const h={ "Content-Type":"application/json", "X-Requested-With":"nissomarket-admin", Origin:BASE }; const c=Array.from(jar.entries()).map(([k,v])=>`${k}=${v}`).join("; "); if(c) h.Cookie=c; const t=jar.get("nissomarket_csrf"); if(csrf&&t&&method!=="GET") h["X-CSRF-Token"]=t; const r=await fetch(BASE+path,{method,headers:h,body:body===undefined?undefined:JSON.stringify(body)}); apply(jar,r); let d={}; try{d=await r.json();}catch{} return {status:r.status,data:d}; }
(async () => {
  const owner = jar();
  let r = await req(owner, "/api/auth/login", { method:"POST", body:{ login:LOGIN, password:PASSWORD } });
  ok("owner login", r.status === 200, String(r.status));
  r = await req(owner, "/api/auth/users", { method:"POST", body:{ email:EMAIL, fullName:"Second Store Manager", password:PASS, storeId:STORE2, roleCode:"manager" } });
  ok("create store-2 employee", r.status === 201, JSON.stringify(r.data));
  const staff = jar();
  r = await req(staff, "/api/auth/login", { method:"POST", body:{ login:EMAIL, password:PASS } });
  ok("store-2 employee login", r.status === 200, String(r.status));
  r = await req(staff, "/api/admin/orders/00000000-0000-0000-0000-00000000d001/status", { method:"POST", body:{ status:"cancelled", reason:"cross-store" } });
  ok("employee cannot mutate another store", r.status === 403, String(r.status));
  console.log(`RESULT PASS=${pass} FAIL=${process.exitCode ? 1 : 0}`);
  await pool.end();
})().catch(async (e) => { console.error(e); process.exitCode = 1; await pool.end(); });
