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
  function localCart() {
    try {
      const value = JSON.parse(localStorage.getItem(CART_KEY) || "[]");
      return Array.isArray(value) ? value.filter((l) => l && l.id && Number(l.qty) > 0).map((l) => ({ id: l.id, size: l.size || null, qty: Number(l.qty) })) : [];
    } catch { return []; }
  }
  async function api(path, options = {}) {
    const headers = { Accept: "application/json", ...(options.headers || {}) };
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
      const r = await fetch("/api/cart", { method: "POST", headers: { Accept: "application/json" }, body: JSON.stringify({}) });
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
    return (cart.items || []).map((item) => ({ id: item.productId, size: null, qty: Number(item.quantity) }));
  }
  async function getServerCart() {
    if (!getToken()) {
      const created = await createCart();
      await seedNewCart(created);
      return await refreshCart();
    }
    const { response, data } = await api("/api/cart");
    if (response.status === 404 || response.status === 401) {
      setToken("");
      const created = await createCart();
      await seedNewCart(created);
      return await refreshCart();
    }
    if (!response.ok) throw new Error("CART_READ_FAILED");
    if (data.cart.status !== "active") {
      setToken("");
      return createCart();
    }
    return data.cart;
  }
  async function refreshCart() {
    const { response, data } = await api("/api/cart");
    if (!response.ok) throw new Error("CART_READ_FAILED");
    return data.cart;
  }
  async function seedNewCart(cart) {
    const local = localCart();
    if (!local.length) return;
    const { response, data } = await api("/api/cart", { method: "PUT", body: { items: local.map((l) => ({ productId: l.id, quantity: l.qty })), baseVersion: cart.version } });
    if (!response.ok) throw new Error("CART_SEED_FAILED");
    return data.cart;
  }
  function broadcast(value) {
    try { window.dispatchEvent(new StorageEvent("storage", { key: CART_KEY, newValue: value })); } catch {}
  }
  async function pullServerToLocal() {
    const cart = await getServerCart();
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
    const cart = await getServerCart();
    if (JSON.stringify(serverItems(cart)) === JSON.stringify(local)) return;
    const { response, data } = await api("/api/cart", { method: "PUT", body: { items: local.map((l) => ({ productId: l.id, quantity: l.qty })), baseVersion: cart.version } });
    if (!response.ok) throw new Error("CART_SYNC_FAILED");
    suppress = true;
    try {
      const updated = await rawMutate(() => serverItems(data.cart));
      broadcast(JSON.stringify(updated));
    } finally { suppress = false; }
  }

  store.mutateCart = async function (mutator) {
    let cart = await getServerCart();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const base = serverItems(cart);
      const desired = await mutator(base);
      const items = (desired || []).map((line) => ({ productId: line.id, quantity: Number(line.qty) })).filter((line) => line.productId && line.quantity > 0);
      const { response, data } = await api("/api/cart", { method: "PUT", body: { items, baseVersion: cart.version } });
      if (response.status === 409 && data.code === "CART_STALE") {
        cart = await refreshCart();
        continue;
      }
      if (!response.ok) throw Object.assign(new Error(data.error || "CART_UPDATE_FAILED"), { code: data.code || "CART_UPDATE_FAILED" });
      suppress = true;
      try {
        const updated = await rawMutate(() => serverItems(data.cart));
        broadcast(JSON.stringify(updated));
        return updated;
      } finally { suppress = false; }
    }
    throw new Error("CART_CONFLICT");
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
      return {
        id: item.productId, name: item.name, image: item.image,
        size: item.size && item.size !== unit ? item.size : null,
        qty: Number(item.quantity), price: Number(item.unitPriceMinor) / 100,
        unit, nameKz: item.name, unitKz: item.unitLabel || ""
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
    const localOrder = payload.order;
    const customer = localOrder.customer || {};
    const isPickup = customer.method === "pickup";
    const body = {
      customer: { name: customer.name, phone: customer.phone, city: customer.city, address: customer.address, method: customer.method, payment: customer.payment, comment: customer.comment },
      paymentMethod: paymentMethodCode(customer.payment),
      ...(isPickup ? {} : {
        deliveryDate: localOrder.deliveryDate || "",
        deliveryWindowStart: localOrder.deliveryWindowStart || "",
        deliveryWindowEnd: localOrder.deliveryWindowEnd || ""
      }),
      expectedTotalMinor: Math.round(Number(localOrder.total) * 100)
    };
    const key = (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : String(Date.now()) + Math.random();
    let result = await api("/api/orders", { method: "POST", headers: { "Idempotency-Key": key }, body });
    if (result.response.status === 409 && result.data && result.data.code === "PRICE_CHANGED") {
      const quote = result.data;
      const t = (value) => (window.NissoI18n ? window.NissoI18n.t(value) : value);
      const apply = window.confirm(
        t("Цена изменилась.") + "\n\n" + t("Новая сумма: ") + (Number(quote.currentTotalMinor) / 100).toLocaleString(window.NissoI18n && window.NissoI18n.isKz() ? "kk-KZ" : "ru-RU") + " " + (cfg.currency || "₸") +
        "\n\n" + t("Подтвердить новую стоимость и оформить заказ?")
      );
      if (!apply) throw Object.assign(new Error("PRICE_NOT_CONFIRMED"), { code: "PRICE_NOT_CONFIRMED" });
      result = await api("/api/orders", {
        method: "POST",
        headers: { "Idempotency-Key": key },
        body: { ...body, confirmPrice: true, expectedTotalMinor: Number(quote.currentTotalMinor) }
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
