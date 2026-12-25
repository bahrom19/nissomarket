"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  moneyToMinor,
  normalizeGtin,
  normalizeCostPrice,
  normalizeInput
} = require("../../product-service");
const { validateManifest } = require("../../scripts/catalog-import-lib");

function validItem(overrides = {}) {
  return {
    importKey: "nsk-clean-0001",
    sourceRow: 2,
    name: "Тестовый товар",
    nameKz: "",
    category: "sweets",
    saleUnit: "package",
    price: "265.00",
    costPrice: "100.00",
    gtin: "123",
    status: "draft",
    ...overrides
  };
}

function validManifest(overrides = {}) {
  return {
    format: "nissomarket-catalog-import",
    version: 1,
    source: { expectedCount: 1, excludedCount: 0 },
    excluded: [],
    items: [validItem()],
    ...overrides
  };
}

test("money conversion is exact for purchase/retail values and rejects over-precision", () => {
  assert.equal(moneyToMinor("265.00"), 26500);
  assert.equal(moneyToMinor("46227817.00"), 4622781700);
  assert.equal(moneyToMinor("0.01"), 1);
  assert.equal(moneyToMinor("0"), 0);
  assert.equal(moneyToMinor(1.15), 115);
  assert.throws(() => moneyToMinor("1.005"), /Некорректная цена/);
  assert.throws(() => moneyToMinor("1,15"), /Некорректная цена/);
  assert.throws(() => moneyToMinor("-1.00"), /Некорректная цена/);
});

test("GTIN is stored as raw text and never normalized", () => {
  assert.equal(normalizeGtin("000123"), "000123");
  assert.equal(normalizeGtin("ПРОВЕРИТЬ"), "ПРОВЕРИТЬ");
  assert.equal(normalizeGtin(""), null);
  assert.equal(normalizeGtin(undefined), undefined);
  assert.equal(normalizeCostPrice("265"), 26500);
  assert.equal(normalizeCostPrice(""), null);
  assert.equal(normalizeCostPrice(undefined), undefined);
});

test("product input maps flat GTIN/cost fields to the default variant and keeps oldPrice separate", () => {
  const input = normalizeInput({
    name: "Тестовый товар",
    category: "sweets",
    saleUnit: "package",
    price: "265.00",
    oldPrice: "300.00",
    costPrice: "100.00",
    gtin: "000123",
    status: "draft"
  });
  assert.equal(input.gtin, "000123");
  assert.equal(input.costPriceMinor, 10000);
  assert.equal(input.priceMinor, 26500);
  assert.equal(input.oldPriceMinor, 30000);
  assert.equal(input.status, "draft");
});

test("manifest validation accepts the reviewed draft-only shape and warns about invalid GTIN", () => {
  const result = validateManifest(validManifest(), {
    expectedCount: 1,
    excludedCount: 0,
    categories: ["sweets"]
  });
  assert.equal(result.ok, true);
  assert.equal(result.errors.length, 0);
  assert.equal(result.warnings.invalidGtin13, 1);
  assert.equal(result.counts.items, 1);
});

test("manifest validation rejects non-draft, image fields, duplicate keys and wrong count", () => {
  const result = validateManifest(validManifest({
    items: [
      validItem({ status: "active" }),
      validItem({ importKey: "nsk-clean-0001", price: "1.00", gtin: "123", image: "assets/img/x.jpg" })
    ]
  }), { expectedCount: 2, excludedCount: 0, categories: ["sweets"] });
  assert.equal(result.ok, false);
  const codes = new Set(result.errors.map((error) => error.code));
  assert.ok(codes.has("STATUS_NOT_DRAFT"));
  assert.ok(codes.has("IMPORT_KEY_DUPLICATE"));
  assert.ok(codes.has("FORBIDDEN_FIELD"));
});

test("manifest validation rejects unknown units/categories and excluded overlap", () => {
  const result = validateManifest(validManifest({
    source: { expectedCount: 1, excludedCount: 1 },
    excluded: [{ name: "Тестовый товар", gtin: "123" }],
    items: [validItem({ saleUnit: "ПРОВЕРИТЬ", category: "unknown" })]
  }), { expectedCount: 1, excludedCount: 1, categories: ["sweets"] });
  assert.equal(result.ok, false);
  const codes = new Set(result.errors.map((error) => error.code));
  assert.ok(codes.has("SALE_UNIT_INVALID"));
  assert.ok(codes.has("CATEGORY_UNKNOWN"));
  assert.ok(codes.has("EXCLUDED_ITEM_PRESENT"));
});
