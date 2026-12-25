"use strict";

const { moneyToMinor, SALE_UNIT_LABELS } = require("../product-service");

const IMPORT_KEY_RE = /^nsk-clean-\d{4}$/;
const FORBIDDEN_KEYS = [
  "image", "images", "initialStock", "safetyStock", "stock", "onHand",
  "inventory", "reserve", "reserved"
];
const EXPECTED_COUNT = 1096;
const EXPECTED_EXCLUDED = 15;

function hasOwn(value, key) {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function gtinValid(value) {
  if (typeof value !== "string" || !/^\d+$/.test(value)) return false;
  const length = value.length;
  if (length !== 8 && length !== 12 && length !== 13) return false;
  const digits = [...value].map(Number);
  const bodyLength = length - 1;
  const total = digits.slice(0, bodyLength).reduce((sum, digit, index) => {
    // GS1 weights are 3,1 alternating from the rightmost digit of the body.
    const weight = (bodyLength - 1 - index) % 2 === 0 ? 3 : 1;
    return sum + digit * weight;
  }, 0);
  return (10 - total % 10) % 10 === digits[length - 1];
}

function gtin13Valid(value) {
  return typeof value === "string" && /^\d{13}$/.test(value) && gtinValid(value);
}

function validateManifest(manifest, options = {}) {
  const expectedCount = options.expectedCount === undefined ? EXPECTED_COUNT : Number(options.expectedCount);
  const expectedExcluded = options.excludedCount === undefined ? EXPECTED_EXCLUDED : Number(options.excludedCount);
  const errors = [];
  const warnings = {
    invalidGtin: 0,
    // Legacy warning key retained for existing report consumers.
    invalidGtin13: 0,
    duplicateGtin: 0,
    costZero: 0,
    costAboveRetail: 0,
    duplicateNames: 0
  };
  const addError = (index, importKey, code, message) => {
    errors.push({ index, importKey, code, message });
  };

  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    return { ok: false, errors: [{ index: null, importKey: null, code: "MANIFEST_INVALID", message: "Manifest must be a JSON object" }], warnings, counts: {} };
  }
  if (!Array.isArray(manifest.items)) {
    addError(null, null, "ITEMS_MISSING", "Manifest must contain an items array");
    return { ok: false, errors, warnings, counts: {} };
  }
  if (manifest.items.length !== expectedCount) {
    addError(null, null, "COUNT_MISMATCH", `Expected ${expectedCount} items, got ${manifest.items.length}`);
  }
  const declaredExpected = manifest.source && manifest.source.expectedCount;
  if (declaredExpected !== undefined && Number(declaredExpected) !== expectedCount) {
    addError(null, null, "DECLARED_COUNT_MISMATCH", `Manifest source.expectedCount must be ${expectedCount}`);
  }

  const excluded = Array.isArray(manifest.excluded) ? manifest.excluded : [];
  if (excluded.length !== expectedExcluded) {
    addError(null, null, "EXCLUDED_COUNT_MISMATCH", `Expected ${expectedExcluded} excluded rows, got ${excluded.length}`);
  }
  const declaredExcluded = manifest.source && manifest.source.excludedCount;
  if (declaredExcluded !== undefined && Number(declaredExcluded) !== expectedExcluded) {
    addError(null, null, "DECLARED_EXCLUDED_COUNT_MISMATCH", `Manifest source.excludedCount must be ${expectedExcluded}`);
  }

  const categories = options.categories ? new Set(options.categories) : null;
  const seenKeys = new Set();
  const seenNames = new Set();
  const seenGtins = new Set();
  const excludedKeys = new Set(excluded.map((row) => `${row && row.name}\u0000${row && row.gtin}`));

  manifest.items.forEach((item, index) => {
    const label = `item ${index + 1}`;
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      addError(index, null, "ITEM_INVALID", `${label}: item must be an object`);
      return;
    }
    const importKey = item.importKey;
    if (!isNonEmptyString(importKey) || !IMPORT_KEY_RE.test(importKey)) {
      addError(index, importKey, "IMPORT_KEY_INVALID", `${label}: importKey must match ${IMPORT_KEY_RE}`);
    } else if (seenKeys.has(importKey)) {
      addError(index, importKey, "IMPORT_KEY_DUPLICATE", `${label}: duplicate importKey`);
    } else {
      seenKeys.add(importKey);
    }
    if (!Number.isInteger(item.sourceRow) || item.sourceRow < 2) {
      addError(index, importKey, "SOURCE_ROW_INVALID", `${label}: sourceRow must be an Excel row number >= 2`);
    }
    if (!isNonEmptyString(item.name)) {
      addError(index, importKey, "NAME_REQUIRED", `${label}: name is required`);
    } else if (item.name.length > 200) {
      addError(index, importKey, "NAME_TOO_LONG", `${label}: name exceeds 200 characters`);
    }
    if (hasOwn(item, "nameKz") && item.nameKz !== null && typeof item.nameKz !== "string") {
      addError(index, importKey, "NAME_KZ_INVALID", `${label}: nameKz must be a string`);
    }
    if (!isNonEmptyString(item.category)) {
      addError(index, importKey, "CATEGORY_REQUIRED", `${label}: category is required`);
    } else if (categories && !categories.has(item.category)) {
      addError(index, importKey, "CATEGORY_UNKNOWN", `${label}: unknown category ${item.category}`);
    }
    if (!hasOwn(SALE_UNIT_LABELS, item.saleUnit)) {
      addError(index, importKey, "SALE_UNIT_INVALID", `${label}: invalid saleUnit ${item.saleUnit}`);
    }
    if (item.status !== "draft") {
      addError(index, importKey, "STATUS_NOT_DRAFT", `${label}: status must be draft`);
    }
    let priceMinor = null;
    if (typeof item.price !== "string" && typeof item.price !== "number") {
      addError(index, importKey, "PRICE_INVALID", `${label}: price is required`);
    } else {
      try {
        priceMinor = moneyToMinor(item.price);
      } catch (error) {
        addError(index, importKey, "PRICE_INVALID", `${label}: ${error.message}`);
      }
    }
    if (typeof item.costPrice !== "string" && typeof item.costPrice !== "number") {
      addError(index, importKey, "COST_PRICE_INVALID", `${label}: costPrice is required`);
    } else {
      try {
        const costMinor = moneyToMinor(item.costPrice);
        if (costMinor === 0) warnings.costZero += 1;
        if (priceMinor !== null && costMinor > priceMinor) warnings.costAboveRetail += 1;
      } catch (error) {
        addError(index, importKey, "COST_PRICE_INVALID", `${label}: ${error.message}`);
      }
    }
    if (typeof item.gtin !== "string") {
      addError(index, importKey, "GTIN_NOT_STRING", `${label}: gtin must be preserved as a string`);
    } else {
      if (!gtinValid(item.gtin)) {
        warnings.invalidGtin += 1;
        warnings.invalidGtin13 += 1;
      }
      if (seenGtins.has(item.gtin)) warnings.duplicateGtin += 1;
      seenGtins.add(item.gtin);
    }
    for (const forbidden of FORBIDDEN_KEYS) {
      if (hasOwn(item, forbidden)) {
        addError(index, importKey, "FORBIDDEN_FIELD", `${label}: product-only import must not contain ${forbidden}`);
      }
    }
    if (isNonEmptyString(item.name)) {
      const normalizedName = item.name.trim().toLocaleLowerCase();
      if (seenNames.has(normalizedName)) warnings.duplicateNames += 1;
      seenNames.add(normalizedName);
    }
    if (typeof item.gtin === "string" && excludedKeys.has(`${item.name}\u0000${item.gtin}`)) {
      addError(index, importKey, "EXCLUDED_ITEM_PRESENT", `${label}: item is listed in excluded rows`);
    }
  });

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    counts: {
      items: manifest.items.length,
      excluded: excluded.length,
      expected: expectedCount,
      expectedExcluded
    }
  };
}

module.exports = { validateManifest, gtinValid, gtin13Valid, EXPECTED_COUNT, EXPECTED_EXCLUDED };
