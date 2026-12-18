"use strict";

/*
 * Shared normalized-phone identity helpers.
 *
 * The advisory-lock key must be identical for registration, checkout and
 * recovery. This module is the single source of that key and lookup contract.
 */
const IDENTITY_LOCK_PREFIX = "customer-phone:";

async function lockCustomerPhone(client, normalized) {
  await client.query(
    "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
    [`${IDENTITY_LOCK_PREFIX}${normalized}`]
  );
}

async function findCustomersByNormalizedPhone(client, normalized) {
  const result = await client.query(
    "SELECT id, phone, full_name FROM public.customers WHERE phone_normalized = $1 ORDER BY id",
    [normalized]
  );
  return result.rows;
}

async function lockAndFindCustomersByNormalizedPhone(client, normalized) {
  await lockCustomerPhone(client, normalized);
  return findCustomersByNormalizedPhone(client, normalized);
}

module.exports = {
  IDENTITY_LOCK_PREFIX,
  lockCustomerPhone,
  findCustomersByNormalizedPhone,
  lockAndFindCustomersByNormalizedPhone
};
