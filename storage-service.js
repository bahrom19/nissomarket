"use strict";

/*
 * Phase 18.2 storage abstraction.
 * Uploaded images only. Original app images under assets/img remain immutable
 * deployment assets. No cloud provider is connected.
 */

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const KEY_RE = /^uploads\/[A-Za-z0-9][A-Za-z0-9._-]*$/;
let configuredStorage = null;

function safeFilename(value) {
  const base = String(value || "upload")
    .replace(/\\/g, "/")
    .split("/").pop()
    .replace(/\.[A-Za-z0-9]+$/, "")
    .replace(/[^A-Za-z0-9_-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "")
    .slice(0, 32);
  return base || "upload";
}

function imageExtension(type) {
  if (type === "jpeg") return "jpg";
  if (type === "png") return "png";
  if (type === "webp") return "webp";
  return null;
}

function imageMagic(type, buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return false;
  if (type === "jpeg") return buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  if (type === "png") return buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  if (type === "webp") return buffer.length >= 12 && buffer.subarray(0, 4).toString() === "RIFF" && buffer.subarray(8, 12).toString() === "WEBP";
  return false;
}

class StorageService {
  constructor({ root, maxBytes = Number(process.env.MAX_UPLOAD_BYTES || 8 * 1024 * 1024), fsImpl = fs } = {}) {
    if (!root || typeof root !== "string") throw Object.assign(new Error("STORAGE_DIR is required"), { code: "STORAGE_CONFIG" });
    this.root = path.resolve(root);
    this.uploadsDir = path.join(this.root, "uploads");
    this.maxBytes = Number(maxBytes);
    this.fs = fsImpl;
    this.provider = "local";
  }

  init() {
    try {
      const stat = this.fs.statSync(this.root);
      if (!stat.isDirectory()) throw new Error("STORAGE_DIR is not a directory");
      this.fs.accessSync(this.root, this.fs.constants.R_OK | this.fs.constants.W_OK);
      this.fs.mkdirSync(this.uploadsDir, { recursive: true });
      this.fs.accessSync(this.uploadsDir, this.fs.constants.R_OK | this.fs.constants.W_OK);
      // Probe the configured location. No fallback to another directory is attempted.
      const probe = path.join(this.uploadsDir, "." + crypto.randomBytes(8).toString("hex") + ".probe");
      this.fs.writeFileSync(probe, "ok", { flag: "wx", mode: 0o600 });
      this.fs.unlinkSync(probe);
      return this;
    } catch (error) {
      const wrapped = new Error("STORAGE_UNAVAILABLE: " + String(error.message || error));
      wrapped.code = "STORAGE_UNAVAILABLE";
      wrapped.cause = error;
      throw wrapped;
    }
  }

  health() {
    try {
      this.fs.accessSync(this.root, this.fs.constants.R_OK | this.fs.constants.W_OK);
      this.fs.accessSync(this.uploadsDir, this.fs.constants.R_OK | this.fs.constants.W_OK);
      return { ok: true, provider: this.provider };
    } catch {
      return { ok: false, provider: this.provider };
    }
  }

  validateKey(key) {
    if (typeof key !== "string" || !KEY_RE.test(key) || key.includes("..") || key.includes("\\")) {
      throw Object.assign(new Error("Некорректный ключ изображения"), { status: 400, code: "INVALID_STORAGE_KEY" });
    }
    const name = key.slice("uploads/".length);
    const resolved = path.resolve(this.uploadsDir, name);
    if (!resolved.startsWith(path.resolve(this.uploadsDir) + path.sep)) {
      throw Object.assign(new Error("Некорректный ключ изображения"), { status: 400, code: "INVALID_STORAGE_KEY" });
    }
    return resolved;
  }

  resolve(key) { return this.validateKey(key); }

  exists(key) {
    try { return this.fs.statSync(this.validateKey(key)).isFile(); } catch { return false; }
  }

  read(key) { return this.fs.readFileSync(this.validateKey(key)); }

  delete(key) {
    const file = this.validateKey(key);
    try { this.fs.unlinkSync(file); return true; } catch (error) { if (error.code === "ENOENT") return false; throw error; }
  }

  saveImage(buffer, { type, filename = "upload", maxBytes = this.maxBytes } = {}) {
    const ext = imageExtension(type);
    if (!ext) throw Object.assign(new Error("Поддерживаются JPG, PNG и WebP"), { status: 400, code: "INVALID_IMAGE_TYPE" });
    if (!Buffer.isBuffer(buffer) || !buffer.length) throw Object.assign(new Error("Пустой файл"), { status: 400, code: "EMPTY_IMAGE" });
    if (buffer.length > Number(maxBytes || this.maxBytes)) throw Object.assign(new Error("Файл больше 8 МБ"), { status: 413, code: "IMAGE_TOO_LARGE" });
    if (!imageMagic(type, buffer)) throw Object.assign(new Error("Файл не похож на изображение"), { status: 400, code: "INVALID_IMAGE_MAGIC" });
    const prefix = safeFilename(filename);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const name = prefix + "-" + Date.now().toString(36) + "-" + crypto.randomBytes(8).toString("hex") + "." + ext;
      const key = "uploads/" + name;
      const target = path.join(this.uploadsDir, name);
      if (this.fs.existsSync(target)) continue;
      const tempName = "." + name + ".partial";
      const temp = path.join(this.uploadsDir, tempName);
      let fd = null;
      try {
        fd = this.fs.openSync(temp, "wx", 0o600);
        this.fs.writeFileSync(fd, buffer);
        this.fs.fsyncSync(fd);
        this.fs.closeSync(fd);
        fd = null;
        // Atomic same-filesystem rename: readers never see the partial file.
        this.fs.renameSync(temp, target);
        return key;
      } catch (error) {
        if (fd !== null) { try { this.fs.closeSync(fd); } catch { /* ignore */ } }
        try { this.fs.unlinkSync(temp); } catch { /* ignore */ }
        if (error && error.status) throw error;
        throw Object.assign(new Error("Не удалось сохранить изображение"), { status: 503, code: "STORAGE_WRITE_FAILED", cause: error });
      }
    }
    throw Object.assign(new Error("Не удалось сформировать уникальное имя файла"), { status: 503, code: "STORAGE_COLLISION" });
  }
}

function storageFromEnv(env = process.env, baseDir = process.cwd()) {
  const configured = String(env.STORAGE_DIR || "").trim();
  if (!configured) {
    throw Object.assign(new Error("STORAGE_DIR is required (no implicit fallback storage)"), { code: "STORAGE_CONFIG" });
  }
  const root = path.isAbsolute(configured) ? configured : path.resolve(baseDir, configured);
  return new StorageService({
    root,
    maxBytes: Number(env.MAX_UPLOAD_BYTES || 8 * 1024 * 1024)
  });
}

function configureStorage(service) { configuredStorage = service; return service; }
function getConfiguredStorage() { return configuredStorage; }

module.exports = {
  StorageService,
  storageFromEnv,
  configureStorage,
  getConfiguredStorage,
  imageMagic,
  imageExtension,
  safeFilename
};
