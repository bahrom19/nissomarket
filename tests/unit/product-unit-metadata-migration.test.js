"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const { openAdminClient } = require("../support/test-db");
const fx = require("../support/fixtures");

const MIGRATIONS = path.resolve(__dirname, "../../migrations");
const VERSION = "20261222100000";
const FILE = `${VERSION}__product_unit_metadata.sql`;
const EXPECTED = [
  { legacyId: "avocado-hass", saleUnit: "piece", unitLabel: "шт", packageLabel: "1 шт" },
  { legacyId: "bananas", saleUnit: "kilogram", unitLabel: "кг", packageLabel: "1 кг" },
  { legacyId: "juice-orange", saleUnit: "piece", unitLabel: "шт", packageLabel: "1 л" },
  { legacyId: "milk-farm", saleUnit: "piece", unitLabel: "шт", packageLabel: "1 л" },
  { legacyId: "coffee-beans", saleUnit: "package", unitLabel: "упаковка", packageLabel: "250 г" },
  { legacyId: "honey-herbs", saleUnit: "package", unitLabel: "упаковка", packageLabel: "250 г" },
  { legacyId: "pasta-durum", saleUnit: "package", unitLabel: "упаковка", packageLabel: "500 г" },
  { legacyId: "cheese-gouda", saleUnit: "package", unitLabel: "упаковка", packageLabel: "250 г" },
  { legacyId: "tomatoes-cherry", saleUnit: "package", unitLabel: "упаковка", packageLabel: "500 г" },
  { legacyId: "bread-sourdough", saleUnit: "package", unitLabel: "упаковка", packageLabel: "600 г" },
  { legacyId: "tea-black", saleUnit: "package", unitLabel: "упаковка", packageLabel: "20 пакетиков" },
  { legacyId: "eggs-c1", saleUnit: "package", unitLabel: "упаковка", packageLabel: "10 шт" }
];

