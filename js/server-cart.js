/* Phase 17 frontend integration: server-backed cart/order adapter.
   Keeps the existing Phase 10 UI/local mirror, but the server is authoritative
   for cart items, prices, checkout, idempotency and order snapshots. */
(function () {
  "use strict";
  const cfg = window.STORE_CONFIG || {};
  const store = window.NissoOrderStore;
  if (!store || !cfg.storage) return;
  const TOKEN_KEY = "nissomarket_cart_token_v1";
  const CART_KEY = cfg.storage.cart;
  const ORDERS_KEY = cfg.storage.orders;
  const CART_CONTRACT_HEADER = "X-Cart-Contract-Version";
  const CART_CONTRACT_VERSION = "2";
  function isCartPath(path) {
    return path === "/api/cart" || path.startsWith("/api/cart/");
  }
  const rawMutate = store.mutateCart.bind(store);
  const rawPrepare = store.prepareOrder.bind(store);
  let token = "";
  let syncing = null;
  let suppress = false;

  function getToken() {
    if (token) return token;
    try { token = localStorage.getItem(TOKEN_KEY) || ""; } catch { token = ""; }
    return token;
  }
  function setToken(value) {
    token = value || "";
    try { if (token) localStorage.setItem(TOKEN_KEY, token); else localStorage.removeItem(TOKEN_KEY); } catch {}
  }
  function mirrorLine(line) {
    const out = {
      id: String(line.id),
      variantId: String(line.variantId),
      size: line.size || null,
      qty: Number(line.qty),
      unitPriceMinor: Number(line.unitPriceMinor)
    };
    for (const key of ["sizeLabel", "unitLabel", "packageLabel", "variantKey", "sku"]) {
      out[key] = line[key] || "";
    }
    out.priceChanged = line.priceChanged === true;
    return out;
  }
  function localCart() {
    try {
      const value = JSON.parse(localStorage.getItem(CART_KEY) || "[]");
      return Array.isArray(value)
        ? value
          .filter((l) => l && l.id && l.variantId && Number(l.qty) > 0)
          .map((l) => mirrorLine(l))
        : [];
    } catch { return []; }
  }
  async function api(path, options = {}) {
    const headers = { Accept: "application/json", ...(options.headers || {}) };
    if (isCartPath(path)) headers[CART_CONTRACT_HEADER] = CART_CONTRACT_VERSION;
    if (options.body !== undefined) headers["Content-Type"] = "application/json";
    const t = getToken();
    if (t) headers["X-Cart-Token"] = t;
    const response = await fetch(path, { ...options, headers, body: options.body === undefined ? undefined : JSON.stringify(options.body) });
    let data = {};
    try { data = await response.json(); } catch {}
    return { response, data };
  }
  async function createCart() {
    const run = async () => {
      const existing = localStorage.getItem(TOKEN_KEY) || "";
      if (existing && existing !== token) {
        setToken(existing);
        const read = await api("/api/cart");
        if (read.response.ok && read.data.cart && read.data.cart.status === "active") return read.data.cart;
        setToken("");
      }
      const r = await fetch("/api/cart", {
        method: "POST",
        headers: { Accept: "application/json", [CART_CONTRACT_HEADER]: CART_CONTRACT_VERSION },
        body: JSON.stringify({})
      });
      const data = await r.json();
      if (!r.ok || !data.cartToken) throw new Error("CART_CREATE_FAILED");
      setToken(data.cartToken);
      return data.cart;
    };
    if (navigator.locks && navigator.locks.request) {
      return navigator.locks.request("nissomarket-cart-create", run);
    }
    return run();
  }
  function serverItems(cart) {
    return (cart.items || []).map((item) => mirrorLine({
      id: item.productId,
      variantId: item.variantId,
      size: null,
      qty: Number(item.quantity),
      unitPriceMinor: item.unitPriceMinor,
      sizeLabel: item.sizeLabel,
      unitLabel: item.unitLabel,
      packageLabel: item.packageLabel,
      variantKey: item.variantKey,
      sku: item.sku,
      priceChanged: item.priceChanged
    }));
  }
  function cartRequestError(data, response) {
    return Object.assign(new Error((data && data.error) || "CART_UPDATE_FAILED"), {
      code: (data && data.code) || "CART_UPDATE_FAILED",
      status: response ? response.status : 0,
      unavailableItems: data && Array.isArray(data.unavailableItems) ? data.unavailableItems : undefined
    });
  }

  function cartDiff(baseLines, desiredLines) {
    const baseBy = new Map(baseLines.map((line) => [line.variantId, line]));
    const desiredBy = new Map(desiredLines.map((line) => [line.variantId, line]));
    const added = [...desiredBy.values()].filter((line) => !baseBy.has(line.variantId));
    const removed = [...baseBy.values()].filter((line) => !desiredBy.has(line.variantId));
    const changed = [...desiredBy.values()].filter((line) => {
      const previous = baseBy.get(line.variantId);
      return previous && Number(previous.qty) !== Number(line.qty);
    });
    return { added, removed, changed };
  }

  async function applyCartDesired(desired, initialCart) {
    const base = serverItems(initialCart);
    const desiredLines = (Array.isArray(desired) ? desired : []).filter((line) => (
      line && line.id && line.variantId && Number(line.qty) > 0
    ));
    const { added, removed, changed } = cartDiff(base, desiredLines);
    if (!added.length && !removed.length && !changed.length) return { cart: initialCart, changed: false };

    // Clearing the whole cart remains an atomic replace operation. Every other
    // change is applied per variant so untouched lines keep their server price
    // snapshot instead of having it rewritten by PUT /api/cart.
    if (!desiredLines.length) {
      const { response, data } = await api("/api/cart", {
        method: "PUT",
        body: { items: [], baseVersion: initialCart.version }
      });
      if (!response.ok) throw cartRequestError(data, response);
      return { cart: data.cart, changed: true };
    }

    let cart = initialCart;
    for (const line of removed) {
      const { response, data } = await api("/api/cart/items/" + encodeURIComponent(line.variantId), { method: "DELETE" });
      if (!response.ok) throw cartRequestError(data, response);
      cart = data.cart || cart;
    }
    for (const line of changed) {
      const { response, data } = await api("/api/cart/items/" + encodeURIComponent(line.variantId), {
        method: "PATCH",
        body: { quantity: Number(line.qty) }
      });
      if (!response.ok) throw cartRequestError(data, response);
      cart = data.cart || cart;
    }
    for (const line of added) {
      const { response, data } = await api("/api/cart/items", {
        method: "POST",
        body: { productId: line.id, variantId: line.variantId, quantity: Number(line.qty) }
      });
      if (!response.ok) throw cartRequestError(data, response);
      cart = data.cart || cart;
    }
    return { cart, changed: true };
  }

  async function readServerCart() {
    // Read-only lookup used by page hydration. A missing token or missing cart
    // must be represented as "no server cart" without creating a record.
    if (!getToken()) return null;
    const { response, data } = await api("/api/cart");
    if (response.status === 404 || response.status === 401) {
      setToken("");
      return null;
    }
    if (!response.ok) throw new Error("CART_READ_FAILED");
    if (!data.cart || data.cart.status !== "active") {
      setToken("");
      return null;
    }
    return data.cart;
  }
  async function getServerCart() {
    // Mutations call this only when the cart actually needs persistence. Reads
    // use readServerCart() and never create an empty server cart.
    const existing = await readServerCart();
    if (existing) return existing;
    const created = await createCart();
    await seedNewCart(created);
    return await refreshCart();
  }
  async function refreshCart() {
    const { response, data } = await api("/api/cart");
    if (!response.ok) throw new Error("CART_READ_FAILED");
    return data.cart;
  }
  async function seedNewCart(cart) {
    const local = localCart();
    if (!local.length) return;
    const { response, data } = await api("/api/cart", {
      method: "PUT",
      body: {
        items: local.map((l) => ({ productId: l.id, variantId: l.variantId, quantity: l.qty })),
        baseVersion: cart.version
      }
    });
    if (!response.ok) throw Object.assign(new Error("CART_SEED_FAILED"), { code: "CART_SEED_FAILED" });
    return data.cart;
  }
  function broadcast(value) {
    try { window.dispatchEvent(new StorageEvent("storage", { key: CART_KEY, newValue: value })); } catch {}
  }
  async function pullServerToLocal() {
    const cart = await readServerCart();
    if (!cart) return;
    const next = serverItems(cart);
    const current = localCart();
    if (JSON.stringify(next) !== JSON.stringify(current)) {
      suppress = true;
      try {
        const updated = await rawMutate(() => next);
        broadcast(JSON.stringify(updated));
      } finally { suppress = false; }
    }
  }
  async function ensureCart() {
    if (syncing) return syncing;
    syncing = (async () => {
      try { await pullServerToLocal(); } catch (error) { /* retain local on network failure */ }
      finally { syncing = null; }
    })();
    return syncing;
  }
  async function syncLocalToServer() {
    const local = localCart();
    let cart = await getServerCart();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      let applied;
      try {
        applied = await applyCartDesired(local, cart);
      } catch (error) {
        if (error.code === "CART_STALE") {
          cart = await refreshCart();
          continue;
        }
        throw error;
      }
      cart = applied.cart;
      const server = serverItems(cart);
      if (store.cartFingerprint(server) !== store.cartFingerprint(local)) {
        throw Object.assign(new Error("CART_SYNC_FAILED"), { code: "CART_SYNC_FAILED" });
      }
      const currentLocal = localCart();
      if (JSON.stringify(server) !== JSON.stringify(currentLocal)) {
        suppress = true;
        try {
          const updated = await rawMutate(() => server);
          broadcast(JSON.stringify(updated));
        } finally { suppress = false; }
      }
      return cart;
    }
    throw Object.assign(new Error("CART_SYNC_FAILED"), { code: "CART_SYNC_FAILED" });
  }

  store.mutateCart = async function (mutator) {
    let cart = await getServerCart();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const base = serverItems(cart);
      const desired = await mutator(base.map((line) => ({ ...line })));
      const lines = desired || [];
      if (lines.some((line) => line && Number(line.qty) > 0 && (!line.id || !line.variantId))) {
        throw Object.assign(new Error("VARIANT_REQUIRED"), { code: "VARIANT_REQUIRED" });
      }
      let applied;
      try {
        applied = await applyCartDesired(lines, cart);
      } catch (error) {
        if (error.code === "CART_STALE") {
          cart = await refreshCart();
          continue;
        }
        throw error;
      }
      if (!applied.changed) return base;
      suppress = true;
      try {
        const updated = await rawMutate(() => serverItems(applied.cart));
        broadcast(JSON.stringify(updated));
        return updated;
      } finally { suppress = false; }
    }
    throw Object.assign(new Error("CART_CONFLICT"), { code: "CART_CONFLICT" });
  };

  function withOrderNumber(message, number) {
    if (!message) return "";
    const lines = String(message).split("\n");
    const index = lines.findIndex((line) => line.startsWith("№ "));
    if (index >= 0) lines[index] = "№ " + number;
    return lines.join("\n");
  }

  function mapOrder(server, fallback, accessToken) {
    const customer = fallback.customer || {};
    const canonicalNumber = server.number || fallback.number || fallback.id;
    const isPickup = server.fulfillmentType === "pickup" || customer.method === "pickup";
    const items = (server.items || []).map((item) => {
      const unit = item.unitLabel || "";
      const packageLabel = item.packageLabel || item.sizeLabel || "";
      return {
        id: item.productId, variantId: item.variantId || null,
        name: item.name, nameKz: item.nameKz || item.name, image: item.image,
        size: packageLabel && packageLabel !== unit ? packageLabel : null,
        sizeLabel: item.sizeLabel || "",
        packageLabel,
        sku: item.sku || "",
        qty: Number(item.quantity), price: Number(item.unitPriceMinor) / 100,
        lineTotal: Number(item.lineTotalMinor) / 100,
        unit, unitKz: item.unitLabel || ""
      };
    });
    const mapped = {
      id: server.id,
      number: canonicalNumber,
      placedAt: server.placedAt || fallback.placedAt || "",
      dateLabel: new Date(server.placedAt || Date.now()).toLocaleString("ru-RU", { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" }),
      items, subtotal: Number(server.subtotalMinor) / 100, delivery: Number(server.deliveryMinor) / 100,
      total: Number(server.totalMinor) / 100,
      customer: { ...customer, name: server.customer.name, phone: server.customer.phone, method: server.fulfillmentType, address: server.customer.address && (server.customer.address.address || server.customer.address) },
      status: "prepared",
      serverStatus: server.status,
      serverId: server.id,
      numberLabel: canonicalNumber,
      accessToken: accessToken || fallback.accessToken || "",
      message: withOrderNumber(fallback.message, canonicalNumber)
    };
    if (!isPickup) {
      mapped.deliveryDate = server.deliveryDate || fallback.deliveryDate || "";
      mapped.deliveryWindowStart = server.deliveryWindowStart || fallback.deliveryWindowStart || "";
      mapped.deliveryWindowEnd = server.deliveryWindowEnd || fallback.deliveryWindowEnd || "";
    }
    return mapped;
  }
  function rememberOrder(order) {
    try {
      const list = JSON.parse(localStorage.getItem(ORDERS_KEY) || "[]");
      const next = Array.isArray(list) ? list.filter((o) => o.id !== order.id) : [];
      next.unshift(order);
      localStorage.setItem(ORDERS_KEY, JSON.stringify(next.slice(0, 60)));
    } catch {}
  }

  function paymentMethodCode(value) {
    const raw = String(value == null ? "" : value).trim().toLowerCase().replace(/ё/g, "е");
    if (raw === "cash" || raw === "наличные") return "cash";
    if (raw === "remote" || raw === "удаленная оплата") return "remote";
    if (raw === "qr") return "qr";
    return "";
  }

  store.prepareOrder = async function (payload) {
    await syncLocalToServer();
    const local = localCart();
    const serverCart = await getServerCart();
    if (store.cartFingerprint(serverItems(serverCart)) !== store.cartFingerprint(local)) {
      await pullServerToLocal().catch(() => {});
      return { conflict: true, cart: serverItems(serverCart) };
    }
    const localOrder = payload.order;
    const customer = localOrder.customer || {};
    const isPickup = customer.method === "pickup";
    const expectedTotalMinor = payload.expectedTotalMinor != null
      ? Number(payload.expectedTotalMinor)
      : Math.round(Number(localOrder.total) * 100);
    const body = {
      customer: { name: customer.name, phone: customer.phone, city: customer.city, address: customer.address, method: customer.method, payment: customer.payment, comment: customer.comment },
      paymentMethod: paymentMethodCode(customer.payment),
      ...(isPickup ? {} : {
        deliveryDate: localOrder.deliveryDate || "",
        deliveryWindowStart: localOrder.deliveryWindowStart || "",
        deliveryWindowEnd: localOrder.deliveryWindowEnd || ""
      }),
      expectedTotalMinor
    };
    if (payload.confirmPrice === true) body.confirmPrice = true;
    const key = (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : String(Date.now()) + Math.random();
    const result = await api("/api/orders", { method: "POST", headers: { "Idempotency-Key": key }, body });
    if (result.response.status === 409 && result.data && result.data.code === "PRICE_CHANGED") {
      throw Object.assign(new Error("PRICE_CHANGED"), {
        code: "PRICE_CHANGED",
        status: 409,
        quote: result.data
      });
    }
    if (result.response.status === 409 && result.data && result.data.code === "ORDER_TOTAL_MISMATCH") {
      // The backend is authoritative. Refresh the checkout from the server
      // before returning the error; the UI must show the real cart and must not
      // retry or record a successful order on its own.
      await pullServerToLocal().catch(() => {});
      throw Object.assign(new Error("ORDER_TOTAL_MISMATCH"), {
        code: "ORDER_TOTAL_MISMATCH",
        status: 409,
        quote: result.data
      });
    }
    if (!result.response.ok || !result.data.order) {
      throw Object.assign(new Error(result.data.error || "ORDER_CREATE_FAILED"), {
        code: result.data.code || "ORDER_CREATE_FAILED",
        status: result.response.status,
        unavailableItems: Array.isArray(result.data.unavailableItems) ? result.data.unavailableItems : undefined
      });
    }
    const saved = mapOrder(result.data.order, localOrder, result.data.accessToken);
    rememberOrder(saved);
    suppress = true;
    try { await rawMutate(() => []); } finally { suppress = false; }
    return { order: saved, accessToken: result.data.accessToken };
  };

  window.addEventListener("storage", (event) => {
    if (event.key !== TOKEN_KEY) return;
    token = event.newValue || "";
    if (token) ensureCart();
  });
  window.NissoServerCart = { ensureCart, syncLocalToServer, token: getToken };
  ensureCart();
})();
