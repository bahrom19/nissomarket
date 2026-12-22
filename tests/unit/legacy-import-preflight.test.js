"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const { KNOWN_LEGACY_UNITS } = require("../../scripts/legacy-unit-mapping");
const { preflightLegacyDataset } = require("../../scripts/legacy-import-preflight");

const REPO_ROOT = path.resolve(__dirname, "../..");
const IMAGE_PREFIX = "assets/img/";

function product(id, overrides = {}) {
  return {
    id,
    name: `Legacy ${id}`,
    category: "Legacy category",
    price: 100,
    image: `${IMAGE_PREFIX}${id}.png`,
    ...overrides
  };
}

function makeRoots(products, { skipImages = [] } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "nissomarket-legacy-full-preflight-"));
  const legacyRoot = path.join(base, "legacy");
  const targetRoot = path.join(base, "target");
  fs.mkdirSync(path.join(legacyRoot, IMAGE_PREFIX), { recursive: true });
  fs.mkdirSync(targetRoot, { recursive: true });
  const skip = new Set(skipImages);
  for (const item of products) {
    if (!item || typeof item.image !== "string" || !item.image.startsWith(IMAGE_PREFIX)) continue;
    if (!/^assets\/img\/[A-Za-z0-9._-]+$/.test(item.image) || skip.has(item.image)) continue;
    const file = path.join(legacyRoot, item.image);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, Buffer.from(`image:${item.image}`));
  }
  return { base, legacyRoot, targetRoot };
}

function removeRoots(roots) {
  if (roots && roots.base) fs.rmSync(roots.base, { recursive: true, force: true });
}

function errorCodes(result) {
  return result.errors.map((error) => error.code);
}

test("a complete valid legacy dataset passes full preflight", () => {
  const ids = Object.keys(KNOWN_LEGACY_UNITS);
  const products = ids.map((id) => product(id));
  const roots = makeRoots(products);
  try {
    const result = preflightLegacyDataset(products, roots);
    assert.equal(result.ok, true, JSON.stringify(result.errors));
    assert.equal(result.items.length, 12);
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.items.map((item) => item.id).sort(), ids.sort());
  } finally {
    removeRoots(roots);
  }
});

test("missing required legacy fields are all reported", () => {
  const name = product("avocado-hass");
  delete name.name;
  const category = product("bananas");
  delete category.category;
  const price = product("juice-orange");
  delete price.price;
  const image = product("milk-farm");
  delete image.image;
  const products = [name, category, price, image];
  const roots = makeRoots(products);
  try {
    const result = preflightLegacyDataset(products, roots);
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((error) => error.code === "LEGACY_PRODUCT_FIELD_REQUIRED" && error.field === "name"));
    assert.ok(result.errors.some((error) => error.code === "LEGACY_PRODUCT_FIELD_REQUIRED" && error.field === "category"));
    assert.ok(result.errors.some((error) => error.code === "LEGACY_PRODUCT_FIELD_REQUIRED" && error.field === "price"));
    assert.ok(result.errors.some((error) => error.code === "LEGACY_IMAGE_REQUIRED" && error.field === "image"));
  } finally {
    removeRoots(roots);
  }
});

test("invalid legacy prices and oldPrice conflicts are reported before import", () => {
  const products = [
    product("avocado-hass", { price: 0 }),
    product("bananas", { price: -1 }),
    product("juice-orange", { price: "abc" }),
    product("milk-farm", { price: 100, oldPrice: 50 })
  ];
  const roots = makeRoots(products);
  try {
    const result = preflightLegacyDataset(products, roots);
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((error) => error.code === "LEGACY_PRICE_INVALID"));
    assert.ok(result.errors.some((error) => error.code === "LEGACY_OLD_PRICE_BELOW_PRICE"));
  } finally {
    removeRoots(roots);
  }
});

