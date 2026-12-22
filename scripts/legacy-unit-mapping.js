"use strict";

/*
 * Explicit unit mapping for known legacy products.
 *
 * Legacy JSON may omit saleUnit/unitLabel for the original 12 products. Those
 * values are supplied only by this deliberate map. Unknown products must carry
 * both fields explicitly; there is no piece/default fallback.
 */
const SALE_UNIT_LABELS = Object.freeze({
  piece: "шт",
  kilogram: "кг",
  litre: "л",
  package: "упаковка"
});

const KNOWN_LEGACY_UNITS = Object.freeze({
  "avocado-hass": Object.freeze({ saleUnit: "piece", unitLabel: "шт" }),
  "bananas": Object.freeze({ saleUnit: "kilogram", unitLabel: "кг" }),
  "juice-orange": Object.freeze({ saleUnit: "piece", unitLabel: "шт" }),
  "milk-farm": Object.freeze({ saleUnit: "piece", unitLabel: "шт" }),
  "coffee-beans": Object.freeze({ saleUnit: "package", unitLabel: "упаковка" }),
  "honey-herbs": Object.freeze({ saleUnit: "package", unitLabel: "упаковка" }),
  "pasta-durum": Object.freeze({ saleUnit: "package", unitLabel: "упаковка" }),
  "cheese-gouda": Object.freeze({ saleUnit: "package", unitLabel: "упаковка" }),
  "tomatoes-cherry": Object.freeze({ saleUnit: "package", unitLabel: "упаковка" }),
  "bread-sourdough": Object.freeze({ saleUnit: "package", unitLabel: "упаковка" }),
  "tea-black": Object.freeze({ saleUnit: "package", unitLabel: "упаковка" }),
  "eggs-c1": Object.freeze({ saleUnit: "package", unitLabel: "упаковка" })
});

const UNIT_LABEL_VALUES = Object.freeze(Object.values(SALE_UNIT_LABELS));

function hasOwn(value, key) {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function sourceText(value) {
  return typeof value === "string" ? value.trim() : "";
}

function preflightLegacyUnits(products) {
  if (!Array.isArray(products)) {
    return {
      ok: false,
      total: 0,
      items: [],
      errors: [{
        index: null,
        id: null,
        code: "LEGACY_PRODUCTS_NOT_ARRAY",
        message: "Legacy products payload must be an array"
      }]
    };
  }

  const items = [];
  const errors = [];
  const seen = new Set();

  products.forEach((product, index) => {
    const id = product && typeof product.id === "string" ? product.id.trim() : "";
    if (!id) {
      errors.push({ index, id: null, code: "LEGACY_PRODUCT_ID_MISSING", message: "Legacy product id is required" });
      return;
    }
    if (seen.has(id)) {
      errors.push({ index, id, code: "LEGACY_PRODUCT_ID_DUPLICATE", message: "Legacy product id is duplicated" });
      return;
    }
    seen.add(id);

    const hasSaleUnit = hasOwn(product, "saleUnit") || hasOwn(product, "sale_unit");
    const hasUnitLabel = hasOwn(product, "unitLabel") || hasOwn(product, "unit_label");
    const rawSaleUnit = hasOwn(product, "saleUnit") ? product.saleUnit : product.sale_unit;
    const rawUnitLabel = hasOwn(product, "unitLabel") ? product.unitLabel : product.unit_label;
    const known = hasOwn(KNOWN_LEGACY_UNITS, id) ? KNOWN_LEGACY_UNITS[id] : null;

    let saleUnit;
    let unitLabel;
    let source;

    if (hasSaleUnit || hasUnitLabel) {
      const explicitSaleUnit = sourceText(rawSaleUnit).toLowerCase();
      const explicitUnitLabel = sourceText(rawUnitLabel);
      if (!explicitSaleUnit || !explicitUnitLabel) {
        errors.push({
          index,
          id,
          code: "LEGACY_UNIT_PAIR_INCOMPLETE",
          message: "Both saleUnit and unitLabel are required when either field is present"
        });
        return;
      }
      saleUnit = explicitSaleUnit;
      unitLabel = explicitUnitLabel;
      source = "explicit";
    } else if (known) {
      saleUnit = known.saleUnit;
      unitLabel = known.unitLabel;
      source = "legacy-map";
    } else {
      errors.push({
        index,
        id,
        code: "LEGACY_UNIT_MAPPING_MISSING",
        message: "No explicit unit mapping for this legacy product"
      });
      return;
    }

    if (!hasOwn(SALE_UNIT_LABELS, saleUnit)) {
      errors.push({ index, id, code: "LEGACY_SALE_UNIT_INVALID", message: "Unsupported legacy saleUnit" });
      return;
    }
    if (!UNIT_LABEL_VALUES.includes(unitLabel)) {
      errors.push({ index, id, code: "LEGACY_UNIT_LABEL_INVALID", message: "Unsupported legacy unitLabel" });
      return;
    }
    if (SALE_UNIT_LABELS[saleUnit] !== unitLabel) {
      errors.push({
        index,
        id,
        code: "LEGACY_UNIT_LABEL_MISMATCH",
        message: "Legacy unitLabel does not match saleUnit"
      });
      return;
    }

    items.push({ index, id, saleUnit, unitLabel, source });
  });

  return { ok: errors.length === 0, total: products.length, items, errors };
}

module.exports = {
  SALE_UNIT_LABELS,
  KNOWN_LEGACY_UNITS,
  preflightLegacyUnits
};
