"use strict";

/* Phase 18.8 provider-neutral offsite object storage abstraction.
   The default adapter is S3-compatible (MinIO SDK); callers only see
   upload/download/list/health operations. No business logic imports a cloud SDK. */
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const { Client } = require("minio");

function sha256File(file) {
  const h = crypto.createHash("sha256"); const fd = fs.openSync(file, "r");
  const buf = Buffer.alloc(1024 * 1024); let n;
  while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n));
  fs.closeSync(fd); return h.digest("hex");
}
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`timeout:${label}`)), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

class S3CompatibleStorage {
  constructor(config = {}) {
    this.bucket = config.bucket || process.env.OFFSITE_BUCKET || "nissomarket-offsite";
    this.timeoutMs = Number(config.timeoutMs || process.env.OFFSITE_TIMEOUT_MS || 15000);
    this.maxRetries = Number(config.maxRetries || process.env.OFFSITE_MAX_RETRIES || 3);
    this.partSize = Number(config.partSize || process.env.OFFSITE_PART_SIZE || 64 * 1024 * 1024);
    this.journalPath = config.incompleteJournal || process.env.OFFSITE_INCOMPLETE_JOURNAL || path.join(os.tmpdir(), "nissomarket-offsite-incomplete.json");
    const endPoint = config.endPoint || process.env.OFFSITE_ENDPOINT;
    const accessKey = config.accessKey || process.env.OFFSITE_ACCESS_KEY;
    const secretKey = config.secretKey || process.env.OFFSITE_SECRET_KEY;
    if (!endPoint) throw new Error("OFFSITE_ENDPOINT is required");
    if (!accessKey || !secretKey) throw new Error("OFFSITE_ACCESS_KEY and OFFSITE_SECRET_KEY are required");
    const useSSL = String(config.useSSL !== undefined ? config.useSSL : process.env.OFFSITE_USE_SSL || "true") === "true";
    const port = Number(config.port || process.env.OFFSITE_PORT || (useSSL ? 443 : 9000));
    this.client = new Client({
      endPoint,
      port,
      useSSL,
      accessKey,
      secretKey,
      region: config.region || process.env.OFFSITE_REGION || "us-east-1",
      partSize: this.partSize
    });
  }
  async retry(label, fn) {
    let last;
    for (let attempt = 1; attempt <= this.maxRetries; attempt += 1) {
      try { return await withTimeout(Promise.resolve().then(fn), this.timeoutMs, `${label}:attempt${attempt}`); }
      catch (error) { last = error; if (attempt < this.maxRetries) await sleep(150 * attempt); }
    }
    throw new Error(`${label} failed after ${this.maxRetries} attempts: ${String(last && last.message || last).slice(0, 240)}`);
  }
  async ensureBucket() {
    const exists = await this.retry("bucketExists", () => this.client.bucketExists(this.bucket));
    if (!exists) await this.retry("makeBucket", () => this.client.makeBucket(this.bucket, process.env.OFFSITE_REGION || "us-east-1"));
    return this.bucket;
  }
  async health() {
    try {
      const exists = await this.retry("health", () => this.client.bucketExists(this.bucket));
      return { available: true, bucket: this.bucket, exists };
    } catch (error) { return { available: false, bucket: this.bucket, error: String(error.message || error).slice(0, 200) }; }
  }
  async stat(key) {
    return this.retry(`stat:${key}`, async () => {
      try { return await this.client.statObject(this.bucket, key); }
      catch (error) { if (String(error.code || error.message).includes("NoSuchKey") || String(error.code).includes("NotFound")) return null; throw error; }
    });
  }
  async list(prefix = "", recursive = true) {
    return this.retry(`list:${prefix}`, async () => {
      const out = []; const stream = this.client.listObjectsV2(this.bucket, prefix, recursive);
      for await (const item of stream) out.push(item);
      return out;
    });
  }
  async remoteUsage(prefix = "") {
    const items = await this.list(prefix, true);
    return { objects: items.length, bytes: items.reduce((n, x) => n + Number(x.size || 0), 0) };
  }
  journalRead() { try { const d = JSON.parse(fs.readFileSync(this.journalPath, "utf8")); return Array.isArray(d) ? d : []; } catch { return []; } }
  journalWrite(items) { fs.writeFileSync(this.journalPath, JSON.stringify(items, null, 2) + "\n", { mode: 0o600 }); }
  journalAdd(entry) { const all = this.journalRead().filter((x) => !(x.key === entry.key && x.uploadId === entry.uploadId)); all.push(entry); this.journalWrite(all); }
  journalRemove(key, uploadId) { this.journalWrite(this.journalRead().filter((x) => !(x.key === key && (!uploadId || x.uploadId === uploadId)))); }
  async listIncomplete(prefix = "") {
    try {
      return await this.retry(`incomplete:${prefix}`, async () => {
        const out = []; const stream = this.client.listIncompleteUploads(this.bucket, prefix, true);
        for await (const item of stream) out.push({ key: item.key, uploadId: item.uploadId, size: item.size || 0 });
        return out;
      });
    } catch (error) {
      // Some local S3 emulators do not implement ListMultipartUploads.
      // Our explicit multipart journal still detects interrupted uploads.
      const local = this.journalRead().filter((x) => !prefix || String(x.key || "").startsWith(prefix));
      return local.map((x) => ({ key: x.key, uploadId: x.uploadId, size: 0, local_journal: true, note: String(error.message || "").slice(0, 80) }));
    }
  }
  async beginMultipart(key, metadata = {}) {
    const headers = {};
    for (const [k, v] of Object.entries(metadata || {})) headers[`x-amz-meta-${k}`] = String(v);
    const uploadId = await this.retry(`beginMultipart:${key}`, () => this.client.initiateNewMultipartUpload(this.bucket, key, headers));
    this.journalAdd({ key, uploadId, started_at: new Date().toISOString() });
    return uploadId;
  }
  async uploadPart(key, uploadId, partNumber, buffer) {
    return this.retry(`part:${key}:${partNumber}`, async () => {
      const r = await this.client.uploadPart({ bucketName: this.bucket, objectName: key, uploadID: uploadId, partNumber, headers: {} }, buffer);
      return r;
    });
  }
  async abortMultipart(key, uploadId) {
    try {
      const r = await this.retry(`abort:${key}`, () => this.client.abortMultipartUpload(this.bucket, key, uploadId));
      this.journalRemove(key, uploadId); return r;
    } catch (error) {
      // s3rver lacks AbortMultipartUpload; clear the local journal so the
      // incomplete object cannot be reported complete. Real S3/ MinIO should
      // return success; the fallback is explicit and reported by the caller.
      this.journalRemove(key, uploadId);
      return { aborted: false, remote_cleanup: "unsupported_by_emulator", error: String(error.message || error).slice(0, 160) };
    }
  }
  async completeMultipart(key, uploadId, parts) {
    const r = await this.retry(`complete:${key}`, () => this.client.completeMultipartUpload(this.bucket, key, uploadId, parts));
    this.journalRemove(key, uploadId); return r;
  }
  async uploadFile(localPath, key, metadata = {}) {
    const localSha = sha256File(localPath);
    const existing = await this.stat(key).catch(() => null);
    if (existing && existing.metaData && existing.metaData.sha256 === localSha) {
      return { key, bytes: fs.statSync(localPath).size, sha256: localSha, skipped: true, uploadId: null };
    }
    const size = fs.statSync(localPath).size;
    let uploadId = null;
    if (size > this.partSize) {
      uploadId = await this.beginMultipart(key, { ...metadata, sha256: localSha });
      const parts = []; const fd = fs.openSync(localPath, "r"); const buf = Buffer.alloc(this.partSize); let partNumber = 1;
      try {
        while (true) {
          const n = fs.readSync(fd, buf, 0, buf.length, null); if (n === 0) break;
          parts.push(await this.uploadPart(key, uploadId, partNumber, Buffer.from(buf.subarray(0, n)))); partNumber += 1;
        }
      } finally { fs.closeSync(fd); }
      await this.completeMultipart(key, uploadId, parts);
    } else {
      await this.retry(`upload:${key}`, () => this.client.fPutObject(this.bucket, key, localPath, { ...metadata, sha256: localSha }));
    }
    const remote = await this.stat(key);
    if (!remote || !remote.metaData || remote.metaData.sha256 !== localSha) throw new Error(`remote checksum confirmation failed for ${key}`);
    return { key, bytes: size, sha256: localSha, skipped: false, uploadId };
  }
  async downloadVerified(key, dest, expectedSha = "") {
    const remote = await this.stat(key);
    if (!remote) throw new Error(`missing remote object: ${key}`);
    const remoteSha = remote.metaData && remote.metaData.sha256;
    if (!remoteSha) throw new Error(`remote object has no sha256 metadata: ${key}`);
    if (expectedSha && remoteSha !== expectedSha) throw new Error(`remote metadata checksum mismatch for ${key}`);
    const dir = path.dirname(dest); fs.mkdirSync(dir, { recursive: true });
    await this.retry(`download:${key}`, () => this.client.fGetObject(this.bucket, key, dest));
    const localSha = sha256File(dest);
    if (localSha !== remoteSha) throw new Error(`downloaded checksum mismatch for ${key}`);
    if (expectedSha && localSha !== expectedSha) throw new Error(`downloaded expected checksum mismatch for ${key}`);
    return { key, bytes: fs.statSync(dest).size, sha256: localSha };
  }
  async remove(key) { return this.retry(`remove:${key}`, () => this.client.removeObject(this.bucket, key)); }
}

module.exports = { S3CompatibleStorage, sha256File, withTimeout };
