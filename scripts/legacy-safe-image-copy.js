"use strict";

/*
 * TOCTOU-resistant legacy image copy.
 *
 * - source is opened with O_NOFOLLOW and verified via fstat/hash against the
 *   preflight snapshot;
 * - the target root is verified by inode, then the process cwd is pinned to the
 *   verified target directory chain before any relative write;
 * - the target is written to a unique temp file in that pinned directory and
 *   published with an atomic no-overwrite hard link;
 * - existing targets are compared without opening through symlinks.
 *
 * The mechanism relies on POSIX O_NOFOLLOW, fstat, process.chdir and hard links.
 * It fails closed when those facilities are unavailable.
 */
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const IMAGE_PATH_RE = /^assets\/img\/[A-Za-z0-9._-]+$/;

function safeError(code, message) {
  return Object.assign(new Error(message), { code });
}

function validateRelativeImage(relative) {
  if (typeof relative !== "string" || path.isAbsolute(relative) || relative.includes("\\") || !IMAGE_PATH_RE.test(relative)) {
    throw safeError("LEGACY_SAFE_COPY_PATH_INVALID", "Legacy image path is invalid");
  }
  const parts = relative.split("/");
  if (parts.length !== 3 || parts[0] !== "assets" || parts[1] !== "img" || parts[2] === "." || parts[2] === "..") {
    throw safeError("LEGACY_SAFE_COPY_PATH_INVALID", "Legacy image path is invalid");
  }
  return parts;
}

function hashData(data) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function readDescriptor(fd) {
  const stat = fs.fstatSync(fd);
  if (!stat.isFile()) throw safeError("LEGACY_SAFE_COPY_SOURCE_NOT_FILE", "Safe copy source is not a regular file");
  const data = fs.readFileSync(fd);
  const after = fs.fstatSync(fd);
  if (after.dev !== stat.dev || after.ino !== stat.ino || after.size !== stat.size || data.length !== stat.size) {
    throw safeError("LEGACY_SAFE_COPY_SOURCE_CHANGED", "Safe copy source changed while being read");
  }
  return { stat, data, hash: hashData(data) };
}