function sha256(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

test("product unit migration is ordered, checksummed and does not alter quantity-bearing fields", () => {
  const files = fs.readdirSync(MIGRATIONS)
    .filter((name) => name.endsWith(".sql") && !name.endsWith(".down.sql"))
    .sort();
  assert.ok(files.includes(FILE), "the product unit data migration must remain present");
  assert.ok(files.includes("20261221150000__reservation_consumption_and_returns.sql"));

  const sql = fs.readFileSync(path.join(MIGRATIONS, FILE), "utf8");
  const dml = sql.replace(/--.*$/gm, "");
  for (const entry of EXPECTED) {
    assert.ok(sql.includes(`('${entry.legacyId}'`), `missing ${entry.legacyId}`);
    assert.ok(sql.includes(`'${entry.saleUnit}'`), `missing sale unit ${entry.saleUnit}`);
    assert.ok(sql.includes(`'${entry.unitLabel}'`), `missing unit label ${entry.unitLabel}`);
  }
  assert.doesNotMatch(sql, /'juice-orange',\s*'litre'/i);
  assert.doesNotMatch(sql, /'milk-farm',\s*'litre'/i);
  assert.doesNotMatch(dml, /\b(CREATE\s+TABLE|ALTER\s+TABLE|DROP\s+TABLE)\b/i);
  for (const forbidden of [
    "size_label =", "package_label =", "base_price_minor", "order_items", "orders",
    "store_inventory", "stock_reservations", "inventory_movements", "quantity"
  ]) {
    assert.equal(dml.includes(forbidden), false, `migration must not change ${forbidden}`);
  }

  const manifest = fs.readFileSync(path.join(MIGRATIONS, "SHA256SUMS.txt"), "utf8");
  assert.ok(manifest.includes(`${sha256(path.join(MIGRATIONS, FILE))}  ${FILE}`));
});

test("product unit migration updates exactly the 12 products and leaves order and stock data alone", async () => {
  const admin = await openAdminClient();
  await admin.query("BEGIN");
  try {
    const category = await fx.createCategory(admin, "unit-migration");
    const targetProducts = [];
    for (const [index, entry] of EXPECTED.entries()) {
      const product = await fx.createProduct(admin, {
        categoryId: category.id,
        name: `Unit migration ${entry.legacyId}`,
        priceMinor: 10000 + index
      });
      await admin.query(
        `UPDATE public.products
            SET legacy_id=$1, sale_unit='piece', package_label=$2, base_price_minor=$3
          WHERE id=$4`,
        [entry.legacyId, entry.packageLabel, 10000 + index, product.id]
      );
      await admin.query(
        `UPDATE public.product_variants
            SET unit_label='default', size_label=$1, price_minor=$2
          WHERE product_id=$3 AND is_default`,
        [entry.packageLabel, 10000 + index, product.id]
      );
      targetProducts.push({ ...product, entry, priceMinor: 10000 + index });
    }

    const control = await fx.createProduct(admin, {
      categoryId: category.id,
      name: "Unit migration control",
      priceMinor: 15555
    });
    await admin.query(
      "UPDATE public.products SET package_label='CONTROL', base_price_minor=15555 WHERE id=$1",
      [control.id]
    );
    await admin.query(
      "UPDATE public.product_variants SET unit_label='1 кг', size_label='CONTROL', price_minor=15555 WHERE product_id=$1 AND is_default",
      [control.id]
    );

    const stockProduct = targetProducts[0];
    const stock = await fx.ensureProductInventory(admin, stockProduct, { onHand: 7, reserved: 2, safetyStock: 1 });

    // Keep a historical order line snapshot; the migration must not rewrite it.
    const customer = await fx.createCustomer(admin, { label: "unit-migration" });
    const snapshot = await admin.query(
      "SELECT id, sku FROM public.product_variants WHERE product_id=$1 AND is_default",
      [stockProduct.id]
    );
    const historical = await admin.query(
      `INSERT INTO public.orders(store_id, order_number, customer_id, status, payment_status,
          fulfillment_type, locale, currency, subtotal_minor, delivery_minor, total_minor,
          item_count, customer_name, customer_phone, idempotency_key)
       VALUES ($1, $2, $3, 'cancelled', 'unpaid', 'pickup', 'ru', 'KZT', 1000, 0, 1000,
          1, $4, $5, $6)
       RETURNING id`,
      [fx.STORE_ID, fx.uid("historical-order"), customer.id, customer.name, customer.phone, fx.uid("historical-idem")]
    );
    await admin.query(
      `INSERT INTO public.order_items(store_id, order_id, line_no, product_id, variant_id, sku,
          name_ru, unit_label, quantity, unit_price_minor, line_subtotal_minor, line_discount_minor, line_total_minor)
       VALUES ($1, $2, 1, $3, $4, $5, 'Historical snapshot', '500 г', 1, 1000, 1000, 0, 1000)`,
      [fx.STORE_ID, historical.rows[0].id, stockProduct.id, snapshot.rows[0].id, snapshot.rows[0].sku]
    );

    const sql = fs.readFileSync(path.join(MIGRATIONS, FILE), "utf8");
    await admin.query(sql);

    const rows = (await admin.query(
      `SELECT p.legacy_id, p.sale_unit, p.package_label, p.base_price_minor,
              v.unit_label, v.size_label, v.price_minor
         FROM public.products p
         JOIN public.product_variants v ON v.product_id=p.id AND v.is_default
        WHERE p.store_id=$1 AND p.legacy_id = ANY($2::text[])
        ORDER BY p.legacy_id`,
      [fx.STORE_ID, EXPECTED.map((entry) => entry.legacyId)]
    )).rows;
    assert.equal(rows.length, 12);
    const byId = new Map(rows.map((row) => [row.legacy_id, row]));
    for (const [index, entry] of EXPECTED.entries()) {
      const row = byId.get(entry.legacyId);
      assert.ok(row, `missing ${entry.legacyId}`);
      assert.equal(row.sale_unit, entry.saleUnit);
      assert.equal(row.unit_label, entry.unitLabel);
      assert.equal(row.package_label, entry.packageLabel);
      assert.equal(row.size_label, entry.packageLabel);
      assert.equal(row.base_price_minor, String(10000 + index));
      assert.equal(row.price_minor, String(10000 + index));
    }

    const controlRow = (await admin.query(
      `SELECT p.sale_unit, p.package_label, v.unit_label, v.size_label
         FROM public.products p
         JOIN public.product_variants v ON v.product_id=p.id AND v.is_default
        WHERE p.id=$1`,
      [control.id]
    )).rows[0];
    assert.equal(controlRow.sale_unit, "piece");
    assert.equal(controlRow.package_label, "CONTROL");
    assert.equal(controlRow.unit_label, "1 кг");
    assert.equal(controlRow.size_label, "CONTROL");

    const inventory = (await admin.query(
      "SELECT on_hand, reserved, safety_stock FROM public.store_inventory WHERE store_id=$1 AND variant_id=$2",
      [fx.STORE_ID, stock.variantId]
    )).rows[0];
    assert.equal(inventory.on_hand, "7.000");
    assert.equal(inventory.reserved, "2.000");
    assert.equal(inventory.safety_stock, "1.000");

    const history = (await admin.query(
      "SELECT unit_label, quantity FROM public.order_items WHERE order_id=$1",
      [historical.rows[0].id]
    )).rows[0];
    assert.equal(history.unit_label, "500 г");
    assert.equal(history.quantity, "1.000");
  } finally {
    await admin.query("ROLLBACK").catch(() => {});
    await admin.end().catch(() => {});
  }
});
