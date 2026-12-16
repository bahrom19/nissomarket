"use strict";

/* Phase 18.7 base backup validation.
   Verifies required control files, pg_controldata, PG major version,
   timeline, checksum digest and required WAL segment coverage. */
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");

const BASE = path.resolve(process.env.BASE_BACKUP_DIR || "");
const ARCHIVE = process.env.WAL_ARCHIVE_DIR ? path.resolve(process.env.WAL_ARCHIVE_DIR) : "";
const MANIFEST = process.env.BASE_BACKUP_MANIFEST || (BASE.replace(/\/+$/,"") + ".manifest.json");
const CONTROLDATA = process.env.PG_CONTROLDATA_BIN || "pg_controldata";
const WRITE = process.argv.includes("--write");
if (!BASE || !fs.existsSync(BASE)) { console.error(JSON.stringify({ ok: false, error: "BASE_BACKUP_DIR is required" })); process.exit(1); }
const required = ["PG_VERSION", "global/pg_control", "backup_label", "postgresql.conf"];
for (const rel of required) if (!fs.existsSync(path.join(BASE, rel))) { console.error(JSON.stringify({ ok: false, error: "missing required base file", file: rel })); process.exit(1); }
const pgVersion = fs.readFileSync(path.join(BASE, "PG_VERSION"), "utf8").trim();
const pgMajor = pgVersion.split(".")[0];
const expectedMajor = process.env.EXPECTED_PG_MAJOR || pgMajor;
if (String(expectedMajor) !== String(pgMajor)) { console.error(JSON.stringify({ ok: false, error: "PostgreSQL major mismatch", expected: expectedMajor, actual: pgMajor })); process.exit(2); }
const label = fs.readFileSync(path.join(BASE, "backup_label"), "utf8");
const labelStart = /^START WAL LOCATION:\s*([0-9A-Fa-f/]+)/m.exec(label)?.[1] || null;
const labelTimeline = /^START TIMELINE:\s*(\d+)/m.exec(label)?.[1] || null;
const labelTimeText = /^START TIME:\s*(.+)$/m.exec(label)?.[1]?.trim() || null;
if (!labelStart || !labelTimeline || !labelTimeText) { console.error(JSON.stringify({ ok: false, error: "invalid backup_label" })); process.exit(3); }
function segmentForLsn(lsn, timeline) {
  const [hi, lo] = lsn.split("/").map((x) => BigInt("0x" + x));
  const lsnValue = hi * 0x100000000n + lo;
  const segmentNumber = lsnValue / (16n * 1024n * 1024n);
  const log = segmentNumber / 256n;
  const seg = segmentNumber % 256n;
  const tl = BigInt(timeline || 1).toString(16).toUpperCase().padStart(8, "0");
  return tl + log.toString(16).toUpperCase().padStart(8, "0") + seg.toString(16).toUpperCase().padStart(8, "0");
}
const requiredSegment = segmentForLsn(labelStart, labelTimeline);
const control = spawnSync(CONTROLDATA, [BASE], { encoding: "utf8" });
if (control.status !== 0) { console.error(JSON.stringify({ ok: false, error: "pg_controldata failed", detail: (control.stderr || control.stdout || "").slice(0, 200) })); process.exit(4); }
const out = control.stdout;
const ctl = {
  clusterState: /^Database cluster state:\s*(.+)$/m.exec(out)?.[1]?.trim() || null,
  checkpointLocation: /^Latest checkpoint location:\s*([0-9A-Fa-f/]+)/m.exec(out)?.[1] || null,
  timeline: /^Latest checkpoint's TimeLineID:\s*(\d+)/m.exec(out)?.[1] || null,
  checkpointTime: /^Time of latest checkpoint:\s*(.+)$/m.exec(out)?.[1]?.trim() || null
};
if (!ctl.checkpointLocation || !ctl.timeline || !ctl.checkpointTime) { console.error(JSON.stringify({ ok: false, error: "pg_controldata missing fields", control: ctl })); process.exit(5); }
if (String(ctl.timeline) !== String(labelTimeline)) { console.error(JSON.stringify({ ok: false, error: "timeline mismatch", label: labelTimeline, control: ctl.timeline })); process.exit(6); }
function walk(dir) {
  let result = [];
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name); const st = fs.statSync(p);
    if (st.isDirectory()) result = result.concat(walk(p)); else if (st.isFile()) result.push(p);
  }
  return result;
}
const files = walk(BASE).filter((p) => path.basename(p) !== "base.manifest.json").sort();
const h = crypto.createHash("sha256"); let bytes = 0;
for (const f of files) { const buf = fs.readFileSync(f); bytes += buf.length; h.update(Buffer.from(path.relative(BASE, f) + "\0")); h.update(buf); h.update(Buffer.from("\0")); }
const digest = h.digest("hex");
let archiveOk = null; let missing = [];
if (ARCHIVE) {
  if (!fs.existsSync(ARCHIVE)) { archiveOk = false; missing = [requiredSegment]; }
  else {
    const names = fs.readdirSync(ARCHIVE).filter((n) => n.endsWith(".enc") && /^[0-9A-F]{24}\.enc$/.test(n)).map((n) => n.slice(0, 24));
    archiveOk = names.includes(requiredSegment); if (!archiveOk) missing.push(requiredSegment);
  }
}
const current = {
  schema_version: 1, kind: "pg-basebackup", pg_version: pgVersion, pg_major: pgMajor,
  timeline: String(ctl.timeline), checkpoint_location: ctl.checkpointLocation,
  checkpoint_time: ctl.checkpointTime, base_start_time: labelTimeText,
  required_wal_start_segment: requiredSegment, required_wal_segment_present: archiveOk,
  file_count: files.length, bytes, digest, digest_method: "relative-path-nul-content-nul-sha256"
};
let prior = null;
try { prior = JSON.parse(fs.readFileSync(MANIFEST, "utf8")); } catch {}
if (WRITE) {
  const tmp = MANIFEST + ".tmp-" + process.pid;
  fs.writeFileSync(tmp, JSON.stringify({ ...current, recorded_at: new Date().toISOString() }, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, MANIFEST);
  console.log(JSON.stringify({ ok: true, wrote: MANIFEST, ...current }));
  process.exit(0);
}
if (!prior) { console.error(JSON.stringify({ ok: false, error: "base manifest missing", manifest: MANIFEST })); process.exit(7); }
const checks = ["pg_major", "timeline", "checkpoint_location", "required_wal_start_segment", "digest"];
const mismatches = checks.filter((k) => String(prior[k]) !== String(current[k]));
if (mismatches.length) { console.error(JSON.stringify({ ok: false, error: "base manifest mismatch", mismatches, prior, current })); process.exit(8); }
if (archiveOk === false) { console.error(JSON.stringify({ ok: false, error: "required WAL segment missing from archive", missing })); process.exit(9); }
console.log(JSON.stringify({ ok: true, ...current }));