function readSource(sourcePath, expected) {
  if (typeof fs.constants.O_NOFOLLOW !== "number") {
    throw safeError("LEGACY_SAFE_COPY_UNSUPPORTED", "O_NOFOLLOW is not supported on this platform");
  }
  let fd;
  try {
    fd = fs.openSync(sourcePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  } catch (error) {
    if (error && error.code === "ELOOP") throw safeError("LEGACY_SAFE_COPY_SOURCE_SYMLINK", "Safe copy source is a symbolic link");
    if (error && error.code === "ENOENT") throw safeError("LEGACY_SAFE_COPY_SOURCE_MISSING", "Safe copy source does not exist");
    throw safeError("LEGACY_SAFE_COPY_SOURCE_UNREADABLE", "Safe copy source is unreadable");
  }
  try {
    const opened = readDescriptor(fd);
    if (!expected || opened.stat.dev !== expected.dev || opened.stat.ino !== expected.ino || opened.stat.size !== expected.size) {
      throw safeError("LEGACY_SAFE_COPY_SOURCE_CHANGED", "Safe copy source identity differs from preflight");
    }
    if (opened.hash !== expected.hash) {
      throw safeError("LEGACY_SAFE_COPY_SOURCE_CHANGED", "Safe copy source content differs from preflight");
    }
    return opened;
  } finally {
    try { fs.closeSync(fd); } catch (_) { /* ignore */ }
  }
}

function readTargetNoFollow(name) {
  if (typeof fs.constants.O_NOFOLLOW !== "number") {
    throw safeError("LEGACY_SAFE_COPY_UNSUPPORTED", "O_NOFOLLOW is not supported on this platform");
  }
  let fd;
  try {
    fd = fs.openSync(name, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  } catch (error) {
    if (error && error.code === "ELOOP") throw safeError("LEGACY_SAFE_COPY_TARGET_SYMLINK", "Safe copy target is a symbolic link");
    if (error && error.code === "ENOENT") return null;
    throw safeError("LEGACY_SAFE_COPY_TARGET_UNREADABLE", "Safe copy target is unreadable");
  }
  try {
    const opened = readDescriptor(fd);
    return opened;
  } finally {
    try { fs.closeSync(fd); } catch (_) { /* ignore */ }
  }
}

function verifyDirectoryIdentity(expected, label) {
  const current = fs.statSync(".");
  if (!current.isDirectory() || current.dev !== expected.dev || current.ino !== expected.ino) {
    throw safeError("LEGACY_SAFE_COPY_TARGET_DIRECTORY_CHANGED", `${label} identity changed`);
  }
}

function pinTargetDirectory(targetRoot, targetRootIdentity, segments, { create = true } = {}) {
  if (!targetRootIdentity || targetRootIdentity.dev === undefined || targetRootIdentity.ino === undefined) {
    throw safeError("LEGACY_SAFE_COPY_TARGET_IDENTITY_MISSING", "Preflight did not provide targetRoot identity");
  }
  try {
    process.chdir(targetRoot);
  } catch (error) {
    if (!create && error && error.code === "ENOENT") return false;
    throw safeError("LEGACY_SAFE_COPY_TARGET_UNAVAILABLE", "Target root is unavailable");
  }
  verifyDirectoryIdentity(targetRootIdentity, "targetRoot");
  for (const segment of segments) {
    let stat;
    try {
      stat = fs.lstatSync(segment);
    } catch (error) {
      if (!error || error.code !== "ENOENT") throw safeError("LEGACY_SAFE_COPY_TARGET_UNAVAILABLE", "Target directory is unavailable");
      if (!create) return false;
      fs.mkdirSync(segment, { mode: 0o755 });
      stat = fs.lstatSync(segment);
    }
    if (stat.isSymbolicLink()) throw safeError("LEGACY_SAFE_COPY_TARGET_SYMLINK", "Target path contains a symbolic link");
    if (!stat.isDirectory()) throw safeError("LEGACY_SAFE_COPY_TARGET_NOT_DIRECTORY", "Target path component is not a directory");
    process.chdir(segment);
    verifyDirectoryIdentity(stat, "target directory");
  }
  return true;
}

function writeAll(fd, data) {
  let offset = 0;
  while (offset < data.length) {
    const written = fs.writeSync(fd, data, offset, data.length - offset);
    if (!Number.isInteger(written) || written <= 0) {
      throw safeError("LEGACY_SAFE_COPY_WRITE_FAILED", "Could not write legacy image temp file");
    }
    offset += written;
  }
}

function safeCopyImage({ relative, legacyRoot, targetRoot, targetRootIdentity, source }) {
  const parts = validateRelativeImage(relative);
  const basename = parts[parts.length - 1];
  const sourcePath = path.join(legacyRoot, relative);
  const opened = readSource(sourcePath, source);
  const mode = opened.stat.mode & 0o777;
  const previousCwd = process.cwd();
  let pinned = false;
  let tempName = null;
  try {
    pinTargetDirectory(targetRoot, targetRootIdentity, parts.slice(0, -1));
    pinned = true;

    const existingStat = (() => {
      try { return fs.lstatSync(basename); } catch (error) {
        if (error && error.code === "ENOENT") return null;
        throw safeError("LEGACY_SAFE_COPY_TARGET_UNAVAILABLE", "Safe copy target is unavailable");
      }
    })();
    if (existingStat) {
      if (existingStat.isSymbolicLink()) throw safeError("LEGACY_SAFE_COPY_TARGET_SYMLINK", "Safe copy target is a symbolic link");
      if (!existingStat.isFile()) throw safeError("LEGACY_SAFE_COPY_TARGET_NOT_FILE", "Safe copy target is not a regular file");
      const existing = readTargetNoFollow(basename);
      if (!existing || existing.hash !== opened.hash) {
        throw safeError("LEGACY_SAFE_COPY_TARGET_CONFLICT", "Existing image target has different content");
      }
      return { hash: opened.hash, created: false, relative };
    }

    tempName = `.${basename}.legacy-copy-${process.pid}-${crypto.randomBytes(6).toString("hex")}.tmp`;
    const tempFlags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW;
    let tempFd;
    let tempStat;
    try {
      tempFd = fs.openSync(tempName, tempFlags, mode);
      tempStat = fs.fstatSync(tempFd);
      writeAll(tempFd, opened.data);
      fs.fsyncSync(tempFd);
      fs.fchmodSync(tempFd, mode);
    } finally {
      if (tempFd !== undefined) {
        try { fs.closeSync(tempFd); } catch (_) { /* ignore */ }
      }
    }

    let linked = false;
    try {
      fs.linkSync(tempName, basename);
      linked = true;
      fs.unlinkSync(tempName);
      tempName = null;
      return { hash: opened.hash, created: true, relative, dev: tempStat.dev, ino: tempStat.ino };
    } catch (error) {
      if (linked) {
        try {
          const targetStat = fs.lstatSync(basename);
          if (targetStat.isFile() && targetStat.dev === tempStat.dev && targetStat.ino === tempStat.ino) {
            fs.unlinkSync(basename);
          }
        } catch (_) { /* best effort: never delete an unverified target */ }
        throw safeError("LEGACY_SAFE_COPY_PUBLISH_FAILED", "Could not atomically publish legacy image");
      }
      if (!error || error.code !== "EEXIST") {
        throw safeError("LEGACY_SAFE_COPY_PUBLISH_FAILED", "Could not atomically publish legacy image");
      }
      const existing = readTargetNoFollow(basename);
      if (!existing || existing.hash !== opened.hash) {
        throw safeError("LEGACY_SAFE_COPY_TARGET_CONFLICT", "Existing image target has different content");
      }
      fs.unlinkSync(tempName);
      tempName = null;
      return { hash: opened.hash, created: false, relative };
    }
  } finally {
    if (tempName) {
      try { fs.unlinkSync(tempName); } catch (_) { /* best effort */ }
    }
    if (pinned || process.cwd() !== previousCwd) {
      try { process.chdir(previousCwd); } catch (_) { /* ignore */ }
    }
  }
}

function removePreparedImage({ relative, targetRoot, targetRootIdentity, dev, ino, hash }) {
  const parts = validateRelativeImage(relative);
  const basename = parts[parts.length - 1];
  const previousCwd = process.cwd();
  try {
    const pinned = pinTargetDirectory(targetRoot, targetRootIdentity, parts.slice(0, -1), { create: false });
    if (!pinned) return { removed: false, reason: "missing" };
    let stat;
    try {
      stat = fs.lstatSync(basename);
    } catch (error) {
      if (error && error.code === "ENOENT") return { removed: false, reason: "missing" };
      throw safeError("LEGACY_SAFE_COPY_CLEANUP_UNAVAILABLE", "Prepared image is unavailable for cleanup");
    }
    if (stat.isSymbolicLink()) throw safeError("LEGACY_SAFE_COPY_CLEANUP_SYMLINK", "Prepared image was replaced by a symbolic link");
    if (!stat.isFile()) throw safeError("LEGACY_SAFE_COPY_CLEANUP_NOT_FILE", "Prepared image was replaced by a non-file");
    if (stat.dev !== dev || stat.ino !== ino) throw safeError("LEGACY_SAFE_COPY_CLEANUP_IDENTITY", "Prepared image identity changed");
    const existing = readTargetNoFollow(basename);
    if (!existing || existing.hash !== hash) throw safeError("LEGACY_SAFE_COPY_CLEANUP_CHANGED", "Prepared image content changed");
    fs.unlinkSync(basename);
    return { removed: true };
  } finally {
    if (process.cwd() !== previousCwd) {
      try { process.chdir(previousCwd); } catch (_) { /* ignore */ }
    }
  }
}

module.exports = {
  safeCopyImage,
  removePreparedImage
};
