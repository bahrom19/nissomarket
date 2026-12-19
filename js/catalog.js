/* Nissomarket 2.0 — Phase 4A catalog UI.
   All filtering/sorting/cart logic stays in app.js; this file only owns
   the catalog controls and the mobile filter sheet. */
(function () {
  "use strict";

  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));
  const I18n = window.NissoI18n;
  const money = (value) => Number(value || 0).toLocaleString(I18n && I18n.isKz() ? "kk-KZ" : "ru-RU").replace(/\s/g, " ") + " ₸";

  let store = null;
  let lastFocus = null;
  let sheetOpen = false;

  function getStore() {
    if (!store) store = window.NissoStore;
    return store;
  }

  function categoriesWithProducts() {
    const products = getStore()?.getProducts?.() || [];
    const result = [];
    const seen = new Set();
    products.forEach((product) => {
      if (!product || seen.has(product.category)) return;
      seen.add(product.category);
      result.push({
        name: product.category,
        count: products.filter((item) => item.category === product.category).length,
        image: product.image
      });
    });
    return result;
  }

  function renderCategories() {
    const root = $("[data-catalog-categories]");
    if (!root) return;
    const state = getStore()?.getCatalogFilters?.() || { category: "all" };
    const cats = categoriesWithProducts();
    root.innerHTML = [
      '<button class="catalog-category-card' + (state.category === "all" ? " is-active" : "") + '" type="button" data-catalog-category="all">' +
        '<span class="catalog-category-card__image"><img src="assets/img/hero.jpg" alt="" loading="lazy"></span>' +
        "<b>Все</b><span class=\"sr-only\">Все категории</span></button>"
    ].concat(cats.map((cat) =>
      '<button class="catalog-category-card' + (state.category === cat.name ? " is-active" : "") +
      '" type="button" data-catalog-category="' + escapeAttr(cat.name) + '">' +
        '<span class="catalog-category-card__image"><img src="' + escapeAttr(cat.image) + '" alt="" loading="lazy"></span>' +
        '<b title="' + escapeAttr(cat.name) + '">' + escapeHtml(categoryLabel(cat.name)) + "</b>" +
      "</button>"
    )).join("");
  }

  const SHORT_CATEGORY = {
    "Овощи, фрукты, зелень": "Овощи и фрукты",
    "Молоко, сыр, яйца": "Молочное",
    "Мясо, птица, фарш": "Мясо",
    "Рыба и морепродукты": "Рыба",
    "Колбасы, сосиски, деликатесы": "Колбасы",
    "Хлеб и выпечка": "Хлеб",
    "Готовая еда и кулинария": "Готовая еда",
    "Замороженные продукты": "Заморозка",
    "Напитки": "Напитки",
    "Бакалея": "Бакалея",
    "Консервы, соусы, кетчупы": "Соусы",
    "Чай, кофе, какао": "Чай и кофе",
    "Сладости, снеки, чипсы": "Сладости",
    "Здоровое питание (ЗОЖ / ПП)": "ЗОЖ",
    "Детские товары и питание": "Детям",
    "Бытовая химия и товары для дома": "Для дома"
  };

  function categoryLabel(name) {
    if (I18n && I18n.isKz()) return I18n.categoryName(name, true);
    return SHORT_CATEGORY[name] || name;
  }

  function escapeHtml(value) {
    return String(value == null ? "" : value).replace(/[&<>"']/g, (c) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#039;"
    }[c]));
  }
  function escapeAttr(value) { return escapeHtml(value); }

  function setCategory(category) {
    const select = $("[data-category-filter]");
    if (!select) return;
    select.value = category;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function inputs(selector) { return $$(selector); }

  function syncInputs(state) {
    inputs("[data-price-min]").forEach((input) => { input.value = state.priceMin == null ? "" : state.priceMin; });
    inputs("[data-price-max]").forEach((input) => { input.value = state.priceMax == null ? "" : state.priceMax; });
    inputs("[data-only-discount]").forEach((input) => { input.checked = Boolean(state.onlyDiscount); });
    const sort = $("[data-catalog-sort]");
    if (sort) sort.value = state.sort || "default";
    const search = $("[data-search]");
    if (search && search.value !== state.query) search.value = state.query || "";
  }

  function activeCount(state) {
    return [
      state.category && state.category !== "all",
      state.priceMin != null,
      state.priceMax != null,
      state.onlyDiscount,
      Boolean(state.query)
    ].filter(Boolean).length;
  }

  function renderActive(state) {
    const root = $("[data-catalog-active]");
    if (!root) return;
    const chips = [];
    if (state.category && state.category !== "all") {
      chips.push({ key: "category", label: state.category, value: "all" });
    }
    if (state.priceMin != null) {
      chips.push({ key: "priceMin", label: "от " + money(state.priceMin), value: null });
    }
    if (state.priceMax != null) {
      chips.push({ key: "priceMax", label: "до " + money(state.priceMax), value: null });
    }
    if (state.onlyDiscount) {
      chips.push({ key: "onlyDiscount", label: "Со скидкой", value: false });
    }
    if (state.query) {
      chips.push({ key: "query", label: "«" + state.query + "»", value: "" });
    }
    const resetLabel = I18n && typeof I18n.t === "function" ? I18n.t("Сбросить всё") : "Сбросить всё";
    root.innerHTML = chips.map((chip) =>
      '<span class="catalog-chip">' + escapeHtml(chip.label) +
      '<button type="button" data-catalog-remove="' + chip.key + '" aria-label="Убрать фильтр ' + escapeAttr(chip.label) + '">' +
      '<svg class="icon"><use href="#i-close"/></svg></button></span>'
    ).join("") + (chips.length
      ? '<button class="catalog-text-button catalog-active-reset" type="button" data-catalog-reset>' + escapeHtml(resetLabel) + '</button>'
      : "");
  }

  function renderState(state, count) {
    $$("[data-catalog-count]").forEach((el) => { el.textContent = count == null ? el.textContent : count; });
    syncInputs(state);
    renderCategories();
    renderActive(state);
    const n = activeCount(state);
    $$("[data-filter-count]").forEach((el) => {
      el.textContent = n;
      el.hidden = n === 0;
    });
    $$("[data-catalog-category]").forEach((button) => {
      button.classList.toggle("is-active", (button.dataset.catalogCategory || "all") === (state.category || "all"));
    });
  }

  function readSheetFilters() {
    const priceMin = $(".catalog-sheet-body [data-price-min]");
    const priceMax = $(".catalog-sheet-body [data-price-max]");
    const discount = $(".catalog-sheet-body [data-only-discount]");
    return {
      priceMin: priceMin && priceMin.value !== "" ? Number(priceMin.value) : null,
      priceMax: priceMax && priceMax.value !== "" ? Number(priceMax.value) : null,
      onlyDiscount: Boolean(discount && discount.checked)
    };
  }

  function applySheetFilters() {
    const storeApi = getStore();
    if (!storeApi) return;
    storeApi.setCatalogFilters(readSheetFilters());
    closeSheet();
  }

  function resetFilters() {
    const storeApi = getStore();
    if (!storeApi) return;
    const search = $("[data-search]");
    if (search) search.value = "";
    storeApi.setCatalogFilters({
      category: "all", query: "", priceMin: null, priceMax: null,
      onlyDiscount: false, sort: "default"
    });
    renderState(storeApi.getCatalogFilters(), null);
  }

  function openSheet() {
    const sheet = $("[data-catalog-sheet]");
    if (!sheet) return;
    const state = getStore()?.getCatalogFilters?.();
    if (state) syncInputs(state);
    lastFocus = document.activeElement;
    sheetOpen = true;
    sheet.classList.add("is-open");
    sheet.setAttribute("aria-hidden", "false");
    document.body.classList.add("catalog-sheet-open");
    const focusTarget = $("[data-close-catalog-sheet]", sheet);
    if (focusTarget) setTimeout(() => focusTarget.focus({ preventScroll: true }), 60);
  }

  function closeSheet() {
    const sheet = $("[data-catalog-sheet]");
    if (!sheet || !sheetOpen) return;
    sheetOpen = false;
    sheet.classList.remove("is-open");
    sheet.setAttribute("aria-hidden", "true");
    document.body.classList.remove("catalog-sheet-open");
    if (lastFocus && document.contains(lastFocus)) lastFocus.focus({ preventScroll: true });
  }

  function setupSheet() {
    $$("[data-open-catalog-filters]").forEach((button) => button.addEventListener("click", openSheet));
    $$("[data-close-catalog-sheet]").forEach((button) => button.addEventListener("click", closeSheet));
    const apply = $("[data-catalog-apply]");
    if (apply) apply.addEventListener("click", applySheetFilters);
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && sheetOpen) {
        event.preventDefault();
        closeSheet();
      }
    });
    const sheet = $("[data-catalog-sheet]");
    if (sheet) {
      sheet.addEventListener("click", (event) => {
        if (event.target.closest("[data-close-catalog-sheet]")) closeSheet();
      });
    }
  }

  function setupControls() {
    const sort = $("[data-catalog-sort]");
    if (sort) {
      sort.addEventListener("change", () => getStore()?.setCatalogFilters?.({ sort: sort.value }));
    }

    $$("[data-price-min], [data-price-max]").forEach((input) => {
      if (input.closest(".catalog-sheet")) return;
      input.addEventListener("change", () => {
        const storeApi = getStore();
        if (!storeApi) return;
        const min = $(".catalog-sidebar [data-price-min]")?.value;
        const max = $(".catalog-sidebar [data-price-max]")?.value;
        storeApi.setCatalogFilters({
          priceMin: min === "" ? null : Number(min),
          priceMax: max === "" ? null : Number(max)
        });
      });
    });

    $$("[data-only-discount]").forEach((input) => {
      if (input.closest(".catalog-sheet")) return;
      input.addEventListener("change", () => getStore()?.setCatalogFilters?.({ onlyDiscount: input.checked }));
    });

  }

  function setupEvents() {
    window.addEventListener("nisso:catalog-rendered", (event) => {
      const detail = event.detail || {};
      renderState(detail.state || getStore()?.getCatalogFilters?.(), detail.count);
    });
    window.addEventListener("nissomarket:products", () => {
      renderCategories();
      const state = getStore()?.getCatalogFilters?.();
      if (state) renderState(state, null);
    });
    const categories = $("[data-catalog-categories]");
    if (categories) {
      categories.addEventListener("click", (event) => {
        const button = event.target.closest("[data-catalog-category]");
        if (button) setCategory(button.dataset.catalogCategory || "all");
      });
    }
    const active = $("[data-catalog-active]");
    if (active) {
      active.addEventListener("click", (event) => {
        if (event.target.closest("[data-catalog-reset]")) {
          resetFilters();
          return;
        }
        const remove = event.target.closest("[data-catalog-remove]");
        if (!remove) return;
        const key = remove.dataset.catalogRemove;
        const update = {};
        if (key === "category") update.category = "all";
        if (key === "priceMin") update.priceMin = null;
        if (key === "priceMax") update.priceMax = null;
        if (key === "onlyDiscount") update.onlyDiscount = false;
        if (key === "query") update.query = "";
        getStore()?.setCatalogFilters?.(update);
      });
    }
    $$("[data-catalog-reset]").forEach((button) => button.addEventListener("click", resetFilters));
  }

  function start() {
    if (!window.NissoStore) {
      window.addEventListener("load", start, { once: true });
      return;
    }
    getStore();
    setupSheet();
    setupControls();
    setupEvents();
    const state = window.NissoStore.getCatalogFilters?.();
    if (state) renderState(state, null);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start, { once: true });
  } else {
    start();
  }
})();
