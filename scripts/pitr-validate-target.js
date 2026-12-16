"use strict";

/* Phase 18.7 recovery target validation.
   Fails before target startup for invalid/unsafe targets. */
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const targetRaw = process.env.RECOVERY_TARGET_TIME || "";
const baseDir = process.env.BASE_BACKUP_DIR || "";
const archiveDir = process.env.WAL_ARCHIVE_DIR || "";
const manifestFile = process.env.BASE_BACKUP_MANIFEST || (baseDir ? baseDir.replace(/\/+$/,"") + ".manifest.json" : "");
const markersFile = process.env.RECOVERY_MARKERS_FILE || "";
function fail(code, message, detail = {}) { console.error(JSON.stringify({ ok: false, code, error: message, ...detail })); process.exit(1); }
const timestampRe = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:?\d{2})$/;
if (!timestampRe.test(targetRaw)) fail("INVALID_TIMESTAMP", "recovery target must be an ISO-8601 UTC timestamp with timezone", { target: targetRaw });
if (!/(?:Z|[+-]00:?00)$/.test(targetRaw)) fail("NON_UTC_TARGET", "recovery target must be given in UTC", { target: targetRaw });
const targetMs = Date.parse(targetRaw.replace(" ", "T"));
if (!Number.isFinite(targetMs)) fail("INVALID_TIMESTAMP", "recovery target cannot be parsed", { target: targetRaw });
if (!baseDir || !fs.existsSync(manifestFile)) fail("BASE_MANIFEST_MISSING", "base backup manifest not found", { manifest: manifestFile });
let manifest; try { manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8")); } catch { fail("BASE_MANIFEST_INVALID", "base backup manifest is not valid JSON"); }
const baseStartText = manifest.base_start_time || "";
const baseStartMs = Date.parse(baseStartText.replace(/ UTC$/, "Z").replace(" ", "T"));
if (!Number.isFinite(baseStartMs)) fail("BASE_TIME_INVALID", "base backup start time is invalid", { base_start_time: baseStartText });
if (targetMs < baseStartMs) fail("TARGET_BEFORE_BASE", "recovery target is before the base backup start; refusing to silently recover a different point", { target: new Date(targetMs).toISOString(), base_start: new Date(baseStartMs).toISOString() });
function walk(dir) { let out = []; for (const n of fs.readdirSync(dir)) { const p = path.join(dir, n); const st = fs.statSync(p); if (st.isDirectory()) out = out.concat(walk(p)); else if (st.isFile()) out.push(p); } return out; }
function baseDigest() { const h = crypto.createHash("sha256"); for (const f of walk(baseDir).filter((p) => path.basename(p) !== "base.manifest.json").sort()) { const b = fs.readFileSync(f); h.update(Buffer.from(path.relative(baseDir, f) + "\0")); h.update(b); h.update(Buffer.from("\0")); } return h.digest("hex"); }
if (manifest.digest && manifest.digest_method === "relative-path-nul-content-nul-sha256") {
  if (!fs.existsSync(baseDir)) fail("BASE_DIR_MISSING", "base backup directory for manifest verification is missing", { base: baseDir });
  const actualDigest = baseDigest();
  if (actualDigest !== manifest.digest) fail("BASE_MANIFEST_DIGEST_MISMATCH", "base manifest digest does not match the base backup contents", { expected: manifest.digest, actual: actualDigest });
}
let markers = null;
if (markersFile) {
  try { markers = JSON.parse(fs.readFileSync(markersFile, "utf8")); } catch { fail("MARKERS_INVALID", "recovery markers file is invalid"); }
}
const markerList = markers ? [["T1", markers.t1], ["T2", markers.t2], ["T3", markers.t3], ["T4", markers.t4]].filter(([, v]) => v).map(([name, v]) => ({ name, at: Date.parse(v), raw: v })).filter((m) => Number.isFinite(m.at)).sort((a, b) => a.at - b.at) : [];
const maxMarker = markerList.length ? markerList[markerList.length - 1] : null;
if (maxMarker && targetMs > maxMarker.at) fail("TARGET_BEYOND_AVAILABLE_WAL", "recovery target is beyond the last known archived transaction marker", { target: new Date(targetMs).toISOString(), last_known_transaction: { name: maxMarker.name, at: new Date(maxMarker.at).toISOString() } });
// Archive continuity from the base's required WAL segment through the latest archived segment.
const requiredSeg = manifest.required_wal_start_segment;
let segments = [];
let missing = [];
if (!archiveDir || !fs.existsSync(archiveDir)) fail("ARCHIVE_MISSING", "WAL archive directory not found");
segments = fs.readdirSync(archiveDir).filter((n) => /^[0-9A-F]{24}\.enc$/.test(n)).map((n) => n.slice(0, 24)).sort();
if (!requiredSeg || !segments.includes(requiredSeg)) fail("MISSING_WAL", "base required WAL segment is not present in archive", { required_segment: requiredSeg });
const firstIdx = segments.indexOf(requiredSeg);
for (let i = firstIdx + 1; i < segments.length; i += 1) {
  const prev = segments[i - 1], cur = segments[i];
  // Compare complete 24-hex segment names; gaps are detected by normalizing the segment counter.
  const prevNum = BigInt("0x" + prev.slice(8)); const curNum = BigInt("0x" + cur.slice(8));
  if (curNum !== prevNum + 1n) missing.push(`${prev}..${cur}`);
}
if (missing.length) fail("MISSING_WAL", "WAL gap detected between required segment and latest archived segment", { missing });
// Optional status produced by lifecycle monitor may flag auth/corruption failures.
if (process.env.WAL_ARCHIVE_STATUS_FILE) {
  try {
    const ws = JSON.parse(fs.readFileSync(process.env.WAL_ARCHIVE_STATUS_FILE, "utf8"));
    if (Array.isArray(ws.corrupt_segments) && ws.corrupt_segments.length) fail("CORRUPT_WAL", "archive monitor reported corrupt WAL segments", { corrupt_segments: ws.corrupt_segments });
  } catch {}
}
let boundary = null; let between = null;
for (const m of markerList) if (Math.abs(m.at - targetMs) <= 1) boundary = m.name;
for (let i = 0; i < markerList.length - 1; i += 1) if (targetMs > markerList[i].at && targetMs < markerList[i + 1].at) between = `${markerList[i].name}..${markerList[i + 1].name}`;
console.log(JSON.stringify({ ok: true, target: new Date(targetMs).toISOString(), base_start: new Date(baseStartMs).toISOString(), target_after_base: true, marker_boundary: boundary, marker_interval: between, required_wal_segment: requiredSeg, archived_segments: segments.length, missing_segments: missing, available_markers: markerList.map((m) => ({ name: m.name, at: new Date(m.at).toISOString() })) }));
