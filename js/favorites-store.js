/* Nissomarket favorites storage.
   Local-only source of truth for product IDs. No API, auth or cart mutations. */
(function () {
  "use strict";

  const root = typeof window !== "undefined" ? window : null;
  if (!root) return;

  const STORAGE_KEY = "nissomarket_favorites_v1";
  const VERSION = 1;
  const MAX_ID_LENGTH = 200;
  const subscribers = new Set();

  let storage = null;
  try {
    storage = root.localStorage || null;
  } catch (error) {
    storage = null;
  }
  let memoryRaw = null;

  function normalizeId(value) {
    if (typeof value !== "string") return "";
    if (!value || value.length > MAX_ID_LENGTH) return "";
    if (value !== value.trim()) return "";
    if (/\s/.test(value) || /[\u0000-\u001f\u007f]/.test(value)) return "";
    return value;
  }

  function text(value) {
    return typeof value === "string" ? value.trim() : "";
  }

  function cloneItem(item) {
    return {
      id: item.id,
      addedAt: item.addedAt,
      name: item.name,
      nameKz: item.nameKz,
      image: item.image
    };
  }

  function cloneItems(list) {
    return list.map(cloneItem);
  }

  function readRaw() {
    if (!storage) return memoryRaw;
    try {
      return storage.getItem(STORAGE_KEY);
    } catch (error) {
      return memoryRaw;
    }
  }

  function writeRaw(raw) {
    if (!storage) {
      memoryRaw = raw;
      return true;
    }
    try {
      storage.setItem(STORAGE_KEY, raw);
      return true;
    } catch (error) {
      return false;
    }
  }

  function parseItems(raw) {
    if (!raw) return [];
    let data;
    try {
      data = JSON.parse(raw);
    } catch (error) {
      return [];
    }
    if (!data || typeof data !== "object" || Array.isArray(data) ||
        data.version !== VERSION || !Array.isArray(data.items)) {
      return [];
    }
    const seen = new Set();
    const items = [];
    for (const value of data.items) {
      if (!value || typeof value !== "object" || Array.isArray(value)) continue;
      const id = normalizeId(value.id);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      items.push({
        id,
        addedAt: typeof value.addedAt === "string" ? value.addedAt : "",
        name: typeof value.name === "string" ? value.name : "",
        nameKz: typeof value.nameKz === "string" ? value.nameKz : "",
        image: typeof value.image === "string" ? value.image : ""
      });
    }
    return items;
  }

  function serialize(list) {
    return JSON.stringify({ version: VERSION, items: list });
  }

  function itemFor(product, existing) {
    const previous = existing || {};
    return {
      id: existing ? existing.id : normalizeId(product && product.id),
      addedAt: existing ? existing.addedAt : new Date().toISOString(),
      name: typeof product.name === "string" ? text(product.name) : (previous.name || ""),
      nameKz: typeof product.nameKz === "string" ? text(product.nameKz) : (previous.nameKz || ""),
      image: typeof product.image === "string" ? text(product.image) : (previous.image || "")
    };
  }

  function sameSnapshot(left, right) {
    return left.id === right.id &&
      left.addedAt === right.addedAt &&
      left.name === right.name &&
      left.nameKz === right.nameKz &&
      left.image === right.image;
  }

  function notify(source) {
    const detail = { items: cloneItems(items), source };
    try {
      const EventCtor = root.CustomEvent || (typeof CustomEvent === "function" ? CustomEvent : null);
      if (EventCtor) {
        root.dispatchEvent(new EventCtor("nisso:favorites-changed", { detail }));
      }
    } catch (error) {
      /* UI updates must not break storage. */
    }
    for (const callback of Array.from(subscribers)) {
      try {
        callback(cloneItems(items));
      } catch (error) {
        /* One broken subscriber must not block the others. */
      }
    }
  }

  function commit(next, source) {
    const raw = serialize(next);
    if (!writeRaw(raw)) return false;
    items = next;
    lastRaw = raw;
    notify(source);
    return true;
  }

  let lastRaw = readRaw();
  let items = parseItems(lastRaw);

  function has(id) {
    const normalized = normalizeId(id);
    if (!normalized) return false;
    return items.some((item) => item.id === normalized);
  }

  function add(product) {
    const id = normalizeId(product && product.id);
    if (!id) return null;
    const index = items.findIndex((item) => item.id === id);
    if (index >= 0) {
      const existing = items[index];
      const updated = itemFor(product, existing);
      if (sameSnapshot(existing, updated)) return cloneItem(existing);
      const next = items.slice();
      next[index] = updated;
      return commit(next, "local") ? cloneItem(updated) : null;
    }
    const item = itemFor(product, null);
    const next = [item].concat(items);
    return commit(next, "local") ? cloneItem(item) : null;
  }

  function remove(id) {
    const normalized = normalizeId(id);
    if (!normalized) return false;
    const index = items.findIndex((item) => item.id === normalized);
    if (index < 0) return false;
    const next = items.slice();
    next.splice(index, 1);
    return commit(next, "local");
  }

  function toggle(product) {
    const id = normalizeId(product && product.id);
    if (!id) return false;
    if (has(id)) remove(id);
    else add(product);
    return has(id);
  }

  function getItems() {
    return cloneItems(items);
  }

  function subscribe(callback) {
    if (typeof callback !== "function") return () => {};
    subscribers.add(callback);
    return () => subscribers.delete(callback);
  }

  function handleStorage(event) {
    if (!event || (event.key !== STORAGE_KEY && event.key !== null)) return;
    const raw = readRaw();
    if (raw === lastRaw) return;
    lastRaw = raw;
    items = parseItems(raw);
    notify("storage");
  }

  if (typeof root.addEventListener === "function") {
    root.addEventListener("storage", handleStorage);
  }

  root.NissoFavorites = {
    has,
    toggle,
    add,
    remove,
    getItems,
    subscribe
  };
})();
