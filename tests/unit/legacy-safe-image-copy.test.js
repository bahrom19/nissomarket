"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { preflightLegacyDataset } = require("../../scripts/legacy-import-preflight");
const { safeCopyImage } = require("../../scripts/legacy-safe-image-copy");
const { runLegacyImport } = require("../../scripts/legacy-product-import");

function setup({ targetDirs = true, imageContent = "valid image" } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "nissomarket-safe-copy-"));
  const legacyRoot = path.join(base, "legacy");
  const targetRoot = path.join(base, "target");
  fs.mkdirSync(path.join(legacyRoot, "assets/img"), { recursive: true });
  fs.mkdirSync(targetRoot, { recursive: true });
  if (targetDirs) fs.mkdirSync(path.join(targetRoot, "assets/img"), { recursive: true });
  const product = {
    id: "avocado-hass",
    name: "Safe copy product",
    category: "Legacy category",
    price: 100,
    image: "assets/img/safe-copy.png"
  };
  const sourcePath = path.join(legacyRoot, product.image);
  const targetPath = path.join(targetRoot, product.image);
  fs.writeFileSync(sourcePath, Buffer.from(imageContent));
  const preflight = preflightLegacyDataset([product], { legacyRoot, targetRoot });
  assert.equal(preflight.ok, true, JSON.stringify(preflight.errors));
  const item = preflight.items[0];
  assert.ok(item.source, "preflight must expose source fingerprint");
  return { base, legacyRoot, targetRoot, product, sourcePath, targetPath, preflight, item };
}

function cleanup(context) {
  if (context && context.base) fs.rmSync(context.base, { recursive: true, force: true });
}

function copy(context) {
  return safeCopyImage({
    relative: context.product.image,
    legacyRoot: context.legacyRoot,
    targetRoot: context.targetRoot,
    targetRootIdentity: context.preflight.roots.targetRootIdentity,
    source: context.item.source
  });
}

test("a verified image is copied atomically and an identical target is not overwritten", () => {
  const context = setup({ targetDirs: false });
  const cwdBefore = process.cwd();
  try {
    const first = copy(context);
    assert.equal(fs.readFileSync(context.targetPath, "utf8"), "valid image");
    assert.equal(first.created, true);
    assert.equal(first.hash.length, 64);
    assert.equal(process.cwd(), cwdBefore);
    const firstStat = fs.statSync(context.targetPath);
    const second = copy(context);
    assert.equal(second.created, false);
    assert.equal(second.hash, first.hash);
    const secondStat = fs.statSync(context.targetPath);
    assert.equal(secondStat.ino, firstStat.ino);
    const directoryEntries = fs.readdirSync(path.dirname(context.targetPath));
    assert.deepEqual(directoryEntries, ["safe-copy.png"]);
  } finally {
    cleanup(context);
  }
});

test("a source replaced by a symlink after preflight is rejected", () => {
  const context = setup();
  try {
    const outside = path.join(context.base, "outside.png");
    fs.writeFileSync(outside, Buffer.from("outside"));
    fs.rmSync(context.sourcePath);
    fs.symlinkSync(outside, context.sourcePath);
    assert.throws(() => copy(context), (error) => error.code === "LEGACY_SAFE_COPY_SOURCE_SYMLINK");
    assert.equal(fs.existsSync(context.targetPath), false);
  } finally {
    cleanup(context);
  }
});

test("a source replaced by another regular file after preflight is rejected", () => {
  const context = setup();
  try {
    fs.rmSync(context.sourcePath);
    fs.writeFileSync(context.sourcePath, Buffer.from("other image"));
    assert.throws(() => copy(context), (error) => error.code === "LEGACY_SAFE_COPY_SOURCE_CHANGED");
    assert.equal(fs.existsSync(context.targetPath), false);
  } finally {
    cleanup(context);
  }
});

