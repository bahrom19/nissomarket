"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname, "..", "..", "js", "admin-bulk-price.js"), "utf8");
const window = {};
vm.runInNewContext(source, { window }, { filename: "js/admin-bulk-price.js" });
const { calculateNewPrice, evaluateProducts, validateSettings } = window.NissoBulkPrice;
const products = [
  { id: "one", price: 1290, oldPrice: 1500 },
  { id: "two", price: 99, oldPrice: null }
];

test("fixed price changes support increase, decrease and whole-tenge rounding", () => {
  assert.equal(calculateNewPrice(1290, { mode: "fixed", direction: "increase", amount: 100 }), 1390);
  assert.equal(calculateNewPrice(1290, { mode: "fixed", direction: "decrease", amount: 100 }), 1190);
  assert.equal(calculateNewPrice(1290, { mode: "fixed", direction: "increase", amount: 0.5 }), 1291);
});

test("percent price changes round to the nearest whole tenge", () => {
  assert.equal(calculateNewPrice(1290, { mode: "percent", direction: "increase", amount: 10 }), 1419);
  assert.equal(calculateNewPrice(100, { mode: "percent", direction: "decrease", amount: 10 }), 90);
  assert.equal(calculateNewPrice(99, { mode: "percent", direction: "increase", amount: 10 }), 109);
});

test("invalid amounts, directions and non-positive resulting prices are rejected", () => {
  assert.equal(validateSettings({ mode: "fixed", direction: "increase", amount: 0 }), false);
  assert.equal(validateSettings({ mode: "percent", direction: "decrease", amount: -5 }), false);
  assert.equal(calculateNewPrice(100, { mode: "fixed", direction: "decrease", amount: 100 }), null);
  assert.equal(calculateNewPrice(100, { mode: "fixed", direction: "decrease", amount: 150 }), null);
  assert.equal(calculateNewPrice(0, { mode: "percent", direction: "increase", amount: 10 }), null);
});

test("oldPrice conflicts are skipped and the old price is not changed", () => {
  const conflict = { id: "conflict", price: 1290, oldPrice: 1300 };
  const original = { ...conflict };
  const result = evaluateProducts([conflict], { mode: "fixed", direction: "increase", amount: 100 });
  assert.equal(result.valid.length, 0);
  assert.equal(result.skipped.length, 1);
  assert.equal(result.skipped[0].reason, "old_price_conflict");
  assert.equal(result.skipped[0].oldPrice, 1300);
  assert.equal(result.skipped[0].newPrice, 1390);
  assert.deepEqual(conflict, original);
});

test("only products with valid new prices are marked for update", () => {
  const result = evaluateProducts(products, { mode: "percent", direction: "increase", amount: 10 });
  assert.equal(result.total, 2);
  assert.equal(result.valid.length, 2);
  assert.equal(result.skipped.length, 0);
  assert.equal(result.valid[0].product.id, "one");
  assert.equal(result.valid[0].newPrice, 1419);
  assert.equal(result.valid[1].product.id, "two");
  assert.equal(result.valid[1].newPrice, 109);
});