test("missing, unreadable, unsafe and conflicting images are reported", () => {
  const missing = product("avocado-hass", { image: "assets/img/missing.png" });
  const directory = product("bananas", { image: "assets/img/directory.png" });
  const unsafe = product("juice-orange", { image: "../server.js" });
  const conflict = product("milk-farm", { image: "assets/img/milk-farm.png" });
  const noImage = product("coffee-beans", { image: "" });
  const products = [missing, directory, unsafe, conflict, noImage];
  const roots = makeRoots(products, { skipImages: ["assets/img/missing.png", "assets/img/directory.png"] });
  try {
    fs.mkdirSync(path.join(roots.legacyRoot, "assets/img/directory.png"), { recursive: true });
    const target = path.join(roots.targetRoot, "assets/img/milk-farm.png");
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, Buffer.from("different target content"));
    const result = preflightLegacyDataset(products, roots);
    assert.equal(result.ok, false);
    const codes = errorCodes(result);
    assert.ok(codes.includes("LEGACY_IMAGE_SOURCE_MISSING"));
    assert.ok(codes.includes("LEGACY_IMAGE_SOURCE_NOT_FILE"));
    assert.ok(codes.includes("LEGACY_IMAGE_PATH_INVALID"));
    assert.ok(codes.includes("LEGACY_IMAGE_TARGET_CONFLICT"));
    assert.ok(codes.includes("LEGACY_IMAGE_REQUIRED"));
  } finally {
    removeRoots(roots);
  }
});

test("an unknown legacy unit mapping is reported with the product id", () => {
  const unknown = product("legacy-unknown-unit");
  const roots = makeRoots([unknown]);
  try {
    const result = preflightLegacyDataset([unknown], roots);
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((error) => error.code === "LEGACY_UNIT_MAPPING_MISSING" && error.id === "legacy-unknown-unit"));
  } finally {
    removeRoots(roots);
  }
});

test("duplicate legacy ids are reported before import", () => {
  const products = [
    product("avocado-hass"),
    product("avocado-hass", { name: "Duplicate legacy" })
  ];
  const roots = makeRoots(products);
  try {
    const result = preflightLegacyDataset(products, roots);
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((error) => error.code === "LEGACY_PRODUCT_ID_DUPLICATE"));
  } finally {
    removeRoots(roots);
  }
});

test("all preflight errors from multiple products are collected in one report", () => {
  const bad = product("avocado-hass", { name: "", price: 0, image: "" });
  const unknown = product("legacy-unknown");
  const duplicate = product("bananas");
  const duplicateAgain = product("bananas", { name: "Duplicate" });
  const products = [bad, unknown, duplicate, duplicateAgain];
  const roots = makeRoots(products);
  try {
    const result = preflightLegacyDataset(products, roots);
    assert.equal(result.ok, false);
    const codes = errorCodes(result);
    for (const code of [
      "LEGACY_PRODUCT_FIELD_REQUIRED",
      "LEGACY_PRICE_INVALID",
      "LEGACY_IMAGE_REQUIRED",
      "LEGACY_UNIT_MAPPING_MISSING",
      "LEGACY_PRODUCT_ID_DUPLICATE"
    ]) {
      assert.ok(codes.includes(code), `missing ${code}: ${JSON.stringify(result.errors)}`);
    }
    assert.ok(result.errors.filter((error) => error.index === 0).length >= 3);
  } finally {
    removeRoots(roots);
  }
});

test("a failed dataset preflight performs no file side effects", () => {
  const invalid = product("legacy-unknown");
  const roots = makeRoots([invalid]);
  try {
    const before = fs.readdirSync(roots.targetRoot);
    const result = preflightLegacyDataset([invalid], roots);
    assert.equal(result.ok, false);
    assert.equal(fs.existsSync(path.join(roots.targetRoot, "assets/img/legacy-unknown.png")), false);
    assert.deepEqual(fs.readdirSync(roots.targetRoot), before);
  } finally {
    removeRoots(roots);
  }
});