test("a target replaced by a dangling symlink after preflight is rejected", () => {
  const context = setup();
  try {
    fs.symlinkSync(path.join(context.base, "missing-target.png"), context.targetPath);
    assert.throws(() => copy(context), (error) => error.code === "LEGACY_SAFE_COPY_TARGET_SYMLINK");
    assert.equal(fs.lstatSync(context.targetPath).isSymbolicLink(), true);
    assert.equal(fs.existsSync(path.join(context.base, "missing-target.png")), false);
  } finally {
    cleanup(context);
  }
});

test("a target parent replaced by a symlink after preflight writes nowhere outside targetRoot", () => {
  const context = setup();
  try {
    const outside = path.join(context.base, "outside-target");
    fs.mkdirSync(outside, { recursive: true });
    fs.rmSync(path.join(context.targetRoot, "assets"), { recursive: true, force: true });
    fs.symlinkSync(outside, path.join(context.targetRoot, "assets"));
    assert.throws(() => copy(context), (error) => error.code === "LEGACY_SAFE_COPY_TARGET_SYMLINK");
    assert.equal(fs.existsSync(path.join(outside, "img/safe-copy.png")), false);
    assert.equal(fs.existsSync(context.targetPath), false);
  } finally {
    cleanup(context);
  }
});

test("a target directory that loses write access after preflight fails closed", () => {
  const context = setup();
  const targetDir = path.dirname(context.targetPath);
  try {
    fs.chmodSync(targetDir, 0o555);
    assert.throws(() => copy(context), /EACCES|permission|TARGET/i);
    assert.equal(fs.existsSync(context.targetPath), false);
  } finally {
    try { fs.chmodSync(targetDir, 0o755); } catch (_) { /* ignore */ }
    cleanup(context);
  }
});

test("a source parent replaced by a symlink after preflight is rejected", () => {
  const context = setup();
  try {
    const outside = path.join(context.base, "outside-parent");
    fs.mkdirSync(path.join(outside, "img"), { recursive: true });
    fs.writeFileSync(path.join(outside, "img/safe-copy.png"), Buffer.from("outside source content"));
    fs.rmSync(path.join(context.legacyRoot, "assets"), { recursive: true, force: true });
    fs.symlinkSync(outside, path.join(context.legacyRoot, "assets"));
    assert.throws(() => copy(context), (error) => error.code === "LEGACY_SAFE_COPY_SOURCE_CHANGED");
    assert.equal(fs.existsSync(context.targetPath), false);
  } finally {
    cleanup(context);
  }
});

test("a safe-copy failure prevents DB listAdmin and upsert calls", async () => {
  const context = setup();
  let listCalls = 0;
  let upsertCalls = 0;
  const productService = {
    async listAdmin() { listCalls += 1; return []; },
    async upsert() { upsertCalls += 1; }
  };
  try {
    const outside = path.join(context.base, "outside-copy.png");
    fs.writeFileSync(outside, Buffer.from("outside"));
    fs.rmSync(context.sourcePath);
    fs.symlinkSync(outside, context.sourcePath);
    await assert.rejects(runLegacyImport({
      products: [context.product],
      legacyRoot: context.legacyRoot,
      targetRoot: context.targetRoot,
      productService,
      storeId: "00000000-0000-0000-0000-000000000001"
    }), (error) => error.stage === "preflight" && error.preflightErrors.some((item) => item.code === "LEGACY_IMAGE_SOURCE_SYMLINK"));
    assert.equal(listCalls, 0);
    assert.equal(upsertCalls, 0);
  } finally {
    cleanup(context);
  }
});

test("an existing target with different content is never overwritten", () => {
  const context = setup();
  try {
    fs.writeFileSync(context.targetPath, Buffer.from("different target"));
    assert.throws(() => copy(context), (error) => error.code === "LEGACY_SAFE_COPY_TARGET_CONFLICT");
    assert.equal(fs.readFileSync(context.targetPath, "utf8"), "different target");
    assert.equal(fs.readdirSync(path.dirname(context.targetPath)).join(","), "safe-copy.png");
  } finally {
    cleanup(context);
  }
});
