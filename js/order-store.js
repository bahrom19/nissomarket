/* Nissomarket — shared local order lifecycle with a durable confirmation journal.
   Existing localStorage keys remain the source of truth. Web Locks serializes
   cross-tab state changes. There is no unsafe localStorage lock fallback. */
(function () {
  "use strict";

  const cfg = window.STORE_CONFIG;
  if (!cfg || !cfg.storage) return;

  const CART_KEY = cfg.storage.cart;
  const ORDERS_KEY = cfg.storage.orders;
  const CART_REV_KEY = "nissomarket_cart_rev_v1";
  const PENDING_KEY = "nissomarket_pending_confirmation_v1";
  const LOCK_NAME = "nissomarket-state-v1";
  const JOURNAL_VERSION = 2;

  function readJson(key, fallback) {
    try {
      const value = JSON.parse(localStorage.getItem(key) || "null");
      return value == null ? fallback : value;
    } catch (error) {
      return fallback;
    }
  }

  function writeJson(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
      return true;
    } catch (error) {
      return false;
    }
  }

  function normalizeCartLine(line) {
    if (!line || !line.id || Number(line.qty) <= 0) return null;
    const normalized = {
      id: String(line.id),
      size: line.size || null,
      qty: Math.min(99, Math.max(1, Number(line.qty) || 1))
    };
    if (typeof line.variantId === "string" && line.variantId.trim()) {
      normalized.variantId = line.variantId.trim();
    }
    if (line.unitPriceMinor != null && Number.isFinite(Number(line.unitPriceMinor))) {
      normalized.unitPriceMinor = Math.max(0, Math.round(Number(line.unitPriceMinor)));
    }
    for (const key of ["sizeLabel", "unitLabel", "packageLabel", "variantKey", "sku"]) {
      if (typeof line[key] === "string" && line[key]) normalized[key] = line[key];
    }
    if (line.priceChanged === true) normalized.priceChanged = true;
    return normalized;
  }

  function readCart() {
    const cart = readJson(CART_KEY, []);
    return Array.isArray(cart)
      ? cart.map(normalizeCartLine).filter(Boolean)
      : [];
  }

  function readCartRevision() {
    const value = Number(readJson(CART_REV_KEY, 0));
    return Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
  }

  function writeCartRevision(value) {
    return writeJson(CART_REV_KEY, Number(value) || 0);
  }

  function readCartRevisionState() {
    const raw = localStorage.getItem(CART_REV_KEY);
    if (raw === null) return { valid: false, value: null };
    const value = Number(raw);
    if (!Number.isInteger(value) || value < 0) return { valid: false, value: null };
    return { valid: true, value };
  }

  function readCartStateStrict() {
    const raw = localStorage.getItem(CART_KEY);
    if (raw === null) return { valid: true, cart: [] };
    try {
      const value = JSON.parse(raw);
      if (!Array.isArray(value)) return { valid: false, cart: [] };
      const cart = value.map(normalizeCartLine).filter(Boolean);
      return { valid: true, cart };
    } catch (error) {
      return { valid: false, cart: [] };
    }
  }

  function ensureCartRevisionUnlocked() {
    if (readCartRevisionState().valid) return true;
    const cartState = readCartStateStrict();
    if (!cartState.valid || cartState.cart.length > 0) {
      throw pendingError("CART_REVISION_INVALID");
    }
    return writeCartRevision(0);
  }

  function readLegacyCartStrict() {
    const raw = localStorage.getItem(CART_KEY);
    if (raw === null) return { valid: true, cart: [] };
    try {
      const value = JSON.parse(raw);
      if (!Array.isArray(value)) return { valid: false, cart: [] };
      const cart = [];
      for (const line of value) {
        if (!line || typeof line !== "object" || typeof line.id !== "string" || !line.id) {
          return { valid: false, cart: [] };
        }
        const qty = Number(line.qty);
        if (!Number.isFinite(qty) || qty < 1) return { valid: false, cart: [] };
        if (line.size != null && typeof line.size !== "string") return { valid: false, cart: [] };
        cart.push({ id: line.id, size: line.size || null, qty });
      }
      return { valid: true, cart };
    } catch (error) {
      return { valid: false, cart: [] };
    }
  }

  async function migrateLegacyState() {
    return withStateLock(() => {
      if (readPending()) return { migrated: false, reason: "PENDING_CONFIRMATION" };
      const rawRevision = localStorage.getItem(CART_REV_KEY);
      if (rawRevision !== null) {
        return { migrated: false, reason: readCartRevisionState().valid ? "VALID" : "REVISION_INVALID" };
      }
      const legacy = readLegacyCartStrict();
      if (!legacy.valid) return { migrated: false, reason: "CART_INVALID" };
      if (!writeCartRevision(0)) throw pendingError("LEGACY_REVISION_WRITE_FAILED");
      return { migrated: true, revision: 0, cart: legacy.cart };
    });
  }

  function writeCart(cart, revision) {
    if (!writeJson(CART_KEY, Array.isArray(cart) ? cart : [])) return false;
    return writeCartRevision(revision);
  }

  function readOrders() {
    const orders = readJson(ORDERS_KEY, []);
    return Array.isArray(orders)
      ? orders.filter((order) => order && order.id && Array.isArray(order.items))
      : [];
  }

  function writeOrders(orders) {
    return writeJson(ORDERS_KEY, Array.isArray(orders) ? orders : []);
  }

  function readPending() {
    const raw = localStorage.getItem(PENDING_KEY);
    if (raw === null) return null;
    try {
      const pending = JSON.parse(raw);
      if (!pending || typeof pending !== "object" || !pending.orderId) return { invalid: true };
      return pending;
    } catch (error) {
      return { invalid: true };
    }
  }

  function writePending(pending) {
    return writeJson(PENDING_KEY, pending);
  }

  function removePending() {
    try {
      localStorage.removeItem(PENDING_KEY);
      return true;
    } catch (error) {
      return false;
    }
  }

  function finishJournal() {
    removePending();
    return !readPending();
  }

  function moneyValue(value) {
    return Math.max(0, Math.round(Number(value) || 0));
  }

  function cartFingerprint(cart) {
    return (Array.isArray(cart) ? cart : [])
      .filter((line) => line && line.id && Number(line.qty) > 0)
      .map((line) => line.id + "::" + (line.variantId || "") + "::" + (line.size || "") + "::" + (Number(line.qty) || 0))
      .sort()
      .join("|");
  }

  function itemFingerprint(item) {
    return (item.id || "") + "::" + (item.variantId || "") + "::" + (item.size || "") + "::" +
      (Number(item.qty) || 0) + "::" + moneyValue(item.price);
  }

  function itemsFingerprint(items, delivery) {
    return (Array.isArray(items) ? items : [])
      .map(itemFingerprint)
      .sort()
      .join("|") + "|delivery::" + moneyValue(delivery);
  }

  function compositionFingerprint(items) {
    return (Array.isArray(items) ? items : [])
      .map((item) => (item.id || "") + "::" + (item.variantId || "") + "::" + (item.size || "") + "::" + (Number(item.qty) || 0))
      .sort()
      .join("|");
  }

  function orderFingerprint(order) {
    if (!order || !Array.isArray(order.items)) return "";
    return itemsFingerprint(order.items, order.delivery);
  }

  function orderComposition(order) {
    if (!order || !Array.isArray(order.items)) return "";
    return compositionFingerprint(order.items);
  }

  function findOrder(id) {
    return readOrders().find((order) => order.id === id) || null;
  }

  function reconcileCart(order, currentCart) {
    const next = (Array.isArray(currentCart) ? currentCart : readCart()).map((line) => ({ ...line }));
    if (!order || !Array.isArray(order.items)) return next;
    order.items.forEach((item) => {
      const index = next.findIndex((line) => {
        if (line.id !== item.id) return false;
        if (item.variantId) return line.variantId === item.variantId;
        return !line.variantId && (line.size || null) === (item.size || null);
      });
      if (index < 0) return;
      const remaining = Math.max(0, Number(next[index].qty || 0) - Number(item.qty || 0));
      if (remaining <= 0) next.splice(index, 1);
      else next[index].qty = Math.min(99, remaining);
    });
    return next;
  }

  function stateLockError() {
    const error = new Error("Web Locks API недоступен. Безопасная синхронизация невозможна.");
    error.code = "STATE_LOCK_UNAVAILABLE";
    return error;
  }

  function withStateLock(task) {
    if (!navigator.locks || typeof navigator.locks.request !== "function") {
      return Promise.reject(stateLockError());
    }
    return navigator.locks.request(LOCK_NAME, { mode: "exclusive" }, task);
  }

  function pendingError(code) {
    const error = new Error(code);
    error.code = code;
    return error;
  }

  function recoverPendingUnlocked() {
    const pending = readPending();
    if (!pending) return null;
    if (pending.version !== JOURNAL_VERSION || !Array.isArray(pending.cartBefore) || !Array.isArray(pending.cartTarget)) {
      throw pendingError("PENDING_CONFLICT");
    }
    const order = findOrder(pending.orderId);
    if (!order) throw pendingError("PENDING_CONFLICT");
    const revisionState = readCartRevisionState();
    const cartState = readCartStateStrict();
    if (!revisionState.valid || !cartState.valid) throw pendingError("PENDING_CONFLICT");

    const beforeRev = Number(pending.cartRevisionBefore);
    const nextRev = Number(pending.cartRevisionNext);
    if (!Number.isInteger(beforeRev) || !Number.isInteger(nextRev) || nextRev <= beforeRev) {
      throw pendingError("PENDING_CONFLICT");
    }
    const beforeFingerprint = cartFingerprint(pending.cartBefore);
    const targetFingerprint = cartFingerprint(pending.cartTarget);
    const currentFingerprint = cartFingerprint(cartState.cart);
    let needsCartWrite = false;

    if (revisionState.value === beforeRev && currentFingerprint === beforeFingerprint) {
      needsCartWrite = true;
    } else if (revisionState.value === beforeRev && currentFingerprint === targetFingerprint) {
      if (!writeCartRevision(nextRev)) throw pendingError("RECOVERY_REVISION_WRITE_FAILED");
    } else if (revisionState.value === nextRev && currentFingerprint === targetFingerprint) {
      needsCartWrite = false;
    } else {
      throw pendingError("PENDING_CART_CONFLICT");
    }

    if (needsCartWrite) {
      if (!writeCart(pending.cartTarget, nextRev)) throw pendingError("RECOVERY_CART_WRITE_FAILED");
    }

    if (order.status !== "customer_confirmed") {
      if (order.status !== "prepared") throw pendingError("PENDING_CONFLICT");
      const orders = readOrders();
      const stored = orders.find((item) => item.id === order.id);
      if (!stored) throw pendingError("PENDING_CONFLICT");
      stored.status = "customer_confirmed";
      stored.customerConfirmedAt = new Date().toISOString();
      if (!writeOrders(orders)) throw pendingError("RECOVERY_ORDER_WRITE_FAILED");
    }
    if (!finishJournal()) {
      return { order: findOrder(order.id) || order, cart: readCart(), recovered: true, cleanupPending: true, code: "COMPLETED_CLEANUP_PENDING" };
    }
    return { order: findOrder(order.id) || order, cart: readCart(), recovered: true };
  }

  async function recoverPending() {
    return withStateLock(() => recoverPendingUnlocked());
  }

  async function mutateCart(mutator) {
    return withStateLock(() => {
      if (readPending()) throw pendingError("PENDING_CONFIRMATION");
      ensureCartRevisionUnlocked();
      const current = readCart();
      const next = mutator(current.map((line) => ({ ...line })));
      if (!Array.isArray(next)) throw new Error("Cart mutation must return an array");
      const revision = readCartRevisionState().value + 1;
      if (!writeCart(next, revision)) throw new Error("CART_WRITE_FAILED");
      return next;
    });
  }

  async function prepareOrder(payload) {
    return withStateLock(() => {
      if (readPending()) throw pendingError("PENDING_CONFIRMATION");
      const currentCart = readCart();
      if (cartFingerprint(currentCart) !== cartFingerprint(payload.cart)) {
        return { conflict: true, cart: currentCart };
      }
      const orders = readOrders();
      const fingerprint = itemsFingerprint(payload.items, payload.delivery);
      const existing = orders.find((order) =>
        order.status === "prepared" && (order.fingerprint || orderFingerprint(order)) === fingerprint
      );
      if (existing) return { order: existing, cart: currentCart, reused: true };

      const composition = compositionFingerprint(payload.items);
      const sameComposition = orders.find((order) =>
        order.status === "prepared" &&
        (order.compositionFingerprint || orderComposition(order)) === composition
      );
      if (sameComposition && !payload.forceUpdate) {
        return {
          priceChanged: true,
          oldOrder: sameComposition,
          newTotal: moneyValue(payload.total),
          cart: currentCart
        };
      }

      const order = {
        ...payload.order,
        status: "prepared",
        fingerprint,
        compositionFingerprint: composition
      };
      orders.unshift(order);
      if (!writeOrders(orders)) throw new Error("ORDER_WRITE_FAILED");
      return { order, cart: currentCart, created: true };
    });
  }

  async function confirmPreparedOrder(orderId) {
    return withStateLock(() => {
      const pending = readPending();
      if (pending) {
        if (pending.invalid) throw pendingError("PENDING_CONFLICT");
        if (pending.orderId === orderId) {
          const recovered = recoverPendingUnlocked();
          if (recovered) return { ...recovered, changed: true };
        }
        throw pendingError("PENDING_CONFIRMATION");
      }

      const orders = readOrders();
      const order = orders.find((item) => item.id === orderId);
      if (!order) return { order: null, cart: readCart(), changed: false };
      if (order.status !== "prepared") return { order, cart: readCart(), changed: false };

      const currentCart = readCart();
      const revisionState = readCartRevisionState();
      if (!revisionState.valid) ensureCartRevisionUnlocked();
      const currentRevision = readCartRevisionState().value;
      const nextRevision = currentRevision + 1;
      const target = reconcileCart(order, currentCart);
      const operation = {
        version: JOURNAL_VERSION,
        opId: "confirm-" + Date.now() + "-" + Math.random().toString(36).slice(2, 8),
        orderId,
        orderSnapshot: order.items.map((item) => ({ ...item })),
        cartBefore: currentCart.map((line) => ({ ...line })),
        cartTarget: target.map((line) => ({ ...line })),
        cartRevisionBefore: currentRevision,
        cartRevisionNext: nextRevision,
        stage: "pending",
        createdAt: new Date().toISOString()
      };
      if (!writePending(operation)) throw new Error("PENDING_WRITE_FAILED");

      if (!writeCart(target, nextRevision)) throw pendingError("CONFIRM_CART_WRITE_FAILED");

      operation.stage = "cart_done";
      writePending(operation);

      const stored = orders.find((item) => item.id === orderId);
      stored.status = "customer_confirmed";
      stored.customerConfirmedAt = new Date().toISOString();
      if (!writeOrders(orders)) throw pendingError("CONFIRM_ORDER_WRITE_FAILED");

      if (!finishJournal()) {
        return { order: stored, cart: target, changed: true, cleanupPending: true, code: "COMPLETED_CLEANUP_PENDING" };
      }
      return { order: stored, cart: target, changed: true };
    });
  }

  async function clearCompletedOrders() {
    return withStateLock(() => {
      if (readPending()) throw pendingError("PENDING_CONFIRMATION");
      const orders = readOrders();
      const next = orders.filter((order) => order.status === "prepared");
      if (!writeOrders(next)) throw new Error("ORDER_WRITE_FAILED");
      return next;
    });
  }

  function isAvailable() {
    return Boolean(navigator.locks && typeof navigator.locks.request === "function");
  }

  window.NissoOrderStore = {
    readCart,
    readCartRevision,
    readCartRevisionState,
    readCartStateStrict,
    readOrders,
    readPending,
    cartFingerprint,
    itemsFingerprint,
    compositionFingerprint,
    orderFingerprint,
    orderComposition,
    findOrder,
    reconcileCart,
    recoverPending,
    migrateLegacyState,
    mutateCart,
    prepareOrder,
    confirmPreparedOrder,
    clearCompletedOrders,
    isAvailable
  };
})();
