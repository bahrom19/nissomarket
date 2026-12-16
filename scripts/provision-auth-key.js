"use strict";

/*
 * Local/operator-only auth_keys provisioning.
 * Secrets are read from the environment and never printed.
 * Requires the owner-capable migration login (SET ROLE nissomarket_owner).
 */
const { Client } = require("pg");

function required(name) {
  const value = process.env[name] || "";
  if (!value) throw new Error(name + " is required");
  return value;
}

async function main() {
  const keyId = required("AUTH_HMAC_KEY_ID");
  const secret = required("AUTH_HMAC_SECRET");
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(keyId)) throw new Error("Invalid AUTH_HMAC_KEY_ID");
  if (secret.length < 32) throw new Error("AUTH_HMAC_SECRET must be at least 32 characters");

  const rotate = process.argv.includes("--rotate");
  const client = new Client({
    host: required("PROVISION_DB_HOST"),
    port: Number(process.env.PROVISION_DB_PORT || 5432),
    database: required("PROVISION_DB_NAME"),
    user: required("PROVISION_DB_USER"),
    password: process.env.PROVISION_DB_PASSWORD || undefined,
    options: "-c role=" + (process.env.PROVISION_DB_ROLE || "nissomarket_owner")
  });
  await client.connect();
  try {
    await client.query("BEGIN");
    if (rotate) {
      await client.query(
        "UPDATE public.auth_keys SET valid_until = now(), is_active = false WHERE key_id <> $1 AND is_active",
        [keyId]
      );
    }
    await client.query(
      `INSERT INTO public.auth_keys(key_id, secret, valid_from, valid_until, is_active)
       VALUES ($1, $2, now(), NULL, true)
       ON CONFLICT (key_id) DO UPDATE
       SET secret = EXCLUDED.secret, valid_from = now(), valid_until = NULL, is_active = true`,
      [keyId, secret]
    );
    await client.query("COMMIT");
    console.log(JSON.stringify({ event: "auth_key_provisioned", key_id: keyId, rotate }));
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await client.end();
  }
}

main().catch((error) => {
  console.error(JSON.stringify({ event: "auth_key_provision_failed", error: String(error.message).slice(0, 160) }));
  process.exitCode = 1;
});
