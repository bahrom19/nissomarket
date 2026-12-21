"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");

const {
  normalizeStocktakeScope,
  normalizeStocktakeProductIds,
  normalizeStocktakeNote,
  normalizeStocktakeItemVersion,
  mapStocktakeError
} = require("../../stocktake-service");

test("stocktake scope accepts only all and selected", () => {
  assert.equal(normalizeStocktakeScope("all"), "all");
  assert.equal(normalizeStocktakeScope(" selected "), "selected");
  assert.throws(() => normalizeStocktakeScope("partial"), (error) => error.code === "INVALID_SCOPE");
  assert.throws(() => normalizeStocktakeScope(""), (error) => error.code === "INVALID_SCOPE");
});

test("stocktake product selection deduplicates and trims product ids", () => {
  assert.deepEqual(
    normalizeStocktakeProductIds([" p1 ", "p2", "p1", "", null, "p2"]),
    ["p1", "p2"]
  );
  assert.deepEqual(normalizeStocktakeProductIds(undefined), []);
  assert.throws(() => normalizeStocktakeProductIds("p1"), (error) => error.code === "INVALID_SELECTION");
  assert.throws(() => normalizeStocktakeProductIds(["x".repeat(201)]), (error) => error.code === "INVALID_SELECTION");
});

test("stocktake note is trimmed and length-limited", () => {
  assert.equal(normalizeStocktakeNote("  Planned count  "), "Planned count");
  assert.equal(normalizeStocktakeNote("   "), null);
  assert.throws(() => normalizeStocktakeNote("x".repeat(501)), (error) => error.code === "INVALID_NOTE");
});

test("stocktake item version requires a non-negative integer", () => {
  assert.equal(normalizeStocktakeItemVersion(0), 0);
  assert.equal(normalizeStocktakeItemVersion("3"), 3);
  assert.throws(() => normalizeStocktakeItemVersion(undefined), (error) => error.code === "INVALID_STOCKTAKE_ITEM_VERSION");
  assert.throws(() => normalizeStocktakeItemVersion(null), (error) => error.code === "INVALID_STOCKTAKE_ITEM_VERSION");
  assert.throws(() => normalizeStocktakeItemVersion(""), (error) => error.code === "INVALID_STOCKTAKE_ITEM_VERSION");
  assert.throws(() => normalizeStocktakeItemVersion(-1), (error) => error.code === "INVALID_STOCKTAKE_ITEM_VERSION");
  assert.throws(() => normalizeStocktakeItemVersion(1.5), (error) => error.code === "INVALID_STOCKTAKE_ITEM_VERSION");
});

test("stocktake operation errors map to API statuses", () => {
  const alreadyOpen = mapStocktakeError(Object.assign(new Error("STOCKTAKE_ALREADY_OPEN"), { code: "P0001" }));
  assert.equal(alreadyOpen.status, 409);
  assert.equal(alreadyOpen.code, "STOCKTAKE_ALREADY_OPEN");
  const closed = mapStocktakeError(Object.assign(new Error("STOCKTAKE_CLOSED"), { code: "P0001" }));
  assert.equal(closed.status, 409);
  const empty = mapStocktakeError(Object.assign(new Error("STOCKTAKE_EMPTY"), { code: "P0001" }));
  assert.equal(empty.status, 400);
  const foreign = mapStocktakeError(Object.assign(new Error("STOCKTAKE_PRODUCT_NOT_FOUND"), { code: "P0001" }));
  assert.equal(foreign.status, 404);
});


test("stocktake completion errors map with conflict details", () => {
  const incomplete = mapStocktakeError(Object.assign(new Error("STOCKTAKE_INCOMPLETE"), { code: "P0001" }));
  assert.equal(incomplete.status, 409);
  assert.equal(incomplete.code, "STOCKTAKE_INCOMPLETE");
  const cancelled = mapStocktakeError(Object.assign(new Error("STOCKTAKE_ALREADY_CANCELLED"), { code: "P0001" }));
  assert.equal(cancelled.status, 409);
  const below = mapStocktakeError(Object.assign(new Error("STOCKTAKE_BELOW_RESERVED"), { code: "P0001" }));
  assert.equal(below.status, 409);
  const conflict = mapStocktakeError(Object.assign(
    new Error("STOCKTAKE_VERSION_CONFLICT"),
    { code: "P0001", detail: JSON.stringify({ conflicts: [{ itemId: "item-1" }] }) }
  ));
  assert.equal(conflict.status, 409);
  assert.equal(conflict.code, "STOCKTAKE_VERSION_CONFLICT");
  assert.deepEqual(conflict.details, { conflicts: [{ itemId: "item-1" }] });
  const itemConflict = mapStocktakeError(Object.assign(
    new Error("STOCKTAKE_ITEM_VERSION_CONFLICT"),
    { code: "P0001", detail: JSON.stringify({ expectedVersion: 0, currentVersion: 1, currentActualOnHand: 8 }) }
  ));
  assert.equal(itemConflict.status, 409);
  assert.equal(itemConflict.code, "STOCKTAKE_ITEM_VERSION_CONFLICT");
  assert.deepEqual(itemConflict.details, { expectedVersion: 0, currentVersion: 1, currentActualOnHand: 8 });
});
