"use strict";

/* Phase 18.4 local alert evaluation. No notification service is connected. */
const fs = require("node:fs");

function envNumber(name, fallback) { const n = Number(process.env[name]); return Number.isFinite(n) ? n : fallback; }

const DEFAULT_THRESHOLDS = {
  http5xxRate: envNumber("ALERT_5XX_RATE", 0.05),
  http5xxMinRequests: envNumber("ALERT_5XX_MIN_REQUESTS", 20),
  dbUnavailableSeconds: envNumber("ALERT_DB_UNAVAILABLE_SECONDS", 30),
  poolSaturationSeconds: envNumber("ALERT_POOL_SATURATION_SECONDS", 30),
  storageUnavailableSeconds: envNumber("ALERT_STORAGE_UNAVAILABLE_SECONDS", 30),
  uploadFailures: envNumber("ALERT_UPLOAD_FAILURES", 5),
  backupAgeHours: envNumber("ALERT_BACKUP_AGE_HOURS", 36),
  rateLimitRate: envNumber("ALERT_RATE_LIMIT_RATE", 0.2),
  rateLimitMinRequests: envNumber("ALERT_RATE_LIMIT_MIN_REQUESTS", 20),
  walArchiveStaleSeconds: envNumber("ALERT_WAL_ARCHIVE_STALE_SECONDS", 900),
  walArchiveFailureWindowSeconds: envNumber("ALERT_WAL_ARCHIVE_FAILURE_WINDOW_SECONDS", 900),
  walDiskMinFreeBytes: envNumber("ALERT_WAL_DISK_MIN_FREE_BYTES", 1073741824),
  baseBackupAgeHours: envNumber("ALERT_BASE_BACKUP_AGE_HOURS", 36),
  offsiteBackupAgeHours: envNumber("ALERT_OFFSITE_BACKUP_AGE_HOURS", 36)
};

function readOffsiteStatus(file = process.env.OFFSITE_STATUS_FILE || "") {
  if (!file) return null;
  try { const value = JSON.parse(fs.readFileSync(file, "utf8")); return value && typeof value === "object" ? value : null; } catch { return null; }
}

function readWalArchiveStatus(file = process.env.WAL_ARCHIVE_STATUS_FILE || "") {
  if (!file) return null;
  try {
    const value = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!value || typeof value !== "object") return null;
    return value;
  } catch { return null; }
}

function readBackupStatus(file = process.env.BACKUP_STATUS_FILE || "") {
  if (!file) return null;
  try {
    const value = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!value || typeof value !== "object") return null;
    return value;
  } catch { return null; }
}