test("the legacy CLI aborts before image copy and before any DB connection on failed preflight", () => {
  const unique = `preflight-no-side-effects-${process.pid}-${Date.now()}.png`;
  const image = `${IMAGE_PREFIX}${unique}`;
  const targetImage = path.join(REPO_ROOT, image);
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "nissomarket-legacy-cli-preflight-"));
  const legacyRoot = path.join(base, "legacy");
  const sourceImage = path.join(legacyRoot, image);
  const productsFile = path.join(base, "legacy.json");
  const preload = path.join(base, "pg-preload.js");
  const marker = path.join(base, "db-connect.marker");
  try {
    fs.mkdirSync(path.dirname(sourceImage), { recursive: true });
    fs.writeFileSync(sourceImage, Buffer.from("source image"));
    fs.writeFileSync(productsFile, JSON.stringify([
      { id: "legacy-unknown", name: "", category: "Legacy", price: 100, image }
    ]));
    fs.writeFileSync(preload, `
      const fs = require("node:fs");
      const pg = require(process.env.PG_MODULE_PATH);
      const marker = process.env.PG_CONNECT_MARKER;
      function wrap(proto) {
        const original = proto && proto.connect;
        if (typeof original !== "function") return;
        proto.connect = function (...args) {
          if (marker) fs.writeFileSync(marker, "connect");
          return original.apply(this, args);
        };
      }
      wrap(pg.Client && pg.Client.prototype);
      wrap(pg.Pool && pg.Pool.prototype);
    `);
    const result = spawnSync(process.execPath, [
      path.join(REPO_ROOT, "scripts/import-legacy-products.js")
    ], {
      env: {
        ...process.env,
        LEGACY_PRODUCTS: productsFile,
        LEGACY_ROOT: legacyRoot,
        NODE_OPTIONS: `--require ${preload}`,
        PG_MODULE_PATH: require.resolve("pg"),
        PG_CONNECT_MARKER: marker
      },
      encoding: "utf8"
    });
    assert.equal(result.status, 1, JSON.stringify({ stdout: result.stdout, stderr: result.stderr }));
    assert.match(result.stdout, /legacy_import_preflight_failed/);
    assert.match(result.stdout, /legacy-unknown/);
    assert.equal(fs.existsSync(marker), false, "failed preflight must not open a DB connection");
    assert.equal(fs.existsSync(targetImage), false, "failed preflight must not copy an image");
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
    fs.rmSync(targetImage, { force: true });
  }
});

test("source symlinks, including dangling symlinks, are rejected", () => {
  const image = "assets/img/source-link.png";
  const roots = makeRoots([product("avocado-hass", { image })], { skipImages: [image] });
  try {
    const outside = path.join(roots.base, "outside-image.png");
    fs.writeFileSync(outside, Buffer.from("outside"));
    fs.symlinkSync(outside, path.join(roots.legacyRoot, image));
    const result = preflightLegacyDataset([product("avocado-hass", { image })], roots);
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((error) => error.code === "LEGACY_IMAGE_SOURCE_SYMLINK"));

    const dangling = "assets/img/dangling-source.png";
    fs.symlinkSync(path.join(roots.base, "missing-outside-image.png"), path.join(roots.legacyRoot, dangling));
    const danglingResult = preflightLegacyDataset([product("avocado-hass", { image: dangling })], roots);
    assert.equal(danglingResult.ok, false);
    assert.ok(danglingResult.errors.some((error) => error.code === "LEGACY_IMAGE_SOURCE_SYMLINK"));
  } finally {
    removeRoots(roots);
  }
});

test("target symlinks, including dangling symlinks, are rejected", () => {
  const image = "assets/img/target-link.png";
  const roots = makeRoots([product("bananas", { image })]);
  try {
    const imageDir = path.join(roots.targetRoot, "assets/img");
    fs.mkdirSync(imageDir, { recursive: true });
    const outside = path.join(roots.base, "outside-target.png");
    fs.writeFileSync(outside, Buffer.from("different outside target"));
    fs.symlinkSync(outside, path.join(roots.targetRoot, image));
    const result = preflightLegacyDataset([product("bananas", { image })], roots);
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((error) => error.code === "LEGACY_IMAGE_TARGET_SYMLINK"));

    const dangling = "assets/img/dangling-target.png";
    fs.writeFileSync(path.join(roots.legacyRoot, dangling), Buffer.from("source for dangling target"));
    fs.symlinkSync(path.join(roots.base, "missing-target.png"), path.join(roots.targetRoot, dangling));
    const danglingResult = preflightLegacyDataset([product("bananas", { image: dangling })], roots);
    assert.equal(danglingResult.ok, false);
    assert.ok(danglingResult.errors.some((error) => error.code === "LEGACY_IMAGE_TARGET_SYMLINK"));
  } finally {
    removeRoots(roots);
  }
});

