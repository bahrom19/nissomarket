"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const {
  KNOWN_LEGACY_UNITS,
  preflightLegacyUnits
} = require("../../scripts/legacy-unit-mapping");

function knownProduct(id, overrides = {}) {
  return { id, name: id, category: "test", price: 100, image: "assets/img/test.jpg", ...overrides };
}

test("known legacy products without unit fields receive only the explicit legacy mapping", () => {
  const products = Object.keys(KNOWN_LEGACY_UNITS).map((id) => knownProduct(id));
  const result = preflightLegacyUnits(products);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(result.items.length, 12);
  for (const item of result.items) {
    assert.match(item.source, /^legacy-map$/);
    assert.deepEqual(
      { saleUnit: item.saleUnit, unitLabel: item.unitLabel },
      KNOWN_LEGACY_UNITS[item.id]
    );
  }
  assert.deepEqual(result.errors, []);
});

test("legacy products with a complete explicit mapping are accepted, including a new product", () => {
  const products = Object.keys(KNOWN_LEGACY_UNITS).map((id) => knownProduct(id, {
    saleUnit: KNOWN_LEGACY_UNITS[id].saleUnit,
    unitLabel: KNOWN_LEGACY_UNITS[id].unitLabel
  }));
  products.push(knownProduct("legacy-new-product", { saleUnit: "piece", unitLabel: "шт" }));
  const result = preflightLegacyUnits(products);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  const added = result.items.find((item) => item.id === "legacy-new-product");
  assert.ok(added);
  assert.equal(added.source, "explicit");
  assert.equal(added.saleUnit, "piece");
  assert.equal(added.unitLabel, "шт");
});

test("all legacy products without known or explicit mapping are listed before import", () => {
  const products = [
    knownProduct("avocado-hass"),
    knownProduct("legacy-unknown-one"),
    knownProduct("legacy-unknown-two")
  ];
  const result = preflightLegacyUnits(products);
  assert.equal(result.ok, false);
  assert.deepEqual(result.errors.map((error) => error.id), ["legacy-unknown-one", "legacy-unknown-two"]);
  assert.ok(result.errors.every((error) => error.code === "LEGACY_UNIT_MAPPING_MISSING"));
  assert.equal(result.items.length, 1);
});

test("partial, invalid or mismatched unit fields are rejected without fallback", () => {
  const cases = [
    {
      product: knownProduct("avocado-hass", { saleUnit: "piece" }),
      code: "LEGACY_UNIT_PAIR_INCOMPLETE"
    },
    {
      product: knownProduct("bananas", { saleUnit: "kilogram", unitLabel: "шт" }),
      code: "LEGACY_UNIT_LABEL_MISMATCH"
    },
    {
      product: knownProduct("milk-farm", { saleUnit: "bottle", unitLabel: "шт" }),
      code: "LEGACY_SALE_UNIT_INVALID"
    },
    {
      product: knownProduct("tea-black", { saleUnit: "package", unitLabel: "default" }),
      code: "LEGACY_UNIT_LABEL_INVALID"
    },
    {
      product: knownProduct("juice-orange", { unitLabel: "шт" }),
      code: "LEGACY_UNIT_PAIR_INCOMPLETE"
    }
  ];
  for (const entry of cases) {
    const result = preflightLegacyUnits([entry.product]);
    assert.equal(result.ok, false);
    assert.deepEqual(result.errors.map((error) => error.code), [entry.code], JSON.stringify(result.errors));
    assert.equal(result.items.length, 0);
  }
});

test("legacy CLI preflight aborts before it can import any product from a partial dataset", () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "nissomarket-legacy-preflight-"));
  try {
    const file = path.join(temp, "legacy.json");
    fs.writeFileSync(file, JSON.stringify([
      knownProduct("avocado-hass"),
      knownProduct("legacy-unknown")
    ]));
    const result = spawnSync(process.execPath, [
      path.resolve(__dirname, "../../scripts/import-legacy-products.js")
    ], {
      env: { ...process.env, LEGACY_PRODUCTS: file, LEGACY_ROOT: temp },
      encoding: "utf8"
    });
    assert.equal(result.status, 1, JSON.stringify({ stdout: result.stdout, stderr: result.stderr }));
    assert.match(result.stdout, /legacy_import_preflight_failed/);
    assert.match(result.stdout, /legacy-unknown/);
    assert.doesNotMatch(result.stdout, /"imported":/);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test("the explicit legacy unit map matches the approved 12-product classification", () => {
  assert.deepEqual(KNOWN_LEGACY_UNITS, {
    "avocado-hass": { saleUnit: "piece", unitLabel: "шт" },
    "bananas": { saleUnit: "kilogram", unitLabel: "кг" },
    "juice-orange": { saleUnit: "piece", unitLabel: "шт" },
    "milk-farm": { saleUnit: "piece", unitLabel: "шт" },
    "coffee-beans": { saleUnit: "package", unitLabel: "упаковка" },
    "honey-herbs": { saleUnit: "package", unitLabel: "упаковка" },
    "pasta-durum": { saleUnit: "package", unitLabel: "упаковка" },
    "cheese-gouda": { saleUnit: "package", unitLabel: "упаковка" },
    "tomatoes-cherry": { saleUnit: "package", unitLabel: "упаковка" },
    "bread-sourdough": { saleUnit: "package", unitLabel: "упаковка" },
    "tea-black": { saleUnit: "package", unitLabel: "упаковка" },
    "eggs-c1": { saleUnit: "package", unitLabel: "упаковка" }
  });
});
