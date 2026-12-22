/* Nissomarket — search normalization and product suggestions.
   Pure matching helpers are exported for the catalog filter; the UI part
   progressively enhances the existing home and catalog search inputs. */
(function () {
  "use strict";

  const cfg = window.STORE_CONFIG || {};
  const I18n = window.NissoI18n;
  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));
  const t = (value) => (I18n && typeof I18n.t === "function" ? I18n.t(value) : String(value || ""));
  const esc = (value) => String(value == null ? "" : value).replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#039;"
  }[char]));

  function normalizeSearch(value) {
    return String(value == null ? "" : value)
      .replace(/\u00a0/g, " ")
      .normalize("NFKC")
      .toLowerCase()
      .replace(/ё/g, "е")
      .replace(/\s+/g, " ")
      .trim();
  }

  function plainSearchText(value) {
    return normalizeSearch(value)
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  function searchTokens(value) {
    const plain = plainSearchText(value);
    return plain ? plain.split(" ") : [];
  }

  function visibleProducts() {
    const store = window.NissoStore;
    if (store && typeof store.getSearchProducts === "function") {
      if (typeof store.isSearchReady === "function" && !store.isSearchReady()) return null;
      const products = store.getSearchProducts();
      if (Array.isArray(products)) return products;
    }
    return null;
  }

  function productNameText(product) {
    const translated = I18n && typeof I18n.productName === "function" ? I18n.productName(product) : "";
    return plainSearchText([product.name, product.nameKz, translated].filter(Boolean).join(" "));
  }

  function productSearchText(product) {
    const name = I18n && typeof I18n.productName === "function" ? I18n.productName(product) : "";
    const description = I18n && typeof I18n.productDescription === "function" ? I18n.productDescription(product) : "";
    const category = I18n && typeof I18n.categoryName === "function" ? I18n.categoryName(product.category) : "";
    const unit = I18n && typeof I18n.productUnit === "function" ? I18n.productUnit(product) : "";
    return plainSearchText([
      product.name, product.nameKz, name,
      product.description, product.descriptionKz, description,
      product.category, category,
      product.color, unit
    ].filter(Boolean).join(" "));
  }

  function matchesProduct(product, query) {
    const tokens = searchTokens(query);
    if (!tokens.length) return true;
    const haystack = productSearchText(product);
    return tokens.every((token) => haystack.includes(token));
  }

  function suggestProducts(products, query, limit = 6) {
    const tokens = searchTokens(query);
    if (!tokens.length) return [];
    const queryText = plainSearchText(query);
    return (Array.isArray(products) ? products : [])
      .map((product, index) => {
        const haystack = productSearchText(product);
        if (!tokens.every((token) => haystack.includes(token))) return null;
        const title = productNameText(product);
        let score = 1;
        if (title === queryText) score = 100;
        else if (title.startsWith(queryText)) score = 80;
        else if (title.includes(queryText)) score = 60;
        else if (tokens.every((token) => title.includes(token))) score = 40;
        return { product, score, index };
      })
      .filter(Boolean)
      .sort((left, right) => (right.score - left.score) || (left.index - right.index))
      .slice(0, Math.max(0, limit))
      .map((entry) => entry.product);
  }

  function formatPrice(product) {
    const locale = cfg.locale || "ru-RU";
    const currency = cfg.currency || "₸";
    const amount = Number(product && product.price);
    return new Intl.NumberFormat(locale, { maximumFractionDigits: 0 }).format(Number.isFinite(amount) ? amount : 0) + " " + currency;
  }

  function displayMeta(product) {
    const category = I18n && typeof I18n.categoryName === "function" ? I18n.categoryName(product.category) : product.category;
    const packageLabel = I18n && typeof I18n.productPackage === "function" ? I18n.productPackage(product) : product.color;
    const unit = I18n && typeof I18n.productUnit === "function" ? I18n.productUnit(product) : product.unitLabel;
    return [category, packageLabel, product.unitLabel && product.unitLabel !== product.color ? unit : ""].filter(Boolean).join(" · ");
  }

  function displayName(product) {
    return I18n && typeof I18n.productName === "function" ? I18n.productName(product) : product.name;
  }

  let panelSequence = 0;

  function initSuggestions(input) {
    const wrapper = input.closest(".search-combobox");
    if (!wrapper) return;
    const panel = $("[data-search-suggestions]", wrapper);
    if (!panel) return;
    const clear = $("[data-search-clear], [data-home-search-clear], [data-global-search-clear]", wrapper);
    if (!panel.id) panel.id = "search-suggestions-" + (++panelSequence);
    panel.setAttribute("role", "listbox");
    panel.setAttribute("aria-label", input.getAttribute("aria-label") || t("Поиск"));
    input.setAttribute("role", "combobox");
    input.setAttribute("aria-autocomplete", "list");
    input.setAttribute("aria-controls", panel.id);
    input.setAttribute("aria-expanded", "false");

    let activeIndex = -1;
    let current = [];

    function hide() {
      panel.hidden = true;
      panel.innerHTML = "";
      current = [];
      activeIndex = -1;
      input.setAttribute("aria-expanded", "false");
      input.removeAttribute("aria-activedescendant");
    }

    function updateActive() {
      const options = $$("[data-search-suggestion]", panel);
      options.forEach((option, index) => {
        const active = index === activeIndex;
        option.classList.toggle("is-active", active);
        option.setAttribute("aria-selected", active ? "true" : "false");
        if (active) input.setAttribute("aria-activedescendant", option.id);
      });
      if (activeIndex < 0) input.removeAttribute("aria-activedescendant");
    }

    function select(index) {
      const product = current[index];
      if (!product) return;
      hide();
      if (document.activeElement === input) input.blur();
      window.location.href = "product.html?id=" + encodeURIComponent(product.id);
    }

    function render() {
      const tokens = searchTokens(input.value);
      if (!tokens.length) {
        hide();
        return;
      }
      const products = visibleProducts();
      if (!Array.isArray(products)) {
        hide();
        return;
      }
      current = suggestProducts(products, input.value, 6);
      if (!current.length) {
        activeIndex = -1;
        panel.innerHTML =
          '<div class="search-suggestions-empty" role="status">' +
            "<strong>" + esc(t("Ничего не нашлось")) + "</strong>" +
            "<span>" + esc(t("Попробуйте другой запрос или посмотрите все продукты.")) + "</span>" +
          "</div>";
        panel.hidden = false;
        input.setAttribute("aria-expanded", "true");
        input.removeAttribute("aria-activedescendant");
        return;
      }
      if (activeIndex >= current.length) activeIndex = -1;
      panel.innerHTML = current.map((product, index) => {
        const image = product.image || "assets/img/logo.png";
        const meta = displayMeta(product);
        const optionId = panel.id + "-option-" + index;
        return '<button class="search-suggestion" type="button" role="option" id="' + esc(optionId) + '" data-search-suggestion="' + esc(product.id) + '" aria-selected="false">' +
          '<span class="search-suggestion-image"><img src="' + esc(image) + '" alt="" loading="lazy" decoding="async"></span>' +
          '<span class="search-suggestion-body"><strong class="search-suggestion-title">' + esc(displayName(product)) + "</strong>" +
            (meta ? '<span class="search-suggestion-meta">' + esc(meta) + "</span>" : "") +
          "</span>" +
          '<span class="search-suggestion-price">' + esc(formatPrice(product)) + "</span>" +
        "</button>";
      }).join("");
      panel.hidden = false;
      input.setAttribute("aria-expanded", "true");
      updateActive();
    }

    input.addEventListener("input", () => {
      activeIndex = -1;
      if (document.activeElement === input || !panel.hidden) render();
    });
    input.addEventListener("focus", () => {
      if (searchTokens(input.value).length) render();
    });
    input.addEventListener("click", () => {
      if (searchTokens(input.value).length) render();
    });
    input.addEventListener("keydown", (event) => {
      const open = !panel.hidden;
      const keys = ["ArrowDown", "ArrowUp", "Enter", "Escape"];
      if (!keys.includes(event.key)) return;
      if (event.key === "ArrowDown") {
        if (!open) render();
        if (!current.length) return;
        event.preventDefault();
        activeIndex = activeIndex < current.length - 1 ? activeIndex + 1 : 0;
        updateActive();
        return;
      }
      if (event.key === "ArrowUp") {
        if (!open || !current.length) return;
        event.preventDefault();
        activeIndex = activeIndex > 0 ? activeIndex - 1 : current.length - 1;
        updateActive();
        return;
      }
      if (event.key === "Escape") {
        if (!open) return;
        event.preventDefault();
        hide();
        return;
      }
      if (event.key === "Enter" && open && activeIndex >= 0) {
        event.preventDefault();
        select(activeIndex);
      }
    });
    wrapper.addEventListener("focusout", (event) => {
      if (!wrapper.contains(event.relatedTarget)) hide();
    });
    panel.addEventListener("pointerdown", (event) => {
      if (event.target.closest("[data-search-suggestion]")) event.preventDefault();
    });
    panel.addEventListener("click", (event) => {
      const option = event.target.closest("[data-search-suggestion]");
      if (!option) return;
      const index = $$("[data-search-suggestion]", panel).indexOf(option);
      select(index);
    });
    if (clear) {
      clear.addEventListener("click", () => {
        window.setTimeout(() => {
          activeIndex = -1;
          render();
        }, 0);
      });
    }
    const form = input.closest("form");
    if (form) {
      form.addEventListener("submit", () => {
        window.setTimeout(hide, 0);
      });
    }
    window.addEventListener("nissomarket:products", () => {
      if (!panel.hidden || document.activeElement === input) {
        if (searchTokens(input.value).length) render();
      }
    });
    document.addEventListener("nisso:langchange", () => {
      if (!panel.hidden) render();
    });
  }

  function init() {
    $$("[data-search], [data-home-search], [data-global-search]").forEach(initSuggestions);
  }

  window.NissoSearch = {
    normalize: normalizeSearch,
    tokens: searchTokens,
    searchableText: productSearchText,
    matchesProduct,
    suggestProducts,
    formatPrice
  };

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
