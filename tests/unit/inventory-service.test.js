"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");

const {
  calculateAvailable,
  normalizeInventoryQuantity,
  normalizeInventoryActualOnHand,
  normalizeInventoryReason,
  normalizeInventoryOperationReason,
  normalizeExpectedVersion,
  normalizeIdempotencyKey,
  mapInventoryOperationError
} = require("../../inventory-service");

test("inventory available uses onHand minus reserved minus safetyStock", () => {
  assert.equal(calculateAvailable(12.345, 2.1, 1.2), 9.045);
  assert.equal(calculateAvailable(5, 2, 5), -2);
  assert.equal(calculateAvailable(1.1, 0.2, 0.1), 0.8);
});

test("inventory available is unavailable when stock data is absent", () => {
  assert.equal(calculateAvailable(null, 0, 0), null);
  assert.equal(calculateAvailable(0, null, 0), null);
  assert.equal(calculateAvailable(0, 0, undefined), null);
  assert.equal(calculateAvailable(Number.NaN, 0, 0), null);
});


test("receipt quantity validation accepts positive three-decimal values", () => {
  assert.equal(normalizeInventoryQuantity(5), "5");
  assert.equal(normalizeInventoryQuantity("0.001"), "0.001");
  assert.equal(normalizeInventoryQuantity(".5"), "0.5");
  assert.equal(normalizeInventoryQuantity("12.345"), "12.345");
  for (const value of [0, -1, "1.2345", "1e3", "1,5", "", null, "abc", "100000000000"]) {
    assert.throws(() => normalizeInventoryQuantity(value), (error) => error.code === "INVALID_QUANTITY");
  }
});

test("receipt idempotency, reason and expected version validation is strict", () => {
  assert.equal(normalizeExpectedVersion(undefined), null);
  assert.equal(normalizeExpectedVersion(0), 0);
  assert.equal(normalizeExpectedVersion("3"), 3);
  assert.throws(() => normalizeExpectedVersion(-1), (error) => error.code === "INVALID_EXPECTED_VERSION");
  assert.throws(() => normalizeExpectedVersion(1.5), (error) => error.code === "INVALID_EXPECTED_VERSION");

  assert.equal(normalizeIdempotencyKey(" receipt-key "), "receipt-key");
  assert.throws(() => normalizeIdempotencyKey(""), (error) => error.code === "INVALID_IDEMPOTENCY_KEY");
  assert.throws(() => normalizeIdempotencyKey("x".repeat(201)), (error) => error.code === "INVALID_IDEMPOTENCY_KEY");

  assert.equal(normalizeInventoryReason("  Supplier  "), "Supplier");
  assert.equal(normalizeInventoryReason("   "), null);
  assert.throws(() => normalizeInventoryReason("x".repeat(501)), (error) => error.code === "INVALID_REASON");

  const conflict = mapInventoryOperationError(Object.assign(new Error("IDEMPOTENCY_KEY_CONFLICT"), { code: "P0001" }));
  assert.equal(conflict.status, 409);
  assert.equal(conflict.code, "IDEMPOTENCY_KEY_CONFLICT");
});


test("waste reason is mandatory while receipt reason remains optional", () => {
  assert.equal(normalizeInventoryOperationReason("receipt", ""), null);
  assert.equal(normalizeInventoryOperationReason("receipt", "Supplier"), "Supplier");
  assert.equal(normalizeInventoryOperationReason("waste", "  Expired goods  "), "Expired goods");
  assert.throws(() => normalizeInventoryOperationReason("waste", "   "), (error) => error.code === "REASON_REQUIRED");
  assert.throws(() => normalizeInventoryOperationReason("waste", null), (error) => error.code === "REASON_REQUIRED");

  const insufficient = mapInventoryOperationError(Object.assign(new Error("INSUFFICIENT_STOCK"), { code: "P0001" }));
  assert.equal(insufficient.status, 409);
  assert.equal(insufficient.code, "INSUFFICIENT_STOCK");
  const missing = mapInventoryOperationError(Object.assign(new Error("INVENTORY_NOT_FOUND"), { code: "P0001" }));
  assert.equal(missing.status, 404);
  assert.equal(missing.code, "INVENTORY_NOT_FOUND");
});


test("adjustment actualOnHand accepts zero and rejects invalid values", () => {
  assert.equal(normalizeInventoryActualOnHand(0), "0");
  assert.equal(normalizeInventoryActualOnHand("0.000"), "0.000");
  assert.equal(normalizeInventoryActualOnHand("8.5"), "8.5");
  assert.equal(normalizeInventoryActualOnHand(".5"), "0.5");
  for (const value of [-1, "-0.001", "1.2345", "1e2", "abc", "", null, "100000000000"]) {
    assert.throws(() => normalizeInventoryActualOnHand(value), (error) => error.code === "INVALID_ACTUAL_ON_HAND");
  }
});

test("adjustment reason, reserved/no-op errors and replay map correctly", () => {
  assert.equal(normalizeInventoryOperationReason("adjustment", "  Stocktake  "), "Stocktake");
  assert.throws(() => normalizeInventoryOperationReason("adjustment", "   "), (error) => error.code === "REASON_REQUIRED");
  const below = mapInventoryOperationError(Object.assign(new Error("INVENTORY_BELOW_RESERVED"), { code: "P0001" }));
  assert.equal(below.status, 409);
  assert.equal(below.code, "INVENTORY_BELOW_RESERVED");
  const noChange = mapInventoryOperationError(Object.assign(new Error("NO_STOCK_CHANGE"), { code: "P0001" }));
  assert.equal(noChange.status, 400);
  assert.equal(noChange.code, "NO_STOCK_CHANGE");
  const versionRequired = mapInventoryOperationError(Object.assign(new Error("EXPECTED_VERSION_REQUIRED"), { code: "P0001" }));
  assert.equal(versionRequired.status, 400);
});
