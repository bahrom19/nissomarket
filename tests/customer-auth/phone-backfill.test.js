"use strict";

const { before, after, test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { openAdminClient } = require("../support/test-db");
const fx = require("../support/fixtures");
const { customerPhoneNormalization } = require("../../phone-utils");

let admin;

const CASES = [
  { phone: "+7 700 123 45 67", state: "supported", key: "+77001234567" },
  { phone: "87001234567", state: "supported", key: "+77001234567" },
  { phone: "+7 775 012 3456", state: "supported", key: "+77750123456" },
  { phone: "7750123456", state: "supported", key: "+77750123456" },
  { phone: "+7 775 123 45 67", state: "supported", key: "+77751234567" },
  { phone: "8 701 123 45 67", state: "supported", key: "+77011234567" },
  { phone: "+7 702\u2011123\u201145\u201167", state: "supported", key: "+77021234567" },
  { phone: "+7 727 123 45 67", state: "unsupported", key: null },
  { phone: "+7 750 123 45 67", state: "unsupported", key: null },
  { phone: "+7 900 000 0000", state: "unsupported", key: null },
  { phone: "+7 800 000 0000", state: "unsupported", key: null },
  { phone: "+7 600 000 0000", state: "unsupported", key: null },
  { phone: "\ufeff+7 705 123 45 67", state: "supported", key: "+77051234567" },
  { phone: "+7 706 123 45 67\ufeff", state: "supported", key: "+77061234567" },
  { phone: "123", state: "invalid", key: null },
  { phone: "++77001234567", state: "invalid", key: null }
];

before(async () => {
  admin = await openAdminClient();
  await fx.resetTestFixtures(admin);
  for (const item of CASES) {
    await admin.query(
      "INSERT INTO public.customers(phone, full_name) VALUES ($1,$2)",
      [item.phone, `Backfill ${item.phone}`]
    );
  }
});

after(async () => {
  try {
    if (admin) await fx.resetTestFixtures(admin);
  } finally {
    if (admin) await admin.end().catch(() => {});
  }
});

test("SQL backfill normalizes supported phones, classifies others, and does not rewrite phone", async () => {
  const beforeRows = await admin.query(
    "SELECT phone, full_name, phone_normalized, phone_normalized_state FROM public.customers ORDER BY phone"
  );
  assert.ok(beforeRows.rows.every((row) => row.phone_normalized_state === "pending"));
  assert.ok(beforeRows.rows.every((row) => row.phone_normalized === null));

  const sql = fs.readFileSync(
    path.join(__dirname, "../../scripts/backfill-customer-phone-normalized.sql"),
    "utf8"
  );
  await admin.query(sql);

  const afterRows = await admin.query(
    "SELECT phone, full_name, phone_normalized, phone_normalized_state FROM public.customers ORDER BY phone"
  );
  const byPhone = new Map(afterRows.rows.map((row) => [row.phone, row]));

  for (const item of CASES) {
    const row = byPhone.get(item.phone);
    assert.ok(row, `missing test row for ${item.phone}`);
    assert.equal(row.phone, item.phone, "customers.phone must not change");
    assert.equal(row.phone_normalized_state, item.state, item.phone);
    assert.equal(row.phone_normalized, item.key, item.phone);
  }

  const summary = await admin.query(
    `SELECT
       count(*) FILTER (WHERE phone_normalized_state='pending')::int AS pending,
       count(*) FILTER (WHERE phone_normalized_state='supported')::int AS supported,
       count(*) FILTER (WHERE phone_normalized_state='unsupported')::int AS unsupported,
       count(*) FILTER (WHERE phone_normalized_state='invalid')::int AS invalid
     FROM public.customers`
  );
  assert.deepEqual(summary.rows[0], { pending: 0, supported: 9, unsupported: 5, invalid: 2 });

  const duplicates = await admin.query(
    `SELECT count(*)::int AS duplicate_groups
       FROM (
         SELECT phone_normalized
           FROM public.customers
          WHERE phone_normalized_state='supported'
          GROUP BY phone_normalized
         HAVING count(*) > 1
       ) d`
  );
  assert.equal(duplicates.rows[0].duplicate_groups, 2);
});

test("SQL and JavaScript phone normalization agree on representative inputs", async () => {
  const samples = [
    "+7 700 123 45 67",
    "87001234567",
    "+7 775 012 3456",
    "7750123456",
    "+7 727 123 45 67",
    "+7 900 000 0000",
    "+7 600 000 0000",
    "123",
    "++77001234567",
    "+7 702\u2011123\u201145\u201167",
    "\ufeff+7 705 123 45 67",
    "+7 706 123 45 67\ufeff",
    "+7 705\ufeff123\ufeff45\ufeff67"
  ];
  for (const phone of samples) {
    const result = await admin.query(
      "SELECT pg_temp.customer_phone_normalization($1) AS r",
      [phone]
    );
    const sqlResult = result.rows[0].r;
    const jsResult = customerPhoneNormalization(phone);
    assert.deepEqual(sqlResult, jsResult, phone);
  }
});
