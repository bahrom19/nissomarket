"use strict";

/*
 * One-time super-admin bootstrap.
 * Run manually by the owner with a local/secret-manager-supplied password.
 * No HTTP endpoint, no default credentials, no password logging.
 */
const crypto = require("crypto");
const argon2 = require("argon2");
const { Pool } = require("pg");
const { dbSslFromEnv } = require("../db-resilience");

const ARGON = { type: argon2.argon2id, memoryCost: 65536, timeCost: 3, parallelism: 4 };

async function main() {
  const email = String(process.env.BOOTSTRAP_ADMIN_EMAIL || "").trim().toLowerCase();
  const fullName = String(process.env.BOOTSTRAP_ADMIN_NAME || "").trim();
  const password = process.env.BOOTSTRAP_ADMIN_PASSWORD || "";
  const storeId = String(process.env.BOOTSTRAP_ADMIN_STORE_ID || "").trim();
  if (!email || !fullName || password.length < 12 || !storeId) {
    console.error("Set BOOTSTRAP_ADMIN_EMAIL, BOOTSTRAP_ADMIN_NAME, BOOTSTRAP_ADMIN_PASSWORD (12+), BOOTSTRAP_ADMIN_STORE_ID.");
    process.exit(2);
  }
  if (!process.env.AUTH_DB_HOST || !process.env.AUTH_DB_NAME || !process.env.AUTH_DB_USER) {
    console.error("AUTH_DB_HOST, AUTH_DB_NAME and AUTH_DB_USER are required.");
    process.exit(2);
  }

  const pool = new Pool({
    host: process.env.AUTH_DB_HOST,
    port: Number(process.env.AUTH_DB_PORT || 5432),
    database: process.env.AUTH_DB_NAME,
    user: process.env.AUTH_DB_USER,
    password: process.env.AUTH_DB_PASSWORD,
    ssl: dbSslFromEnv("AUTH_DB"),
    max: 2,
    options: `-c role=${process.env.AUTH_DB_ROLE || "nissomarket_auth"}`
  });
  try {
    const hash = await argon2.hash(password, ARGON);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      // Transaction-level advisory lock serializes concurrent bootstrap attempts.
      await client.query("SELECT pg_advisory_xact_lock(hashtext('nissomarket:bootstrap_superadmin'))");
      const existing = await client.query("SELECT count(*)::int AS n FROM public.users WHERE is_super_admin");
      if (existing.rows[0].n > 0) {
        await client.query("ROLLBACK");
        console.error("Bootstrap already completed: a super admin exists.");
        process.exitCode = 3;
        return;
      }
      const store = await client.query("SELECT id FROM public.stores WHERE id=$1 AND is_active", [storeId]);
      if (!store.rows[0]) {
        await client.query("ROLLBACK");
        console.error("Store not found or inactive.");
        process.exitCode = 4;
        return;
      }
      const user = await client.query(
        `INSERT INTO public.users(email,full_name,password_hash,status,is_super_admin,updated_at)
         VALUES (lower($1),$2,$3,'active',true,now()) RETURNING id`,
        [email, fullName, hash]
      );
      const userId = user.rows[0].id;
      const role = await client.query(
        "INSERT INTO public.user_store_roles(user_id,store_id,role_id) SELECT $1,$2,id FROM public.roles WHERE code='owner'",
        [userId, storeId]
      );
      if (role.rowCount !== 1) throw new Error("OWNER_ROLE_MISSING");
      await client.query(
        `INSERT INTO public.auth_events(event,user_id,login,detail)
         VALUES ('superadmin_bootstrapped',$1,$2,$3)`,
        [userId, email, { store_id: storeId, request_id: crypto.randomUUID() }]
      );
      await client.query(
        `INSERT INTO public.audit_logs(store_id,actor_user_id,action,entity_type,entity_id,after)
         VALUES ($1,$2,'employee.bootstrap','user',$4,$3)`,
        [storeId, userId, { email, is_super_admin: true }, String(userId)]
      );
      await client.query("COMMIT");
      console.log("Super admin bootstrap completed. Password was not logged.");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }

  } finally {
    await pool.end();
  }
}

main().catch((error) => {
  console.error("Bootstrap failed:", error.message);
  process.exitCode = 1;
});
