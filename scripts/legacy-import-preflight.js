"use strict";

/*
 * Full, read-only preflight for the legacy product importer.
 *
 * Validates every required product field, the unit mapping, duplicate legacy
 * ids and the image source/target before the importer copies files or opens
 * a database connection. Any error aborts the whole dataset: no partial import.
 */
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { preflightLegacyUnits } = require("./legacy-unit-mapping");

const IMAGE_PATH_RE = /^assets\/img\/[A-Za-z0-9._-]+$/;
const MAX_LEGACY_ID_LENGTH = 120;
const MAX_NAME_LENGTH = 200;
const MAX_CATEGORY_LENGTH = 120;

function hasOwn(value, key) {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function fileHash(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function add(errors, index, id, code, message, extra = {}) {
  errors.push({ index, id, code, message, ...extra });
}

function isWithin(root, candidate) {
  const relative = path.relative(root, candidate);
  return Boolean(relative) && relative !== ".." &&
    !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}

function resolveRoot(root, label, errors) {
  if (!root) {
    add(errors, null, null, "LEGACY_PREFLIGHT_ROOT_REQUIRED", `${label} is required`);
    return null;
  }
  try {
    const stat = fs.statSync(root);
    if (!stat.isDirectory()) {
      add(errors, null, null, "LEGACY_PREFLIGHT_ROOT_UNAVAILABLE", `${label} is not a directory`);
      return null;
    }
    return fs.realpathSync(root);
  } catch (_) {
    add(errors, null, null, "LEGACY_PREFLIGHT_ROOT_UNAVAILABLE", `${label} is unavailable`);
    return null;
  }
}

function validateImagePath(image) {
  if (path.isAbsolute(image) || image.includes("\\") || !IMAGE_PATH_RE.test(image)) return false;
  const parts = image.split("/");
  return parts.length === 3 &&
    parts[0] === "assets" &&
    parts[1] === "img" &&
    parts[2] !== "." &&
    parts[2] !== "..";
}

function validateTargetDirectory(directory, index, id, errors) {
  try {
    const stat = fs.statSync(directory);
    if (!stat.isDirectory()) {
      add(errors, index, id, "LEGACY_IMAGE_TARGET_NOT_DIRECTORY", "Legacy product image target parent is not a directory");
      return;
    }
    fs.accessSync(directory, fs.constants.W_OK | fs.constants.X_OK);
  } catch (_) {
    add(errors, index, id, "LEGACY_IMAGE_TARGET_NOT_WRITABLE", "Legacy product image target directory is not writable");
  }
}

function validateSourceImage(image, roots, index, id, errors) {
  const parts = image.split("/");
  let current = roots.legacyRoot;
  for (let position = 0; position < parts.length; position += 1) {
    current = path.join(current, parts[position]);
    let stat;
    try {
      stat = fs.lstatSync(current);
    } catch (error) {
      if (error && error.code === "ENOENT") {
        add(errors, index, id, "LEGACY_IMAGE_SOURCE_MISSING", "Legacy product image source does not exist");
      } else {
        add(errors, index, id, "LEGACY_IMAGE_SOURCE_UNREADABLE", "Legacy product image source is unavailable");
      }
      return null;
    }
    if (stat.isSymbolicLink()) {
      add(errors, index, id, "LEGACY_IMAGE_SOURCE_SYMLINK", "Legacy product image source contains a symbolic link", { path: image });
      return null;
    }
    const last = position === parts.length - 1;
    if (!last && !stat.isDirectory()) {
      add(errors, index, id, "LEGACY_IMAGE_SOURCE_NOT_FILE", "Legacy product image source parent is not a directory");
      return null;
    }
    if (last && !stat.isFile()) {
      add(errors, index, id, "LEGACY_IMAGE_SOURCE_NOT_FILE", "Legacy product image source is not a file");
      return null;
    }
  }

  if (typeof fs.constants.O_NOFOLLOW !== "number") {
    add(errors, index, id, "LEGACY_IMAGE_SAFE_OPEN_UNSUPPORTED", "O_NOFOLLOW is not supported on this platform");
    return null;
  }
  let fd;
  try {
    fd = fs.openSync(current, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      add(errors, index, id, "LEGACY_IMAGE_SOURCE_NOT_FILE", "Legacy product image source is not a file");
      return null;
    }
    let real;
    try {
      real = fs.realpathSync(current);
    } catch (_) {
      add(errors, index, id, "LEGACY_IMAGE_SOURCE_UNREADABLE", "Legacy product image source is unreadable");
      return null;
    }
    if (!isWithin(roots.legacyRoot, real)) {
      add(errors, index, id, "LEGACY_IMAGE_SOURCE_OUTSIDE_ROOT", "Legacy product image source escapes legacyRoot");
      return null;
    }
    const realStat = fs.statSync(real);
    if (realStat.dev !== stat.dev || realStat.ino !== stat.ino) {
      add(errors, index, id, "LEGACY_IMAGE_SOURCE_CHANGED", "Legacy product image source changed during validation");
      return null;
    }
    const data = fs.readFileSync(fd);
    const after = fs.fstatSync(fd);
    if (after.dev !== stat.dev || after.ino !== stat.ino || after.size !== stat.size) {
      add(errors, index, id, "LEGACY_IMAGE_SOURCE_CHANGED", "Legacy product image source changed during validation");
      return null;
    }
    return {
      hash: crypto.createHash("sha256").update(data).digest("hex"),
      size: stat.size,
      dev: stat.dev,
      ino: stat.ino,
      mode: stat.mode
    };
  } catch (error) {
    if (error && error.code === "ELOOP") {
      add(errors, index, id, "LEGACY_IMAGE_SOURCE_SYMLINK", "Legacy product image source contains a symbolic link", { path: image });
    } else if (error && error.code === "ENOENT") {
      add(errors, index, id, "LEGACY_IMAGE_SOURCE_MISSING", "Legacy product image source does not exist");
    } else {
      add(errors, index, id, "LEGACY_IMAGE_SOURCE_UNREADABLE", "Legacy product image source is unavailable");
    }
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch (_) { /* ignore */ }
    }
  }
}

function validateTargetImage(image, roots, sourceHash, index, id, errors) {
  const parts = image.split("/");
  let current = roots.targetRoot;
  let nearest = roots.targetRoot;
  for (let position = 0; position < parts.length; position += 1) {
    current = path.join(current, parts[position]);
    let stat;
    try {
      stat = fs.lstatSync(current);
    } catch (error) {
      if (error && error.code === "ENOENT") {
        validateTargetDirectory(nearest, index, id, errors);
        return;
      }
      add(errors, index, id, "LEGACY_IMAGE_TARGET_UNREADABLE", "Legacy product image target is unavailable");
      return;
    }
    if (stat.isSymbolicLink()) {
      add(errors, index, id, "LEGACY_IMAGE_TARGET_SYMLINK", "Legacy product image target contains a symbolic link", { path: image });
      return;
    }
    const last = position === parts.length - 1;
    if (!last) {
      if (!stat.isDirectory()) {
        add(errors, index, id, "LEGACY_IMAGE_TARGET_NOT_DIRECTORY", "Legacy product image target parent is not a directory");
        return;
      }
      nearest = current;
      continue;
    }
    if (!stat.isFile()) {
      add(errors, index, id, "LEGACY_IMAGE_TARGET_NOT_FILE", "Legacy product image target is not a file");
      return;
    }
    validateTargetDirectory(path.dirname(current), index, id, errors);
    let real;
    try {
      real = fs.realpathSync(current);
    } catch (_) {
      add(errors, index, id, "LEGACY_IMAGE_TARGET_UNREADABLE", "Legacy product image target is unreadable");
      return;
    }
    if (!isWithin(roots.targetRoot, real)) {
      add(errors, index, id, "LEGACY_IMAGE_TARGET_OUTSIDE_ROOT", "Legacy product image target escapes targetRoot");
      return;
    }
    let targetHash;
    try {
      targetHash = fileHash(current);
    } catch (_) {
      add(errors, index, id, "LEGACY_IMAGE_TARGET_UNREADABLE", "Legacy product image target is unreadable");
      return;
    }
    if (targetHash !== sourceHash) {
      add(errors, index, id, "LEGACY_IMAGE_TARGET_CONFLICT", "Existing image target has different content");
    }
    return;
  }
}

function validateId(product, index, errors) {
  const id = typeof product.id === "string" ? product.id.trim() : "";
  if (!id) {
    add(errors, index, null, "LEGACY_PRODUCT_FIELD_REQUIRED", "Legacy product id is required", { field: "id" });
    return null;
  }
  if (product.id.length > MAX_LEGACY_ID_LENGTH) {
    add(errors, index, id, "LEGACY_PRODUCT_ID_TOO_LONG", `Legacy product id exceeds ${MAX_LEGACY_ID_LENGTH} characters`);
  }
  if (product.id !== id) {
    add(errors, index, id, "LEGACY_PRODUCT_ID_WHITESPACE", "Legacy product id must not contain leading or trailing whitespace");
  }
  return id;
}

function validateTextField(product, index, id, field, maxLength, errors) {
  if (typeof product[field] !== "string" || !product[field].trim()) {
    add(errors, index, id, "LEGACY_PRODUCT_FIELD_REQUIRED", `Legacy product ${field} is required`, { field });
    return;
  }
  if (product[field].length > maxLength) {
    add(errors, index, id, "LEGACY_PRODUCT_FIELD_INVALID", `Legacy product ${field} exceeds ${maxLength} characters`, { field });
  }
}

function validatePrice(product, index, id, errors) {
  if (!hasOwn(product, "price") || product.price === undefined || product.price === null || product.price === "") {
    add(errors, index, id, "LEGACY_PRODUCT_FIELD_REQUIRED", "Legacy product price is required", { field: "price" });
    return;
  }
  const price = Number(product.price);
  if (!Number.isFinite(price) || price <= 0 || !Number.isSafeInteger(Math.round(price * 100))) {
    add(errors, index, id, "LEGACY_PRICE_INVALID", "Legacy product price must be a positive finite amount");
    return;
  }
  if (!hasOwn(product, "oldPrice") || product.oldPrice === null || product.oldPrice === "") return;
  const oldPrice = Number(product.oldPrice);
  if (!Number.isFinite(oldPrice) || oldPrice < 0 || !Number.isSafeInteger(Math.round(oldPrice * 100))) {
    add(errors, index, id, "LEGACY_OLD_PRICE_INVALID", "Legacy product oldPrice must be a non-negative finite amount");
    return;
  }
  if (oldPrice < price) {
    add(errors, index, id, "LEGACY_OLD_PRICE_BELOW_PRICE", "Legacy product oldPrice must not be below price");
  }
}

function validateImage(product, index, id, roots, errors) {
  const image = product.image;
  if (typeof image !== "string" || !image) {
    add(errors, index, id, "LEGACY_IMAGE_REQUIRED", "Legacy product image is required", { field: "image" });
    return;
  }
  if (!validateImagePath(image)) {
    add(errors, index, id, "LEGACY_IMAGE_PATH_INVALID", "Legacy product image path is invalid");
    return;
  }
  const source = validateSourceImage(image, roots, index, id, errors);
  if (source === null) return null;
  validateTargetImage(image, roots, source.hash, index, id, errors);
  return source;
}

function validateProduct(product, index, roots, errors) {
  if (!product || typeof product !== "object" || Array.isArray(product)) {
    add(errors, index, null, "LEGACY_PRODUCT_INVALID", "Legacy product must be an object");
    return;
  }
  const id = validateId(product, index, errors);
  validateTextField(product, index, id, "name", MAX_NAME_LENGTH, errors);
  validateTextField(product, index, id, "category", MAX_CATEGORY_LENGTH, errors);
  validatePrice(product, index, id, errors);
  return validateImage(product, index, id, roots, errors);
}

function preflightLegacyDataset(products, { legacyRoot, targetRoot } = {}) {
  if (!Array.isArray(products)) {
    return {
      ok: false,
      total: 0,
      items: [],
      errors: [{
        index: null,
        id: null,
        code: "LEGACY_PRODUCTS_NOT_ARRAY",
        message: "Legacy products payload must be an array"
      }]
    };
  }
  if (!legacyRoot || !targetRoot) {
    return {
      ok: false,
      total: products.length,
      items: [],
      errors: [{
        index: null,
        id: null,
        code: "LEGACY_PREFLIGHT_ROOTS_REQUIRED",
        message: "legacyRoot and targetRoot are required"
      }]
    };
  }

  const rootErrors = [];
  const resolvedLegacyRoot = resolveRoot(legacyRoot, "legacyRoot", rootErrors);
  const resolvedTargetRoot = resolveRoot(targetRoot, "targetRoot", rootErrors);
  if (rootErrors.length) {
    return { ok: false, total: products.length, items: [], errors: rootErrors };
  }
  let targetRootStat;
  try {
    targetRootStat = fs.statSync(resolvedTargetRoot);
  } catch (_) {
    return {
      ok: false,
      total: products.length,
      items: [],
      errors: [{
        index: null,
        id: null,
        code: "LEGACY_PREFLIGHT_ROOT_UNAVAILABLE",
        message: "targetRoot is unavailable"
      }]
    };
  }
  const roots = {
    legacyRoot: resolvedLegacyRoot,
    targetRoot: resolvedTargetRoot,
    targetRootIdentity: { dev: targetRootStat.dev, ino: targetRootStat.ino }
  };

  const unit = preflightLegacyUnits(products);
  const errors = [...unit.errors];
  const unitItems = new Map(unit.items.map((item) => [item.index, item]));
  const sourceByIndex = new Map();

  products.forEach((product, index) => {
    const source = validateProduct(product, index, roots, errors);
    if (source) sourceByIndex.set(index, source);
  });
  errors.sort((left, right) => {
    const leftIndex = left.index === null || left.index === undefined ? -1 : left.index;
    const rightIndex = right.index === null || right.index === undefined ? -1 : right.index;
    return leftIndex - rightIndex || String(left.code).localeCompare(String(right.code));
  });

  const bad = new Set(errors.map((error) => error.index).filter((index) => Number.isInteger(index)));
  const items = [];
  products.forEach((product, index) => {
    if (bad.has(index)) return;
    const unitItem = unitItems.get(index);
    if (!unitItem) return;
    items.push({ ...unitItem, image: product.image, source: sourceByIndex.get(index) });
  });

  return { ok: errors.length === 0, total: products.length, items, errors, roots };
}

module.exports = {
  IMAGE_PATH_RE,
  preflightLegacyDataset
};
