"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const safePath = require.resolve("../../scripts/legacy-safe-image-copy");
const pipelinePath = require.resolve("../../scripts/legacy-product-import");
const originalSafe = require(safePath);
const originalPipeline = require.cache[pipelinePath];
const { runLegacyImport } = require(pipelinePath);

const STORE_ID = "00000000-0000-0000-0000-000000000001";
const ALL_PRODUCTS = [
  { id: "avocado-hass", name: "Avocado", category: "Legacy", price: 100, image: "assets/img/avocado.png" },
  { id: "bananas", name: "Bananas", category: "Legacy", price: 200, image: "assets/img/bananas.png" },
  { id: "milk-farm", name: "Milk", category: "Legacy", price: 300, image: "assets/img/milk.png" }
];

function setup(count = 2, { targetDirs = true } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "nissomarket-two-phase-"));
  const legacyRoot = path.join(base, "legacy");
  const targetRoot = path.join(base, "target");
  fs.mkdirSync(path.join(legacyRoot, "assets/img"), { recursive: true });
  fs.mkdirSync(targetRoot, { recursive: true });
  if (targetDirs) fs.mkdirSync(path.join(targetRoot, "assets/img"), { recursive: true });
  const products = ALL_PRODUCTS.slice(0, count).map((product) => ({ ...product }));
  for (const product of products) {
    fs.writeFileSync(path.join(legacyRoot, product.image), Buffer.from(`source-${product.id}`));
  }
  return { base, legacyRoot, targetRoot, products };
}

function cleanup(context) {
  if (context && context.base) fs.rmSync(context.base, { recursive: true, force: true });
}

function makeService({ failUpsertAt = 0 } = {}) {
  return {
    listCalls: 0,
    upsertCalls: 0,
    upserted: [],
    async listAdmin() { this.listCalls += 1; return []; },
    async upsert(storeId, payload) {
      this.upsertCalls += 1;
      if (failUpsertAt && this.upsertCalls === failUpsertAt) throw new Error("db upsert failed");
      this.upserted.push(payload);
    }
  };
}

function run(context, productService, runner = runLegacyImport, extra = {}) {
  return runner({
    products: context.products,
    legacyRoot: context.legacyRoot,
    targetRoot: context.targetRoot,
    productService,
    storeId: STORE_ID,
    ...extra
  });
}

function targetPath(context, index) {
  return path.join(context.targetRoot, context.products[index].image);
}

function replaceSourceWithSymlink(context, index) {
  const outside = path.join(context.base, `outside-${index}.png`);
  fs.writeFileSync(outside, Buffer.from("outside image"));
  const sourcePath = path.join(context.legacyRoot, context.products[index].image);
  fs.rmSync(sourcePath);
  fs.symlinkSync(outside, sourcePath);
}

function leftoverTempFiles(context) {
  const result = [];
  for (const product of context.products) {
    const dir = path.dirname(path.join(context.targetRoot, product.image));
    if (!fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir)) {
      if (name.includes("legacy-copy")) result.push(name);
    }
  }
  return result;
}

function loadPipelineWithSafeCopy(safeCopyImage) {
  const currentPipeline = require.cache[pipelinePath];
  require.cache[safePath].exports = { ...originalSafe, safeCopyImage };
  delete require.cache[pipelinePath];
  const pipeline = require(pipelinePath);
  return {
    runLegacyImport: pipeline.runLegacyImport,
    restore() {
      require.cache[safePath].exports = originalSafe;
      if (currentPipeline) require.cache[pipelinePath] = currentPipeline;
      else delete require.cache[pipelinePath];
    }
  };
}

test("the public API exposes only the orchestrated run function", () => {
  const pipeline = require(pipelinePath);
  assert.deepEqual(Object.keys(pipeline), ["runLegacyImport"]);
  assert.equal(pipeline.commitLegacyProducts, undefined);
  assert.equal(pipeline.prepareLegacyImages, undefined);
});

test("a forged prepared map cannot bypass preflight and real preparation", async () => {
  const context = setup(2);
  const service = makeService();
  try {
    const forged = new Map(context.products.map((product) => [product.id, { hash: "forged", created: false }]));
    const results = await run(context, service, runLegacyImport, { prepared: forged, unitsById: new Map(), roots: {} });
    assert.equal(results.length, 2);
    assert.equal(service.listCalls, 2);
    assert.equal(service.upsertCalls, 2);
    for (let index = 0; index < 2; index += 1) {
      assert.equal(fs.readFileSync(targetPath(context, index), "utf8"), `source-${context.products[index].id}`);
    }
  } finally {
    cleanup(context);
  }
});

test("an injected copyImage cannot replace the production safe copy", async () => {
  const context = setup(2);
  const service = makeService();
  let injected = false;
  try {
    const results = await run(context, service, runLegacyImport, {
      copyImage: () => { injected = true; throw new Error("injected copyImage must not run"); }
    });
    assert.equal(injected, false);
    assert.equal(results.length, 2);
    assert.equal(fs.readFileSync(targetPath(context, 0), "utf8"), "source-avocado-hass");
    assert.equal(fs.readFileSync(targetPath(context, 1), "utf8"), "source-bananas");
  } finally {
    cleanup(context);
  }
});

