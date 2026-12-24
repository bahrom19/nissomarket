/* Nissomarket — repeat-order cart flow and result feedback.
   Reuses the existing cart pipeline; account/orders pages do not load the full storefront bundle. */
(function () {
  "use strict";

  const I18n = window.NissoI18n;
  const t = (value) => (I18n && typeof I18n.t === "function" ? I18n.t(value) : String(value || ""));
  const isKz = () => Boolean(I18n && I18n.lang === "kz");
  const esc = (value) => String(value == null ? "" : value).replace(/[&<>"']/g, (char) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#039;"
  }[char]));
  let active = false;
  let cartModulesPromise = null;
  const FEEDBACK_TYPES = ["is-success", "is-warning", "is-error"];

  function productWord(count) {
    if (I18n && typeof I18n.productWord === "function") return I18n.productWord(count);
    const value = Math.abs(Number(count) || 0);
    const tail = value % 10;
    const tens = value % 100;
    if (tens > 10 && tens < 20) return "товаров";
    if (tail > 1 && tail < 5) return "товара";
    if (tail === 1) return "товар";
    return "товаров";
  }

  function productLabel(product, fallback) {
    if (product && I18n && typeof I18n.productName === "function") {
      const translated = I18n.productName(product);
      if (translated) return translated;
    }
    if (product) {
      if (isKz()) return product.nameKz || product.name || fallback;
      return product.name || product.nameKz || fallback;
    }
    return fallback;
  }

  function unavailableLabel(item) {
    if (isKz()) return item.nameKz || item.name || t("Товар недоступен");
    return item.name || item.nameKz || t("Товар недоступен");
  }

  function errorMessage(error) {
    if (!error) return t("Не удалось повторить заказ. Попробуйте ещё раз.");
    if (error.code === "PRODUCTS_UNAVAILABLE" || error.message === "PRODUCTS_UNAVAILABLE") {
      return t("Не удалось загрузить каталог");
    }
    if (error.code === "CART_UNAVAILABLE" || error.code === "CART_CREATE_FAILED" ||
        error.code === "CART_UPDATE_FAILED" || error.message === "CART_MODULE_LOAD_FAILED") {
      return t("Не удалось безопасно изменить корзину. Попробуйте ещё раз.");
    }
    if (error.status === 401) return t("Сессия истекла. Войдите снова.");
    if (error instanceof TypeError || error.status === 0 || error.message === "NETWORK_UNAVAILABLE") {
      return t("Нет соединения. Попробуйте ещё раз.");
    }
    if (error.status === 429) return t("Слишком много попыток. Попробуйте позже.");
    if (error.status === 403) return t("Запрос отклонён. Обновите страницу и попробуйте снова.");
    if (error.status >= 500) return t("Сервис временно недоступен.");
    const translated = t(error.message || "");
    return translated || t("Не удалось повторить заказ. Попробуйте ещё раз.");
  }

  function loadScript(source) {
    return new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = source;
      script.async = false;
      script.onload = () => resolve();
      script.onerror = () => reject(new Error("CART_MODULE_LOAD_FAILED"));
      document.head.appendChild(script);
    });
  }

  function ensureCartModules() {
    if (window.NissoOrderStore && window.NissoServerCart) return Promise.resolve();
    if (cartModulesPromise) return cartModulesPromise;
    cartModulesPromise = (async () => {
      if (!window.NissoOrderStore) await loadScript("js/order-store.js");
      if (!window.NissoServerCart) await loadScript("js/server-cart.js");
      if (!window.NissoOrderStore || !window.NissoServerCart) throw new Error("CART_MODULE_LOAD_FAILED");
    })().catch((error) => {
      cartModulesPromise = null;
      throw error;
    });
    return cartModulesPromise;
  }

  function variantFor(product, item) {
    const variants = Array.isArray(product && product.variants)
      ? product.variants.filter((variant) => variant && variant.id && variant.isActive !== false)
      : [];
    if (item && item.variantId) {
      return variants.find((variant) => variant.id === item.variantId) || null;
    }
    return variants.length === 1 ? variants[0] : null;
  }

  async function addToCart(available) {
    const storefront = window.NissoStore;
    if (storefront && typeof storefront.addToCart === "function") {
      for (const item of available) await storefront.addToCart(item.id, null, item.qty, item.variantId);
      return;
    }
    await ensureCartModules();
    const store = window.NissoOrderStore;
    if (!store || typeof store.mutateCart !== "function" || !window.NissoServerCart) {
      const error = new Error("CART_UNAVAILABLE");
      error.code = "CART_UNAVAILABLE";
      throw error;
    }
    await store.mutateCart((current) => {
      const next = (Array.isArray(current) ? current : []).map((line) => ({ ...line }));
      available.forEach((item) => {
        const line = next.find((entry) => entry.id === item.id && entry.variantId === item.variantId);
        if (line) line.qty = Math.min(99, Number(line.qty) + item.qty);
        else next.push({ id: item.id, variantId: item.variantId, size: null, qty: item.qty });
      });
      return next;
    });
  }

  function plan(items, products) {
    const byId = new Map((Array.isArray(products) ? products : []).map((product) => [String(product.id), product]));
    const available = new Map();
    const unavailable = new Map();

    (Array.isArray(items) ? items : []).forEach((item) => {
      const productId = String(item.productId || item.id || "");
      const qty = Math.max(1, Math.min(99, Number(item.quantity != null ? item.quantity : item.qty) || 1));
      const product = productId ? byId.get(productId) : null;
      if (!product) {
        const key = productId || String(item.name || "").toLowerCase();
        const entry = unavailable.get(key) || {
          productId,
          name: item.name || "",
          nameKz: item.nameKz || "",
          qty: 0
        };
        if (!entry.nameKz && item.nameKz) entry.nameKz = item.nameKz;
        entry.qty += qty;
        unavailable.set(key, entry);
        return;
      }
      const variant = variantFor(product, item);
      if (!variant) {
        const key = productId + "::" + String(item.variantId || "variant-unavailable");
        const entry = unavailable.get(key) || {
          productId,
          name: item.name || product.name || "",
          nameKz: item.nameKz || product.nameKz || "",
          qty: 0
        };
        entry.qty += qty;
        unavailable.set(key, entry);
        return;
      }
      const key = productId + "::" + variant.id;
      const entry = available.get(key) || { id: productId, product, variantId: variant.id, qty: 0 };
      entry.qty = Math.min(99, entry.qty + qty);
      available.set(key, entry);
    });

    return {
      available: Array.from(available.values()),
      unavailable: Array.from(unavailable.values())
    };
  }

  function setBusy(button, busy) {
    if (!button) return;
    button.disabled = Boolean(busy);
    if (busy) button.setAttribute("aria-busy", "true");
    else button.removeAttribute("aria-busy");
  }

  function entryMarkup(entry) {
    const name = entry.product
      ? productLabel(entry.product, entry.name || t("Товар недоступен"))
      : unavailableLabel(entry);
    return '<li><span>' + esc(name) + "</span><b>× " + esc(entry.qty) + "</b></li>";
  }

  function listMarkup(entries) {
    if (!entries || !entries.length) return "";
    return '<ul class="repeat-feedback-list">' + entries.map(entryMarkup).join("") + "</ul>";
  }

  function actionsMarkup(addedCount) {
    if (addedCount <= 0) return "";
    return '<div class="repeat-feedback-actions">' +
      '<a class="btn btn-dark btn-sm" href="catalog.html?openCart=1" data-repeat-open-cart>' +
        esc(t("Перейти в корзину")) +
      "</a>" +
    "</div>";
  }

  function renderFeedback(element, result) {
    if (!element) return;
    element.__nissoRepeatResult = result || null;
    if (!result) {
      element.hidden = true;
      element.innerHTML = "";
      element.classList.remove(...FEEDBACK_TYPES);
      return;
    }

    const type = result.kind === "success" ? "success" : (result.kind === "partial" ? "warning" : "error");
    const added = Array.isArray(result.added) ? result.added : [];
    const unavailable = Array.isArray(result.unavailable) ? result.unavailable : [];
    const addedCount = added.reduce((sum, item) => sum + (Number(item.qty) || 0), 0);
    let html = '<div class="repeat-feedback">';
    let title = "";

    if (result.kind === "success") {
      title = t("Товары добавлены в корзину.");
      html += '<p class="repeat-feedback-title">' + esc(title) + "</p>" +
        '<p class="repeat-feedback-summary">' + esc(t("Добавлено")) + ": " + addedCount + " " + esc(productWord(addedCount)) + "</p>" +
        listMarkup(added) +
        actionsMarkup(addedCount);
    } else if (result.kind === "partial") {
      title = t("Доступные товары добавлены в корзину.");
      html += '<p class="repeat-feedback-title">' + esc(title) + "</p>" +
        '<p class="repeat-feedback-summary">' + esc(t("Добавлено")) + ": " + addedCount + " " + esc(productWord(addedCount)) + "</p>" +
        listMarkup(added) +
        '<p class="repeat-feedback-warning">' + esc(t("Не все товары из заказа добавлены.")) + "</p>" +
        '<p class="repeat-feedback-label">' + esc(t("Недоступны")) + ":</p>" +
        listMarkup(unavailable) +
        actionsMarkup(addedCount);
    } else if (result.kind === "unavailable") {
      title = t("Все товары из заказа недоступны.");
      html += '<p class="repeat-feedback-title">' + esc(title) + "</p>" +
        '<p class="repeat-feedback-note">' + esc(t("Корзина не изменена.")) + "</p>" +
        '<p class="repeat-feedback-label">' + esc(t("Недоступны")) + ":</p>" +
        listMarkup(unavailable);
    } else if (result.kind === "empty") {
      title = t("В заказе нет товаров.");
      html += '<p class="repeat-feedback-title">' + esc(title) + "</p>" +
        '<p class="repeat-feedback-note">' + esc(t("Корзина не изменена.")) + "</p>";
    } else {
      title = errorMessage(result.error);
      html += '<p class="repeat-feedback-title">' + esc(title) + "</p>";
    }

    html += "</div>";
    element.innerHTML = html;
    element.hidden = false;
    element.classList.remove(...FEEDBACK_TYPES);
    element.classList.add("is-" + type);
    element.setAttribute("role", type === "error" ? "alert" : "status");
  }

  async function run(options) {
    const settings = options || {};
    if (active) return null;
    active = true;
    setBusy(settings.button, true);
    let result = null;
    try {
      const [catalogResponse, itemSource] = await Promise.all([
        fetch("/api/products", { cache: "no-store" }),
        Promise.resolve().then(() => (typeof settings.getItems === "function" ? settings.getItems() : []))
      ]);
      if (!catalogResponse.ok) {
        const error = new Error("PRODUCTS_UNAVAILABLE");
        error.code = "PRODUCTS_UNAVAILABLE";
        throw error;
      }
      const catalog = await catalogResponse.json();
      if (!catalog || !Array.isArray(catalog.products)) {
        const error = new Error("PRODUCTS_UNAVAILABLE");
        error.code = "PRODUCTS_UNAVAILABLE";
        throw error;
      }
      const items = Array.isArray(itemSource) ? itemSource : [];
      if (!items.length) {
        result = { kind: "empty", added: [], unavailable: [] };
      } else {
        const planned = plan(items, catalog.products);
        if (!planned.available.length) {
          result = { kind: "unavailable", added: [], unavailable: planned.unavailable };
        } else {
          await addToCart(planned.available);
          result = {
            kind: planned.unavailable.length ? "partial" : "success",
            added: planned.available,
            unavailable: planned.unavailable
          };
        }
      }
    } catch (error) {
      let handled = false;
      if (typeof settings.onError === "function") {
        try { handled = Boolean(await settings.onError(error)); } catch { handled = false; }
      }
      result = handled ? { kind: "auth" } : { kind: "error", error };
    } finally {
      active = false;
      setBusy(settings.button, false);
      if (settings.feedback && result && result.kind !== "auth") {
        renderFeedback(settings.feedback, result);
        if (typeof settings.feedback.scrollIntoView === "function") {
          settings.feedback.scrollIntoView({ block: "nearest", behavior: "smooth" });
        }
      } else if (settings.feedback && result && result.kind === "auth") {
        renderFeedback(settings.feedback, null);
      }
    }
    return result;
  }

  document.addEventListener("nisso:langchange", () => {
    document.querySelectorAll("[data-orders-feedback]").forEach((element) => {
      if (element.__nissoRepeatResult) renderFeedback(element, element.__nissoRepeatResult);
    });
  });

  window.NissoReorder = {
    run,
    renderFeedback,
    clearFeedback: (element) => renderFeedback(element, null)
  };
})();