class AlertEvaluator {
  constructor(thresholds = DEFAULT_THRESHOLDS) {
    this.t = thresholds;
    this.active = new Map();
    this.candidates = new Map();
  }
  condition(def, snapshot, now) {
    const w = snapshot.windows || {};
    const deps = snapshot.dependencies || {};
    const pools = snapshot.db_pools || [];
    switch (def.id) {
      case "http_5xx_rate":
        return (w.requests || 0) >= this.t.http5xxMinRequests && (w.http_5xx_rate || 0) > this.t.http5xxRate;
      case "db_unavailable":
        return deps.db === false;
      case "db_pool_saturation":
        return pools.some((p) => p && (Number(p.waiting || 0) > 0 || (Number(p.max || 0) > 0 && Number(p.total || 0) >= Number(p.max) * 0.9)));
      case "storage_unavailable":
        return deps.storage === false;
      case "upload_failures":
        return (w.upload_failures || 0) >= this.t.uploadFailures;
      case "backup_failure":
        return Boolean(snapshot.backup_status && snapshot.backup_status.status === "failed");
      case "backup_age": {
        const ts = snapshot.backup_status && snapshot.backup_status.last_success_at;
        if (!ts) return false;
        const age = now - Date.parse(ts);
        return Number.isFinite(age) && age > this.t.backupAgeHours * 3600000;
      }
      case "rate_limit_rejections":
        return (w.requests || 0) >= this.t.rateLimitMinRequests && (w.rate_limit_rate || 0) > this.t.rateLimitRate;
      case "wal_archive_failure": {
        const s = snapshot.wal_status;
        if (!s) return false;
        if (s.recent_failure) return true;
        if (Number(s.failed_count || 0) <= 0) return false;
        const age = s.last_failure_age_seconds;
        return Number.isFinite(Number(age)) && Number(age) <= this.t.walArchiveFailureWindowSeconds;
      }
      case "wal_archive_stale":
        return Boolean(snapshot.wal_status && Number(snapshot.wal_status.archive_age_seconds) > this.t.walArchiveStaleSeconds);
      case "wal_gap":
        return Boolean(snapshot.wal_status && Array.isArray(snapshot.wal_status.missing_segments) && snapshot.wal_status.missing_segments.length);
      case "wal_corrupt":
        return Boolean(snapshot.wal_status && Array.isArray(snapshot.wal_status.corrupt_segments) && snapshot.wal_status.corrupt_segments.length);
      case "wal_disk_low":
        return Boolean(snapshot.wal_status && snapshot.wal_status.disk_free_bytes !== null && Number(snapshot.wal_status.disk_free_bytes) < this.t.walDiskMinFreeBytes);
      case "base_backup_age":
        return Boolean(snapshot.wal_status && snapshot.wal_status.base_backup && Number(snapshot.wal_status.base_backup.age_seconds) > this.t.baseBackupAgeHours * 3600);
      case "recovery_not_ready":
        return Boolean(snapshot.wal_status && snapshot.wal_status.recovery && snapshot.wal_status.recovery.checked && snapshot.wal_status.recovery.ready === false);
      case "offsite_storage_unavailable":
        return Boolean(snapshot.offsite_status && snapshot.offsite_status.storage_available === false);
      case "offsite_upload_failure":
        return Boolean(snapshot.offsite_status && (snapshot.offsite_status.last_status === "failed" || snapshot.offsite_status.last_check_status === "failed"));
      case "offsite_incomplete":
        return Boolean(snapshot.offsite_status && Number(snapshot.offsite_status.incomplete_uploads || 0) > 0);
      case "offsite_checksum_failure":
        return Boolean(snapshot.offsite_status && Number(snapshot.offsite_status.checksum_failures || 0) > 0);
      case "offsite_backup_age": {
        const s = snapshot.offsite_status; if (!s || !s.last_success_at) return false;
        const age = now - Date.parse(s.last_success_at); return Number.isFinite(age) && age > this.t.offsiteBackupAgeHours * 3600000;
      }
      case "offsite_wal_missing":
        return Boolean(snapshot.offsite_status && Number(snapshot.offsite_status.missing_remote_wal || 0) > 0);
      case "offsite_capacity":
        return Boolean(snapshot.offsite_status && snapshot.offsite_status.remote_capacity_low === true);
      case "offsite_recovery_not_ready":
        return Boolean(snapshot.offsite_status && snapshot.offsite_status.recovery_ready === false);
      default: return false;
    }
  }
  evaluate(snapshot, now = Date.now()) {
    const definitions = [
      { id: "http_5xx_rate", severity: "warning", sustainMs: 0, description: "Elevated HTTP 5xx rate", action: "Inspect error logs and dependency health." },
      { id: "db_unavailable", severity: "critical", sustainMs: this.t.dbUnavailableSeconds * 1000, description: "PostgreSQL unavailable", action: "Check PostgreSQL availability and backend pool errors." },
      { id: "db_pool_saturation", severity: "warning", sustainMs: this.t.poolSaturationSeconds * 1000, description: "Database pool saturation", action: "Inspect pool waiting/total connections and load." },
      { id: "storage_unavailable", severity: "critical", sustainMs: this.t.storageUnavailableSeconds * 1000, description: "Storage unavailable", action: "Check STORAGE_DIR mount, permissions and disk." },
      { id: "upload_failures", severity: "warning", sustainMs: 0, description: "Repeated upload failures", action: "Inspect storage and upload validation errors." },
      { id: "backup_failure", severity: "critical", sustainMs: 0, description: "Latest backup operation failed", action: "Run the backup workflow and inspect its log." },
      { id: "backup_age", severity: "critical", sustainMs: 0, description: "Backup age exceeds threshold", action: "Run and verify a new backup and restore test." },
      { id: "rate_limit_rejections", severity: "warning", sustainMs: 0, description: "Elevated rate-limit rejection rate", action: "Inspect traffic patterns and limits." },
      { id: "wal_archive_failure", severity: "critical", sustainMs: 0, description: "Recent WAL archive failures", action: "Inspect pg_stat_archiver, archive command/key and archive directory." },
      { id: "wal_archive_stale", severity: "warning", sustainMs: 0, description: "WAL archive age exceeds threshold", action: "Inspect archive_command, WAL switching and archive storage." },
      { id: "wal_gap", severity: "critical", sustainMs: 0, description: "WAL segment gap detected", action: "Stop PITR use; restore missing verified WAL before recovery." },
      { id: "wal_corrupt", severity: "critical", sustainMs: 0, description: "WAL archive integrity failure", action: "Do not use corrupt WAL for recovery; inspect archive storage/key." },
      { id: "wal_disk_low", severity: "warning", sustainMs: 0, description: "WAL archive free disk below threshold", action: "Free archive disk space or increase volume without deleting required WAL." },
      { id: "base_backup_age", severity: "warning", sustainMs: 0, description: "Base backup is older than threshold", action: "Create and validate a new base backup; verify WAL coverage." },
      { id: "recovery_not_ready", severity: "critical", sustainMs: 0, description: "PITR target is not ready", action: "Inspect target recovery logs and validation before declaring success." },
      { id: "offsite_storage_unavailable", severity: "critical", sustainMs: 0, description: "Offsite storage unavailable", action: "Check local S3-compatible storage availability/credentials." },
      { id: "offsite_upload_failure", severity: "critical", sustainMs: 0, description: "Offsite replication failed", action: "Inspect offsite replication status and retry after fixing storage." },
      { id: "offsite_incomplete", severity: "warning", sustainMs: 0, description: "Incomplete offsite uploads detected", action: "Inspect/abort incomplete multipart uploads before retrying." },
      { id: "offsite_checksum_failure", severity: "critical", sustainMs: 0, description: "Offsite checksum verification failed", action: "Do not use the affected object; re-upload from a verified local source." },
      { id: "offsite_backup_age", severity: "warning", sustainMs: 0, description: "Offsite backup age exceeds threshold", action: "Run offsite replication and verify remote checksums." },
      { id: "offsite_wal_missing", severity: "critical", sustainMs: 0, description: "Required remote WAL is missing", action: "Stop PITR from offsite; restore/re-upload missing WAL before recovery." },
      { id: "offsite_capacity", severity: "warning", sustainMs: 0, description: "Offsite storage capacity threshold exceeded", action: "Expand/clean offsite storage through approved retention runbook." },
      { id: "offsite_recovery_not_ready", severity: "critical", sustainMs: 0, description: "Offsite recovery is not ready", action: "Inspect offsite storage, base, WAL and incomplete upload state." }
    ];
    const events = [];
    const current = new Set();
    for (const def of definitions) {
      const on = this.condition(def, snapshot, now);
      if (on) {
        current.add(def.id);
        if (this.active.has(def.id)) continue;
        const since = this.candidates.get(def.id);
        if (since === undefined) { this.candidates.set(def.id, now); if (def.sustainMs === 0) { this.candidates.delete(def.id); } else continue; }
        if (def.sustainMs > 0 && now - (this.candidates.get(def.id) ?? since) < def.sustainMs) continue;
        const item = { id: def.id, severity: def.severity, description: def.description, runbook: def.action, triggered_at: new Date(now).toISOString(), timestamp_ms: now };
        this.active.set(def.id, item);
        this.candidates.delete(def.id);
        events.push({ type: "triggered", alert: item });
      } else if (this.active.has(def.id)) {
        const item = this.active.get(def.id);
        this.active.delete(def.id);
        events.push({ type: "recovered", alert: { ...item, recovered_at: new Date(now).toISOString() } });
      } else {
        this.candidates.delete(def.id);
      }
    }
    return { active: Array.from(this.active.values()), events, evaluated_at: new Date(now).toISOString() };
  }
}

module.exports = { AlertEvaluator, DEFAULT_THRESHOLDS, readBackupStatus, readWalArchiveStatus, readOffsiteStatus };
