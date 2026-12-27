"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { MIN_PASSWORD_LENGTH, validatePasswordChange } = require("../../js/admin-password.js");

const root = path.join(__dirname, "..", "..");
const html = fs.readFileSync(path.join(root, "admin-password.html"), "utf8");
const script = fs.readFileSync(path.join(root, "js", "admin-password.js"), "utf8");
const adminHtml = fs.readFileSync(path.join(root, "admin.html"), "utf8");

const currentPassword = "synthetic-current-password-" + "x".repeat(8);
const newPassword = "synthetic-new-password-" + "y".repeat(8);

test("admin password policy enforces 16 characters and matching confirmation", () => {
  assert.equal(MIN_PASSWORD_LENGTH, 16);
  const valid = validatePasswordChange({
    currentPassword,
    newPassword,
    confirmPassword: newPassword
  });
  assert.deepEqual(valid, { ok: true, field: null, code: null, message: null });
});

test("admin password policy rejects missing current, short, unchanged and mismatched values", () => {
  const missing = validatePasswordChange({ currentPassword: "", newPassword, confirmPassword: newPassword });
  assert.equal(missing.ok, false);
  assert.equal(missing.field, "currentPassword");
  assert.equal(missing.code, "CURRENT_REQUIRED");

  const tooShort = validatePasswordChange({
    currentPassword,
    newPassword: newPassword.slice(0, 15),
    confirmPassword: newPassword.slice(0, 15)
  });
  assert.equal(tooShort.ok, false);
  assert.equal(tooShort.field, "newPassword");
  assert.equal(tooShort.code, "NEW_TOO_SHORT");

  const unchanged = validatePasswordChange({
    currentPassword,
    newPassword: currentPassword,
    confirmPassword: currentPassword
  });
  assert.equal(unchanged.ok, false);
  assert.equal(unchanged.field, "newPassword");
  assert.equal(unchanged.code, "NEW_SAME_AS_CURRENT");

  const mismatch = validatePasswordChange({
    currentPassword,
    newPassword,
    confirmPassword: newPassword + "different"
  });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.field, "confirmPassword");
  assert.equal(mismatch.code, "CONFIRM_MISMATCH");

  for (const result of [missing, tooShort, unchanged, mismatch]) {
    assert.equal(typeof result.message, "string");
    assert.ok(result.message.length > 0);
    assert.ok(!result.message.includes(currentPassword));
    assert.ok(!result.message.includes(newPassword));
  }
});

test("admin password page provides masked fields, local assets and the existing API wiring", () => {
  assert.equal((html.match(/type="password"/g) || []).length, 3);
  assert.equal((html.match(/minlength="16"/g) || []).length, 2);
  assert.match(html, /data-password-current/);
  assert.match(html, /data-password-new/);
  assert.match(html, /data-password-confirm/);
  assert.match(html, /data-password-submit/);
  assert.match(html, /action="\/api\/auth\/password"/);
  assert.match(html, /method="post"/);

  const scriptSources = Array.from(html.matchAll(/<script[^>]+src="([^"]+)"/g), (match) => match[1]);
  assert.deepEqual(scriptSources, [
    "js/config.js",
    "js/i18n.js",
    "js/admin-nav.js",
    "js/admin-password.js"
  ]);

  assert.match(script, /fetch\("\/api\/auth\/me"/);
  assert.match(script, /fetch\("\/api\/auth\/password"/);
  assert.match(script, /"X-CSRF-Token": session\.csrfToken/);
  assert.match(script, /credentials: "same-origin"/);
  assert.doesNotMatch(script, /\/api\/auth\/users/);
  assert.doesNotMatch(script, /\bconsole\./);
  assert.doesNotMatch(script, /\b(localStorage|sessionStorage|indexedDB|clipboard)\b/);
  assert.doesNotMatch(script, /document\.cookie/);
});

test("admin navigation exposes the password page", () => {
  assert.match(adminHtml, /href="admin-password\.html"[^>]*>Сменить пароль<\/a>/);
  assert.match(html, /href="admin-password\.html"[^>]*>Сменить пароль<\/a>/);
});
