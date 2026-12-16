#!/usr/bin/env bash
set -euo pipefail
# Phase 18.5 retention: encrypted + legacy artifacts, minimum valid keep,
# stale partial cleanup guarded by an active scheduler lock.
: "${BACKUP_DIR:?BACKUP_DIR is required}"
RETENTION="${BACKUP_RETENTION:-7}"
MIN_KEEP="${BACKUP_MIN_KEEP:-1}"
PG_RESTORE_BIN="${PG_RESTORE_BIN:-pg_restore}"
BACKUP_JOB_LOCK="${BACKUP_JOB_LOCK:-$BACKUP_DIR/.backup-job.lock}"
PARTIAL_MAX_AGE="${BACKUP_PARTIAL_MAX_AGE_SECONDS:-3600}"
if [ "$BACKUP_DIR" = "/" ]; then echo "Refusing / as BACKUP_DIR" >&2; exit 2; fi
[ -d "$BACKUP_DIR" ] || { echo "BACKUP_DIR not found" >&2; exit 2; }
for v in "$RETENTION" "$MIN_KEEP" "$PARTIAL_MAX_AGE"; do case "$v" in ''|*[!0-9]*) echo "retention/min-keep/partial-age must be integers" >&2; exit 2;; esac; done
[ "$RETENTION" -ge 1 ] && [ "$MIN_KEEP" -ge 1 ] || { echo "retention and min-keep must be >= 1" >&2; exit 2; }
BACKUP_DIR="$(cd "$BACKUP_DIR" && pwd)"

python3 - "$BACKUP_DIR" "$RETENTION" "$MIN_KEEP" "$PG_RESTORE_BIN" "$BACKUP_JOB_LOCK" "$PARTIAL_MAX_AGE" <<'PY'
import glob, hashlib, json, os, sys, time
backup_dir, retention_s, min_keep_s, restore_bin, lock_path, partial_max_s = sys.argv[1:]
retention=int(retention_s); min_keep=int(min_keep_s); partial_max=int(partial_max_s)
keep=max(retention,min_keep)
files=sorted(glob.glob(os.path.join(backup_dir,"*.dump"))+glob.glob(os.path.join(backup_dir,"*.dump.enc")))
uploads=sorted(glob.glob(os.path.join(backup_dir,"uploads_*.tar.gz"))+glob.glob(os.path.join(backup_dir,"uploads_*.tar.gz.enc")))
valid=[]
def manifest_for(f):
    if f.endswith(".dump.enc"): return f[:-9]+".manifest.json"
    if f.endswith(".dump"): return f[:-5]+".manifest.json"
    return None
for f in files:
    try:
        if not os.path.isfile(f) or os.path.dirname(os.path.realpath(f)) != os.path.realpath(backup_dir): continue
        mp=manifest_for(f)
        if not mp or not os.path.isfile(mp): print("KEEP no-manifest "+os.path.basename(f)); continue
        m=json.load(open(mp,encoding="utf-8"))
        if m.get("file")!=os.path.basename(f) or m.get("sha256")!=hashlib.sha256(open(f,"rb").read()).hexdigest() or os.path.getsize(f)!=m.get("bytes"):
            print("KEEP invalid-manifest "+os.path.basename(f)); continue
        if m.get("encrypted") and not f.endswith(".enc"):
            print("KEEP invalid-encryption "+os.path.basename(f)); continue
        valid.append((m.get("timestamp_utc",""),f,mp))
    except Exception as e:
        print("KEEP invalid "+os.path.basename(f)+" "+str(e)[:80])
valid.sort(key=lambda x:(x[0],x[1]))
to_delete=valid[:-keep] if len(valid)>keep else []
if to_delete:
    for _,f,mp in to_delete:
        os.remove(f)
        try: os.remove(mp)
        except FileNotFoundError: pass
print(f"RETENTION_OK valid={len(valid)} keep={keep} deleted={len(to_delete)} min_keep={min_keep}")
# Uploads backups are a separate retention group; same safe rules.
uvalid=[]
def upload_manifest(f):
    if f.endswith(".tar.gz.enc"): return f[:-11]+".manifest.json"
    if f.endswith(".tar.gz"): return f[:-7]+".manifest.json"
    return None
for f in uploads:
    try:
        if not os.path.isfile(f) or os.path.dirname(os.path.realpath(f)) != os.path.realpath(backup_dir): continue
        mp=upload_manifest(f)
        if not mp or not os.path.isfile(mp): print("KEEP uploads-no-manifest "+os.path.basename(f)); continue
        m=json.load(open(mp,encoding="utf-8"))
        if m.get("kind")!="uploads-backup" or m.get("file")!=os.path.basename(f) or m.get("sha256")!=hashlib.sha256(open(f,"rb").read()).hexdigest() or os.path.getsize(f)!=m.get("bytes"):
            print("KEEP uploads-invalid-manifest "+os.path.basename(f)); continue
        uvalid.append((m.get("timestamp_utc",""),f,mp))
    except Exception as e:
        print("KEEP uploads-invalid "+os.path.basename(f)+" "+str(e)[:80])
uvalid.sort(key=lambda x:(x[0],x[1]))
udelete=uvalid[:-keep] if len(uvalid)>keep else []
for _,f,mp in udelete:
    os.remove(f)
    try: os.remove(mp)
    except FileNotFoundError: pass
print(f"RETENTION_UPLOADS valid={len(uvalid)} keep={keep} deleted={len(udelete)}")
# Stale partial cleanup: only if no live lock owner; never delete valid artifacts.
active=False
if os.path.isfile(lock_path):
    try:
        raw=json.load(open(lock_path)); pid=int(raw.get("pid",0))
        if pid>0:
            try: os.kill(pid,0); active=True
            except OSError: active=False
    except Exception: active=False
if active:
    print("PARTIAL_CLEANUP skipped_active_lock")
else:
    now=time.time(); removed=0; kept=0
    for name in os.listdir(backup_dir):
        if not name.startswith(".") or ".partial" not in name: continue
        p=os.path.join(backup_dir,name)
        if not os.path.isfile(p): continue
        try:
            if now-os.path.getmtime(p) > partial_max:
                os.remove(p); removed+=1
            else: kept+=1
        except OSError: kept+=1
    print(f"PARTIAL_CLEANUP removed={removed} kept_recent={kept}")
PY
