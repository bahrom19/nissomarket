"use strict";

/* Phase 18.8 encrypted offsite replication to S3-compatible storage.
   Uploads only encrypted base/WAL objects and metadata; never deletes local
   backups and never uploads key material. */
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { S3CompatibleStorage, sha256File } = require("../offsite-storage");

const BASE_DIR = process.env.OFFSITE_BASE_DIR || "";
const WAL_DIR = process.env.OFFSITE_WAL_DIR || "";
const META_FILES = (process.env.OFFSITE_META_FILES || "").split(":").filter(Boolean);
const STATUS = process.env.OFFSITE_STATUS_FILE || "";
const MIN_FREE = Number(process.env.OFFSITE_MIN_FREE_BYTES || 256 * 1024 * 1024);
const MAX_REMOTE = Number(process.env.OFFSITE_REMOTE_MAX_BYTES || 0);
const REQUIRED_WAL = Number(process.env.OFFSITE_REQUIRED_WAL || 1);
function atomicJson(file, value) { if (!file) return; const tmp = file + ".tmp-" + process.pid; fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 }); fs.renameSync(tmp, file); }
function baseStatus() { try { return JSON.parse(fs.readFileSync(STATUS, "utf8")); } catch { return {}; } }
async function main() {
  const previous = baseStatus(); const status = { ...previous, generated_at: new Date().toISOString(), storage_available: false, upload_failures: 0, checksum_failures: 0, incomplete_uploads: 0, missing_remote_wal: 0, uploaded: 0, skipped: 0, bytes: 0, objects: [], last_status: "failed", last_error: null };
  const storage = new S3CompatibleStorage();
  try {
    if (!BASE_DIR || !fs.existsSync(BASE_DIR)) throw new Error("offsite base directory missing");
    if (!WAL_DIR || !fs.existsSync(WAL_DIR)) throw new Error("offsite WAL directory missing");
    const st = fs.statfsSync(WAL_DIR); const free = Number(st.bavail) * Number(st.bsize);
    if (free < MIN_FREE) throw new Error(`insufficient local disk: ${free} < ${MIN_FREE}`);
    const health = await storage.health(); status.storage_available = Boolean(health.available);
    if (!health.available) throw new Error("offsite storage unavailable: " + (health.error || "unknown"));
    await storage.ensureBucket();
    const localFiles = [];
    for (const name of fs.readdirSync(BASE_DIR)) if (fs.statSync(path.join(BASE_DIR, name)).isFile()) localFiles.push({ key: `base/${name}`, file: path.join(BASE_DIR, name) });
    for (const name of fs.readdirSync(WAL_DIR)) if (fs.statSync(path.join(WAL_DIR, name)).isFile()) localFiles.push({ key: `wal/${name}`, file: path.join(WAL_DIR, name) });
    for (const f of META_FILES) localFiles.push({ key: `metadata/${path.basename(f)}`, file: path.resolve(f) });
    const walExpected = fs.readdirSync(WAL_DIR).filter((n) => /^[0-9A-F]{24}\.enc$/.test(n));
    const usage = await storage.remoteUsage();
    const localBytes = localFiles.reduce((n, x) => n + fs.statSync(x.file).size, 0);
    if (MAX_REMOTE > 0 && usage.bytes + localBytes > MAX_REMOTE) throw new Error(`remote capacity limit: ${usage.bytes}+${localBytes} > ${MAX_REMOTE}`);
    const incompleteBefore = await storage.listIncomplete(); status.incomplete_uploads = incompleteBefore.length;
    if (incompleteBefore.length) throw new Error(`incomplete uploads present: ${incompleteBefore.length}`);
    for (const item of localFiles) {
      try {
        const localSha = sha256File(item.file);
        const r = await storage.uploadFile(item.file, item.key, { kind: item.key.split("/")[0], sha256: localSha, source: path.basename(item.file) });
        if (r.skipped) status.skipped += 1; else status.uploaded += 1;
        status.bytes += r.bytes; status.objects.push({ key: item.key, bytes: r.bytes, sha256: localSha, skipped: Boolean(r.skipped) });
      } catch (error) {
        status.upload_failures += 1; status.last_error = String(error.message || error).slice(0, 300);
        if (/checksum|sha256|authentication|corrupt/i.test(String(error.message))) status.checksum_failures += 1;
        throw error;
      }
    }
    const remoteWal = (await storage.list("wal/", true)).map((o) => o.name.replace(/^wal\//, "")).filter((n) => /^[0-9A-F]{24}\.enc$/.test(n));
    const missing = walExpected.filter((n) => !remoteWal.includes(n));
    if (missing.length) { status.missing_remote_wal = missing.length; throw new Error(`missing remote WAL: ${missing.length}`); }
    if (remoteWal.length < REQUIRED_WAL) throw new Error(`too few remote WAL segments: ${remoteWal.length}`);
    const usageAfter = await storage.remoteUsage();
    status.remote_objects = usageAfter.objects; status.remote_bytes = usageAfter.bytes;
    const manifest = { schema_version: 1, kind: "offsite-replication-manifest", generated_at: new Date().toISOString(), objects: status.objects };
    const tmp = path.join("/tmp", `phase188-offsite-manifest-${process.pid}.json`); fs.writeFileSync(tmp, JSON.stringify(manifest, null, 2));
    await storage.uploadFile(tmp, "metadata/offsites-manifest.json", { kind: "metadata", sha256: sha256File(tmp) }); fs.unlinkSync(tmp);
    status.last_status = "success"; status.last_success_at = new Date().toISOString(); status.last_error = null;
    status.last_upload_at = status.last_success_at; status.recovery_ready = true;
    status.storage_available = true;
  } catch (error) {
    status.last_status = "failed"; status.last_error = String(error.message || error).slice(0, 400); status.last_failure_at = new Date().toISOString(); status.recovery_ready = false;
    status.last_success_at = previous.last_success_at || null;
    status.upload_failures = Math.max(1, status.upload_failures || 0);
    const health = await storage.health().catch(() => ({ available: false }));
    status.storage_available = Boolean(health.available);
  }
  atomicJson(STATUS, status);
  console.log(JSON.stringify({ status: status.last_status, uploaded: status.uploaded, skipped: status.skipped, objects: status.objects.length, upload_failures: status.upload_failures, missing_remote_wal: status.missing_remote_wal, storage_available: status.storage_available, last_error: status.last_error }));
  process.exit(status.last_status === "success" ? 0 : 1);
}
main().catch((error) => { console.error(JSON.stringify({ status: "failed", error: String(error.message || error).slice(0, 300) })); process.exit(1); });
