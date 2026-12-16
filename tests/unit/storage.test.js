"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { StorageService, storageFromEnv, safeFilename } = require("../../storage-service");

function validJpeg() {
  return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(128, 1)]);
}

test("storage validates roots, paths, image magic and atomic writes", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "nissomarket-22b3-storage-"));
  const root = path.join(base, "storage");
  const atomicRoot = path.join(base, "atomic");
  const readonlyRoot = path.join(base, "readonly");
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(atomicRoot, { recursive: true });
  fs.mkdirSync(readonlyRoot, { recursive: true });
  try {
    assert.throws(() => storageFromEnv({}, base), { code: "STORAGE_CONFIG" });
    assert.throws(() => storageFromEnv({ STORAGE_DIR: "", NODE_ENV: "production" }, base), { code: "STORAGE_CONFIG" });
    assert.throws(() => new StorageService({ root: path.join(base, "missing") }).init(), { code: "STORAGE_UNAVAILABLE" });

    const service = new StorageService({ root });
    service.init();
    assert.equal(service.health().ok, true);
    const key = service.saveImage(validJpeg(), { type: "jpeg", filename: "../../evil name.jpg" });
    assert.match(key, /^uploads\/[A-Za-z0-9._-]+\.jpg$/);
    assert.equal(key.includes(".."), false);
    assert.ok(Buffer.isBuffer(service.read(key)));
    assert.equal(service.exists(key), true);
    const key2 = service.saveImage(validJpeg(), { type: "jpeg", filename: "same.jpg" });
    assert.notEqual(key2, key);
    assert.equal(service.exists(key2), true);
    assert.equal(service.exists("uploads/does-not-exist.jpg"), false);
    assert.throws(() => service.resolve("uploads/../server.js"), { code: "INVALID_STORAGE_KEY" });
    assert.throws(() => service.resolve("/etc/passwd"), { code: "INVALID_STORAGE_KEY" });
    assert.equal(safeFilename("../../evil name.jpg"), "evil-name");
    assert.throws(() => service.saveImage(validJpeg(), { type: "svg", filename: "x.jpg" }), { code: "INVALID_IMAGE_TYPE" });
    assert.throws(() => service.saveImage(Buffer.from("not-an-image"), { type: "jpeg", filename: "x.jpg" }), { code: "INVALID_IMAGE_MAGIC" });
    assert.throws(() => service.saveImage(Buffer.alloc(256), { type: "jpeg", filename: "x.jpg", maxBytes: 128 }), { code: "IMAGE_TOO_LARGE" });
    assert.equal(fs.readdirSync(service.uploadsDir).some((name) => name.endsWith(".partial")), false);
    assert.equal(service.delete(key), true);
    assert.equal(service.exists(key), false);

    const fakeFs = Object.create(fs);
    fakeFs.renameSync = () => { const error = new Error("simulated interrupted rename"); error.code = "EIO"; throw error; };
    const atomic = new StorageService({ root: atomicRoot, fsImpl: fakeFs });
    atomic.init();
    let failed = false;
    try {
      atomic.saveImage(validJpeg(), { type: "jpeg", filename: "interrupted.jpg" });
    } catch (error) {
      failed = error.status === 503 || error.code === "STORAGE_WRITE_FAILED";
    }
    assert.equal(failed, true);
    assert.deepEqual(fs.readdirSync(atomic.uploadsDir), []);

    fs.chmodSync(readonlyRoot, 0o500);
    let readonlyFailed = false;
    try { new StorageService({ root: readonlyRoot }).init(); } catch (error) { readonlyFailed = error.code === "STORAGE_UNAVAILABLE"; }
    fs.chmodSync(readonlyRoot, 0o755);
    assert.equal(readonlyFailed, true);
    assert.equal(fs.existsSync(path.join(base, "missing")), false);
  } finally {
    try { fs.chmodSync(readonlyRoot, 0o755); } catch { /* ignore */ }
    fs.rmSync(base, { recursive: true, force: true });
  }
});
