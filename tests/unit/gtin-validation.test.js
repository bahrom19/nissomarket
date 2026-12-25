"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { validateManifest, gtinValid, gtin13Valid } = require("../../scripts/catalog-import-lib");

const cases = [
  { format: "EAN-13", gtin: "4006381333931", valid: true },
  { format: "EAN-13", gtin: "5901234123457", valid: true },
  { format: "EAN-13", gtin: "4006381333932", valid: false },
  { format: "EAN-13", gtin: "5901234123458", valid: false },
  { format: "EAN-8", gtin: "96385074", valid: true },
  { format: "EAN-8", gtin: "73513537", valid: true },
  { format: "EAN-8", gtin: "96385075", valid: false },
  { format: "EAN-8", gtin: "73513538", valid: false },
  { format: "UPC-A", gtin: "036000291452", valid: true },
  { format: "UPC-A", gtin: "042100005264", valid: true },
  { format: "UPC-A", gtin: "036000291453", valid: false },
  { format: "UPC-A", gtin: "042100005265", valid: false },
  { format: "unsupported", gtin: "123", valid: false },
  { format: "unsupported", gtin: "12345678901234", valid: false },
  { format: "unsupported", gtin: "", valid: false },
  { format: "unsupported", gtin: "ABCDEFGHIJ", valid: false }
];

const pythonDriver = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("catalog_xlsx_to_json", sys.argv[1])
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
values = json.loads(sys.argv[2])
print(json.dumps([module.gtin_valid(value) for value in values]))
`;

function validItem(gtin) {
  return {
    importKey: "nsk-clean-0001",
    sourceRow: 2,
    name: "Тестовый товар",
    nameKz: "",
    category: "sweets",
    saleUnit: "package",
    price: "265.00",
    costPrice: "100.00",
    gtin,
    status: "draft"
  };
}

function validateOneGtin(gtin) {
  return validateManifest({
    format: "nissomarket-catalog-import",
    version: 1,
    source: { expectedCount: 1, excludedCount: 0 },
    excluded: [],
    items: [validItem(gtin)]
  }, { expectedCount: 1, excludedCount: 0, categories: ["sweets"] });
}

for (const item of cases) {
  const label = `${item.format} ${item.gtin || "(empty)"}`;
  test(`GTIN validation: ${label}`, () => {
    assert.equal(gtinValid(item.gtin), item.valid);
    assert.equal(gtin13Valid(item.gtin), item.format === "EAN-13" && item.valid);
  });
}

test("manifest validator recognizes valid EAN-13, EAN-8 and UPC-A values", () => {
  for (const item of cases.filter((entry) => entry.valid)) {
    const result = validateOneGtin(item.gtin);
    assert.equal(result.ok, true);
    assert.equal(result.warnings.invalidGtin, 0);
    assert.equal(result.warnings.invalidGtin13, 0);
  }
});

test("manifest validator counts invalid GTIN values regardless of supported format", () => {
  for (const item of cases.filter((entry) => entry.format !== "unsupported" && !entry.valid)) {
    const result = validateOneGtin(item.gtin);
    assert.equal(result.ok, true);
    assert.equal(result.warnings.invalidGtin, 1);
    assert.equal(result.warnings.invalidGtin13, 1);
  }
});

test("JS and Python GTIN validators agree on the same case set", () => {
  const scriptPath = path.join(__dirname, "..", "..", "scripts", "catalog-xlsx-to-json.py");
  const python = process.env.PYTHON || "python3";
  const run = spawnSync(python, ["-c", pythonDriver, scriptPath, JSON.stringify(cases.map((item) => item.gtin))], {
    encoding: "utf8"
  });
  assert.equal(run.error, undefined, run.error && run.error.message);
  assert.equal(run.status, 0, run.stderr);
  const pythonResults = JSON.parse(run.stdout.trim());
  assert.deepEqual(pythonResults, cases.map((item) => item.valid));
  assert.deepEqual(pythonResults, cases.map((item) => gtinValid(item.gtin)));
});
