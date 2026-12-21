"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");

const { slugifyProductId } = require("../../product-service");

test("product IDs transliterate Russian names", () => {
  assert.equal(slugifyProductId("Томаты «Черри»"), "tomaty-cherri");
  assert.equal(slugifyProductId("Молоко Фермерское"), "moloko-fermerskoe");
});

test("product IDs transliterate Cyrillic-only and Kazakh names", () => {
  assert.equal(slugifyProductId("Хлеб"), "khleb");
  assert.equal(slugifyProductId("Қызанақ"), "qyzanaq");
  assert.equal(slugifyProductId("Әсем Ұн"), "asem-un");
});

test("product IDs remove quotes, punctuation and repeated spaces", () => {
  assert.equal(slugifyProductId("  Товар!!! с   пробелами  "), "tovar-s-probelami");
  assert.equal(slugifyProductId("Молоко «Фермерское» — 1 л!!!"), "moloko-fermerskoe-1-l");
});

test("product IDs keep Latin text and normalize Latin accents", () => {
  assert.equal(slugifyProductId("Apple Juice 1L"), "apple-juice-1l");
  assert.equal(slugifyProductId("Café Crème"), "cafe-creme");
});

test("product IDs have a safe fallback and stay within the 120 character limit", () => {
  assert.equal(slugifyProductId("😀 !!!"), "product");
  const longName = "Томаты ".repeat(40);
  const value = slugifyProductId(longName);
  assert.ok(value.length > 0 && value.length <= 120);
  assert.match(value, /^[a-z0-9-]+$/);
});
