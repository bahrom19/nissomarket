/* Marketplace 2.0 — home sections, slider, categories, rails.
   Loaded separately from app.js so installed PWAs with a cached app.js
   still receive the marketplace UI. */
(function () {
  "use strict";

  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));
  const I18n = window.NissoI18n;
  const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  const esc = (value) => String(value == null ? "" : value).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#039;"
  }[c]));
  const money = (value) => Number(value || 0).toLocaleString("ru-RU").replace(/\s/g, " ") + " ₸";
  const t = (value) => (I18n && typeof I18n.t === "function" ? I18n.t(value) : String(value || ""));
  const displayName = (product) => (I18n && typeof I18n.productName === "function" ? I18n.productName(product) : (product.name || ""));
  const displayCategory = (product) => (I18n && typeof I18n.categoryName === "function" ? I18n.categoryName(product.category) : (product.category || ""));
  const displayPackage = (product) => (I18n && typeof I18n.productPackage === "function" ? I18n.productPackage(product) : (product.color || ""));
  const displayUnit = (product) => (I18n && typeof I18n.productUnit === "function" ? I18n.productUnit(product) : (product.unitLabel || product.color || ""));
  const displayBadge = (product) => (I18n && typeof I18n.productBadge === "function" ? I18n.productBadge(product) : (product.badge || ""));
  const hasValidDiscount = (product) => {
    const store = window.NissoStore;
    if (store && typeof store.hasValidDiscount === "function") return store.hasValidDiscount(product);
    const price = Number(product && product.price);
    const oldPrice = Number(product && product.oldPrice);
    return Number.isFinite(price) && price >= 0 && Number.isFinite(oldPrice) && oldPrice > 0 && oldPrice > price;
  };
  const discountPercent = (product) => {
    const store = window.NissoStore;
    if (store && typeof store.discountPercent === "function") return store.discountPercent(product);
    if (!hasValidDiscount(product)) return 0;
    const price = Number(product.price);
    const oldPrice = Number(product.oldPrice);
    const percent = Math.round(((oldPrice - price) / oldPrice) * 100);
    return percent > 0 ? percent : 0;
  };
  const products = () => (Array.isArray(window.PRODUCTS) ? window.PRODUCTS : []);
  const findProduct = (id) => products().find((product) => product.id === id);

  function openProduct(id) {
    window.location.href = "product.html?id=" + encodeURIComponent(id);
  }

  function productNeedsChoice(product) {
    const store = window.NissoStore;
    if (store && typeof store.productNeedsChoice === "function") return store.productNeedsChoice(product);
    const variants = Array.isArray(product && product.variants)
      ? product.variants.filter((variant) => variant && variant.id && variant.isActive !== false)
      : [];
    if (variants.length > 1) return true;
    if (variants.length === 1) return false;
    return Boolean(product && Array.isArray(product.sizes) && product.sizes.length);
  }

  function quickAddVariant(product) {
    const store = window.NissoStore;
    if (store && typeof store.quickAddVariant === "function") return store.quickAddVariant(product);
    const variants = Array.isArray(product && product.variants)
      ? product.variants.filter((variant) => variant && variant.id && variant.isActive !== false)
      : [];
    return variants.length === 1 ? variants[0] : null;
  }

  function addProduct(id) {
    const product = findProduct(id);
    if (!product) return;
    if (productNeedsChoice(product)) {
      openProduct(id);
      return;
    }
    const variant = quickAddVariant(product);
    if (!variant) return;
    if (window.NissoStore && typeof window.NissoStore.addToCart === "function") {
      window.NissoStore.addToCart(id, null, 1, variant.id);
      return;
    }
    triggerGrid(id, "data-quick-add");
  }

  function changeProductQty(id, delta) {
    const product = findProduct(id);
    if (!product) return;
    if (productNeedsChoice(product)) {
      openProduct(id);
      return;
    }
    const variant = quickAddVariant(product);
    if (!variant) return;
    const store = window.NissoStore;
    if (!store) return;
    const line = typeof store.getCartLine === "function" ? store.getCartLine(id, null, variant.id) : null;
    if (delta > 0) {
      if (line && typeof store.setLineQty === "function") {
        store.setLineQty(id, null, Math.min(99, line.qty + 1), variant.id);
        return;
      }
      if (typeof store.addToCart === "function") {
        store.addToCart(id, null, 1, variant.id);
        return;
      }
      triggerGrid(id, "data-card-plus");
      return;
    }
    if (line && typeof store.setLineQty === "function") {
      store.setLineQty(id, null, Math.max(0, line.qty - 1), variant.id);
    } else {
      triggerGrid(id, "data-card-minus");
    }
  }

  function triggerGrid(id, attribute) {
    const grid = $("[data-products-grid]");
    if (!grid) return;
    const existing = grid.querySelector('[' + attribute + '="' + id.replace(/"/g, '\\"') + '"]');
    if (existing) {
      existing.click();
      return;
    }
    const button = document.createElement("button");
    button.type = "button";
    button.setAttribute(attribute, id);
    button.hidden = true;
    grid.appendChild(button);
    button.click();
    button.remove();
  }

  function productCard(product) {
    const name = displayName(product);
    const badge = product.badge ? '<span class="product-badge" data-tone="' +
      (product.badge === "Хит" ? "accent" : "green") + '">' + esc(displayBadge(product)) + "</span>" : "";
    const old = hasValidDiscount(product) ? "<s>" + money(product.oldPrice) + "</s>" : "";
    const percent = discountPercent(product);
    const discount = percent ? '<span class="product-discount" data-product-discount="' + percent + '">−' + percent + "%</span>" : "";
    const favoriteLabel = t("Добавить в избранное") + ": " + name;
    return '<article class="product-card" data-mk-product="' + esc(product.id) + '">' +
      '<div class="' + (product.image ? "card-media" : "card-media is-image-missing") + '">' +
        '<img src="' + esc(product.image) + '" alt="' + esc(name) + '" width="800" height="1000" loading="lazy" decoding="async">' +
        '<span class="card-photo-fallback">' + esc(t("Нет фото")) + "</span>" +
        '<button class="card-open" type="button" data-mk-open="' + esc(product.id) + '" aria-label="' + esc(t("Открыть ")) + esc(name) + '"></button>' +
        '<button class="favorite-toggle" type="button" data-favorite-toggle="' + esc(product.id) + '" data-favorite-name="' + esc(name) + '" data-favorite-image="' + esc(product.image || "") + '" aria-label="' + esc(favoriteLabel) + '" aria-pressed="false">' +
          '<svg class="icon favorite-icon favorite-icon--outline"><use href="#i-heart"/></svg>' +
          '<svg class="icon favorite-icon favorite-icon--filled"><use href="#i-heart-filled"/></svg>' +
        "</button>" +
        badge +
        '<button class="quick-add" type="button" data-mk-add="' + esc(product.id) + '" aria-label="' + esc(t("Добавить ")) + esc(name) + esc(t(" в корзину")) + '">' +
          '<svg class="icon"><use href="#i-plus"/></svg>' +
        "</button>" +
        '<div class="card-qty" data-card-qty="' + esc(product.id) + '" hidden>' +
          '<button type="button" data-mk-minus="' + esc(product.id) + '" aria-label="' + esc(t("Уменьшить ")) + esc(name) + '"><svg class="icon"><use href="#i-minus"/></svg></button>' +
          '<span data-card-qty-value>0</span>' +
          '<button type="button" data-mk-plus="' + esc(product.id) + '" aria-label="' + esc(t("Добавить ")) + esc(name) + '"><svg class="icon"><use href="#i-plus"/></svg></button>' +
        "</div>" +
      "</div>" +
      '<div class="card-info">' +
        '<p class="product-category">' + esc(displayCategory(product)) + "</p>" +
        '<h3 class="product-name"><button type="button" data-mk-open="' + esc(product.id) + '">' + esc(name) + "</button></h3>" +
        '<div class="product-price-row"><span>' + money(product.price) + "</span>" + old + discount +
          '<span class="product-color">' + esc(displayPackage(product)) + "</span>" +
          (product.unitLabel && product.unitLabel !== product.color
            ? '<span class="product-color product-unit" data-product-unit>' + esc(displayUnit(product)) + "</span>"
            : "") +
        "</div>" +
        '<span class="card-in-cart" data-card-in-cart="' + esc(product.id) + '" hidden>' + esc(t("В корзине:")) + ' <b data-card-in-cart-count>0</b></span>' +
      "</div>" +
    "</article>";
  }

  function renderProducts(selector, items) {
    const root = $(selector);
    if (!root) return;
    const section = root.closest(".mk-product-section");
    if (!items.length) {
      root.innerHTML = "";
      if (section) section.hidden = true;
      return;
    }
    if (section) section.hidden = false;
    root.innerHTML = items.map(productCard).join("");
    if (window.NissoFavoritesUI) window.NissoFavoritesUI.sync();
  }

  function uniqueProducts(items) {
    const seen = new Set();
    return items.filter((item) => {
      if (!item || seen.has(item.id)) return false;
      seen.add(item.id);
      return true;
    });
  }

  function sortExplicitHome(items, all) {
    const position = new Map(all.map((product, index) => [product.id, index]));
    return items.slice().sort((a, b) => {
      const aOrder = a.homeOrder !== null && a.homeOrder !== undefined && Number.isFinite(Number(a.homeOrder))
        ? Number(a.homeOrder) : Number.POSITIVE_INFINITY;
      const bOrder = b.homeOrder !== null && b.homeOrder !== undefined && Number.isFinite(Number(b.homeOrder))
        ? Number(b.homeOrder) : Number.POSITIVE_INFINITY;
      if (aOrder !== bOrder) return aOrder - bOrder;
      return (position.get(a.id) || 0) - (position.get(b.id) || 0);
    });
  }

  function renderRails() {
    const all = products();
    if (!all.length) return;
    const configured = (product) => Array.isArray(product.homeSections);
    const explicit = (section) => uniqueProducts(all.filter((product) =>
      configured(product) && product.homeSections.includes(section)));
    const legacy = all.filter((product) => !configured(product));
    const hits = legacy.filter((p) => p.badge === "Хит");
    const superLegacy = uniqueProducts(legacy.filter((p) => hasValidDiscount(p)).concat(hits));
    const superLegacyTop = superLegacy.slice(0, 6);
    const superItems = uniqueProducts(sortExplicitHome(explicit("superprice"), all).concat(superLegacy)).slice(0, 6);
    const popular = uniqueProducts(sortExplicitHome(explicit("popular"), all).concat(hits, legacy)).slice(0, 6);
    const fresh = uniqueProducts(sortExplicitHome(explicit("new"), all).concat(
      legacy.filter((p) => ["New", "Свежее", "Сезон"].includes(p.badge)), legacy
    )).slice(0, 6);
    const recommendedLegacy = uniqueProducts(legacy.filter((p) =>
      !superLegacyTop.some((item) => item.id === p.id)).concat(legacy));
    const recommended = uniqueProducts(sortExplicitHome(explicit("recommended"), all).concat(recommendedLegacy)).slice(0, 6);
    renderProducts("[data-superprice-grid]", superItems);
    renderProducts("[data-popular-grid]", popular);
    renderProducts("[data-new-grid]", fresh);
    renderProducts("[data-recommend-grid]", recommended);
  }

  function managedCategories() {
    const store = window.NissoCategories;
    return store && typeof store.get === "function" ? store.get() : null;
  }

  function categoryGridItems(all) {
    const categories = managedCategories();
    if (Array.isArray(categories)) {
      return categories
        .filter((category) => category && category.showOnHome !== false && category.isActive !== false &&
          Number(category.activeProducts) > 0)
        .map((category) => {
          const product = all.find((item) => item.category === category.name);
          return {
            name: category.name,
            count: Number(category.activeProducts) || 0,
            image: (product && product.image) || "assets/img/logo.png"
          };
        });
    }
    const fallback = [];
    const seen = new Set();
    all.forEach((product) => {
      if (!product || seen.has(product.category)) return;
      seen.add(product.category);
      const count = all.filter((item) => item.category === product.category).length;
      fallback.push({ name: product.category, count, image: product.image });
    });
    return fallback;
  }

  function renderCategoryGrid() {
    const root = $("[data-category-grid]");
    if (!root) return;
    const categories = categoryGridItems(products());
    root.innerHTML = categories.slice(0, 8).map((item) =>
      '<button class="mk-category-tile" type="button" data-mk-category="' + esc(item.name) + '">' +
        '<span class="mk-category-tile__image"><img src="' + esc(item.image) + '" alt="" loading="lazy"></span>' +
        '<b>' + esc(I18n && I18n.isKz() ? I18n.categoryName(item.name) : item.name) + "</b><span>" + item.count + " " +
        (I18n ? I18n.productWord(item.count) : (item.count === 1 ? "товар" : item.count < 5 ? "товара" : "товаров")) + "</span>" +
      "</button>"
    ).join("");
  }

  function banners() {
    const all = products();
    return all.slice(0, 6).map((product) => {
      const isSale = hasValidDiscount(product);
      return {
        productId: product.id,
        eyebrow: isSale ? "Суперцена" : (product.badge === "Хит" ? "Хит продаж" : "Свежий выбор"),
        title: product.name,
        copy: isSale
          ? "Специальная цена на любимый продукт — пока действует предложение."
          : "Свежий продукт из подборки Nissomarket. Доставим сегодня.",
        product
      };
    });
  }

  function slideMarkup(banner) {
    const p = banner.product;
    const name = displayName(p);
    return '<article class="mk-slide">' +
      '<img class="mk-slide__image" src="' + esc(p.image) + '" alt="" loading="lazy">' +
      '<div class="mk-slide__overlay"></div>' +
      '<button class="favorite-toggle" type="button" data-favorite-toggle="' + esc(p.id) + '" data-favorite-name="' + esc(name) + '" data-favorite-image="' + esc(p.image || "") + '" aria-label="' + esc(t("Добавить в избранное") + ": " + name) + '" aria-pressed="false">' +
        '<svg class="icon favorite-icon favorite-icon--outline"><use href="#i-heart"/></svg>' +
        '<svg class="icon favorite-icon favorite-icon--filled"><use href="#i-heart-filled"/></svg>' +
      "</button>" +
      '<div class="mk-slide__body">' +
        '<p class="mk-slide__eyebrow">' + esc(banner.eyebrow) + "</p>" +
        "<h3>" + esc(banner.title) + "</h3>" +
        '<p class="mk-slide__copy">' + esc(banner.copy) + "</p>" +
        '<div class="mk-slide__footer">' +
          '<span class="mk-slide__price">' + money(p.price) + "</span>" +
          (hasValidDiscount(p) ? '<span class="mk-slide__old">' + money(p.oldPrice) + "</span>" : "") +
          '<button class="mk-slide__action" type="button" data-mk-banner="' + esc(p.id) + '">Смотреть</button>' +
        "</div>" +
      "</div>" +
    "</article>";
  }

  let sliderTimer = null;

  function setupSlider() {
    const root = $("[data-promo-slider]");
    if (!root) return;
    const track = $("[data-slider-track]", root);
    const dots = $("[data-slider-dots]", root);
    const viewport = $(".mk-slider__viewport", root);
    if (!track || !dots || !viewport) return;
    const items = banners();
    if (items.length < 1) {
      root.hidden = true;
      return;
    }
    root.hidden = false;
    const markup = items.map(slideMarkup);
    track.innerHTML = markup[markup.length - 1] + markup.join("") + markup[0];
    if (window.NissoFavoritesUI) window.NissoFavoritesUI.sync();
    dots.innerHTML = items.map((_, index) =>
      '<button class="mk-slider__dot' + (index === 0 ? " is-active" : "") + '" type="button" data-slide-dot="' + index + '" aria-label="Акция ' + (index + 1) + '"></button>'
    ).join("");

    let index = 1;
    let animating = false;
    let stopped = false;
    let startX = null;
    const count = items.length;

    function step() {
      const first = track.children[0];
      if (!first) return 0;
      const gap = parseFloat(getComputedStyle(track).gap || "0") || 0;
      return first.getBoundingClientRect().width + gap;
    }

    function apply(animate) {
      track.style.transition = animate && !reduceMotion ? "transform .55s cubic-bezier(.22,.61,.36,1)" : "none";
      track.style.transform = "translate3d(" + (-index * step()) + "px,0,0)";
      $$(".mk-slider__dot", dots).forEach((dot, i) => dot.classList.toggle("is-active", i === (index - 1 + count) % count));
    }

    function move(delta) {
      if (animating) return;
      animating = true;
      index += delta;
      apply(true);
    }

    function stopAuto() {
      stopped = true;
      if (sliderTimer) clearInterval(sliderTimer);
      sliderTimer = null;
    }

    function startAuto() {
      if (stopped || reduceMotion || count < 2) return;
      if (sliderTimer) clearInterval(sliderTimer);
      sliderTimer = setInterval(() => move(1), 5000);
    }

    track.addEventListener("transitionend", function () {
      animating = false;
      if (index === 0) {
        index = count;
        apply(false);
      } else if (index === count + 1) {
        index = 1;
        apply(false);
      }
    });
    track.addEventListener("pointerdown", function (event) {
      startX = event.clientX;
      stopAuto();
    });
    track.addEventListener("pointerup", function (event) {
      if (startX == null) return;
      const delta = event.clientX - startX;
      startX = null;
      if (Math.abs(delta) > 40) move(delta < 0 ? 1 : -1);
    });
    track.addEventListener("pointercancel", function () { startX = null; });
    track.addEventListener("touchstart", function (event) {
      if (!event.touches.length) return;
      startX = event.touches[0].clientX;
      stopAuto();
    }, { passive: true });
    track.addEventListener("touchend", function (event) {
      if (startX == null || !event.changedTouches.length) return;
      const delta = event.changedTouches[0].clientX - startX;
      startX = null;
      if (Math.abs(delta) > 40) move(delta < 0 ? 1 : -1);
    }, { passive: true });
    track.addEventListener("touchcancel", function () { startX = null; });
    $$(".mk-slider__arrow", root).forEach((button) => {
      button.addEventListener("click", function () {
        stopAuto();
        move(button.hasAttribute("data-slider-prev") ? -1 : 1);
      });
    });
    dots.addEventListener("click", function (event) {
      const dot = event.target.closest("[data-slide-dot]");
      if (!dot) return;
      stopAuto();
      index = Number(dot.dataset.slideDot) + 1;
      apply(true);
    });
    window.addEventListener("resize", function () { apply(false); });
    apply(false);
    startAuto();
    return { stopAuto };
  }

  function selectCategory(value) {
    const select = $("[data-category-filter]");
    if (!select) {
      window.location.href = "catalog.html" + (value && value !== "all"
        ? "?category=" + encodeURIComponent(value)
        : "");
      return;
    }
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
    renderChips();
    const catalog = $("#catalog");
    if (catalog) catalog.scrollIntoView({ behavior: reduceMotion ? "auto" : "smooth", block: "start" });
  }

  function selectAllCategories() {
    window.location.href = "catalog.html";
  }

  function categoryOptions() {
    const select = $("[data-category-filter]");
    if (!select) return [];
    return Array.from(select.options).map((option) => ({
      value: option.value,
      label: option.value === "all" ? "Все" : option.textContent.split("·")[0].trim()
    }));
  }

  function renderChips() {
    const wrap = $("[data-category-chips]");
    if (!wrap) return;
    const active = $("[data-category-filter]")?.value || "all";
    wrap.innerHTML = categoryOptions().map((item) =>
      '<button class="mk-chip' + (active === item.value ? " is-active" : "") +
      '" type="button" data-category-chip="' + esc(item.value) + '" aria-pressed="' + (active === item.value) + '">' +
      esc(item.label) + "</button>"
    ).join("");
  }

  function setupChips() {
    const wrap = $("[data-category-chips]");
    if (!wrap) return;
    renderChips();
    wrap.addEventListener("click", function (event) {
      const chip = event.target.closest("[data-category-chip]");
      if (chip) selectCategory(chip.dataset.categoryChip);
    });
    const select = $("[data-category-filter]");
    if (select) new MutationObserver(renderChips).observe(select, { childList: true });
  }

  function setupHomeSearch() {
    const home = $("[data-home-search]");
    const form = $("[data-home-search-form]");
    if (!home) return;
    const catalog = $("[data-search]");
    const clear = $("[data-home-search-clear]");
    const syncClear = () => { if (clear) clear.hidden = !home.value; };
    const apply = () => {
      if (catalog) {
        catalog.value = home.value;
        catalog.dispatchEvent(new Event("input", { bubbles: true }));
      }
      syncClear();
    };
    home.addEventListener("input", apply);
    if (clear) clear.addEventListener("click", function () {
      home.value = "";
      apply();
      home.focus();
    });
    syncClear();
    if (form) form.addEventListener("submit", function (event) {
      event.preventDefault();
      const value = home.value.trim();
      window.location.href = "catalog.html" + (value ? "?q=" + encodeURIComponent(value) : "");
    });
    window.addEventListener("load", function () { if (home.value) apply(); });
  }

  function setupActions() {
    document.addEventListener("click", function (event) {
      const open = event.target.closest("[data-mk-open]");
      if (open) { openProduct(open.dataset.mkOpen); return; }
      const add = event.target.closest("[data-mk-add]");
      if (add) { addProduct(add.dataset.mkAdd); return; }
      const plus = event.target.closest("[data-mk-plus]");
      if (plus) { changeProductQty(plus.dataset.mkPlus, 1); return; }
      const minus = event.target.closest("[data-mk-minus]");
      if (minus) { changeProductQty(minus.dataset.mkMinus, -1); return; }
      const banner = event.target.closest("[data-mk-banner]");
      if (banner) { openProduct(banner.dataset.mkBanner); return; }
      const all = event.target.closest("[data-category-all]");
      if (all) { event.preventDefault(); selectAllCategories(); return; }
      const category = event.target.closest("[data-mk-category]");
      if (category) selectCategory(category.dataset.mkCategory);
    });
  }

  function syncProductCards() {
    const store = window.NissoStore;
    if (store && typeof store.syncProductCards === "function") store.syncProductCards();
  }

  function renderAll() {
    renderCategoryGrid();
    renderRails();
    syncProductCards();
    if (!$("[data-promo-slider]")?.dataset.ready) {
      const root = $("[data-promo-slider]");
      if (root) root.dataset.ready = "1";
      setupSlider();
    }
  }

  function retriggerSlider() {
    const root = $("[data-promo-slider]");
    if (!root) return;
    delete root.dataset.ready;
    if (sliderTimer) clearInterval(sliderTimer);
    sliderTimer = null;
    setupSlider();
  }

  function start() {
    setupChips();
    setupHomeSearch();
    setupActions();
    renderAll();
    const categoryStore = window.NissoCategories;
    if (categoryStore && typeof categoryStore.load === "function") {
      categoryStore.load().then(function () { renderCategoryGrid(); });
    }
    window.addEventListener("nisso:categories", function () {
      renderCategoryGrid();
      renderChips();
    });
    window.addEventListener("nissomarket:products", function () {
      renderCategoryGrid();
      renderRails();
      renderChips();
      syncProductCards();
      retriggerSlider();
    });
    document.addEventListener("nisso:langchange", function () {
      renderAll();
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start, { once: true });
  } else {
    start();
  }
})();
