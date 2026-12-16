"use strict";

/* Phase 18.5 isolated backup scheduler.
   Runs encrypted DB + uploads backups with a single job lock, bounded child
   execution, shared run ID, combined status and graceful shutdown. */
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..");
const BACKUP_DIR = process.env.BACKUP_DIR || "";
if (!BACKUP_DIR) { console.error(JSON.stringify({ event: "scheduler_config_error", error: "BACKUP_DIR is required" })); process.exit(2); }
const BACKUP_DIR_ABS = path.resolve(BACKUP_DIR);
const LOCK = path.resolve(process.env.BACKUP_JOB_LOCK || path.join(BACKUP_DIR_ABS, ".backup-job.lock"));
const STATUS = process.env.BACKUP_STATUS_FILE || "";
const INTERVAL = Number(process.env.BACKUP_INTERVAL_SECONDS || 0);
const SCHEDULE_TIME = process.env.BACKUP_SCHEDULE_TIME || "02:00";
const RUN_ON_START = process.env.BACKUP_RUN_ON_START === "1";
const ONCE = process.env.BACKUP_ONCE === "1";
const TIMEOUT_MS = Number(process.env.BACKUP_JOB_TIMEOUT_MS || 900000);
const LOG_FILE = process.env.BACKUP_SCHEDULER_LOG_FILE || "";
const keyConfigured = Boolean(process.env.BACKUP_ENCRYPTION_KEY || process.env.BACKUP_ENCRYPTION_KEY_FILE);
if (!keyConfigured) { console.error(JSON.stringify({ event: "scheduler_config_error", error: "BACKUP_ENCRYPTION_KEY or BACKUP_ENCRYPTION_KEY_FILE is required" })); process.exit(2); }

let running = false;
let shuttingDown = false;
let jobPromise = null;
let timer = null;
let forceTimer = null;

