"use strict";

/* Phase 18.7 local WAL lifecycle and recovery readiness monitor.
   Writes an atomic JSON status file for the existing alert evaluator.
   No external notification is performed. */
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");

const ARCHIVE = path.resolve(process.env.WAL_ARCHIVE_DIR || "");
const STATUS = process.env.WAL_ARCHIVE_STATUS_FILE || "";
const PSQL = process.env.WAL_PSQL_BIN || "psql";
const CRYPTO = process.env.WAL_CRYPTO_JS || path.join(__dirname, "backup-crypto.js");
const BASE_DIR = process.env.BASE_BACKUP_DIR || "";
const BASE_MANIFEST = process.env.BASE_BACKUP_MANIFEST || (BASE_DIR ? BASE_DIR.replace(/\/+$/,"") + ".manifest.json" : "");
const STALE_SECONDS = Number(process.env.WAL_ARCHIVE_STALE_SECONDS || 900);
if (!ARCHIVE || !fs.existsSync(ARCHIVE)) { console.error(JSON.stringify({ ok: false, error: "WAL_ARCHIVE_DIR required" })); process.exit(1); }
function atomicJson(file, value) { const tmp = file + ".tmp-" + process.pid; fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 }); fs.renameSync(tmp, file); }
function psqlQuery(sql, port) {
  const env = { ...process.env };
  if (port) env.PGPORT = String(port);
  const r = spawnSync(PSQL, ["-X", "-At", "-F", "|", "-c", sql], { env, encoding: "utf8" });
  if (r.status !== 0) return { ok: false, error: (r.stderr || r.stdout || "psql failed").trim().slice(0, 300) };
  return { ok: true, lines: (r.stdout || "").trim().split("\n").filter(Boolean) };
}
function verifySegments() {
  const corrupt = [];
  const files = fs.readdirSync(ARCHIVE).filter((n) => /^[0-9A-F]{24}\.enc$/.test(n));
  for (const name of files) {
    const f = path.join(ARCHIVE, name); const magic = Buffer.from(fs.readFileSync(f).subarray(0, 5)).toString("ascii");
    if (magic === "NMBK1") {
      const tmp = path.join("/tmp", `wal-verify-${process.pid}-${name}`);
      const env = { ...process.env, BACKUP_ENCRYPTION_KEY_FILE: process.env.WAL_ARCHIVE_KEY_FILE || "/run/secrets/wal.key", BACKUP_ENCRYPTION_KEY_ID: (() => { try { return fs.readFileSync(process.env.WAL_ARCHIVE_KEY_ID_FILE || "/run/secrets/wal.key.id", "utf8").trim(); } catch { return "current"; } })() };
      const oldFile = process.env.WAL_ARCHIVE_KEY_OLD_FILE || "/run/secrets/wal.key.old";
      if (fs.existsSync(oldFile)) {
        env.BACKUP_ENCRYPTION_KEY_OLD_FILE = oldFile;
        try { env.BACKUP_ENCRYPTION_KEY_OLD_ID = fs.readFileSync(process.env.WAL_ARCHIVE_KEY_OLD_ID_FILE || "/run/secrets/wal.key.old.id", "utf8").trim(); } catch {}
      }
      const r = spawnSync("node", [CRYPTO, "decrypt", f, tmp], { env, encoding: "utf8" });
      try { fs.unlinkSync(tmp); } catch {}
      if (r.status !== 0) corrupt.push(name);
    } else {
      const side = f + ".sha256"; if (!fs.existsSync(side)) { corrupt.push(name); continue; }
      const expected = fs.readFileSync(side, "utf8").trim(); const actual = crypto.createHash("sha256").update(fs.readFileSync(f)).digest("hex");
      if (expected !== actual) corrupt.push(name);
    }
  }
  return corrupt;
}
const archiver = psqlQuery("SELECT archived_count,failed_count,last_archived_wal,COALESCE(to_char(last_archived_time AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'),''),last_failed_wal,COALESCE(to_char(last_failed_time AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'),'') FROM pg_stat_archiver;");
let archived = 0, failed = 0, lastSeg = null, lastAt = null, lastFailedWal = null, lastFailedAt = null, archiveError = null;
if (archiver.ok && archiver.lines.length) {
  const p = archiver.lines[0].split("|"); archived = Number(p[0] || 0); failed = Number(p[1] || 0); lastSeg = p[2] || null; lastAt = p[3] || null; lastFailedWal = p[4] || null; lastFailedAt = p[5] || null;
} else archiveError = archiver.error || "no archiver row";
const files = fs.readdirSync(ARCHIVE).filter((n) => /^[0-9A-F]{24}\.enc$/.test(n)).sort();
const segments = files.map((n) => n.slice(0, 24));
let missing = []; let required = null;
try { const m = JSON.parse(fs.readFileSync(BASE_MANIFEST, "utf8")); required = m.required_wal_start_segment || null; } catch {}
const visible = required ? segments.slice(Math.max(0, segments.indexOf(required))) : segments;
if (required && !segments.includes(required)) missing.push(required);
if (lastSeg && /^[0-9A-F]{24}/.test(lastSeg) && !segments.includes(lastSeg.slice(0, 24))) missing.push(lastSeg.slice(0, 24));
for (let i = 1; i < visible.length; i += 1) {
  const a = BigInt("0x" + visible[i - 1].slice(8)); const b = BigInt("0x" + visible[i].slice(8)); if (b !== a + 1n) missing.push(`${visible[i - 1]}..${visible[i]}`);
}
let st; try { st = fs.statfsSync(ARCHIVE); } catch {}
const diskFree = st ? Number(st.bavail) * Number(st.bsize) : null; const diskTotal = st ? Number(st.blocks) * Number(st.bsize) : null;
const now = Date.now();
const age = lastAt && Number.isFinite(Date.parse(lastAt)) ? (now - Date.parse(lastAt)) / 1000 : null;
const failedAge = lastFailedAt && Number.isFinite(Date.parse(lastFailedAt)) ? (now - Date.parse(lastFailedAt)) / 1000 : null;
let base = null;
try { const m = JSON.parse(fs.readFileSync(BASE_MANIFEST, "utf8")); const at = Date.parse((m.base_start_time || "").replace(/ UTC$/, "Z").replace(" ", "T")); base = { manifest: BASE_MANIFEST, base_start_time: m.base_start_time, digest: m.digest, timeline: m.timeline, pg_major: m.pg_major, required_wal_start_segment: m.required_wal_start_segment, age_seconds: Number.isFinite(at) ? (now - at) / 1000 : null }; } catch {}
const corrupt = process.env.WAL_VERIFY_AUTH === "0" ? [] : verifySegments();
let recovery = { checked: false, ready: null };
const archiveReady = !archiveError && missing.length === 0 && corrupt.length === 0 && Boolean(base) && Boolean(required) && segments.includes(required);
if (process.env.RECOVERY_PG_PORT) {
  const target = psqlQuery("SELECT pg_is_in_recovery();", process.env.RECOVERY_PG_PORT);
  const targetReady = target.ok && target.lines[0] === "f";
  const blocked = [];
  if (!target.ok) blocked.push("target_unavailable");
  if (target.ok && target.lines[0] !== "f") blocked.push("target_in_recovery");
  if (!base) blocked.push("base_backup_missing");
  if (!required || !segments.includes(required)) blocked.push("required_wal_missing");
  if (missing.length) blocked.push("missing_segments");
  if (corrupt.length) blocked.push("corrupt_segments");
  recovery = { checked: true, port: Number(process.env.RECOVERY_PG_PORT), target_ready: targetReady, archive_ready: archiveReady, ready: targetReady && archiveReady, in_recovery: target.ok ? target.lines[0] === "t" : null, blocked_reasons: blocked, error: target.ok ? null : target.error };
}
const lastAtMs = lastAt ? Date.parse(lastAt) : null;
const status = {
  generated_at: new Date(now).toISOString(), archive_dir: ARCHIVE, archived_count: archived, failed_count: failed,
  last_archived_segment: lastSeg, last_archived_at: lastAt, archive_age_seconds: age,
  last_failed_wal: lastFailedWal, last_failed_at: lastFailedAt, last_failure_age_seconds: failedAge,
  missing_segments: missing, corrupt_segments: corrupt, segment_count: segments.length,
  disk_free_bytes: diskFree, disk_total_bytes: diskTotal, disk_min_free_bytes: Number(process.env.WAL_DISK_MIN_FREE_BYTES || 0),
  base_backup: base, recovery, archive_error: archiveError,
  recent_failure: failed > 0 && failedAge !== null && failedAge <= Number(process.env.WAL_ARCHIVE_FAILURE_WINDOW_SECONDS || 900),
  healthy: !archiveError && !(failed > 0 && failedAge !== null && failedAge <= Number(process.env.WAL_ARCHIVE_FAILURE_WINDOW_SECONDS || 900)) && missing.length === 0 && corrupt.length === 0 && (age === null || age <= STALE_SECONDS) && (diskFree === null || diskFree >= Number(process.env.WAL_DISK_MIN_FREE_BYTES || 0))
};
if (STATUS) atomicJson(STATUS, status);
console.log(JSON.stringify(status));
