"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname, "..", "..", "js", "admin-bulk-status.js"), "utf8");
const window = {};
vm.runInNewContext(source, { window }, { filename: "js/admin-bulk-status.js" });
const { evaluateProducts } = window.NissoBulkStatus;

const matrix = {
  activate: {
    active: ["skipped", "already_target"],
    draft: ["valid"],
    archived: ["skipped", "requires_restore"]
  },
  draft: {
    active: ["valid"],
    draft: ["skipped", "already_target"],
    archived: ["skipped", "requires_restore"]
  },
  archive: {
    active: ["valid"],
    draft: ["valid"],
    archived: ["skipped", "already_target"]
  },
  "restore-active": {
    active: ["skipped", "already_target"],
    draft: ["skipped", "not_archived"],
    archived: ["valid"]
  },
  "restore-draft": {
    active: ["skipped", "not_archived"],
    draft: ["skipped", "already_target"],
    archived: ["valid"]
  }
};

test("bulk status matrix allows only the audited transitions and explains skips", () => {
  for (const [action, expectations] of Object.entries(matrix)) {
    for (const [status, expected] of Object.entries(expectations)) {
      const product = { id: `${action}-${status}`, name: `Synthetic ${status}`, status };
      const result = evaluateProducts([product], action);
      assert.equal(result.settingsError, false);
      if (expected[0] === "valid") {
        assert.equal(result.valid.length, 1, `${action}:${status}`);
        assert.equal(result.skipped.length, 0, `${action}:${status}`);
        assert.equal(result.valid[0].currentStatus, status);
        assert.equal(result.valid[0].newStatus, action === "draft" || action === "restore-draft" ? "draft" : action === "archive" ? "archived" : "active");
      } else {
        assert.equal(result.valid.length, 0, `${action}:${status}`);
        assert.equal(result.skipped.length, 1, `${action}:${status}`);
        assert.equal(result.skipped[0].reason, expected[1], `${action}:${status}`);
        assert.equal(result.skipped[0].newStatus, action === "draft" || action === "restore-draft" ? "draft" : action === "archive" ? "archived" : "active");
      }
    }
  }
});

test("bulk status archived products require an explicit restore action", () => {
  const archived = { id: "archived", name: "Archived product", status: "archived" };
  const activate = evaluateProducts([archived], "activate");
  const draft = evaluateProducts([archived], "draft");
  assert.equal(activate.valid.length, 0);
  assert.equal(activate.skipped[0].reason, "requires_restore");
  assert.equal(draft.valid.length, 0);
  assert.equal(draft.skipped[0].reason, "requires_restore");
  assert.equal(evaluateProducts([archived], "restore-active").valid[0].newStatus, "active");
  assert.equal(evaluateProducts([archived], "restore-draft").valid[0].newStatus, "draft");
});

test("bulk status requires an action and preserves selected total", () => {
  const products = [
    { id: "a", status: "active" },
    { id: "b", status: "draft" },
    { id: "c", status: "archived" }
  ];
  const empty = evaluateProducts(products, "");
  assert.equal(empty.settingsError, true);
  assert.equal(empty.total, 3);
  assert.equal(empty.valid.length, 0);
  assert.equal(empty.skipped.length, 0);

  const invalid = evaluateProducts(products, "unknown-action");
  assert.equal(invalid.settingsError, true);
  assert.equal(invalid.total, 3);
});
