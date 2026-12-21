/* Nissomarket favorites heart UI.
   Adds no storage or cart logic: state comes from window.NissoFavorites. */
(function () {
  "use strict";

  const root = typeof window !== "undefined" ? window : null;
  if (!root || !root.NissoFavorites) return;

  const favorites = root.NissoFavorites;
  const I18n = root.NissoI18n;
  const t = (value) => (I18n && typeof I18n.t === "function" ? I18n.t(value) : String(value || ""));
  let scheduled = false;

  function products() {
    const store = root.NissoStore;
    if (store && typeof store.getProducts === "function") return store.getProducts();
    return Array.isArray(root.PRODUCTS) ? root.PRODUCTS : [];
  }

  function findProduct(id) {
    return products().find((product) => product && product.id === id) || null;
  }

  function productName(id, fallback) {
    const product = findProduct(id);
    if (product && I18n && typeof I18n.productName === "function") return I18n.productName(product);
    if (product && product.name) return product.name;
    return fallback || "";
  }

  function labelFor(button, active) {
    const id = button.dataset.favoriteToggle || "";
    const base = t(active ? "Убрать из избранного" : "Добавить в избранное");
    const name = productName(id, button.dataset.favoriteName || "");
    return name ? base + ": " + name : base;
  }

  function updateButton(button) {
    const id = button.dataset.favoriteToggle;
    if (!id) return;
    const active = favorites.has(id);
    button.classList.toggle("is-active", active);
    button.setAttribute("aria-pressed", active ? "true" : "false");
    const label = labelFor(button, active);
    button.setAttribute("aria-label", label);
    button.title = label;
  }

  function sync() {
    document.querySelectorAll("[data-favorite-toggle]").forEach(updateButton);
  }

  function scheduleSync() {
    if (scheduled) return;
    scheduled = true;
    const run = () => {
      scheduled = false;
      sync();
    };
    if (typeof root.requestAnimationFrame === "function") root.requestAnimationFrame(run);
    else root.setTimeout(run, 0);
  }

  function onClick(event) {
    const target = event.target;
    const button = target && typeof target.closest === "function"
      ? target.closest("[data-favorite-toggle]")
      : null;
    if (!button || button.disabled) return;
    const id = button.dataset.favoriteToggle;
    if (!id) return;
    event.preventDefault();
    event.stopPropagation();
    const product = findProduct(id);
    favorites.toggle(product || {
      id,
      name: button.dataset.favoriteName || "",
      image: button.dataset.favoriteImage || ""
    });
  }

  document.addEventListener("click", onClick);
  if (typeof favorites.subscribe === "function") favorites.subscribe(() => sync());
  document.addEventListener("nisso:langchange", scheduleSync);
  root.addEventListener("nisso:store-ready", sync);
  root.addEventListener("nissomarket:products", sync);
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", sync, { once: true });
  } else {
    sync();
  }

  root.NissoFavoritesUI = { sync };
})();