test("symlinks in source and target parent directories are rejected", () => {
  const sourceImage = "assets/img/parent-source.png";
  const sourceRoots = makeRoots([product("juice-orange", { image: sourceImage })], { skipImages: [sourceImage] });
  try {
    const outside = path.join(sourceRoots.base, "outside-source");
    fs.mkdirSync(path.join(outside, "img"), { recursive: true });
    fs.writeFileSync(path.join(outside, "img/parent-source.png"), Buffer.from("outside source"));
    fs.rmSync(path.join(sourceRoots.legacyRoot, "assets"), { recursive: true, force: true });
    fs.symlinkSync(outside, path.join(sourceRoots.legacyRoot, "assets"));
    const result = preflightLegacyDataset([product("juice-orange", { image: sourceImage })], sourceRoots);
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((error) => error.code === "LEGACY_IMAGE_SOURCE_SYMLINK"));
  } finally {
    removeRoots(sourceRoots);
  }

  const targetRoots = makeRoots([product("milk-farm")]);
  try {
    const outside = path.join(targetRoots.base, "outside-target-parent");
    fs.mkdirSync(outside, { recursive: true });
    fs.mkdirSync(path.join(targetRoots.targetRoot, "assets"), { recursive: true });
    fs.symlinkSync(outside, path.join(targetRoots.targetRoot, "assets/img"));
    const result = preflightLegacyDataset([product("milk-farm")], targetRoots);
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((error) => error.code === "LEGACY_IMAGE_TARGET_SYMLINK"));
  } finally {
    removeRoots(targetRoots);
  }
});

test("image traversal through .. is rejected", () => {
  const products = [
    product("avocado-hass", { image: "assets/img/../secret.png" }),
    product("bananas", { image: "../secret.png" })
  ];
  const roots = makeRoots(products, { skipImages: ["assets/img/../secret.png", "../secret.png"] });
  try {
    const result = preflightLegacyDataset(products, roots);
    assert.equal(result.ok, false);
    assert.equal(result.errors.filter((error) => error.code === "LEGACY_IMAGE_PATH_INVALID").length, 2);
  } finally {
    removeRoots(roots);
  }
});

test("unavailable target directory and impossible target directory creation are rejected", () => {
  const image = "assets/img/target-write.png";
  const roots = makeRoots([product("cheese-gouda", { image })]);
  const imageDir = path.join(roots.targetRoot, "assets/img");
  try {
    fs.mkdirSync(imageDir, { recursive: true });
    fs.chmodSync(imageDir, 0o555);
    const unavailable = preflightLegacyDataset([product("cheese-gouda", { image })], roots);
    assert.equal(unavailable.ok, false);
    assert.ok(unavailable.errors.some((error) => error.code === "LEGACY_IMAGE_TARGET_NOT_WRITABLE"));
  } finally {
    try { fs.chmodSync(imageDir, 0o755); } catch (_) { /* ignore */ }
    removeRoots(roots);
  }

  const creationRoots = makeRoots([product("tomatoes-cherry", { image: "assets/img/new-dir.png" })]);
  try {
    fs.chmodSync(creationRoots.targetRoot, 0o555);
    const cannotCreate = preflightLegacyDataset([product("tomatoes-cherry", { image: "assets/img/new-dir.png" })], creationRoots);
    assert.equal(cannotCreate.ok, false);
    assert.ok(cannotCreate.errors.some((error) => error.code === "LEGACY_IMAGE_TARGET_NOT_WRITABLE"));
  } finally {
    try { fs.chmodSync(creationRoots.targetRoot, 0o755); } catch (_) { /* ignore */ }
    removeRoots(creationRoots);
  }
});

test("multiple filesystem and mapping errors are collected together", () => {
  const symlinkImage = "assets/img/multi-link.png";
  const roots = makeRoots([product("avocado-hass", { image: symlinkImage })], { skipImages: [symlinkImage] });
  try {
    const outside = path.join(roots.base, "multi-outside.png");
    fs.writeFileSync(outside, Buffer.from("outside"));
    fs.symlinkSync(outside, path.join(roots.legacyRoot, symlinkImage));
    const products = [
      product("avocado-hass", { name: "", price: 0, image: symlinkImage }),
      product("legacy-unknown-unit"),
      product("bananas", { image: "assets/img/../traversal.png" })
    ];
    const result = preflightLegacyDataset(products, roots);
    assert.equal(result.ok, false);
    const codes = errorCodes(result);
    assert.ok(codes.includes("LEGACY_IMAGE_SOURCE_SYMLINK"));
    assert.ok(codes.includes("LEGACY_PRODUCT_FIELD_REQUIRED"));
    assert.ok(codes.includes("LEGACY_PRICE_INVALID"));
    assert.ok(codes.includes("LEGACY_UNIT_MAPPING_MISSING"));
    assert.ok(codes.includes("LEGACY_IMAGE_PATH_INVALID"));
  } finally {
    removeRoots(roots);
  }
});