test("an invalid second fingerprint aborts before any DB operation", async () => {
  const context = setup(2);
  const service = makeService();
  let calls = 0;
  const mocked = loadPipelineWithSafeCopy(async (args) => {
    calls += 1;
    if (calls === 2) return { hash: "f".repeat(64), created: false, relative: args.relative };
    return originalSafe.safeCopyImage(args);
  });
  try {
    await assert.rejects(run(context, service, mocked.runLegacyImport), /PREPARED_FINGERPRINT_MISMATCH/);
    assert.equal(service.listCalls, 0);
    assert.equal(service.upsertCalls, 0);
    assert.equal(fs.existsSync(targetPath(context, 0)), false);
  } finally {
    mocked.restore();
    cleanup(context);
  }
});

test("a second-image safe-copy failure after preflight prevents DB and cleans the first image", async () => {
  const context = setup(2);
  const service = makeService();
  let calls = 0;
  const mocked = loadPipelineWithSafeCopy(async (args) => {
    calls += 1;
    if (calls === 2) replaceSourceWithSymlink(context, 1);
    return originalSafe.safeCopyImage(args);
  });
  try {
    await assert.rejects(run(context, service, mocked.runLegacyImport), (error) => error.stage === "prepare" && error.code === "LEGACY_SAFE_COPY_SOURCE_SYMLINK");
    assert.equal(service.listCalls, 0);
    assert.equal(service.upsertCalls, 0);
    assert.equal(fs.existsSync(targetPath(context, 0)), false);
    assert.equal(fs.existsSync(targetPath(context, 1)), false);
    assert.deepEqual(leftoverTempFiles(context), []);
  } finally {
    mocked.restore();
    cleanup(context);
  }
});

test("a pre-existing identical target survives a later prepare failure", async () => {
  const context = setup(2);
  const service = makeService();
  let calls = 0;
  const mocked = loadPipelineWithSafeCopy(async (args) => {
    calls += 1;
    if (calls === 2) replaceSourceWithSymlink(context, 1);
    return originalSafe.safeCopyImage(args);
  });
  try {
    const firstTarget = targetPath(context, 0);
    fs.writeFileSync(firstTarget, Buffer.from("source-avocado-hass"));
    const before = fs.statSync(firstTarget);
    await assert.rejects(run(context, service, mocked.runLegacyImport));
    assert.equal(fs.readFileSync(firstTarget, "utf8"), "source-avocado-hass");
    assert.equal(fs.statSync(firstTarget).ino, before.ino);
    assert.equal(service.listCalls, 0);
    assert.equal(service.upsertCalls, 0);
  } finally {
    mocked.restore();
    cleanup(context);
  }
});

test("all images prepared starts the DB commit", async () => {
  const context = setup(3);
  const service = makeService();
  try {
    const results = await run(context, service);
    assert.equal(results.length, 3);
    assert.equal(service.listCalls, 3);
    assert.equal(service.upsertCalls, 3);
    assert.equal(service.upserted.length, 3);
    for (let index = 0; index < 3; index += 1) {
      assert.equal(fs.readFileSync(targetPath(context, index), "utf8"), `source-${context.products[index].id}`);
    }
  } finally {
    cleanup(context);
  }
});

test("a DB upsert error stops the commit and is returned without claiming rollback", async () => {
  const context = setup(3);
  const service = makeService({ failUpsertAt: 2 });
  try {
    await assert.rejects(run(context, service), (error) => error.stage === "commit" && /db upsert failed/.test(error.message));
    assert.equal(service.listCalls, 2);
    assert.equal(service.upsertCalls, 2);
    assert.equal(service.upserted.length, 1);
    assert.equal(fs.existsSync(targetPath(context, 2)), true);
    assert.equal(fs.readFileSync(targetPath(context, 0), "utf8"), "source-avocado-hass");
  } finally {
    cleanup(context);
  }
});

test("a repeat run after a failed preparation is safe", async () => {
  const context = setup(2);
  const firstService = makeService();
  let calls = 0;
  const mocked = loadPipelineWithSafeCopy(async (args) => {
    calls += 1;
    if (calls === 2) replaceSourceWithSymlink(context, 1);
    return originalSafe.safeCopyImage(args);
  });
  try {
    await assert.rejects(run(context, firstService, mocked.runLegacyImport));
    mocked.restore();
    assert.equal(firstService.listCalls, 0);
    assert.equal(firstService.upsertCalls, 0);
    assert.equal(fs.existsSync(targetPath(context, 0)), false);

    const secondImage = context.products[1].image;
    fs.rmSync(path.join(context.legacyRoot, secondImage));
    fs.writeFileSync(path.join(context.legacyRoot, secondImage), Buffer.from("source-bananas"));

    const secondService = makeService();
    const results = await run(context, secondService);
    assert.equal(results.length, 2);
    assert.equal(secondService.listCalls, 2);
    assert.equal(secondService.upsertCalls, 2);
    assert.equal(fs.readFileSync(targetPath(context, 0), "utf8"), "source-avocado-hass");
    assert.equal(fs.readFileSync(targetPath(context, 1), "utf8"), "source-bananas");
  } finally {
    try { mocked.restore(); } catch (_) { /* already restored */ }
    cleanup(context);
  }
});

test("the production importer entry point uses only the orchestrated API", () => {
  const source = fs.readFileSync(path.join(__dirname, "../../scripts/import-legacy-products.js"), "utf8");
  assert.match(source, /runLegacyImport/);
  assert.doesNotMatch(source, /copyImage/);
  assert.doesNotMatch(source, /prepared/);
  assert.doesNotMatch(source, /commitLegacyProducts/);
  assert.doesNotMatch(source, /preflightLegacyDataset/);
});
