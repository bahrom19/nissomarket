/* Nissomarket favorites page. Reuses NissoStore cards and cart. */
(function () {
  "use strict";

  const $ = (selector, root = document) => root.querySelector(selector);
  const I18n = window.NissoI18n;
  const t = (value) => (I18n && typeof I18n.t === "function" ? I18n.t(value) : String(value || ""));
  const esc = (value) => String(value == null ? "" : value).replace(/[&<>"']/g, (char) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#039;"
  }[char]));
  const root = $("[data-favorites-root]");
  if (!root) return;

  const store = () => window.NissoStore;
  const favorites = window.NissoFavorites;
  const loading = $("[data-favorites-loading]", root);
  const errorBox = $("[data-favorites-error]", root);
  const content = $("[data-favorites-content]", root);
  const empty = $("[data-favorites-empty]", root);
  const availableSection = $("[data-favorites-available]", root);
  const unavailableSection = $("[data-favorites-unavailable]", root);
  const grid = $("[data-favorites-grid]", root);
  const unavailableList = $("[data-favorites-unavailable-list]", root);
  const count = $("[data-favorites-count]", root);
  const retry = $("[data-favorites-retry]", root);

  let storeReady = false;

  function productWord(value) {
    if (I18n && typeof I18n.productWord === "function") return I18n.productWord(value);
    const abs = Math.abs(Number(value) || 0);
    return abs % 10 === 1 && abs % 100 !== 11 ? "товар" : "товаров";
  }

  function countLabel(value) {
    return value + " " + productWord(value);
  }

  function products() {
    const api = store();
    if (!api || typeof api.getProducts !== "function") return [];
    return api.getProducts();
  }

  function productUrl(id) {
    return "product.html?id=" + encodeURIComponent(id);
  }

  function unavailableCard(item) {
    const name = (I18n && I18n.isKz() ? (item.nameKz || item.name) : item.name) || t("Товар недоступен");
    const image = item.image || "";
    const label = t("Убрать из избранного") + ": " + name;
    return '<article class="product-card favorite-unavailable-card" data-favorite-unavailable-card="' + esc(item.id) + '">' +
      '<div class="card-media' + (image ? "" : " is-image-missing") + '">' +
        (image ? '<img src="' + esc(image) + '" alt="' + esc(name) + '" width="800" height="1000" loading="lazy" decoding="async">' : "") +
        '<span class="card-photo-fallback">' + esc(t("Нет фото")) + "</span>" +
        '<button class="favorite-toggle is-active" type="button" data-favorite-toggle="' + esc(item.id) + '" data-favorite-name="' + esc(name) + '" data-favorite-image="' + esc(image) + '" aria-label="' + esc(label) + '" aria-pressed="true">' +
          '<svg class="icon favorite-icon favorite-icon--outline"><use href="#i-heart"/></svg>' +
          '<svg class="icon favorite-icon favorite-icon--filled"><use href="#i-heart-filled"/></svg>' +
        "</button>" +
      "</div>" +
      '<div class="card-info">' +
        '<p class="product-category favorite-unavailable-label">' + esc(t("Товар недоступен")) + "</p>" +
        '<h3 class="favorite-unavailable-name">' + esc(name) + "</h3>" +
      "</div>" +
    "</article>";
  }

  function showLoading() {
    if (loading) loading.hidden = false;
    if (errorBox) errorBox.hidden = true;
    if (content) content.hidden = true;
  }

  function showError() {
    if (loading) loading.hidden = true;
    if (errorBox) errorBox.hidden = false;
    if (content) content.hidden = true;
  }

  function render() {
    if (!favorites || typeof favorites.getItems !== "function") {
      showError();
      return;
    }
    const items = favorites.getItems();
    if (count) count.textContent = countLabel(items.length);
    if (!storeReady) {
      showLoading();
      return;
    }
    const api = store();
    if (!api || typeof api.isSearchReady !== "function" || !api.isSearchReady()) {
      showError();
      return;
    }
    if (loading) loading.hidden = true;
    if (errorBox) errorBox.hidden = true;
    if (content) content.hidden = false;

    if (!items.length) {
      if (empty) empty.hidden = false;
      if (availableSection) availableSection.hidden = true;
      if (unavailableSection) unavailableSection.hidden = true;
      if (grid) grid.innerHTML = "";
      if (unavailableList) unavailableList.innerHTML = "";
      return;
    }
    if (empty) empty.hidden = true;

    const productsById = new Map(products().map((product) => [product.id, product]));
    const available = [];
    const unavailable = [];
    items.forEach((item) => {
      const product = productsById.get(item.id);
      if (product) available.push(product);
      else unavailable.push(item);
    });

    if (grid) {
      grid.innerHTML = available.map((product, index) => api.renderProductCard(product, index)).join("");
    }
    if (availableSection) availableSection.hidden = available.length === 0;
    if (unavailableList) {
      unavailableList.innerHTML = unavailable.map(unavailableCard).join("");
    }
    if (unavailableSection) unavailableSection.hidden = unavailable.length === 0;
    if (typeof api.syncProductCards === "function") api.syncProductCards();
    if (window.NissoFavoritesUI) window.NissoFavoritesUI.sync();
  }

  function findProduct(id) {
    const api = store();
    if (!api || typeof api.getProducts !== "function") return null;
    return api.getProducts().find((product) => product.id === id) || null;
  }

  async function onGridClick(event) {
    const api = store();
    if (!api) return;
    const view = event.target.closest("[data-quick-view]");
    if (view) {
      event.preventDefault();
      window.location.href = productUrl(view.dataset.quickView);
      return;
    }
    const add = event.target.closest("[data-quick-add]");
    if (add) {
      event.preventDefault();
      const product = findProduct(add.dataset.quickAdd);
      if (!product) return;
      if (api.productNeedsChoice && api.productNeedsChoice(product)) {
        window.location.href = productUrl(product.id);
        return;
      }
      const variant = api.quickAddVariant ? api.quickAddVariant(product) : null;
      if (!variant) return;
      await api.addToCart(add.dataset.quickAdd, null, 1, variant.id);
      return;
    }
    const plus = event.target.closest("[data-card-plus]");
    if (plus) {
      event.preventDefault();
      const product = findProduct(plus.dataset.cardPlus);
      if (!product) return;
      if (api.productNeedsChoice && api.productNeedsChoice(product)) {
        window.location.href = productUrl(product.id);
        return;
      }
      const variant = api.quickAddVariant ? api.quickAddVariant(product) : null;
      if (!variant) return;
      await api.addToCart(plus.dataset.cardPlus, null, 1, variant.id);
      return;
    }
    const minus = event.target.closest("[data-card-minus]");
    if (minus) {
      event.preventDefault();
      const product = findProduct(minus.dataset.cardMinus);
      if (!product) return;
      if (api.productNeedsChoice && api.productNeedsChoice(product)) {
        window.location.href = productUrl(product.id);
        return;
      }
      const variant = api.quickAddVariant ? api.quickAddVariant(product) : null;
      if (!variant) return;
      const line = typeof api.getCartLine === "function" ? api.getCartLine(minus.dataset.cardMinus, null, variant.id) : null;
      if (line && typeof api.setLineQty === "function") {
        await api.setLineQty(minus.dataset.cardMinus, null, Math.max(0, line.qty - 1), variant.id);
      }
    }
  }

  function markReady() {
    storeReady = true;
    render();
  }

  if (grid) grid.addEventListener("click", onGridClick);
  if (favorites && typeof favorites.subscribe === "function") {
    favorites.subscribe(() => render());
  }
  document.addEventListener("nisso:langchange", render);
  window.addEventListener("nisso:store-ready", markReady);
  window.addEventListener("nissomarket:products", () => {
    if (storeReady) render();
  });
  if (retry) retry.addEventListener("click", () => window.location.reload());

  if (document.documentElement.dataset.nissoStoreReady === "1" && store()) {
    markReady();
  } else {
    render();
  }
})();
