"use strict";

/* Phase 18.5 backup encryption: AES-256-GCM via Node crypto.
   Format: magic(5) + keyid_len(1) + keyid + iv(12) + tag(16) + ciphertext.
   Keys are read only from BACKUP_ENCRYPTION_KEY[_FILE] and optional OLD
   values; never printed. */
const fs = require("node:fs");
const crypto = require("node:crypto");
const path = require("node:path");

const MAGIC = Buffer.from("NMBK1");

function readKey(envName, fileEnvName) {
  if (process.env[envName]) return { key: decodeKey(process.env[envName]), id: process.env[envName + "_ID"] || "current" };
  if (process.env[fileEnvName]) {
    const raw = fs.readFileSync(path.resolve(process.env[fileEnvName]), "utf8").trim();
    return { key: decodeKey(raw), id: process.env[envName + "_ID"] || "current" };
  }
  return null;
}
function decodeKey(value) {
  let b;
  try { b = Buffer.from(value, "base64"); } catch { b = null; }
  if (!b || b.length !== 32) {
    try { b = Buffer.from(value, "hex"); } catch { b = null; }
  }
  if (!b || b.length !== 32) throw new Error("BACKUP_ENCRYPTION_KEY must decode to 32 bytes");
  return b;
}
function currentKey() {
  const current = readKey("BACKUP_ENCRYPTION_KEY", "BACKUP_ENCRYPTION_KEY_FILE");
  if (!current) throw new Error("BACKUP_ENCRYPTION_KEY or BACKUP_ENCRYPTION_KEY_FILE is required");
  return current;
}
function keysForDecrypt(keyId) {
  const found = [];
  const cur = readKey("BACKUP_ENCRYPTION_KEY", "BACKUP_ENCRYPTION_KEY_FILE");
  const old = readKey("BACKUP_ENCRYPTION_KEY_OLD", "BACKUP_ENCRYPTION_KEY_OLD_FILE");
  for (const item of [cur, old]) if (item && (!keyId || item.id === keyId)) found.push(item);
  if (!found.length && keyId) for (const item of [cur, old]) if (item) found.push(item);
  return found;
}
function encrypt(input, output) {
  const { key, id } = currentKey();
  const idBytes = Buffer.from(String(id).slice(0, 64), "utf8");
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const plain = fs.readFileSync(input);
  const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()]);
  const tag = cipher.getAuthTag();
  const out = Buffer.concat([MAGIC, Buffer.from([idBytes.length]), idBytes, iv, tag, ciphertext]);
  const tmp = output + ".partial-" + process.pid;
  fs.writeFileSync(tmp, out, { mode: 0o600 }); fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, output);
  return { bytes: out.length, sha256: crypto.createHash("sha256").update(out).digest("hex"), plaintext_bytes: plain.length, plaintext_sha256: crypto.createHash("sha256").update(plain).digest("hex"), key_id: id };
}
function decrypt(input, output, expectedPlainSha = "") {
  const data = fs.readFileSync(input);
  if (data.length < 5 + 1 || !data.subarray(0, 5).equals(MAGIC)) throw new Error("not an NMBK1 encrypted backup");
  const idLen = data[5];
  if (data.length < 6 + idLen + 12 + 16) throw new Error("encrypted backup is truncated");
  const keyId = data.subarray(6, 6 + idLen).toString("utf8");
  const iv = data.subarray(6 + idLen, 6 + idLen + 12);
  const tag = data.subarray(6 + idLen + 12, 6 + idLen + 28);
  const ciphertext = data.subarray(6 + idLen + 28);
  let lastError = null;
  for (const { key } of keysForDecrypt(keyId)) {
    try {
      const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
      decipher.setAuthTag(tag);
      const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
      if (expectedPlainSha && crypto.createHash("sha256").update(plain).digest("hex") !== expectedPlainSha) throw new Error("encrypted backup plaintext checksum mismatch");
      const tmp = output + ".partial-" + process.pid;
      fs.writeFileSync(tmp, plain, { mode: 0o600 }); fs.chmodSync(tmp, 0o600);
      fs.renameSync(tmp, output);
      return { bytes: plain.length, sha256: crypto.createHash("sha256").update(plain).digest("hex"), key_id: keyId };
    } catch (error) { lastError = error; }
  }
  throw new Error("backup decryption failed (wrong/missing key or corrupted artifact): " + String(lastError && lastError.message || "").slice(0, 120));
}
const [cmd, input, output, sha] = process.argv.slice(2);
try {
  if (cmd === "encrypt") { if (!input || !output) throw new Error("usage: encrypt <in> <out>"); const r = encrypt(input, output); console.log(JSON.stringify({ ok: true, ...r })); }
  else if (cmd === "decrypt") { if (!input || !output) throw new Error("usage: decrypt <in> <out>"); const r = decrypt(input, output, sha || ""); console.log(JSON.stringify({ ok: true, ...r })); }
  else throw new Error("usage: backup-crypto.js encrypt|decrypt <in> <out> [plain-sha]");
} catch (error) { console.error(JSON.stringify({ ok: false, error: String(error.message || "crypto failed").slice(0, 200) })); process.exit(1); }
