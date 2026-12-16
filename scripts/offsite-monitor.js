"use strict";

/* Phase 18.8 offsite availability/capacity/remote-gap monitoring. */
const fs = require("node:fs");
const { S3CompatibleStorage } = require("../offsite-storage");
const STATUS = process.env.OFFSITE_STATUS_FILE || "/tmp/phase188-offsite-status.json";
const MAX_REMOTE = Number(process.env.OFFSITE_REMOTE_MAX_BYTES || 0);
function atomicJson(file, value) { const tmp = file + ".tmp-" + process.pid; fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 }); fs.renameSync(tmp, file); }
(async () => {
  const status = JSON.parse(fs.readFileSync(STATUS, "utf8"));
  const storage = new S3CompatibleStorage();
  const health = await storage.health();
  const now = Date.now();
  status.generated_at = new Date(now).toISOString();
  status.storage_available = Boolean(health.available);
  status.last_check_at = status.generated_at;
  if (!health.available) {
    status.recovery_ready = false; status.last_check_status = "failed"; status.last_check_error = health.error || "storage unavailable";
    atomicJson(STATUS, status);
    console.log(JSON.stringify({ status: "failed", storage_available: false, error: status.last_check_error }));
    process.exit(1);
  }
  const remote = await storage.list("", true);
  const remoteKeys = new Set(remote.map((x) => x.name));
  const remoteBytes = remote.reduce((n, x) => n + Number(x.size || 0), 0);
  const expected = (status.objects || []).filter((o) => /^(base|wal|metadata)\//.test(o.key) && !o.key.endsWith("offsites-manifest.json"));
  const missing = expected.filter((o) => !remoteKeys.has(o.key)).map((o) => o.key);
  const missingWal = missing.filter((k) => k.startsWith("wal/") && /^wal\/[0-9A-F]{24}\.enc$/.test(k));
  const incomplete = await storage.listIncomplete();
  status.remote_objects = remote.length; status.remote_bytes = remoteBytes;
  status.missing_remote_objects = missing.length; status.missing_remote_wal = missingWal.length;
  status.missing_remote_keys = missing.slice(0, 50);
  status.incomplete_uploads = incomplete.length;
  status.remote_capacity_low = MAX_REMOTE > 0 && remoteBytes > MAX_REMOTE;
  status.remote_max_bytes = MAX_REMOTE || null;
  status.offsite_age_seconds = status.last_success_at && Number.isFinite(Date.parse(status.last_success_at)) ? (now - Date.parse(status.last_success_at)) / 1000 : null;
  status.base_remote_present = remoteKeys.has([...remoteKeys].find((x) => /^base\/.*\.tar\.gz\.enc$/.test(x)) || "");
  status.recovery_ready = Boolean(status.storage_available && status.base_remote_present && status.missing_remote_wal === 0 && status.incomplete_uploads === 0 && status.remote_capacity_low === false);
  status.last_check_status = "success"; status.last_check_error = null;
  atomicJson(STATUS, status);
  console.log(JSON.stringify({ status: "success", storage_available: true, remote_objects: remote.length, remote_bytes: remoteBytes, missing_remote_wal: status.missing_remote_wal, incomplete_uploads: status.incomplete_uploads, remote_capacity_low: status.remote_capacity_low, recovery_ready: status.recovery_ready, offsite_age_seconds: status.offsite_age_seconds }));
  process.exit(status.recovery_ready ? 0 : 2);
})().catch((e) => { console.error(JSON.stringify({ status: "failed", error: String(e.message || e).slice(0, 300) })); process.exit(1); });