function log(event, fields = {}) {
  try { console.log(JSON.stringify({ ts: new Date().toISOString(), event, service: "backup-scheduler", ...fields })); } catch {}
}
function sanitize(text) {
  return String(text || "")
    .replace(/postgres(?:ql)?:\/\/\S+/gi, "[redacted-url]")
    .replace(/(password|secret|token|authorization)\s*[:=]\s*\S+/gi, "$1=[redacted]")
    .replace(/[\r\n\t]+/g, " ").slice(0, 2000);
}
function appendRunLog(runId, component, output) {
  if (!LOG_FILE) return;
  try { fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true }); fs.appendFileSync(LOG_FILE, JSON.stringify({ ts: new Date().toISOString(), run_id: runId, component, output: sanitize(output) }) + "\n", { mode: 0o600 }); } catch {}
}
function pidAlive(pid) { try { process.kill(pid, 0); return true; } catch { return false; } }
function acquireLock() {
  fs.mkdirSync(path.dirname(LOCK), { recursive: true });
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const fd = fs.openSync(LOCK, "wx", 0o600);
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, started_at: new Date().toISOString() }) + "\n");
      fs.closeSync(fd);
      return true;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      let owner = null;
      try { owner = JSON.parse(fs.readFileSync(LOCK, "utf8")); } catch {}
      if (owner && Number(owner.pid) && pidAlive(Number(owner.pid))) return false;
      try { fs.unlinkSync(LOCK); } catch {}
    }
  }
  return false;
}
function releaseLock() { try { if (fs.readFileSync(LOCK, "utf8").includes(String(process.pid))) fs.unlinkSync(LOCK); } catch {} }
function readJson(file) { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; } }
function atomicJson(file, value) {
  const tmp = file + ".tmp-" + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, file);
}
function runChild(script, env, runId, component) {
  return new Promise((resolve) => {
    const child = spawn("bash", [path.join(ROOT, "scripts", script)], { env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let timedOut = false;
    child.stdout.on("data", (d) => { out += d.toString(); });
    child.stderr.on("data", (d) => { out += d.toString(); });
    const timerId = setTimeout(() => {
      timedOut = true;
      try { child.kill("SIGTERM"); } catch {}
      setTimeout(() => { try { child.kill("SIGKILL"); } catch {} }, 5000).unref();
    }, TIMEOUT_MS);
    child.on("close", (code, signal) => {
      clearTimeout(timerId);
      appendRunLog(runId, component, out);
      resolve({ ok: code === 0 && !timedOut, code, signal, timedOut, output: sanitize(out).slice(0, 500) });
    });
    child.on("error", (error) => { clearTimeout(timerId); appendRunLog(runId, component, String(error.message)); resolve({ ok: false, code: -1, signal: null, timedOut, output: String(error.message) }); });
  });
}
function componentStatus(file) { const s = readJson(file); return s && s.status === "success" ? s : null; }

async function runOnce() {
  if (running) { log("run_skipped_already_running"); return; }
  if (!acquireLock()) { log("run_skipped_locked"); return; }
  running = true;
  const runId = new Date().toISOString().replace(/[:.]/g, "-") + "-" + crypto.randomBytes(3).toString("hex");
  const previous = STATUS ? readJson(STATUS) : null;
  const dbStatus = path.join(os.tmpdir(), `nm-db-status-${process.pid}-${runId}.json`);
  const upStatus = path.join(os.tmpdir(), `nm-up-status-${process.pid}-${runId}.json`);
  try {
    log("run_started", { run_id: runId });
    const baseEnv = { ...process.env, BACKUP_DIR: BACKUP_DIR_ABS, BACKUP_RUN_ID: runId, BACKUP_RUN_RETENTION: "0", BACKUP_JOB_LOCK: LOCK };
    const db = await runChild("backup-secure-db.sh", { ...baseEnv, BACKUP_STATUS_FILE: dbStatus }, runId, "database");
    const up = await runChild("backup-secure-storage.sh", { ...baseEnv, BACKUP_STATUS_FILE: upStatus }, runId, "uploads");
    const dbOk = Boolean(componentStatus(dbStatus));
    const upOk = Boolean(componentStatus(upStatus));
    // Retention after both components; lock is still held, so active partial
    // cleanup is intentionally skipped by retention.
    let retention = await runChild("backup-retention.sh", { ...baseEnv, BACKUP_DIR: BACKUP_DIR_ABS, BACKUP_JOB_LOCK: LOCK }, runId, "retention");
    if (STATUS) {
      const previousSuccess = previous && (previous.last_success_at || null);
      if (dbOk && upOk) {
        atomicJson(STATUS, {
          status: "success", last_status: "success", last_success_at: new Date().toISOString(),
          last_run_id: runId,
          last_file: (readJson(dbStatus) || {}).last_file || null,
          last_sha256: (readJson(dbStatus) || {}).last_sha256 || null,
          last_bytes: (readJson(dbStatus) || {}).last_bytes || 0,
          last_uploads_file: (readJson(upStatus) || {}).last_file || null,
          last_uploads_sha256: (readJson(upStatus) || {}).last_sha256 || null
        });
      } else {
        atomicJson(STATUS, {
          ...(previous || {}),
          status: "failed", last_status: "failed", last_failure_at: new Date().toISOString(),
          last_success_at: previousSuccess,
          last_run_id: runId,
          last_error: (!dbOk ? "database_backup_failed" : "uploads_backup_failed"),
          database_ok: dbOk, uploads_ok: upOk
        });
      }
    }
    log("run_finished", { run_id: runId, database_ok: dbOk, uploads_ok: upOk, retention_ok: retention.ok, timed_out: db.timedOut || up.timedOut || retention.timedOut });
  } catch (error) {
    log("run_failed", { run_id: runId, error: sanitize(error.message).slice(0, 200) });
    if (STATUS) {
      const previousSuccess = previous && previous.last_success_at || null;
      atomicJson(STATUS, { ...(previous || {}), status: "failed", last_status: "failed", last_failure_at: new Date().toISOString(), last_success_at: previousSuccess, last_run_id: runId, last_error: "scheduler_exception" });
    }
  } finally {
    for (const f of [dbStatus, upStatus]) { try { fs.unlinkSync(f); } catch {} }
    running = false;
    releaseLock();
  }
}

function nextDailyDelayUTC(timeText) {
  const m = /^([01][0-9]|2[0-3]):([0-5][0-9])$/.exec(String(timeText));
  if (!m) throw new Error("BACKUP_SCHEDULE_TIME must be HH:MM UTC");
  const now = new Date();
  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), Number(m[1]), Number(m[2]), 0, 0));
  if (next.getTime() <= now.getTime()) next.setUTCDate(next.getUTCDate() + 1);
  return next.getTime() - now.getTime();
}
function schedule() {
  if (shuttingDown) return;
  if (INTERVAL > 0) {
    timer = setTimeout(async () => {
      jobPromise = runOnce();
      await jobPromise.catch(() => {});
      jobPromise = null;
      if (!shuttingDown) schedule();
    }, INTERVAL * 1000);
  } else {
    timer = setTimeout(async () => {
      jobPromise = runOnce();
      await jobPromise.catch(() => {});
      jobPromise = null;
      if (!shuttingDown) schedule();
    }, nextDailyDelayUTC(SCHEDULE_TIME));
  }
}
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log("scheduler_shutdown", { signal });
  if (timer) clearTimeout(timer);
  if (forceTimer) clearTimeout(forceTimer);
  forceTimer = setTimeout(() => { log("scheduler_forced_exit"); process.exit(0); }, TIMEOUT_MS + 5000);
  if (jobPromise) await jobPromise.catch(() => {});
  releaseLock();
  process.exit(0);
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

(async () => {
  log("scheduler_started", { run_on_start: RUN_ON_START, interval_seconds: INTERVAL || null, schedule_time_utc: INTERVAL ? null : SCHEDULE_TIME, once: ONCE });
  if (RUN_ON_START || ONCE) {
    jobPromise = runOnce();
    await jobPromise;
    jobPromise = null;
    if (ONCE) { releaseLock(); process.exit(0); }
  }
  if (!ONCE) schedule();
})();
