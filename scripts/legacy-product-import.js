"use strict";

const { preflightLegacyDataset } = require("./legacy-import-preflight");
const { safeCopyImage, removePreparedImage } = require("./legacy-safe-image-copy");

const PREPARED_STATE = Symbol("legacy-prepared-state");

function cleanupErrorsFor(created, roots) {
  const cleanupErrors = [];
  for (const item of created.slice().reverse()) {
    try {
      removePreparedImage({
        relative: item.relative,
        targetRoot: roots.targetRoot,
        targetRootIdentity: roots.targetRootIdentity,
        dev: item.dev,
        ino: item.ino,
        hash: item.hash
      });
    } catch (error) {
      cleanupErrors.push({ relative: item.relative, error: String(error.message).slice(0, 160) });
    }
  }
  return cleanupErrors;
}

function assertPreparedComplete({ products, unitsById, prepared }) {
  if (!(prepared instanceof Map) || prepared.size !== products.length) {
    throw new Error("PREPARED_SET_INCOMPLETE");
  }
  const seen = new Set();
  for (const product of products) {
    if (seen.has(product.id)) throw new Error("PREPARED_PRODUCT_DUPLICATE");
    seen.add(product.id);
    const unit = unitsById.get(product.id);
    const image = prepared.get(product.id);
    if (!unit || !unit.source || !image) throw new Error("PREPARED_SET_INCOMPLETE");
    if (image.relative !== product.image) throw new Error("PREPARED_IMAGE_MISMATCH");
    if (image.hash !== unit.source.hash) throw new Error("PREPARED_FINGERPRINT_MISMATCH");
    if (typeof image.created !== "boolean") throw new Error("PREPARED_RESULT_INVALID");
  }
}

async function prepareLegacyImages({ products, unitsById, roots }) {
  const prepared = new Map();
  const created = [];
  try {
    for (const product of products) {
      const unit = unitsById.get(product.id);
      if (!unit || !unit.source) throw new Error("PRECONDITION_FAILED");
      const result = await safeCopyImage({
        relative: product.image,
        legacyRoot: roots.legacyRoot,
        targetRoot: roots.targetRoot,
        targetRootIdentity: roots.targetRootIdentity,
        source: unit.source
      });
      if (!result || typeof result.hash !== "string") throw new Error("SAFE_COPY_RESULT_INVALID");
      const entry = { ...result, relative: product.image };
      prepared.set(product.id, entry);
      if (entry.created) {
        created.push({
          relative: product.image,
          dev: entry.dev,
          ino: entry.ino,
          hash: entry.hash
        });
      }
    }
    assertPreparedComplete({ products, unitsById, prepared });
    const state = { prepared, created, consumed: false };
    Object.defineProperty(state, PREPARED_STATE, { value: true });
    return state;
  } catch (error) {
    const failure = error instanceof Error ? error : new Error(String(error));
    failure.stage = "prepare";
    failure.cleanupErrors = cleanupErrorsFor(created, roots);
    throw failure;
  }
}

async function commitPreparedProducts({ products, unitsById, state, productService, storeId }) {
  if (!state || state[PREPARED_STATE] !== true || state.consumed) {
    throw new Error("PRECONDITION_FAILED");
  }
  assertPreparedComplete({ products, unitsById, prepared: state.prepared });
  state.consumed = true;
  const results = [];
  for (const product of products) {
    const unit = unitsById.get(product.id);
    const image = state.prepared.get(product.id);
    if (!unit || !image) throw new Error("PRECONDITION_FAILED");
    const exists = await productService.listAdmin(storeId);
    const wasPresent = exists.some((item) => item.id === product.id);
    await productService.upsert(storeId, {
      id: product.id,
      name: product.name,
      category: product.category,
      price: product.price,
      oldPrice: product.oldPrice == null ? null : product.oldPrice,
      badge: product.badge || "",
      image: product.image,
      color: product.color || "",
      saleUnit: unit.saleUnit,
      unitLabel: unit.unitLabel,
      description: product.description || "",
      details: Array.isArray(product.details) ? product.details : [],
      status: "active"
    });
    results.push({ id: product.id, wasPresent, imageHash: image.hash });
  }
  return results;
}

async function runLegacyImport({ products, legacyRoot, targetRoot, productService, storeId }) {
  const preflight = preflightLegacyDataset(products, { legacyRoot, targetRoot });
  if (!preflight.ok) {
    const failure = new Error("PREFLIGHT_FAILED");
    failure.code = "LEGACY_PREFLIGHT_FAILED";
    failure.stage = "preflight";
    failure.preflightErrors = preflight.errors;
    throw failure;
  }
  const unitsById = new Map(preflight.items.map((item) => [item.id, item]));
  let state;
  try {
    state = await prepareLegacyImages({ products, unitsById, roots: preflight.roots });
  } catch (error) {
    if (error && typeof error === "object") error.stage = "prepare";
    throw error;
  }
  let results;
  try {
    results = await commitPreparedProducts({ products, unitsById, state, productService, storeId });
  } catch (error) {
    if (error && typeof error === "object") error.stage = "commit";
    throw error;
  }
  return results;
}

module.exports = { runLegacyImport };
