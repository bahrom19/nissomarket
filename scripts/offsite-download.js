"use strict";
/* Download and verify all offsite objects required by a DR recovery. */
const fs = require("node:fs");
const path = require("node:path");
const { S3CompatibleStorage } = require("../offsite-storage");
const STATUS = process.env.OFFSITE_STATUS_FILE || "/tmp/phase188-offsite-status.json";
const DEST = process.env.OFFSITE_DOWNLOAD_DIR || "/tmp/phase188-dr";
(async () => {
  const status = JSON.parse(fs.readFileSync(STATUS, "utf8"));
  const storage = new S3CompatibleStorage();
  const health = await storage.health(); if (!health.available) throw new Error("offsite storage unavailable");
  const wanted = (status.objects || []).filter((o) => /^(base|wal|metadata)\//.test(o.key) && !o.key.endsWith("offsites-manifest.json"));
  fs.mkdirSync(DEST, { recursive: true });
  let downloaded = 0; const verified = [];
  for (const o of wanted) {
    const target = path.join(DEST, o.key);
    const r = await storage.downloadVerified(o.key, target, o.sha256);
    downloaded += 1; verified.push({ key: o.key, bytes: r.bytes, sha256: r.sha256 });
  }
  fs.writeFileSync(path.join(DEST, "download-manifest.json"), JSON.stringify({ generated_at: new Date().toISOString(), objects: verified.length, total_bytes: verified.reduce((n, x) => n + x.bytes, 0), objects_verified: verified }, null, 2));
  console.log(JSON.stringify({ downloaded, total_bytes: verified.reduce((n, x) => n + x.bytes, 0), dest: DEST }));
})().catch((e) => { console.error(JSON.stringify({ error: String(e.message || e).slice(0, 300) })); process.exit(1); });
