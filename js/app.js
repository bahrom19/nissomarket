/* ============================================================
   NISSOMARKET — логика магазина
   Корзина, каталог, оформление заказа и отправка в WhatsApp.
   ============================================================ */

(function () {
  "use strict";

  const cfg = window.STORE_CONFIG;
  const OrderStore = window.NissoOrderStore;
  let PRODUCTS = window.PRODUCTS || [];

  if (!cfg) {
    console.error("STORE_CONFIG не найден. Проверьте подключение js/config.js");
    return;
  }

  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

  const esc = (value) =>
    String(value).replace(/[&<>"']/g, (char) => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#039;"
    }[char]));

  const money = (value) =>
    new Intl.NumberFormat(cfg.locale || "ru-RU", { maximumFractionDigits: 0 }).format(Number(value) || 0) +
    " " + cfg.currency;
  const productPageUrl = (id) => "product.html?id=" + encodeURIComponent(id);

  const I18n = window.NissoI18n;
  const t = (text) => (I18n ? I18n.t(text) : text);
  const CHECKOUT_PAUSED_MESSAGE = "Приём заказов временно приостановлен. Оформление заказа недоступно — попробуйте позже.";
  const ADDRESS_LABEL_ALIASES = {
    "Дом": "Дом",
    "Үй": "Дом",
    "Работа": "Работа",
    "Жұмыс": "Работа",
    "Другой": "Другой",
    "Басқа": "Другой"
  };
  const canonicalAddressLabel = (value) => ADDRESS_LABEL_ALIASES[String(value == null ? "" : value).trim()] || "";
  const addressLabelText = (value) => {
    const canonical = canonicalAddressLabel(value);
    if (canonical) return t(canonical);
    const label = String(value == null ? "" : value).trim();
    return label || t("Адрес");
  };
  const pName = (product) => (I18n ? I18n.productName(product) : (product.name || ""));
  const pDesc = (product) => (I18n ? I18n.productDescription(product) : (product.description || ""));
  const pDetails = (product) => (I18n ? I18n.productDetails(product) : (product.details || []));
  const pPackage = (product) => (I18n && typeof I18n.productPackage === "function" ? I18n.productPackage(product) : (product.color || ""));
  const pUnit = (product) => (I18n ? I18n.productUnit(product) : (product.unitLabel || product.color || ""));
  const pCategory = (product, short = false) => (I18n ? I18n.categoryName(product.category, short) : product.category);
  const pBadge = (product) => (I18n ? I18n.productBadge(product) : (product.badge || ""));
  const hasValidDiscount = (product) => {
    const price = Number(product && product.price);
    const oldPrice = Number(product && product.oldPrice);
    return Number.isFinite(price) && price >= 0 && Number.isFinite(oldPrice) && oldPrice > 0 && oldPrice > price;
  };
  const discountPercent = (product) => {
    if (!hasValidDiscount(product)) return 0;
    const price = Number(product.price);
    const oldPrice = Number(product.oldPrice);
    const percent = Math.round(((oldPrice - price) / oldPrice) * 100);
    return percent > 0 ? percent : 0;
  };
  const sortLocale = () => (I18n && I18n.isKz() ? "kk" : "ru");
  const compareProductNames = (left, right) => pName(left).localeCompare(pName(right), sortLocale(), {
    sensitivity: "base", numeric: true
  });
  const SORT_OPTIONS = ["price-asc", "price-desc", "name-asc"];
  const parsePriceFilter = (value) => {
    if (value === null || value === undefined || value === "") return null;
    const number = Number(value);
    return Number.isFinite(number) ? Math.max(0, number) : null;
  };
  const itemWord = (count) => (I18n ? I18n.productWord(count) : (count === 1 ? "товар" : "товаров"));
  let CATEGORIES = null;
  let CATEGORY_LIST = [...new Set(PRODUCTS.map((product) => product.category).filter(Boolean))];
  let categoryLoadPromise = null;
  let categoryLoadState = "idle";

  const onlyDigits = (value) => String(value || "").replace(/\D/g, "");
  const waNumber = onlyDigits(cfg.whatsapp);
  const waLink = (text) => "https://wa.me/" + waNumber + "?text=" + encodeURIComponent(text || cfg.whatsappGreeting);
  const readStorage = (key, fallback) => {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch (error) {
      return fallback;
    }
  };
  const getProduct = (id) => PRODUCTS.find((product) => product.id === id);
  const toNumber = (value) => Math.max(0, Math.min(99, parseInt(value, 10) || 0));
  const normalizeCartLines = (items) => (Array.isArray(items) ? items : [])
    .filter((line) => line && typeof line.id === "string" && line.id)
    .map((line) => {
      const normalized = {
        id: line.id,
        size: line.size || null,
        qty: Math.max(1, toNumber(line.qty))
      };
      if (typeof line.variantId === "string" && line.variantId.trim()) normalized.variantId = line.variantId.trim();
      if (line.unitPriceMinor != null && Number.isFinite(Number(line.unitPriceMinor))) {
        normalized.unitPriceMinor = Math.max(0, Math.round(Number(line.unitPriceMinor)));
      }
      for (const key of ["sizeLabel", "unitLabel", "packageLabel", "variantKey", "sku"]) {
        if (typeof line[key] === "string" && line[key]) normalized[key] = line[key];
      }
      if (line.priceChanged === true) normalized.priceChanged = true;
      return normalized;
    });

  /* ---------- Состояние ---------- */
  let cart = normalizeCartLines(readStorage(cfg.storage.cart, []));

  async function hydrateCartAfterCatalog() {
    try {
      if (window.NissoServerCart && typeof window.NissoServerCart.ensureCart === "function") {
        await window.NissoServerCart.ensureCart();
      }
    } catch (error) {
      /* Keep the local mirror when the cart endpoint is temporarily unavailable. */
    }
    const stored = OrderStore && typeof OrderStore.readCart === "function" ? OrderStore.readCart() : cart;
    cart = normalizeCartLines(stored).filter((line) => getProduct(line.id));
    updateCartUI();
  }

  let activeFilter = "all";
  let searchQuery = "";
  let priceMin = null;
  let priceMax = null;
  let onlyDiscount = false;
  let sortBy = "default";
  let currentProduct = null;
  let currentSize = null;
  let currentVariantId = null;
  let productQty = 1;
  let previousCartCount = 0;
  let lastFocusedElement = null;
  let lastCartSnapshot = null;
  let checkoutSubmitting = false;
  let checkoutOpening = false;
  let checkoutEnabled = null;
  let checkoutStatePromise = null;
  let buyerCheckoutIdentity = null;
  let buyerAddresses = [];
  let lastSavedAddressId = "";
  let pendingPriceQuote = null;
  let deliverySlotData = null;
  let stateRecoveryError = null;
  let productLoadState = "idle";
  let productLoadSource = "fallback";
  let productLoadPromise = null;
  let productLoadError = null;
  let catalogInitialized = false;

  const cartCount = () => cart.reduce((sum, line) => sum + line.qty, 0);
  const cartSubtotal = () =>
    cart.reduce((sum, line) => {
      const product = getProduct(line.id);
      return sum + (product ? cartLineUnitPrice(line, product) * line.qty : 0);
    }, 0);

  const deliveryForAmount = (method, subtotal) => {
    if (method === "pickup") return 0;
    if (Number(subtotal) >= Number(cfg.freeDeliveryFrom || 0)) return 0;
    return Number(cfg.deliveryFee || 0);
  };
  const deliveryFor = (method) => deliveryForAmount(method, cartSubtotal());
  const isSatpayevCity = (value) => {
    const normalized = String(value || "").replace(/ё/g, "е").toLowerCase()
      .replace(/^(?:г\.?|город|қала)\s+/u, "").replace(/[.,]/g, " ").replace(/\s+/g, " ").trim();
    return ["сатпаев", "сәтбаев", "satpayev", "satpaev"].includes(normalized);
  };
  const checkoutMethod = () => {
    const checked = $('input[name="method"]:checked', $("#checkoutForm"));
    return checked ? checked.value : "delivery";
  };

  /* ---------- Данные с сервера ---------- */
  function catalogSkeletonMarkup(count) {
    return Array.from({ length: count || 8 }, () =>
      '<article class="product-card is-skeleton" aria-hidden="true">' +
        '<div class="card-media skeleton-media"></div>' +
        '<div class="card-info">' +
          '<span class="skeleton-line skeleton-category"></span>' +
          '<span class="skeleton-line skeleton-title"></span>' +
          '<span class="skeleton-line skeleton-title skeleton-title-short"></span>' +
          '<span class="skeleton-line skeleton-price"></span>' +
        "</div>" +
      "</article>"
    ).join("");
  }

  function beginCatalogLoading() {
    const grid = $("[data-products-grid]");
    if (!grid) return;
    grid.hidden = false;
    grid.innerHTML = catalogSkeletonMarkup(8);
    grid.setAttribute("aria-busy", "true");
    const empty = $("[data-catalog-empty]");
    if (empty) empty.hidden = true;
    $$("[data-catalog-count]").forEach((el) => { el.textContent = ""; });
    $$("[data-catalog-count-word]").forEach((el) => { el.textContent = "Загружаем товары…"; });
    hideCatalogError();
  }

  function hideCatalogError() {
    const box = $("[data-catalog-error]");
    if (box) box.hidden = true;
    const global = $("[data-price-warning]");
    if (global) global.remove();
  }

  function ensurePriceWarning() {
    if ($("[data-catalog-error]")) return;
    if ($("[data-price-warning]")) return;
    const notice = document.createElement("div");
    notice.className = "catalog-load-error price-warning";
    notice.setAttribute("data-price-warning", "");
    notice.setAttribute("role", "alert");
    notice.innerHTML =
      '<div><strong>' + t("Цены не подтверждены") + '</strong><p>' + t("Не удалось загрузить актуальные цены. Показаны сохранённые товары; оформление заказа временно недоступно. Повторите загрузку.") + '</p></div>' +
      '<button class="btn btn-dark" type="button" data-price-retry>' + t("Повторить") + '</button>';
    const header = document.querySelector(".site-header");
    if (header) header.insertAdjacentElement("afterend", notice);
    else {
      const main = document.querySelector("main");
      if (main && main.parentNode) main.parentNode.insertBefore(notice, main);
    }
    const retry = $("[data-price-retry]", notice);
    if (retry) retry.addEventListener("click", () => retryCatalogLoad());
  }

  function showCatalogError(error) {
    const box = $("[data-catalog-error]");
    if (!box) {
      ensurePriceWarning();
      applyReadOnlyState();
      return;
    }
    box.hidden = false;
    const hasFallback = PRODUCTS.length > 0;
    const text = $("[data-catalog-error-text]", box);
    const title = $("[data-catalog-error-title]", box);
    if (title) title.textContent = hasFallback ? "Цены не подтверждены" : "Не удалось загрузить каталог";
    if (text) {
      text.textContent = hasFallback
        ? "Не удалось загрузить актуальные цены. Показаны сохранённые товары; оформление заказа временно недоступно. Повторите загрузку."
        : "Проверьте соединение и попробуйте ещё раз.";
    }
    const retry = $("[data-catalog-retry]", box);
    if (retry) retry.disabled = false;
    ensurePriceWarning();
  }

  async function retryCatalogLoad() {
    if (productLoadPromise) return productLoadPromise;
    beginCatalogLoading();
    return loadProductsFromApi();
  }

  async function loadCategoriesFromApi() {
    if (location.protocol === "file:") return null;
    if (categoryLoadState === "ready") return CATEGORIES;
    if (categoryLoadPromise) return categoryLoadPromise;
    categoryLoadState = "loading";
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    categoryLoadPromise = (async () => {
      try {
        const response = await fetch("/api/categories", { cache: "no-store", signal: controller.signal });
        if (!response.ok) throw new Error("HTTP " + response.status);
        const data = await response.json();
        if (!Array.isArray(data.categories)) throw new Error("Invalid categories response");
        CATEGORIES = data.categories;
        CATEGORY_LIST = CATEGORIES.map((category) => category.name).filter(Boolean);
        categoryLoadState = "ready";
        window.dispatchEvent(new CustomEvent("nisso:categories", { detail: CATEGORIES }));
        if (catalogInitialized) {
          renderCategoryOptions();
          renderProducts();
        }
        return CATEGORIES;
      } catch (error) {
        categoryLoadState = "error";
        CATEGORIES = null;
        return null;
      } finally {
        clearTimeout(timer);
        categoryLoadPromise = null;
      }
    })();
    return categoryLoadPromise;
  }

  async function loadProductsFromApi() {
    if (location.protocol === "file:") {
      productLoadSource = "fallback";
      productLoadState = "ready";
      return { ok: true, products: PRODUCTS };
    }
    if (productLoadPromise) return productLoadPromise;
    productLoadState = "loading";
    productLoadError = null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    productLoadPromise = (async () => {
      try {
        const response = await fetch("/api/products", { cache: "no-store", signal: controller.signal });
        if (!response.ok) throw new Error("HTTP " + response.status);
        const data = await response.json();
        if (!Array.isArray(data.products)) throw new Error("Invalid products response");
        PRODUCTS = data.products;
        window.PRODUCTS = PRODUCTS;
        productLoadSource = "api";
        if (categoryLoadState !== "ready") {
          CATEGORY_LIST = [...new Set(PRODUCTS.map((product) => product.category).filter(Boolean))];
        }
        productLoadState = "ready";
        hideCatalogError();
        window.dispatchEvent(new CustomEvent("nissomarket:products", { detail: PRODUCTS }));
        if (catalogInitialized) {
          renderCategoryOptions();
          renderProducts();
        }
        await hydrateCartAfterCatalog();
        applyReadOnlyState();
        if ($("[data-checkout-modal]").classList.contains("is-open")) {
          updateDeliveryUI();
          renderCheckoutSummary();
        }
        return { ok: true, products: PRODUCTS };
      } catch (error) {
        productLoadState = "error";
        productLoadError = error;
        showCatalogError(error);
        if (catalogInitialized) {
          renderCategoryOptions();
          renderProducts();
        }
        await hydrateCartAfterCatalog();
        applyReadOnlyState();
        return { ok: false, error, products: PRODUCTS };
      } finally {
        clearTimeout(timer);
        productLoadPromise = null;
      }
    })();
    return productLoadPromise;
  }

  function renderHeroProduct() {
    const product = PRODUCTS[0];
    const card = $(".hero-product-card");
    if (!product || !card) return;
    const image = $("img", card);
    const name = $("[data-hero-name]", card);
    const price = $("[data-hero-price]", card);
    const link = $("[data-hero-link]", card);
    if (image) {
      image.src = product.image;
      image.alt = pName(product);
    }
    if (name) name.textContent = pName(product);
    if (price) price.textContent = money(product.price);
    if (link) {
      link.href = productPageUrl(product.id);
      link.setAttribute("aria-label", t("Посмотреть ") + pName(product));
    }
    const favorite = $("[data-hero-favorite]", card);
    if (favorite) {
      favorite.dataset.favoriteToggle = product.id;
      favorite.dataset.favoriteName = pName(product);
      favorite.dataset.favoriteImage = product.image || "";
    }
    if (window.NissoFavoritesUI) window.NissoFavoritesUI.sync();
  }

  /* ---------- Ссылки из конфига ---------- */
  function setupConfigLinks() {
    $$("[data-wa-link]").forEach((link) => {
      link.href = waLink(link.dataset.waText || cfg.whatsappGreeting);
      link.target = "_blank";
      link.rel = "noopener";
    });
    $$("[data-wa-display]").forEach((el) => { el.textContent = cfg.whatsappDisplay; });
    $$("[data-ig-link]").forEach((link) => {
      link.href = "https://instagram.com/" + String(cfg.instagram || "").replace(/^@/, "");
      link.target = "_blank";
      link.rel = "noopener";
    });
    $$("[data-ig-handle]").forEach((el) => { el.textContent = "@" + String(cfg.instagram || "").replace(/^@/, ""); });
    $$("[data-year]").forEach((el) => { el.textContent = new Date().getFullYear(); });
    $$("[data-cfg-money]").forEach((el) => { el.textContent = money(cfg[el.dataset.cfgMoney]); });
    $$("[data-cfg-text]").forEach((el) => { el.textContent = cfg[el.dataset.cfgText]; });
  }

  /* ---------- Каталог ---------- */
  function markProductImage(media, image) {
    if (!media || !image) return;
    if (image.dataset.fallbackBound === "1") {
      if (image.complete && image.naturalWidth === 0) media.classList.add("is-image-missing");
      return;
    }
    image.dataset.fallbackBound = "1";
    const markMissing = () => media.classList.add("is-image-missing");
    const markLoaded = () => media.classList.remove("is-image-missing");
    image.addEventListener("error", markMissing);
    image.addEventListener("load", markLoaded);
    if (image.complete && image.naturalWidth === 0) markMissing();
  }

  function setupProductImages() {
    $$(".card-media img, .product-media img, .cart-item-media img").forEach((image) => {
      markProductImage(image.closest(".card-media, .product-media, .cart-item-media"), image);
    });
  }

  function scrollToCatalog() {
    const catalog = $("#catalog");
    if (catalog) catalog.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  function setupImageFallbacks() {
    document.addEventListener("error", (event) => {
      const image = event.target;
      if (!image || image.tagName !== "IMG") return;
      const media = image.closest(".card-media, .product-media, .cart-item-media");
      if (media) media.classList.add("is-image-missing");
    }, true);
    document.addEventListener("load", (event) => {
      const image = event.target;
      if (!image || image.tagName !== "IMG") return;
      const media = image.closest(".card-media, .product-media, .cart-item-media");
      if (media) media.classList.remove("is-image-missing");
    }, true);
  }

  function productCard(product, index) {
    const badgeTone = product.badge === "Хит"
      ? "accent"
      : (["New", "Сезон", "Свежее"].includes(product.badge) ? "green" : "");
    const badge = product.badge
      ? '<span class="product-badge" data-tone="' + badgeTone + '">' + esc(pBadge(product)) + "</span>"
      : "";
    const oldPrice = hasValidDiscount(product) ? "<s>" + money(product.oldPrice) + "</s>" : "";
    const percent = discountPercent(product);
    const discount = percent ? '<span class="product-discount" data-product-discount="' + percent + '">−' + percent + "%</span>" : "";
    const favoriteLabel = t("Добавить в избранное") + ": " + pName(product);

    return (
      '<article class="product-card" style="animation-delay:' + Math.min(index * 55, 330) + 'ms">' +
        '<div class="' + (product.image ? "card-media" : "card-media is-image-missing") + '">' +
          '<img src="' + esc(product.image) + '" alt="' + esc(pName(product)) + '" width="800" height="1000" loading="lazy" decoding="async">' +
          '<span class="card-photo-fallback">' + esc(t("Нет фото")) + "</span>" +
          '<button class="card-open" type="button" data-quick-view="' + esc(product.id) + '" aria-label="' + esc(t("Открыть ")) + esc(pName(product)) + '"></button>' +
          '<button class="favorite-toggle" type="button" data-favorite-toggle="' + esc(product.id) + '" data-favorite-name="' + esc(pName(product)) + '" data-favorite-image="' + esc(product.image || "") + '" aria-label="' + esc(favoriteLabel) + '" aria-pressed="false">' +
            '<svg class="icon favorite-icon favorite-icon--outline"><use href="#i-heart"/></svg>' +
            '<svg class="icon favorite-icon favorite-icon--filled"><use href="#i-heart-filled"/></svg>' +
          "</button>" +
          badge +
          '<button class="quick-add" type="button" data-quick-add="' + esc(product.id) + '" aria-label="' + esc(t("Добавить ")) + esc(pName(product)) + esc(t(" в корзину")) + '">' +
            '<svg class="icon"><use href="#i-plus"/></svg>' +
          "</button>" +
          '<div class="card-qty" data-card-qty="' + esc(product.id) + '" hidden>' +
            '<button type="button" data-card-minus="' + esc(product.id) + '" aria-label="' + esc(t("Уменьшить ")) + esc(pName(product)) + '"><svg class="icon"><use href="#i-minus"/></svg></button>' +
            '<span data-card-qty-value>0</span>' +
            '<button type="button" data-card-plus="' + esc(product.id) + '" aria-label="' + esc(t("Добавить ")) + esc(pName(product)) + '"><svg class="icon"><use href="#i-plus"/></svg></button>' +
          "</div>" +
        "</div>" +
        '<div class="card-info">' +
          '<p class="product-category">' + esc(pCategory(product)) + "</p>" +
          '<h3 class="product-name"><button type="button" data-quick-view="' + esc(product.id) + '">' + esc(pName(product)) + "</button></h3>" +
          '<div class="product-price-row"><span>' + money(product.price) + "</span>" + oldPrice + discount +
            '<span class="product-color">' + esc(pPackage(product)) + "</span>" +
            (product.unitLabel && product.unitLabel !== product.color
              ? '<span class="product-color product-unit" data-product-unit>' + esc(pUnit(product)) + "</span>"
              : "") +
          "</div>" +
          '<span class="card-in-cart" data-card-in-cart="' + esc(product.id) + '" hidden>' + esc(t("В корзине:")) + ' <b data-card-in-cart-count>0</b></span>' +
        "</div>" +
      "</article>"
    );
  }

  function renderProducts() {
    const grid = $("[data-products-grid]");
    if (!grid) return;
    const searchApi = window.NissoSearch;
    const queryTokens = searchApi && typeof searchApi.tokens === "function"
      ? searchApi.tokens(searchQuery)
      : searchQuery.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const hasSearch = queryTokens.length > 0;
    const minPrice = Number.isFinite(priceMin) ? priceMin : null;
    const maxPrice = Number.isFinite(priceMax) ? priceMax : null;
    const filtered = PRODUCTS.filter((product) => {
      const matchesCategory = activeFilter === "all" || product.category === activeFilter;
      const matchesQuery = searchApi && typeof searchApi.matchesProduct === "function"
        ? searchApi.matchesProduct(product, searchQuery)
        : (!hasSearch || [
          product.name, product.nameKz, product.description, product.descriptionKz,
          product.category, pCategory(product), product.color, pUnit(product)
        ].filter(Boolean).join(" ").toLowerCase().includes(searchQuery.trim().toLowerCase()));
      const price = Number(product.price) || 0;
      const matchesMin = minPrice == null || price >= minPrice;
      const matchesMax = maxPrice == null || price <= maxPrice;
      const discounted = hasValidDiscount(product);
      const matchesDiscount = !onlyDiscount || discounted;
      return matchesCategory && matchesMin && matchesMax && matchesDiscount && matchesQuery;
    });

    if (sortBy === "price-asc") {
      filtered.sort((a, b) => (Number(a.price) - Number(b.price)) || compareProductNames(a, b));
    } else if (sortBy === "price-desc") {
      filtered.sort((a, b) => (Number(b.price) - Number(a.price)) || compareProductNames(a, b));
    } else if (sortBy === "name-asc") {
      filtered.sort(compareProductNames);
    }

    grid.innerHTML = filtered.map(productCard).join("");
    grid.hidden = filtered.length === 0;
    grid.setAttribute("aria-busy", "false");
    const emptyBox = $("[data-catalog-empty]");
    const trulyEmpty = PRODUCTS.length === 0;
    const errorWithoutProducts = productLoadState === "error" && PRODUCTS.length === 0;
    if (emptyBox) emptyBox.hidden = filtered.length !== 0 || errorWithoutProducts;
    if (filtered.length === 0 && emptyBox) {
      const categoryEmpty = activeFilter !== "all" && !hasSearch && minPrice == null && maxPrice == null && !onlyDiscount;
      if (trulyEmpty) {
        $("h3", emptyBox).textContent = t("Каталог пока пуст");
        $("p", emptyBox).textContent = t("Мы уже наполняем его товарами. Загляните чуть позже.");
        $("[data-reset-filters]", emptyBox).hidden = true;
      } else {
        const onlySearch = hasSearch && activeFilter === "all" && minPrice == null && maxPrice == null && !onlyDiscount;
        $("[data-reset-filters]", emptyBox).hidden = false;
        $("h3", emptyBox).textContent = categoryEmpty
          ? t("В этой категории пока нет товаров")
          : t("Ничего не нашлось");
        $("p", emptyBox).textContent = categoryEmpty
          ? t("Мы уже работаем над этим. Пока посмотрите другие продукты.")
          : (hasSearch
            ? t("Попробуйте другой запрос или посмотрите все продукты.")
            : t("Попробуйте другой запрос или снимите часть фильтров."));
        $("[data-reset-filters]", emptyBox).textContent = categoryEmpty
          ? t("Показать все категории")
          : (onlySearch ? t("Очистить поиск") : t("Сбросить фильтры"));
      }
    }

    $$("[data-catalog-count]").forEach((el) => { el.textContent = filtered.length; });
    $$("[data-catalog-count-word]").forEach((el) => { el.textContent = itemWord(filtered.length); });
    const categorySelect = $("[data-category-filter]");
    if (categorySelect) categorySelect.value = activeFilter;
    const clear = $("[data-search-clear]");
    if (clear) clear.hidden = !searchQuery;
    setupProductImages();
    syncCardQuantities();
    if (window.NissoFavoritesUI) window.NissoFavoritesUI.sync();
    applyReadOnlyState();
    syncCatalogUrl();
    window.dispatchEvent(new CustomEvent("nisso:catalog-rendered", {
      detail: { count: filtered.length, state: getCatalogFilters() }
    }));
  }

  function renderCategoryOptions() {
    const select = $("[data-category-filter]");
    if (!select) return;
    const allLabel = I18n ? I18n.t("Все категории") : "Все категории";
    select.innerHTML = '<option value="all">' + esc(allLabel) + "</option>" + CATEGORY_LIST.map((category) => {
      const count = PRODUCTS.filter((product) => product.category === category).length;
      const label = (I18n ? I18n.categoryName(category) : category) + (count ? " · " + count : "");
      return '<option value="' + esc(category) + '">' + esc(label) + "</option>";
    }).join("");
    if (!CATEGORY_LIST.includes(activeFilter)) activeFilter = "all";
    select.value = activeFilter;
  }

  function setupCatalog() {
    const grid = $("[data-products-grid]");
    const search = $("[data-search]");
    if (!grid || !search) return;
    const categorySelect = $("[data-category-filter]");
    renderCategoryOptions();
    if (categorySelect) {
      categorySelect.addEventListener("change", () => {
        activeFilter = categorySelect.value;
        renderProducts();
      });
    }

    let searchTimer;
    search.addEventListener("input", () => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        searchQuery = search.value;
        renderProducts();
      }, 100);
    });
    $("[data-search-clear]").addEventListener("click", () => {
      search.value = "";
      searchQuery = "";
      renderProducts();
      search.focus();
    });
    $("[data-reset-filters]").addEventListener("click", () => {
      activeFilter = "all";
      searchQuery = "";
      search.value = "";
      priceMin = null;
      priceMax = null;
      onlyDiscount = false;
      sortBy = "default";
      renderCategoryOptions();
      renderProducts();
    });

    const retry = $("[data-catalog-retry]");
    if (retry) retry.addEventListener("click", () => retryCatalogLoad());

    $("[data-products-grid]").addEventListener("click", async (event) => {
      const viewButton = event.target.closest("[data-quick-view]");
      if (viewButton) {
        window.location.href = productPageUrl(viewButton.dataset.quickView);
        return;
      }
      const plus = event.target.closest("[data-card-plus]");
      if (plus) {
        const product = getProduct(plus.dataset.cardPlus);
        if (!product) return;
        if (productNeedsChoice(product)) {
          window.location.href = productPageUrl(product.id);
          return;
        }
        const variant = quickAddVariant(product);
        if (!variant) return;
        await addToCart(product.id, null, 1, variant.id);
        return;
      }
      const minus = event.target.closest("[data-card-minus]");
      if (minus) {
        const product = getProduct(minus.dataset.cardMinus);
        if (!product) return;
        if (productNeedsChoice(product)) {
          window.location.href = productPageUrl(product.id);
          return;
        }
        const variant = quickAddVariant(product);
        const line = getCartLine(product.id, null, variant ? variant.id : null);
        if (line) await changeQty(cartKey(line), -1);
        return;
      }
      const addButton = event.target.closest("[data-quick-add]");
      if (addButton) {
        const product = getProduct(addButton.dataset.quickAdd);
        if (!product) return;
        if (productNeedsChoice(product)) {
          window.location.href = productPageUrl(product.id);
          return;
        }
        const variant = quickAddVariant(product);
        if (!variant) return;
        await addToCart(product.id, null, 1, variant.id);
      }
    });

    catalogInitialized = true;
    renderProducts();
  }

  /* ---------- Карточка товара ---------- */
  function renderRelatedProducts(product) {
    const wrap = $("[data-product-related]");
    const list = $("[data-product-related-list]");
    if (!wrap || !list) return;
    const related = PRODUCTS
      .filter((item) => item.id !== product.id && item.category === product.category)
      .slice(0, 4);
    wrap.hidden = related.length === 0;
    const categoryLabel = $("[data-product-related-category]");
    if (categoryLabel) categoryLabel.textContent = pCategory(product);
    list.innerHTML = related.map((item) =>
      '<button class="product-related-item" type="button" data-related-product="' + esc(item.id) + '">' +
        '<span class="product-related-image"><img src="' + esc(item.image) + '" alt="" loading="lazy" decoding="async"></span>' +
        '<span class="product-related-copy"><b>' + esc(pName(item)) + '</b><small>' + money(item.price) + '</small></span>' +
      "</button>"
    ).join("");
    setupProductImages();
  }

  function activeProductVariants(product) {
    return (Array.isArray(product && product.variants) ? product.variants : [])
      .filter((variant) => variant && variant.id && variant.isActive !== false);
  }

  function productNeedsChoice(product) {
    const variants = activeProductVariants(product);
    if (variants.length > 1) return true;
    if (variants.length === 1) return false;
    return Boolean(product && Array.isArray(product.sizes) && product.sizes.length);
  }

  function quickAddVariant(product) {
    const variants = activeProductVariants(product);
    return variants.length === 1 ? variants[0] : null;
  }

  function cartVariantFor(product, variantId = null) {
    const variants = activeProductVariants(product);
    if (variantId) return variants.find((variant) => variant.id === variantId) || null;
    return variants.length === 1 ? variants[0] : null;
  }

  function quickVariantOptionLabels(variants) {
    const counts = new Map();
    variants.forEach((variant) => {
      const size = variant.sizeLabel || "";
      counts.set(size, (counts.get(size) || 0) + 1);
    });
    return variants.map((variant) => {
      const size = variant.sizeLabel || "";
      const unit = variant.unitLabel || "";
      if (size && counts.get(size) === 1) return size;
      return [size, unit].filter(Boolean).join(" · ") || variant.variantKey || "";
    });
  }

  function quickVariantDisplayProduct(product, selected, variants) {
    const useVariant = variants.length > 1 || Boolean(selected && !selected.isDefault);
    if (!useVariant || !selected) return product;
    return {
      ...product,
      price: selected.price == null ? product.price : selected.price,
      oldPrice: selected.oldPrice === undefined ? product.oldPrice : selected.oldPrice,
      color: selected.sizeLabel || product.color || "",
      unitLabel: selected.unitLabel || product.unitLabel || ""
    };
  }

  function setQuickViewPrice(view) {
    const currentPrice = $("[data-product-price]");
    if (currentPrice) currentPrice.textContent = money(view.price);
    const oldPrice = $("[data-product-old-price]");
    if (oldPrice) {
      oldPrice.hidden = !hasValidDiscount(view);
      oldPrice.textContent = hasValidDiscount(view) ? money(view.oldPrice) : "";
    }
    const productDiscount = $("[data-product-discount]", $("[data-product-modal]"));
    if (productDiscount) {
      const percent = discountPercent(view);
      productDiscount.hidden = !percent;
      productDiscount.textContent = percent ? "−" + percent + "%" : "";
      if (percent) productDiscount.dataset.productDiscount = String(percent);
      else delete productDiscount.dataset.productDiscount;
    }
  }

  function updateQuickViewVariantAttributes(product, selected, variants) {
    const modal = $("[data-product-modal]");
    const packageLine = $("[data-product-quick-package]");
    const packageValue = $("[data-product-quick-package-value]");
    const unitLine = $("[data-product-quick-unit]");
    const unitValue = $("[data-product-quick-unit-value]");
    if (!variants.length) {
      if (packageLine) packageLine.hidden = true;
      if (unitLine) unitLine.hidden = true;
      if (modal) delete modal.dataset.selectedVariantId;
      return;
    }
    const view = quickVariantDisplayProduct(product, selected, variants);
    const packageLabel = pPackage(view);
    const unit = pUnit(view);
    if (packageLine) {
      const showPackage = variants.length === 1 && Boolean(packageLabel);
      packageLine.hidden = !showPackage;
      if (packageValue) packageValue.textContent = showPackage ? packageLabel : "";
    }
    if (unitLine) {
      unitLine.hidden = !unit;
      if (unitValue) unitValue.textContent = unit;
    }
    if (modal) {
      if (selected) modal.dataset.selectedVariantId = selected.id;
      else delete modal.dataset.selectedVariantId;
    }
  }

  function renderQuickViewVariantOptions(product, selected, variants) {
    const sizesWrap = $("[data-product-sizes]");
    const options = $("[data-size-options]");
    const sizeError = $("[data-size-error]");
    if (!sizesWrap || !options) return;
    if (sizeError) sizeError.hidden = true;
    currentSize = null;
    if (variants.length) {
      currentVariantId = selected ? selected.id : null;
      const showSelector = variants.length > 1;
      sizesWrap.hidden = !showSelector;
      options.innerHTML = "";
      if (showSelector) {
        const labels = quickVariantOptionLabels(variants);
        options.innerHTML = variants.map((variant, index) => {
          const isSelected = Boolean(selected && selected.id === variant.id);
          const aria = [variant.sizeLabel || "", variant.unitLabel || ""].filter(Boolean).join(" · ") || variant.variantKey || "";
          return '<button type="button" class="size-option' + (isSelected ? " is-active" : "") +
            '" data-quick-variant="' + esc(variant.id) + '" aria-pressed="' + String(isSelected) +
            '" aria-label="' + esc(aria) + '">' + esc(labels[index]) + "</button>";
        }).join("");
        $$(".size-option", options).forEach((button) => {
          button.addEventListener("click", () => {
            const next = variants.find((variant) => variant.id === button.dataset.quickVariant);
            if (!next) return;
            currentVariantId = next.id;
            currentSize = null;
            $$(".size-option", options).forEach((item) => {
              item.classList.toggle("is-active", item === button);
              item.setAttribute("aria-pressed", String(item === button));
            });
            const view = quickVariantDisplayProduct(product, next, variants);
            setQuickViewPrice(view);
            updateQuickViewVariantAttributes(product, next, variants);
            const line = getCartLine(product.id, null, currentVariantId);
            productQty = line ? line.qty : 1;
            $("[data-product-qty]").textContent = productQty;
            updateProductCartIndicator();
          });
        });
      }
      updateQuickViewVariantAttributes(product, selected, variants);
      return;
    }

    currentVariantId = null;
    const hasSizes = product.sizes && product.sizes.length > 0;
    sizesWrap.hidden = !hasSizes;
    options.innerHTML = "";
    if (hasSizes) {
      product.sizes.forEach((size) => {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "size-option";
        button.textContent = size;
        button.addEventListener("click", () => {
          currentSize = size;
          currentVariantId = null;
          $$(".size-option", options).forEach((item) => item.classList.toggle("is-active", item === button));
          if (sizeError) sizeError.hidden = true;
        });
        options.appendChild(button);
      });
    }
    updateQuickViewVariantAttributes(product, null, variants);
  }

  function openProduct(id) {
    const product = getProduct(id);
    if (!product) return;
    currentProduct = product;
    currentSize = null;
    currentVariantId = null;
    const variants = activeProductVariants(product);
    const selectedVariant = variants.find((variant) => variant.isDefault) || variants[0] || null;
    const viewProduct = quickVariantDisplayProduct(product, selectedVariant, variants);
    const existingLine = getCartLine(product.id, null, selectedVariant ? selectedVariant.id : null);
    productQty = existingLine ? existingLine.qty : 1;

    const image = $("[data-product-image]");
    const media = image.closest(".product-media");
    if (media) media.classList.toggle("is-image-missing", !product.image);
    image.onerror = () => { if (media) media.classList.add("is-image-missing"); };
    image.onload = () => { if (media) media.classList.remove("is-image-missing"); };
    image.src = product.image;
    image.alt = pName(product);
    $("[data-product-category]").textContent = pCategory(product);
    $("[data-product-name]").textContent = pName(product);
    setQuickViewPrice(viewProduct);
    const description = $("[data-product-description]");
    description.textContent = pDesc(product);
    description.hidden = !pDesc(product);

    const badge = $("[data-product-badge]");
    badge.hidden = !product.badge;
    badge.textContent = pBadge(product);
    badge.dataset.tone = product.badge === "Хит"
      ? "accent"
      : (["New", "Сезон", "Свежее"].includes(product.badge) ? "green" : "");

    renderQuickViewVariantOptions(product, selectedVariant, variants);

    const details = $("[data-product-details]");
    const detailItems = pDetails(product);
    details.innerHTML = detailItems.map((detail) => "<li>" + esc(detail) + "</li>").join("");
    details.hidden = detailItems.length === 0;
    renderRelatedProducts(product);

    $("[data-product-qty]").textContent = productQty;
    updateProductCartIndicator();
    openModal($("[data-product-modal]"), "[data-close-product]");
  }

  function refreshProductModalText() {
    const product = currentProduct;
    if (!product) return;
    const image = $("[data-product-image]");
    if (image) image.alt = pName(product);
    $("[data-product-category]").textContent = pCategory(product);
    $("[data-product-name]").textContent = pName(product);
    const description = $("[data-product-description]");
    description.textContent = pDesc(product);
    description.hidden = !pDesc(product);
    const badge = $("[data-product-badge]");
    badge.hidden = !product.badge;
    badge.textContent = pBadge(product);
    const productDiscount = $("[data-product-discount]", $("[data-product-modal]"));
    if (productDiscount) {
      const percent = discountPercent(product);
      productDiscount.hidden = !percent;
      productDiscount.textContent = percent ? "−" + percent + "%" : "";
      if (percent) productDiscount.dataset.productDiscount = String(percent);
    }
    const details = $("[data-product-details]");
    const detailItems = pDetails(product);
    details.innerHTML = detailItems.map((detail) => "<li>" + esc(detail) + "</li>").join("");
    details.hidden = detailItems.length === 0;
    const variants = activeProductVariants(product);
    const selectedVariant = variants.find((variant) => variant.id === currentVariantId) ||
      variants.find((variant) => variant.isDefault) ||
      variants[0] ||
      null;
    if (variants.length) {
      setQuickViewPrice(quickVariantDisplayProduct(product, selectedVariant, variants));
      updateQuickViewVariantAttributes(product, selectedVariant, variants);
    }
  }

  function setupProductModal() {
    const modal = $("[data-product-modal]");
    $$("[data-close-product]", modal).forEach((el) => el.addEventListener("click", () => closeModal(modal)));
    const categoryLink = $("[data-product-category-link]", modal);
    if (categoryLink) {
      categoryLink.addEventListener("click", () => {
        if (!currentProduct) return;
        const category = currentProduct.category;
        closeModal(modal);
        if (!$("[data-products-grid]")) {
          window.location.href = "catalog.html?category=" + encodeURIComponent(category);
          return;
        }
        window.NissoStore?.setCatalogFilters?.({
          category,
          query: "",
          priceMin: null,
          priceMax: null,
          onlyDiscount: false
        });
        scrollToCatalog();
      });
    }
    const relatedList = $("[data-product-related-list]", modal);
    if (relatedList) {
      relatedList.addEventListener("click", (event) => {
        const item = event.target.closest("[data-related-product]");
        if (item) openProduct(item.dataset.relatedProduct);
      });
    }
    $("[data-product-minus]", modal).addEventListener("click", async () => {
      productQty = Math.max(1, productQty - 1);
      $("[data-product-qty]", modal).textContent = productQty;
      await syncProductQuantityToCart();
    });
    $("[data-product-plus]", modal).addEventListener("click", async () => {
      productQty = Math.min(99, productQty + 1);
      $("[data-product-qty]", modal).textContent = productQty;
      await syncProductQuantityToCart();
    });
    $("[data-add-to-cart]", modal).addEventListener("click", async () => {
      if (!currentProduct) return;
      if (currentProduct.sizes && currentProduct.sizes.length && !currentSize && !currentVariantId) {
        $("[data-size-error]").hidden = false;
        $("[data-size-options]").scrollIntoView({ behavior: "smooth", block: "center" });
        return;
      }
      if (!currentVariantId && !currentSize) return;
      const line = getCartLine(currentProduct.id, currentSize, currentVariantId);
      if (line) {
        await setLineQty(currentProduct.id, currentSize, productQty, currentVariantId);
      } else {
        await addToCart(currentProduct.id, currentSize, productQty, currentVariantId);
      }
      closeModal(modal);
      setTimeout(openCart, 180);
    });
    $("[data-size-guide]").addEventListener("click", () => {
      window.open(waLink("Здравствуйте! Уточните, пожалуйста, наличие и фасовку «" + (currentProduct ? pName(currentProduct) : "") + "»."), "_blank");
    });
  }

  /* ---------- Корзина ---------- */
  function cartLineVariant(product, line) {
    if (!line || !line.variantId || !product || !Array.isArray(product.variants)) return null;
    return product.variants.find((variant) => variant.id === line.variantId) || null;
  }

  function cartLineUnitPrice(line, product) {
    if (line && line.unitPriceMinor != null && Number.isFinite(Number(line.unitPriceMinor))) {
      return Number(line.unitPriceMinor) / 100;
    }
    const variant = cartLineVariant(product, line);
    if (variant && variant.price != null && Number.isFinite(Number(variant.price))) {
      return Number(variant.price);
    }
    return Number(product && product.price) || 0;
  }

  function cartLineLabels(product, line) {
    const variant = cartLineVariant(product, line);
    return {
      size: line && (line.size || line.sizeLabel) ? String(line.size || line.sizeLabel) : "",
      packageLabel: (line && line.packageLabel) || (variant && variant.sizeLabel) || pPackage(product) || "",
      unitLabel: (line && line.unitLabel) || (variant && variant.unitLabel) || pUnit(product) || ""
    };
  }

  function cartLineLabelParts(product, line) {
    const labels = cartLineLabels(product, line);
    const parts = [];
    if (labels.size && labels.size !== labels.packageLabel) parts.push({ key: "size", label: t("Размер"), value: labels.size });
    if (labels.packageLabel) parts.push({ key: "package", label: t("Фасовка"), value: labels.packageLabel });
    if (labels.unitLabel && labels.unitLabel !== labels.packageLabel && labels.unitLabel !== labels.size) {
      parts.push({ key: "unit", label: t("Единица продажи"), value: labels.unitLabel });
    }
    return parts;
  }

  function cartLineMetaHtml(product, line) {
    const parts = cartLineLabelParts(product, line).map((part) =>
      '<span>' + esc(part.label) + '</span> <strong>' + esc(part.value) + "</strong>"
    );
    return parts.length ? '<p class="cart-item-meta">' + parts.join('<span class="cart-item-meta-sep">·</span>') + "</p>" : "";
  }

  function checkoutLineItem(product, line) {
    const labels = cartLineLabels(product, line);
    return {
      id: line.id,
      variantId: line.variantId || null,
      name: product.name,
      nameKz: product.nameKz || product.name,
      size: labels.size || labels.packageLabel || null,
      sizeLabel: labels.size,
      packageLabel: labels.packageLabel,
      unit: labels.unitLabel,
      unitKz: labels.unitLabel,
      sku: (line && line.sku) || "",
      qty: Number(line.qty) || 0,
      price: cartLineUnitPrice(line, product),
      image: product.image
    };
  }

  function getCartLine(id, size = null, variantId = null) {
    const product = getProduct(id);
    const variant = product ? cartVariantFor(product, variantId) : null;
    const resolvedVariantId = variant ? variant.id : null;
    if (resolvedVariantId) {
      const byVariant = cart.find((line) => line.id === id && line.variantId === resolvedVariantId);
      if (byVariant) return byVariant;
    }
    if (variantId) return null;
    const normalizedSize = size || null;
    return cart.find((line) => line.id === id && !line.variantId && (line.size || null) === normalizedSize) || null;
  }

  function reportStateError(error) {
    console.error(error);
    stateRecoveryError = error || null;
    setupStateAvailability();
    if (error && error.code === "STATE_LOCK_UNAVAILABLE") {
      showToast(t("Безопасная синхронизация недоступна в этом браузере. Обновите браузер."));
    } else if (error && (error.code === "PENDING_CONFIRMATION" || String(error.code || "").startsWith("PENDING_"))) {
      showToast(t("Есть незавершённое подтверждение заказа. Действие временно заблокировано."));
    } else if (error && error.code === "VARIANT_REQUIRED") {
      showToast(t("Выберите вариант товара"));
    } else if (error && [
      "VARIANT_INVALID", "VARIANT_UNAVAILABLE", "VARIANT_INACTIVE", "VARIANT_PRICE_MISSING",
      "PRODUCT_UNAVAILABLE", "QUANTITY_INVALID", "QUANTITY_LIMIT", "VARIANT_DUPLICATE",
      "CART_CONFLICT", "CART_SYNC_FAILED", "CART_SEED_FAILED"
    ].includes(error.code)) {
      showToast(error.message && error.message !== error.code ? error.message : t("Не удалось изменить корзину. Попробуйте ещё раз."));
    } else {
      showToast(t("Не удалось безопасно изменить корзину. Попробуйте ещё раз."));
    }
  }

  async function setLineQty(id, size, qty, variantId = null) {
    const product = getProduct(id);
    const variant = product ? cartVariantFor(product, variantId) : null;
    const resolvedVariantId = variant ? variant.id : (variantId || null);
    const normalizedSize = size || null;
    const next = Math.max(0, Math.min(99, Number(qty) || 0));
    try {
      const updated = await OrderStore.mutateCart((current) => {
        const line = resolvedVariantId
          ? current.find((item) => item.id === id && item.variantId === resolvedVariantId)
          : current.find((item) => item.id === id && !item.variantId && (item.size || null) === normalizedSize);
        if (!line) return current;
        if (next <= 0) return current.filter((item) => item !== line);
        line.qty = next;
        return current;
      });
      cart = updated;
      clearUndo();
      updateCartUI();
    } catch (error) {
      reportStateError(error);
    }
  }

  function updateProductCartIndicator() {
    const indicator = $("[data-product-in-cart]");
    if (!indicator) return;
    const line = currentProduct ? getCartLine(currentProduct.id, currentSize, currentVariantId) : null;
    indicator.hidden = !line;
    if (line) {
      const count = $("[data-product-in-cart-count]", indicator);
      if (count) count.textContent = line.qty;
    }
  }

  async function syncProductQuantityToCart() {
    if (!currentProduct) return;
    const line = getCartLine(currentProduct.id, currentSize, currentVariantId);
    if (line) await setLineQty(currentProduct.id, currentSize, productQty, currentVariantId);
    updateProductCartIndicator();
  }

  async function addToCart(id, size, qty, variantId = null) {
    const product = getProduct(id);
    if (!product) return;
    const variant = product ? cartVariantFor(product, variantId) : null;
    if (!variant) {
      showToast(t("Выберите вариант товара"));
      return;
    }
    const normalizedSize = variant ? null : (size || null);
    try {
      const updated = await OrderStore.mutateCart((current) => {
        const existing = current.find((line) => line.id === id && line.variantId === variant.id);
        if (existing) {
          existing.qty = Math.min(99, existing.qty + qty);
        } else {
          current.push({
            id,
            variantId: variant.id,
            size: normalizedSize,
            qty: Math.min(99, Math.max(1, qty)),
            unitPriceMinor: variant.price == null ? undefined : Math.round(Number(variant.price) * 100),
            sizeLabel: variant.sizeLabel || "",
            unitLabel: variant.unitLabel || pUnit(product),
            packageLabel: variant.sizeLabel || pPackage(product),
            variantKey: variant.variantKey || "",
            sku: variant.sku || "",
            priceChanged: false
          });
        }
        return current;
      });
      cart = updated;
      clearUndo();
      updateCartUI();
      showToast(pName(product) + t(" — в корзине"));
    } catch (error) {
      reportStateError(error);
    }
  }

  async function changeQty(key, delta) {
    try {
      const updated = await OrderStore.mutateCart((current) => {
        const line = current.find((item) => cartKey(item) === key);
        if (!line) return current;
        line.qty += delta;
        if (line.qty <= 0) return current.filter((item) => item !== line);
        line.qty = Math.min(99, line.qty);
        return current;
      });
      cart = updated;
      clearUndo();
      updateCartUI();
    } catch (error) {
      reportStateError(error);
    }
  }

  async function removeLine(key) {
    try {
      const updated = await OrderStore.mutateCart((current) => current.filter((item) => cartKey(item) !== key));
      cart = updated;
      clearUndo();
      updateCartUI();
      showToast(t("Товар удалён из корзины"));
    } catch (error) {
      reportStateError(error);
    }
  }

  const cartKey = (line) => line.variantId ? "v:" + line.variantId : line.id + "::" + (line.size || "");
  const attrKey = (line) => encodeURIComponent(cartKey(line));

  function updateCartControls() {
    const clear = $("[data-clear-cart]");
    if (clear) clear.hidden = !cart.length;
    const undo = $("[data-cart-undo]");
    if (undo) undo.hidden = !(lastCartSnapshot && !cart.length);
  }

  function clearUndo() {
    lastCartSnapshot = null;
    updateCartControls();
  }

  async function clearCart() {
    if (!cart.length) return;
    if (!window.confirm(t("Очистить корзину?"))) return;
    let snapshot = null;
    try {
      const updated = await OrderStore.mutateCart((current) => {
        snapshot = current.map((line) => ({ ...line }));
        return [];
      });
      lastCartSnapshot = snapshot;
      cart = updated;
      updateCartUI();
      showToast(t("Корзина очищена"));
    } catch (error) {
      reportStateError(error);
    }
  }

  async function undoCart() {
    if (!lastCartSnapshot) return;
    const snapshot = lastCartSnapshot;
    try {
      const updated = await OrderStore.mutateCart((current) => {
        const next = current.map((line) => ({ ...line }));
        snapshot.forEach((line) => {
          const exists = next.find((item) => item.id === line.id && (item.variantId || "") === (line.variantId || "") && (item.size || null) === (line.size || null));
          if (!exists) next.push({ ...line });
        });
        return next;
      });
      lastCartSnapshot = null;
      cart = updated;
      updateCartUI();
      showToast(t("Товары возвращены"));
    } catch (error) {
      reportStateError(error);
    }
  }

  function renderCart() {
    const items = $("[data-cart-items]");
    const empty = $("[data-cart-empty]");
    const foot = $("[data-cart-foot]");
    const shipping = $("[data-shipping-progress]");
    const count = cartCount();
    const countSummary = $("[data-cart-items-count]");
    if (countSummary) countSummary.textContent = String(count);
    updateCartControls();

    if (!cart.length) {
      items.innerHTML = "";
      empty.hidden = false;
      foot.hidden = true;
      shipping.hidden = true;
      return;
    }

    empty.hidden = true;
    foot.hidden = false;
    shipping.hidden = false;

    items.innerHTML = cart.map((line) => {
      const product = getProduct(line.id);
      if (!product) return "";
      const price = cartLineUnitPrice(line, product);
      const meta = cartLineMetaHtml(product, line);
      const variantAttr = line.variantId ? ' data-cart-variant="' + esc(line.variantId) + '"' : "";
      const imageSrc = product.image ? ' src="' + esc(product.image) + '"' : "";
      return (
        '<div class="cart-item" data-cart-item="' + attrKey(line) + '" data-cart-product="' + esc(product.id) + '"' + variantAttr + ">" +
          '<div class="cart-item-media' + (product.image ? "" : " is-image-missing") + '">' +
            "<img" + imageSrc + ' alt="' + esc(pName(product)) + '" width="156" height="184" loading="lazy" decoding="async">' +
            '<span class="card-photo-fallback">' + esc(t("Нет фото")) + "</span>" +
          "</div>" +
          '<div class="cart-item-info">' +
            '<p class="cart-item-name">' + esc(pName(product)) + "</p>" +
            meta +
            '<p class="cart-item-unit-price"><span>' + esc(t("Цена за единицу")) + '</span><strong data-cart-unit-price>' + money(price) + "</strong></p>" +
            '<div class="cart-item-controls">' +
              '<div class="qty-stepper" role="group" aria-label="' + esc(t("Количество")) + '">' +
                '<button type="button" data-cart-minus="' + attrKey(line) + '" aria-label="' + esc(t("Уменьшить количество")) + '"><svg class="icon"><use href="#i-minus"/></svg></button>' +
                '<span data-cart-qty>' + line.qty + "</span>" +
                '<button type="button" data-cart-plus="' + attrKey(line) + '" aria-label="' + esc(t("Увеличить количество")) + '"><svg class="icon"><use href="#i-plus"/></svg></button>' +
              "</div>" +
              '<button class="cart-item-remove" type="button" data-cart-remove="' + attrKey(line) + '" aria-label="' + esc(t("Удалить")) + " " + esc(pName(product)) + '"><svg class="icon"><use href="#i-trash"/></svg> ' + esc(t("Удалить")) + '</button>' +
            "</div>" +
          "</div>" +
          '<div class="cart-item-price"><span class="cart-item-price-label">' + esc(t("Стоимость")) + '</span><strong data-cart-line-total>' + money(price * line.qty) + "</strong></div>" +
        "</div>"
      );
    }).join("");
    setupProductImages();

    const subtotal = cartSubtotal();
    const delivery = deliveryFor("delivery");
    $("[data-cart-subtotal]").textContent = money(subtotal);
    $("[data-cart-delivery]").textContent = delivery === 0 ? t("Бесплатно") : money(delivery);
    $("[data-cart-total]").textContent = money(subtotal + delivery);

    const threshold = Number(cfg.freeDeliveryFrom || 0);
    const remaining = threshold - subtotal;
    const free = threshold > 0 && remaining <= 0;
    $("[data-shipping-text]").textContent = free
      ? t("Доставка бесплатно — отличный выбор")
      : t("До бесплатной доставки — ") + money(remaining);
    $("[data-shipping-bar]").style.width = (free ? 100 : Math.min(100, Math.max(5, (subtotal / threshold) * 100))) + "%";

    if ($("[data-checkout-modal]").classList.contains("is-open")) {
      renderCheckoutSummary();
    }
  }

  function syncCardQuantities() {
    $$("[data-card-qty]").forEach((control) => {
      const id = control.dataset.cardQty;
      const qty = cart.filter((item) => item.id === id).reduce((sum, line) => sum + Number(line.qty || 0), 0);
      control.hidden = qty === 0;
      const value = $("[data-card-qty-value]", control);
      if (value) value.textContent = qty;
      const media = control.closest(".card-media");
      const quickAdd = media ? $(".quick-add", media) : null;
      if (quickAdd) quickAdd.hidden = qty > 0;
      const card = control.closest(".product-card");
      const indicator = card ? $("[data-card-in-cart]", card) : null;
      if (indicator) {
        indicator.hidden = qty === 0;
        const countEl = $("[data-card-in-cart-count]", indicator);
        if (countEl) countEl.textContent = qty;
      }
    });
  }

  function readCatalogUrlParams() {
    if (!$("[data-products-grid]")) return;
    const params = new URLSearchParams(window.location.search);
    const category = params.get("category");
    if (category && CATEGORY_LIST.includes(category)) activeFilter = category;
    const query = params.get("q");
    if (query) searchQuery = query;
    priceMin = parsePriceFilter(params.get("min"));
    priceMax = parsePriceFilter(params.get("max"));
    if (Number.isFinite(priceMin) && Number.isFinite(priceMax) && priceMin > priceMax) {
      const swap = priceMin; priceMin = priceMax; priceMax = swap;
    }
    onlyDiscount = params.get("discount") === "1";
    const sort = params.get("sort");
    if (SORT_OPTIONS.includes(sort)) sortBy = sort;
    const search = $("[data-search]");
    if (search) search.value = searchQuery;
  }

  function syncCatalogUrl() {
    if (!$("[data-products-grid]")) return;
    const params = new URLSearchParams();
    const current = new URLSearchParams(window.location.search);
    ["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term"].forEach((key) => {
      const value = current.get(key);
      if (value) params.set(key, value);
    });
    if (activeFilter !== "all") params.set("category", activeFilter);
    if (searchQuery) params.set("q", searchQuery);
    if (priceMin != null) params.set("min", String(priceMin));
    if (priceMax != null) params.set("max", String(priceMax));
    if (onlyDiscount) params.set("discount", "1");
    if (sortBy !== "default") params.set("sort", sortBy);
    const query = params.toString();
    const next = window.location.pathname + (query ? "?" + query : "");
    window.history.replaceState(null, "", next);
  }

  function getCatalogFilters() {
    return {
      category: activeFilter,
      query: searchQuery,
      priceMin: priceMin,
      priceMax: priceMax,
      onlyDiscount,
      sort: sortBy
    };
  }

  function setCatalogFilters(next) {
    if (!next || typeof next !== "object") return;
    if ("category" in next) {
      activeFilter = CATEGORY_LIST.includes(next.category) ? next.category : "all";
    }
    if ("query" in next) {
      searchQuery = String(next.query || "");
      const search = $("[data-search]");
      if (search) search.value = searchQuery;
    }
    if ("priceMin" in next) priceMin = parsePriceFilter(next.priceMin);
    if ("priceMax" in next) priceMax = parsePriceFilter(next.priceMax);
    if (Number.isFinite(priceMin) && Number.isFinite(priceMax) && priceMin > priceMax) {
      const swap = priceMin;
      priceMin = priceMax;
      priceMax = swap;
    }
    if ("onlyDiscount" in next) onlyDiscount = Boolean(next.onlyDiscount);
    if ("sort" in next) sortBy = SORT_OPTIONS.includes(next.sort) ? next.sort : "default";
    renderProducts();
  }

  function readOnlySelectors() {
    return [
      "[data-quick-add]", "[data-card-plus]", "[data-card-minus]",
      "[data-product-plus]", "[data-product-minus]", "[data-add-to-cart]",
      "[data-cart-plus]", "[data-cart-minus]", "[data-cart-remove]",
      "[data-clear-cart]", "[data-cart-undo]", "[data-checkout]",
      "[data-submit-order]", "[data-confirm-order]"
    ].join(",");
  }

  function pricesUnconfirmed() {
    return productLoadState === "error";
  }

  function stateIsBlocked() {
    const revisionInvalid = stateRecoveryError && stateRecoveryError.code === "CART_REVISION_INVALID";
    return Boolean(OrderStore && (!OrderStore.isAvailable() || OrderStore.readPending() || revisionInvalid));
  }

  async function refreshCheckoutState() {
    if (checkoutStatePromise) return checkoutStatePromise;
    checkoutStatePromise = (async () => {
      try {
        const response = await fetch("/api/checkout-state", {
          credentials: "same-origin",
          cache: "no-store",
          headers: { Accept: "application/json" }
        });
        if (!response.ok) return;
        const data = await response.json().catch(() => null);
        if (!data || typeof data.checkoutEnabled !== "boolean") return;
        checkoutEnabled = data.checkoutEnabled;
        applyReadOnlyState();
      } catch (error) {
        /* Keep fail-closed until a successful read; retain the last known state after that. */
      } finally {
        checkoutStatePromise = null;
      }
    })();
    return checkoutStatePromise;
  }

  function applyCheckoutAvailability() {
    const paused = checkoutEnabled === false;
    $$("[data-checkout-paused]").forEach((el) => {
      el.hidden = !paused;
    });
    $$("[data-checkout], [data-submit-order]").forEach((el) => {
      if (checkoutEnabled !== true) {
        el.disabled = true;
        el.setAttribute("aria-disabled", "true");
      }
      if (paused) el.setAttribute("aria-describedby", "checkoutPausedNotice");
      else if (el.getAttribute("aria-describedby") === "checkoutPausedNotice") el.removeAttribute("aria-describedby");
    });
    if (!paused) return;
    const modal = $("[data-checkout-modal]");
    if (modal && modal.classList.contains("is-open")) closeCheckout(false);
  }

  function applyReadOnlyState() {
    const blocked = stateIsBlocked();
    const unconfirmed = pricesUnconfirmed();
    document.body.classList.toggle("state-lock-unavailable", blocked);
    $$(readOnlySelectors()).forEach((el) => {
      el.disabled = false;
      el.removeAttribute("aria-disabled");
    });
    if (blocked) {
      $$(readOnlySelectors()).forEach((el) => {
        el.disabled = true;
        el.setAttribute("aria-disabled", "true");
      });
      applyCheckoutAvailability();
      return;
    }
    if (unconfirmed) {
      $$("[data-checkout], [data-submit-order]").forEach((el) => {
        el.disabled = true;
        el.setAttribute("aria-disabled", "true");
      });
    }
    applyCheckoutAvailability();
  }

  function ensureStateNotice() {
    let notice = document.querySelector("[data-state-lock-notice]");
    if (!notice) {
      notice = document.createElement("div");
      notice.className = "state-lock-notice";
      notice.setAttribute("data-state-lock-notice", "");
      notice.setAttribute("role", "alert");
      const header = document.querySelector(".site-header");
      if (header) header.insertAdjacentElement("afterend", notice);
      else {
        const main = document.querySelector("main");
        if (main && main.parentNode) main.parentNode.insertBefore(notice, main);
      }
    }
    return notice;
  }

  function removeStateNotice() {
    const notice = document.querySelector("[data-state-lock-notice]");
    if (notice) notice.remove();
  }

  function setupStateAvailability() {
    if (!OrderStore) return;
    const pending = OrderStore.readPending();
    const unavailable = !OrderStore.isAvailable();
    const revisionInvalid = stateRecoveryError && stateRecoveryError.code === "CART_REVISION_INVALID";
    if (!pending && !unavailable && !revisionInvalid) {
      removeStateNotice();
      applyReadOnlyState();
      return;
    }
    const notice = ensureStateNotice();
    if (pending) {
      const conflict = stateRecoveryError && String(stateRecoveryError.code || "").startsWith("PENDING_") && stateRecoveryError.code !== "PENDING_CONFIRMATION";
      const cleanup = !conflict && pending.orderId && (OrderStore.findOrder(pending.orderId) || {}).status === "customer_confirmed";
      notice.innerHTML =
        "<strong>" + t(conflict ? "Нужно разрешить конфликт состояния" : cleanup ? "Заказ отмечен, очистка не завершена" : "Подтверждение заказа не завершено") + "</strong>" +
        "<p>" + t("Заказ") + " " + (pending.orderId || "—") + ". " + t("Операции с корзиной и заказами временно заблокированы.") + " " +
        (conflict
          ? t("Данные сохранены; автоматическая перезапись корзины не выполняется.")
          : cleanup
            ? t("Заказ отмечен как отправленный вами, но завершающая очистка не удалась. Восстановление будет повторено.")
            : t("Данные сохранены; можно безопасно повторить восстановление.")) +
        " <button type=\"button\" class=\"state-lock-retry\" data-retry-recovery>" + t("Повторить восстановление") + "</button></p>";
    } else if (revisionInvalid) {
      notice.innerHTML = "<strong>" + t("Состояние корзины требует проверки") + "</strong><p>" + t("Revision корзины отсутствует или повреждён. Операции с корзиной и заказами временно заблокированы, данные не перезаписываются. Обновите страницу или обратитесь в поддержку.") + "</p>";
    } else {
      notice.innerHTML = "<strong>" + t("Покупка временно недоступна") + "</strong><p>" + t("Этот браузер не поддерживает безопасную синхронизацию корзины и заказов. Каталог, поиск и просмотр заказов доступны, но добавление в корзину и оформление отключены. Обновите браузер.") + "</p>";
    }
    const retry = $("[data-retry-recovery]", notice);
    if (retry) retry.addEventListener("click", () => { refreshStateGuard().catch((error) => reportStateError(error)); });
    applyReadOnlyState();
  }

  async function refreshStateGuard() {
    if (!OrderStore) return;
    const pending = OrderStore.readPending();
    stateRecoveryError = null;
    if (pending) {
      try {
        const result = await OrderStore.recoverPending();
        if (result) {
          cart = OrderStore.readCart();
          lastCartSnapshot = null;
          updateCartUI();
        }
      } catch (error) {
        stateRecoveryError = error;
      }
    }
    setupStateAvailability();
  }

  function updateCartUI() {
    renderCart();
    const count = cartCount();
    $$("[data-cart-count]").forEach((el) => {
      el.textContent = count;
      if (count !== previousCartCount) {
        el.classList.remove("is-bump");
        void el.offsetWidth;
        el.classList.add("is-bump");
      }
    });
    previousCartCount = count;
    syncCardQuantities();
    if (currentProduct && $("[data-product-modal]").classList.contains("is-open")) {
      updateProductCartIndicator();
    }
    applyReadOnlyState();
    window.dispatchEvent(new CustomEvent("nisso:cart-changed", {
      detail: { count, items: cart.map((line) => ({ ...line })) }
    }));
  }

  function setupCart() {
    $("[data-cart-items]").addEventListener("click", async (event) => {
      const plus = event.target.closest("[data-cart-plus]");
      const minus = event.target.closest("[data-cart-minus]");
      const remove = event.target.closest("[data-cart-remove]");
      if (plus) await changeQty(decodeURIComponent(plus.dataset.cartPlus), 1);
      if (minus) await changeQty(decodeURIComponent(minus.dataset.cartMinus), -1);
      if (remove) await removeLine(decodeURIComponent(remove.dataset.cartRemove));
    });

    $$("[data-open-cart]").forEach((button) => button.addEventListener("click", openCart));
    $$("[data-close-cart]").forEach((button) => button.addEventListener("click", closeCart));
    $("[data-overlay]").addEventListener("click", closeCart);
    $("[data-checkout]").addEventListener("click", openCheckout);
    $$("[data-clear-cart]").forEach((button) => button.addEventListener("click", clearCart));
    $$("[data-cart-undo]").forEach((button) => button.addEventListener("click", undoCart));
    $$("[data-empty-catalog]").forEach((link) => link.addEventListener("click", (event) => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
      event.preventDefault();
      const catalog = $("#catalog");
      if (!catalog) {
        window.location.href = "catalog.html";
        return;
      }
      closeCart();
      setTimeout(() => catalog.scrollIntoView({ behavior: "smooth", block: "start" }), 380);
    }));

    updateCartUI();
  }

  function openCart() {
    if ($("[data-checkout-modal]").classList.contains("is-open")) return;
    void refreshCheckoutState();
    hideToast();
    lastFocusedElement = document.activeElement;
    $("[data-overlay]").hidden = false;
    requestAnimationFrame(() => $("[data-overlay]").classList.add("is-open"));
    const drawer = $("[data-cart-drawer]");
    drawer.classList.add("is-open");
    drawer.setAttribute("aria-hidden", "false");
    syncBodyLock();
    setTimeout(() => {
      const focusTarget = $("[data-close-cart]", drawer);
      if (focusTarget) focusTarget.focus({ preventScroll: true });
    }, 80);
  }

  function closeCart(restoreFocus = true) {
    const drawer = $("[data-cart-drawer]");
    if (!drawer.classList.contains("is-open")) return;
    drawer.classList.remove("is-open");
    drawer.setAttribute("aria-hidden", "true");
    const overlay = $("[data-overlay]");
    overlay.classList.remove("is-open");
    setTimeout(() => {
      if (!overlay.classList.contains("is-open")) overlay.hidden = true;
    }, 320);
    syncBodyLock();
    if (restoreFocus && lastFocusedElement && document.contains(lastFocusedElement)) {
      lastFocusedElement.focus({ preventScroll: true });
    }
  }

  /* ---------- Оформление ---------- */
  function checkoutAddressSummary() {
    const city = $("#customerCity") ? $("#customerCity").value.trim() : "";
    const address = $("#customerAddress") ? $("#customerAddress").value.trim() : "";
    if (!address) return "";
    return city && !address.toLowerCase().includes(city.toLowerCase()) ? city + ", " + address : address;
  }

  function checkoutWindowSummary() {
    const slotSelect = $("#customerDeliverySlot");
    if (!slotSelect || slotSelect.disabled || !slotSelect.value) return "";
    const option = slotSelect.selectedOptions[0];
    return formatDeliveryWindow({
      deliveryWindowStart: slotSelect.value,
      deliveryWindowEnd: option ? (option.dataset.end || "") : ""
    });
  }

  function renderCheckoutSummary() {
    const container = $("[data-checkout-items]");
    if (!container) return;
    const count = cartCount();
    const method = checkoutMethod();
    $("[data-summary-count]").textContent = count + " " + itemWord(count);

    container.innerHTML = cart.map((line) => {
      const product = getProduct(line.id);
      if (!product) return "";
      const labels = cartLineLabelParts(product, line);
      const meta = labels.map((part) => esc(part.label) + " " + esc(part.value)).join(" · ");
      const price = cartLineUnitPrice(line, product);
      return (
        '<div class="summary-item" data-summary-variant="' + esc(line.variantId || "") + '">' +
          '<img src="' + esc(product.image) + '" alt="">' +
          '<div class="summary-item-info"><strong>' + esc(pName(product)) + "</strong><span>" +
            (meta ? esc(meta) + " · " : "") +
            "× " + line.qty +
          "</span></div>" +
          '<span class="summary-item-price">' + money(price * line.qty) + "</span>" +
        "</div>"
      );
    }).join("");

    const summaryMethod = $("[data-summary-method]");
    const addressRow = $("[data-summary-address-row]");
    const addressValue = $("[data-summary-address]");
    const windowRow = $("[data-summary-window-row]");
    const windowValue = $("[data-summary-window]");
    const address = method === "delivery" ? checkoutAddressSummary() : "";
    const windowText = method === "delivery" ? checkoutWindowSummary() : "";
    if (summaryMethod) summaryMethod.textContent = method === "pickup" ? t("Самовывоз") : t("Доставка");
    if (addressRow && addressValue) {
      addressValue.textContent = address;
      addressRow.hidden = !address;
    }
    if (windowRow && windowValue) {
      windowValue.textContent = windowText;
      windowRow.hidden = !windowText;
    }

    const subtotal = cartSubtotal();
    const delivery = deliveryFor(method);
    $("[data-summary-subtotal]").textContent = money(subtotal);
    $("[data-summary-delivery]").textContent = delivery === 0 ? t("Бесплатно") : money(delivery);
    $("[data-summary-total]").textContent = money(subtotal + delivery);
  }

  function applyBuyerCheckoutIdentity(identity) {
    const nameInput = $("#customerName");
    const phoneInput = $("#customerPhone");
    if (!nameInput || !phoneInput) return;
    if (identity) {
      nameInput.value = identity.name || "";
      phoneInput.value = identity.phone || "";
      nameInput.readOnly = true;
      phoneInput.readOnly = true;
      buyerCheckoutIdentity = identity;
      return;
    }
    if (buyerCheckoutIdentity) {
      if (nameInput.value === buyerCheckoutIdentity.name) nameInput.value = "";
      if (phoneInput.value === buyerCheckoutIdentity.phone) phoneInput.value = "";
    }
    nameInput.readOnly = false;
    phoneInput.readOnly = false;
    buyerCheckoutIdentity = null;
  }

  async function loadBuyerCheckoutIdentity() {
    const buyer = window.NissoBuyer;
    if (!buyer || !buyer.api || typeof buyer.api.me !== "function") {
      applyBuyerCheckoutIdentity(null);
      return;
    }
    try {
      const me = await buyer.api.me();
      if (!me || !me.authenticated) {
        applyBuyerCheckoutIdentity(null);
        return;
      }
      const customer = me.customer || {};
      applyBuyerCheckoutIdentity({
        name: customer.displayName || me.fullName || "",
        phone: customer.phone || ""
      });
    } catch (error) {
      /* Account lookup failure must not block checkout; the form stays usable. */
    }
  }

  function renderBuyerCheckoutAddressPreview(address) {
    const preview = $("[data-saved-address-preview]");
    if (!preview) return;
    if (!address) {
      preview.hidden = true;
      preview.innerHTML = "";
      preview.classList.remove("is-default");
      return;
    }
    const label = addressLabelText(address.label);
    preview.hidden = false;
    preview.classList.toggle("is-default", Boolean(address.isDefault));
    preview.innerHTML =
      '<div class="checkout-address-preview-head"><strong>' + esc(label) + "</strong>" +
        (address.isDefault ? '<span class="checkout-address-default-badge">' + esc(t("Основной")) + "</span>" : "") +
      "</div>" +
      '<p class="checkout-address-preview-address">' + esc(address.formattedAddress || [address.city, address.street, address.house].filter(Boolean).join(", ")) + "</p>" +
      (address.comment ? '<p class="checkout-address-preview-comment">' + esc(address.comment) + "</p>" : "");
  }

  function resetBuyerCheckoutAddresses() {
    const field = $("[data-saved-address-field]");
    const select = $("[data-saved-address]");
    const addressInput = $("#customerAddress");
    const cityInput = $("#customerCity");
    if (addressInput && lastSavedAddressId) addressInput.value = "";
    if (addressInput) addressInput.readOnly = false;
    if (cityInput) {
      cityInput.readOnly = false;
      if (lastSavedAddressId) cityInput.value = "Сатпаев";
    }
    if (select) select.innerHTML = "";
    if (field) field.hidden = true;
    renderBuyerCheckoutAddressPreview(null);
    buyerAddresses = [];
    lastSavedAddressId = "";
  }

  function applySavedBuyerAddress() {
    const field = $("[data-saved-address-field]");
    const select = $("[data-saved-address]");
    const addressInput = $("#customerAddress");
    const cityInput = $("#customerCity");
    if (!field || !select || !addressInput) return;
    if (!buyerCheckoutIdentity || !buyerAddresses.length) {
      resetBuyerCheckoutAddresses();
      return;
    }
    field.hidden = checkoutMethod() === "pickup";
    const selected = buyerAddresses.find((address) => address.id === select.value);
    if (selected) {
      addressInput.value = selected.formattedAddress || "";
      addressInput.readOnly = true;
      if (cityInput) {
        cityInput.value = selected.city || "Сатпаев";
        cityInput.readOnly = true;
      }
      lastSavedAddressId = selected.id;
      renderBuyerCheckoutAddressPreview(selected);
      renderCheckoutSummary();
      return;
    }
    if (lastSavedAddressId) {
      addressInput.value = "";
      if (cityInput) cityInput.value = "Сатпаев";
    }
    addressInput.readOnly = false;
    if (cityInput) cityInput.readOnly = false;
    lastSavedAddressId = "";
    renderBuyerCheckoutAddressPreview(null);
    renderCheckoutSummary();
  }

  function renderBuyerCheckoutAddressOptions(preserveSelection = false) {
    const field = $("[data-saved-address-field]");
    const select = $("[data-saved-address]");
    if (!field || !select) return;
    if (!buyerCheckoutIdentity || !buyerAddresses.length) {
      resetBuyerCheckoutAddresses();
      return;
    }
    const previous = preserveSelection ? select.value : "";
    select.innerHTML = '<option value="">' + esc(t("Новый адрес")) + "</option>" + buyerAddresses.map((address) => {
      const label = address.label ? addressLabelText(address.label) + " — " : "";
      const marker = address.isDefault ? " — " + t("Основной") : "";
      return '<option value="' + esc(address.id) + '">' + esc(label + (address.formattedAddress || "") + marker) + "</option>";
    }).join("");
    const preferred = buyerAddresses.find((address) => address.isDefault) || buyerAddresses[0];
    const keepSelection = preserveSelection && (previous === "" || buyerAddresses.some((address) => address.id === previous));
    select.value = keepSelection ? previous : preferred.id;
    field.hidden = checkoutMethod() === "pickup";
    applySavedBuyerAddress();
  }

  async function loadBuyerCheckoutAddresses() {
    const field = $("[data-saved-address-field]");
    const select = $("[data-saved-address]");
    const buyer = window.NissoBuyer;
    if (!field || !select || !buyerCheckoutIdentity || !buyer || !buyer.api || typeof buyer.api.listAddresses !== "function") {
      resetBuyerCheckoutAddresses();
      return;
    }
    let list = [];
    try {
      const data = await buyer.api.listAddresses();
      list = Array.isArray(data.addresses) ? data.addresses : [];
    } catch (error) {
      list = [];
    }
    if (!buyerCheckoutIdentity || !list.length) {
      resetBuyerCheckoutAddresses();
      return;
    }
    buyerAddresses = list;
    renderBuyerCheckoutAddressOptions(false);
  }

  async function loadDeliverySlots(date) {
    const dateInput = $("#customerDeliveryDate");
    const slotSelect = $("#customerDeliverySlot");
    if (!dateInput || !slotSelect) return;
    try {
      const query = date ? "?date=" + encodeURIComponent(date) : "";
      const response = await fetch("/api/delivery-slots" + query, { headers: { Accept: "application/json" } });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        deliverySlotData = null;
        slotSelect.innerHTML = '<option value="">' + esc(t("Нет доступных интервалов")) + "</option>";
        slotSelect.disabled = true;
        renderCheckoutSummary();
        return;
      }
      deliverySlotData = data;
      if (data.minDate) dateInput.min = data.minDate;
      if (!date) dateInput.value = data.date || "";
      else dateInput.value = date;
      const slots = Array.isArray(data.slots) ? data.slots : [];
      slotSelect.innerHTML = slots.length
        ? slots.map((slot) => '<option value="' + esc(slot.start) + '" data-end="' + esc(slot.end) + '">' + esc(slot.label) + "</option>").join("")
        : '<option value="">' + esc(t("Нет доступных интервалов")) + "</option>";
      slotSelect.disabled = slots.length === 0;
      if (slots.length) slotSelect.value = slots[0].start;
    } catch (error) {
      deliverySlotData = null;
      if (slotSelect) {
        slotSelect.innerHTML = '<option value="">' + esc(t("Нет доступных интервалов")) + "</option>";
        slotSelect.disabled = true;
      }
    }
    renderCheckoutSummary();
  }

  async function openCheckout() {
    await refreshCheckoutState();
    if (checkoutEnabled !== true) {
      applyReadOnlyState();
      showToast(t(CHECKOUT_PAUSED_MESSAGE));
      return;
    }
    if (pricesUnconfirmed()) {
      showToast(t("Цены не подтверждены. Повторите загрузку каталога."));
      return;
    }
    if (!cart.length) {
      showToast(t("Сначала добавьте что-нибудь в корзину"));
      return;
    }
    if (checkoutOpening) return;
    checkoutOpening = true;
    try {
      clearCheckoutError();
      await loadBuyerCheckoutIdentity();
      await loadBuyerCheckoutAddresses();
      await loadDeliverySlots();
      hideToast();
      closeCart(false);
      lastFocusedElement = $("[data-open-cart]");
      checkoutSubmitting = false;
      setSubmitLoading(false);
      const modal = $("[data-checkout-modal]");
      updateDeliveryUI();
      renderCheckoutSummary();
      openModal(modal, "#customerName");
    } finally {
      checkoutOpening = false;
    }
  }

  function closeCheckout(returnToCart = true) {
    const modal = $("[data-checkout-modal]");
    if (!modal || !modal.classList.contains("is-open")) return;
    const hadCart = cart.length > 0;
    hidePriceChange();
    closeModal(modal);
    if (returnToCart && hadCart) {
      setTimeout(() => {
        if (!modal.classList.contains("is-open") && cart.length) openCart();
      }, 220);
    }
  }

  function updateDeliveryUI() {
    const method = checkoutMethod();
    $("[data-address-field]").hidden = method === "pickup";
    $("[data-city-field]").hidden = method === "pickup";
    $("[data-delivery-date-field]").hidden = method === "pickup";
    $("[data-delivery-slot-field]").hidden = method === "pickup";
    const savedField = $("[data-saved-address-field]");
    if (savedField) savedField.hidden = method === "pickup" || !buyerCheckoutIdentity || !buyerAddresses.length;
    $("[data-pickup-note]").hidden = method !== "pickup";
    const addressInput = $("#customerAddress");
    const cityInput = $("#customerCity");
    const dateInput = $("#customerDeliveryDate");
    const slotSelect = $("#customerDeliverySlot");
    addressInput.required = method === "delivery";
    if (cityInput) cityInput.required = method === "delivery";
    if (dateInput) dateInput.required = method === "delivery";
    if (slotSelect) slotSelect.required = method === "delivery";
    if (method === "pickup") {
      clearError("address");
      clearError("city");
      clearError("deliveryDate");
      clearError("deliverySlot");
    }
    renderCheckoutSummary();
  }

  function setError(field, message) {
    const input = $('#customer' + field.charAt(0).toUpperCase() + field.slice(1));
    const error = $('[data-error-for="' + field + '"]');
    if (input) {
      input.closest(".field").classList.add("has-error");
      input.setAttribute("aria-invalid", "true");
    }
    if (error) {
      error.textContent = message;
      error.hidden = false;
    }
  }

  function clearError(field) {
    const input = $('#customer' + field.charAt(0).toUpperCase() + field.slice(1));
    const error = $('[data-error-for="' + field + '"]');
    if (input) {
      input.closest(".field").classList.remove("has-error");
      input.removeAttribute("aria-invalid");
    }
    if (error) error.hidden = true;
  }

  function hideUnavailableItems() {
    const box = $("[data-checkout-unavailable]");
    if (!box) return;
    box.innerHTML = "";
    box.hidden = true;
    delete box.dataset.unavailableIds;
  }

  function hidePriceChange() {
    const box = $("[data-checkout-price-change]");
    pendingPriceQuote = null;
    if (!box) return;
    box.innerHTML = "";
    box.hidden = true;
  }

  function priceChangeLineHtml(item) {
    const useKz = Boolean(I18n && I18n.lang === "kz");
    const name = esc((useKz && item.nameKz) ? item.nameKz : (item.name || item.sku || t("Товар")));
    const labels = [];
    if (item.sizeLabel && item.sizeLabel !== item.packageLabel) labels.push(t("Размер") + ": " + item.sizeLabel);
    if (item.packageLabel) labels.push(t("Фасовка") + ": " + item.packageLabel);
    if (item.unitLabel && item.unitLabel !== item.packageLabel && item.unitLabel !== item.sizeLabel) {
      labels.push(t("Единица продажи") + ": " + item.unitLabel);
    }
    const previous = Number(item.previousUnitPriceMinor || 0) / 100;
    const current = Number(item.currentUnitPriceMinor || 0) / 100;
    const qty = Number(item.quantity) || 0;
    return '<li data-price-change-variant="' + esc(item.variantId || "") + '">' +
      "<strong>" + name + "</strong>" +
      (labels.length ? '<span class="price-change-labels">' + esc(labels.join(" · ")) + "</span>" : "") +
      '<span class="price-change-values">' + esc(t("Старая цена")) + ": " + money(previous) + " → " +
        esc(t("Новая цена")) + ": " + money(current) + " × " + qty + "</span>" +
      "</li>";
  }

  function showPriceChange(quote) {
    const box = $("[data-checkout-price-change]");
    if (!box || !quote || !Array.isArray(quote.items)) return;
    const error = $("[data-checkout-error]");
    if (error) {
      error.textContent = "";
      error.hidden = true;
    }
    hideUnavailableItems();
    pendingPriceQuote = quote;
    const subtotal = Number(quote.currentSubtotalMinor || 0) / 100;
    const delivery = Number(quote.currentDeliveryMinor || 0) / 100;
    const total = Number(quote.currentTotalMinor || 0) / 100;
    box.innerHTML =
      "<p><strong>" + esc(t("Цена изменилась. Проверьте новые цены.")) + "</strong></p>" +
      "<ul>" + quote.items.map(priceChangeLineHtml).join("") + "</ul>" +
      '<div class="price-change-totals">' +
        "<div><span>" + esc(t("Товары")) + "</span><b>" + money(subtotal) + "</b></div>" +
        "<div><span>" + esc(t("Доставка")) + "</span><b>" + (delivery === 0 ? esc(t("Бесплатно")) : money(delivery)) + "</b></div>" +
        '<div class="price-change-total"><span>' + esc(t("Итого")) + "</span><b>" + money(total) + "</b></div>" +
      "</div>" +
      '<div class="price-change-actions">' +
        '<button class="btn btn-dark btn-sm" type="button" data-confirm-price>' + esc(t("Подтвердить новую стоимость")) + "</button>" +
        '<button class="btn btn-ghost btn-sm" type="button" data-cancel-price>' + esc(t("Отмена")) + "</button>" +
      "</div>";
    box.hidden = false;
  }

  function clearCheckoutError() {
    const error = $("[data-checkout-error]");
    if (!error) return;
    error.textContent = "";
    error.hidden = true;
    hideUnavailableItems();
    hidePriceChange();
  }

  function showCheckoutError(message) {
    const error = $("[data-checkout-error]");
    if (!error) return;
    hideUnavailableItems();
    hidePriceChange();
    if (!message) {
      clearCheckoutError();
      return;
    }
    error.textContent = message;
    error.hidden = false;
  }

  function unavailableReasonLabel(reason) {
    const labels = {
      PRODUCT_INACTIVE: t("Товар снят с продажи"),
      PRODUCT_UNAVAILABLE: t("Товар недоступен"),
      CATEGORY_INACTIVE: t("Категория товара недоступна"),
      VARIANT_INACTIVE: t("Вариант товара недоступен"),
      VARIANT_UNAVAILABLE: t("Вариант товара недоступен"),
      VARIANT_PRODUCT_MISMATCH: t("Вариант не относится к товару"),
      VARIANT_PRICE_MISSING: t("Цена варианта не указана"),
      QUANTITY_INVALID: t("Некорректное количество"),
      INSUFFICIENT_STOCK: t("Недостаточно на складе"),
      INVENTORY_NOT_CONFIGURED: t("Остаток не настроен")
    };
    return labels[reason] || t("Товар недоступен");
  }

  function unavailableItemText(item) {
    const useKz = Boolean(I18n && I18n.lang === "kz");
    const name = esc((useKz && item.nameKz) ? item.nameKz : (item.name || item.sku || t("Товар")));
    const labels = [];
    const packageLabel = item.packageLabel || "";
    if (item.sizeLabel && item.sizeLabel !== packageLabel) labels.push(t("Размер") + ": " + item.sizeLabel);
    if (packageLabel) labels.push(t("Фасовка") + ": " + packageLabel);
    if (item.unitLabel && item.unitLabel !== packageLabel && item.unitLabel !== item.sizeLabel) {
      labels.push(t("Единица продажи") + ": " + item.unitLabel);
    }
    if (item.sku) labels.push("SKU: " + item.sku);
    const reason = esc(unavailableReasonLabel(item.reason));
    const suffix = labels.length ? " (" + esc(labels.join(" · ")) + ")" : "";
    if (item.reason === "INSUFFICIENT_STOCK" && item.available !== undefined && item.requested !== undefined) {
      return name + suffix + " — " + reason + " (" + esc(t("Доступно")) + ": " + esc(String(item.available)) + ", " +
        esc(t("Запрошено")) + ": " + esc(String(item.requested)) + ")";
    }
    return name + suffix + " — " + reason;
  }

  function showUnavailableCartError(items, code) {
    const error = $("[data-checkout-error]");
    const box = $("[data-checkout-unavailable]");
    if (!error) return;
    hidePriceChange();
    const list = Array.isArray(items) ? items.filter((item) => item && (item.variantId || item.productId)) : [];
    const variantIds = [...new Set(list.map((item) => String(item.variantId || "")).filter(Boolean))];
    error.textContent = code === "INSUFFICIENT_STOCK"
      ? t("Недостаточно товара на складе. Уменьшите количество или удалите недоступные товары.")
      : t("Некоторые товары из корзины больше недоступны. Удалите их, чтобы продолжить.");
    error.hidden = false;
    if (!box) return;
    box.innerHTML = list.length
      ? '<ul>' + list.map((item) => '<li data-unavailable-variant="' + esc(item.variantId || "") + '">' + unavailableItemText(item) + "</li>").join("") + "</ul>" +
        (variantIds.length
          ? '<button class="btn btn-ghost btn-sm" type="button" data-remove-unavailable>' + esc(t("Удалить недоступные товары")) + "</button>"
          : "")
      : "";
    box.dataset.unavailableIds = JSON.stringify(variantIds);
    box.hidden = !list.length;
  }

  async function removeUnavailableItems(ids) {
    if (!OrderStore || !ids.length) return;
    try {
      const idSet = new Set(ids.map(String));
      const updated = await OrderStore.mutateCart((current) =>
        current.filter((item) => !idSet.has(String(item.variantId || "")))
      );
      cart = updated;
      lastCartSnapshot = null;
      updateCartUI();
      clearCheckoutError();
      showToast(t("Недоступные товары удалены из корзины"));
      if (!cart.length) closeCheckout(false);
    } catch (error) {
      console.error(error);
      showToast(t("Не удалось удалить недоступные товары. Попробуйте ещё раз."));
    }
  }

  function validateCheckout() {
    const name = $("#customerName").value.trim();
    const phone = $("#customerPhone").value.trim();
    const city = $("#customerCity").value.trim();
    const address = $("#customerAddress").value.trim();
    const deliveryDate = $("#customerDeliveryDate").value;
    const deliverySlot = $("#customerDeliverySlot");
    const deliveryWindowStart = deliverySlot && !deliverySlot.disabled ? deliverySlot.value : "";
    const deliveryWindowEnd = deliverySlot && deliverySlot.selectedOptions[0] ? (deliverySlot.selectedOptions[0].dataset.end || "") : "";
    const method = checkoutMethod();
    let firstInvalid = null;

    ["name", "phone", "city", "address", "deliveryDate", "deliverySlot"].forEach(clearError);

    if (name.length < 2) {
      setError("name", t("Укажите имя"));
      firstInvalid = firstInvalid || $("#customerName");
    }
    if (onlyDigits(phone).length < 10 || onlyDigits(phone).length > 15) {
      setError("phone", t("Введите телефон в формате +7 700 000 00 00"));
      firstInvalid = firstInvalid || $("#customerPhone");
    }
    if (method === "delivery" && !city) {
      setError("city", t("Укажите город"));
      firstInvalid = firstInvalid || $("#customerCity");
    } else if (method === "delivery" && !isSatpayevCity(city)) {
      setError("city", t("Доставка доступна только по городу Сатпаев"));
      firstInvalid = firstInvalid || $("#customerCity");
    }
    if (method === "delivery" && address.length < 5) {
      setError("address", t("Укажите улицу, дом и квартиру"));
      firstInvalid = firstInvalid || $("#customerAddress");
    }
    if (method === "delivery" && !deliveryDate) {
      setError("deliveryDate", t("Укажите дату доставки"));
      firstInvalid = firstInvalid || $("#customerDeliveryDate");
    }
    if (method === "delivery" && !deliveryWindowStart) {
      setError("deliverySlot", t("Выберите интервал доставки"));
      firstInvalid = firstInvalid || $("#customerDeliverySlot");
    }
    if (firstInvalid) {
      firstInvalid.focus();
      return null;
    }

    return { name, phone, city, address, method, deliveryDate, deliveryWindowStart, deliveryWindowEnd };
  }

  function makeOrderId() {
    const now = new Date();
    const date = String(now.getFullYear()).slice(2) + String(now.getMonth() + 1).padStart(2, "0") + String(now.getDate()).padStart(2, "0");
    const existing = readStorage(cfg.storage.orders, []);
    let id;
    do {
      id = "MS-" + date + "-" + String(Math.floor(100 + Math.random() * 900));
    } while (Array.isArray(existing) && existing.some((order) => order.id === id));
    return id;
  }

  function orderDisplayNumber(order) {
    return order && (order.number || order.id) || "—";
  }

  function formatDeliveryWindow(order) {
    if (!order || !order.deliveryWindowStart) return "";
    const start = new Date(order.deliveryWindowStart);
    const end = new Date(order.deliveryWindowEnd || order.deliveryWindowStart);
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return "";
    const locale = I18n && typeof I18n.dateLocale === "function" ? I18n.dateLocale() : "ru-RU";
    const date = new Intl.DateTimeFormat(locale, {
      timeZone: "Asia/Almaty", day: "2-digit", month: "2-digit", year: "numeric"
    }).format(start);
    const time = new Intl.DateTimeFormat(locale, {
      timeZone: "Asia/Almaty", hour: "2-digit", minute: "2-digit", hourCycle: "h23"
    });
    return date + ", " + time.format(start) + "–" + time.format(end);
  }

  function buildOrderMessage(order) {
    const lines = [];
    lines.push(t("Новый заказ") + " " + cfg.name);
    lines.push("№ " + orderDisplayNumber(order));
    lines.push(order.dateLabel);
    lines.push("");
    lines.push(t("Состав заказа") + ":");
    order.items.forEach((item, index) => {
      lines.push(
        (index + 1) + ". " + ((I18n && I18n.lang === "kz" && item.nameKz) ? item.nameKz : item.name) +
        (item.size ? " — " + item.size : "") +
        (item.unit ? " — " + ((I18n && I18n.lang === "kz" && item.unitKz) ? item.unitKz : item.unit) : "") +
        " × " + item.qty + " — " + money(item.price * item.qty)
      );
    });
    lines.push("");
    lines.push(t("Товары") + ": " + money(order.subtotal));
    lines.push(t("Доставка") + ": " + (order.delivery === 0 ? t("бесплатно") : money(order.delivery)));
    lines.push(t("Итого") + ": " + money(order.total));
    lines.push("");
    lines.push(t("Клиент") + ": " + order.customer.name);
    lines.push(t("Телефон") + ": " + order.customer.phone);
    lines.push(t("Получение") + ": " + (order.customer.method === "pickup" ? t("самовывоз") : t("доставка")));
    if (order.customer.method === "pickup") {
      lines.push(t("Адрес") + ": " + cfg.pickupAddress);
    } else {
      lines.push(t("Адрес") + ": " + order.customer.address);
      if (order.deliveryWindowStart) {
        lines.push(t("Интервал доставки") + ": " + formatDeliveryWindow(order));
      }
    }
    lines.push(t("Оплата") + ": " + t(order.customer.payment));
    if (order.customer.comment) lines.push(t("Комментарий") + ": " + order.customer.comment);
    lines.push("");
    lines.push(t("Отправлено с сайта") + " " + cfg.name);
    return lines.join("\n");
  }

  function setSubmitLoading(loading) {
    const button = $("[data-submit-order]");
    if (!button) return;
    button.disabled = loading || checkoutEnabled !== true;
    button.setAttribute("aria-busy", loading ? "true" : "false");
    if (button.disabled) button.setAttribute("aria-disabled", "true");
    else button.removeAttribute("aria-disabled");
    const label = $("[data-submit-label]", button);
    if (label) label.textContent = loading ? t("Подготавливаем заказ...") : t("Отправить заказ в WhatsApp");
  }

  function setupCheckout() {
    const form = $("#checkoutForm");
    $$('input[name="method"]', form).forEach((input) => input.addEventListener("change", updateDeliveryUI));
    const savedAddress = $("[data-saved-address]");
    if (savedAddress) savedAddress.addEventListener("change", applySavedBuyerAddress);
    const deliveryDate = $("#customerDeliveryDate");
    if (deliveryDate) deliveryDate.addEventListener("change", () => loadDeliverySlots(deliveryDate.value));
    const deliverySlot = $("#customerDeliverySlot");
    if (deliverySlot) deliverySlot.addEventListener("change", renderCheckoutSummary);
    ["name", "phone", "city", "address"].forEach((field) => {
      const input = $("#customer" + field.charAt(0).toUpperCase() + field.slice(1));
      input.addEventListener("input", () => {
        clearError(field);
        if (field === "city" || field === "address") renderCheckoutSummary();
      });
    });

    $$("[data-close-checkout]").forEach((el) => el.addEventListener("click", () => closeCheckout()));

    async function submitCheckout(options = {}) {
      if (checkoutSubmitting) return;
      if (checkoutEnabled !== true) {
        applyReadOnlyState();
        showToast(t(CHECKOUT_PAUSED_MESSAGE));
        return;
      }
      if (pricesUnconfirmed()) {
        showToast(t("Цены не подтверждены. Повторите загрузку каталога."));
        return;
      }
      const quote = options.quote && Array.isArray(options.quote.items) ? options.quote : null;
      clearCheckoutError();
      const customer = validateCheckout();
      if (!customer) return;

      checkoutSubmitting = true;
      setSubmitLoading(true);
      let succeeded = false;
      let savedOrder = null;
      try {
        const currentCart = OrderStore ? OrderStore.readCart() : cart.map((line) => ({ ...line }));
        const items = currentCart.map((line) => {
          const product = getProduct(line.id);
          return product ? checkoutLineItem(product, line) : null;
        }).filter(Boolean);
        const subtotal = items.reduce((sum, item) => sum + Number(item.price) * Number(item.qty), 0);
        const delivery = deliveryForAmount(customer.method, subtotal);
        const paymentInput = $('input[name="payment"]:checked', form);
        const payment = paymentInput ? paymentInput.value : "Наличные";
        const comment = $("#customerComment").value.trim();
        const now = new Date();

        const order = {
          id: makeOrderId(),
          createdAt: now.toISOString(),
          dateLabel: now.toLocaleString(I18n && I18n.dateLocale ? I18n.dateLocale() : "ru-RU", {
            day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit"
          }),
          items,
          subtotal,
          delivery,
          total: subtotal + delivery,
          ...(customer.method === "pickup" ? {} : {
            deliveryDate: customer.deliveryDate || "",
            deliveryWindowStart: customer.deliveryWindowStart || "",
            deliveryWindowEnd: customer.deliveryWindowEnd || ""
          }),
          customer: {
            name: customer.name,
            phone: customer.phone,
            method: customer.method,
            city: customer.city,
            address: customer.method === "pickup"
              ? cfg.pickupAddress
              : (customer.city && !customer.address.toLowerCase().includes(customer.city.toLowerCase())
                ? customer.city + ", " + customer.address
                : customer.address),
            payment,
            comment
          }
        };
        order.message = buildOrderMessage(order);

        const payload = {
          cart: currentCart,
          items,
          delivery,
          total: order.total,
          order,
          ...(quote ? { confirmPrice: true, expectedTotalMinor: Number(quote.currentTotalMinor) } : {})
        };
        const result = await OrderStore.prepareOrder(payload);

        if (result.conflict) {
          cart = OrderStore ? OrderStore.readCart() : result.cart;
          lastCartSnapshot = null;
          updateCartUI();
          showToast(t("Корзина изменилась в другой вкладке. Проверьте её и повторите оформление."));
          return;
        }

        savedOrder = result.order;
        if (window.NissoServerCart && OrderStore) {
          cart = OrderStore.readCart();
          lastCartSnapshot = null;
          updateCartUI();
        }
        hideToast();
        closeModal($("[data-checkout-modal]"));
        showSuccess(savedOrder, savedOrder.message || buildOrderMessage(savedOrder));
        try {
          const popup = window.open(waLink(savedOrder.message || buildOrderMessage(savedOrder)), "_blank");
          if (popup) {
            try { popup.opener = null; } catch (error) { /* cross-origin */ }
          } else {
            showToast(t("WhatsApp не открылся. Используйте кнопку в окне заказа."));
          }
        } catch (error) {
          showToast(t("WhatsApp не открылся. Используйте кнопку в окне заказа."));
        }
        succeeded = true;
      } catch (error) {
        console.error(error);
        if (error && error.code === "STATE_LOCK_UNAVAILABLE") {
          reportStateError(error);
        } else if (error && error.code === "PRICE_CHANGED" && error.quote) {
          showPriceChange(error.quote);
        } else if (error && error.code === "ORDER_TOTAL_MISMATCH") {
          cart = OrderStore ? OrderStore.readCart() : cart;
          lastCartSnapshot = null;
          updateCartUI();
          hidePriceChange();
          showCheckoutError(t("Сумма заказа изменилась. Корзина обновлена — проверьте состав и повторите оформление."));
          showToast(t("Сумма заказа изменилась. Проверьте корзину."));
        } else if (error && (error.code === "CART_ITEMS_UNAVAILABLE" || error.code === "INSUFFICIENT_STOCK")) {
          showUnavailableCartError(error.unavailableItems || [], error.code);
        } else if (error && error.code === "CHECKOUT_PAUSED") {
          checkoutEnabled = false;
          applyReadOnlyState();
          closeCheckout(false);
          showToast(t(CHECKOUT_PAUSED_MESSAGE));
        } else if (savedOrder) {
          try {
            showSuccess(savedOrder, savedOrder.message || buildOrderMessage(savedOrder));
            showToast(t("Заказ сохранён. Можно повторить открытие WhatsApp."));
            succeeded = true;
          } catch (uiError) {
            console.error(uiError);
            showToast(t("Заказ сохранён. Откройте «Заказы», чтобы продолжить."));
          }
        } else {
          const message = t("Не удалось подготовить заказ. Попробуйте ещё раз.");
          showCheckoutError(message);
          showToast(message);
        }
      } finally {
        if (!succeeded) {
          checkoutSubmitting = false;
          setSubmitLoading(false);
        }
      }
    }

    form.addEventListener("click", async (event) => {
      const confirmPrice = event.target.closest("[data-confirm-price]");
      if (confirmPrice) {
        const quote = pendingPriceQuote;
        if (!quote || checkoutSubmitting) return;
        confirmPrice.disabled = true;
        await submitCheckout({ quote });
        return;
      }
      const cancelPrice = event.target.closest("[data-cancel-price]");
      if (cancelPrice) {
        hidePriceChange();
        return;
      }
      const remove = event.target.closest("[data-remove-unavailable]");
      if (!remove) return;
      const box = remove.closest("[data-checkout-unavailable]");
      if (!box) return;
      let ids = [];
      try { ids = JSON.parse(box.dataset.unavailableIds || "[]"); } catch { ids = []; }
      remove.disabled = true;
      await removeUnavailableItems(ids.map(String));
    });

    form.addEventListener("submit", (event) => {
      event.preventDefault();
      submitCheckout();
    });

    updateDeliveryUI();
  }

  function showSuccess(order, message) {
    hidePriceChange();
    $("[data-success-id]").textContent = orderDisplayNumber(order);
    $("[data-success-total]").textContent = money(order.total);
    const method = order.customer && order.customer.method === "pickup" ? t("Самовывоз") : t("Доставка");
    const methodEl = $("[data-success-method]");
    if (methodEl) methodEl.textContent = method;
    const orderLink = $("[data-success-order-link]");
    if (orderLink) {
      orderLink.href = order.serverId
        ? "order.html?id=" + encodeURIComponent(order.serverId)
        : "orders.html";
    }
    $("[data-success-wa]").href = waLink(message);
    $("[data-copy-order]").dataset.orderMessage = message;
    const state = $("[data-success-state]");
    if (state) state.textContent = t("Подготовлен");
    $$("[data-confirm-order]").forEach((el) => { el.dataset.orderId = order.id; });
    const modal = $("[data-success-modal]");
    openModal(modal, "[data-success-wa]");
    lastFocusedElement = $("[data-open-cart]");
  }

  async function confirmOrderSent(orderId) {
    if (!orderId || !OrderStore) return;
    try {
      const result = await OrderStore.confirmPreparedOrder(orderId);
      if (!result || !result.order) return;
      if (!result.changed) {
        if (result.order.status === "customer_confirmed") {
          closeModal($("[data-success-modal]"));
          showToast(t("Вы уже отметили отправку этого заказа"));
        }
        return;
      }
      cart = result.cart;
      lastCartSnapshot = null;
      updateCartUI();
      closeModal($("[data-success-modal]"));
      if (result.cleanupPending) {
        showToast(t("Заказ отмечен как отправленный, но завершающая очистка не удалась. Восстановление будет повторено."));
        setupStateAvailability();
      } else {
        showToast(t("Отметили, что вы отправили заказ в WhatsApp"));
      }
    } catch (error) {
      reportStateError(error);
    }
  }

  function setupSuccess() {
    const modal = $("[data-success-modal]");
    $$("[data-close-success]").forEach((el) => el.addEventListener("click", () => closeModal(modal)));
    $$("[data-confirm-order]").forEach((el) => el.addEventListener("click", () => confirmOrderSent(el.dataset.orderId)));
    $("[data-copy-order]").addEventListener("click", async (event) => {
      const message = event.currentTarget.dataset.orderMessage || "";
      if (!message) return;
      try {
        await navigator.clipboard.writeText(message);
        showToast(t("Текст заказа скопирован"));
      } catch (error) {
        const area = document.createElement("textarea");
        area.value = message;
        area.style.position = "fixed";
        area.style.opacity = "0";
        document.body.appendChild(area);
        area.select();
        document.execCommand("copy");
        area.remove();
        showToast(t("Текст заказа скопирован"));
      }
    });
  }

  /* ---------- Модальные окна ---------- */
  function openModal(modal, focusSelector) {
    if (!modal) return;
    lastFocusedElement = document.activeElement;
    modal.classList.add("is-open");
    modal.setAttribute("aria-hidden", "false");
    syncBodyLock();
    setTimeout(() => {
      if (!modal.classList.contains("is-open")) return;
      if (modal.contains(document.activeElement)) return;
      const target = focusSelector ? $(focusSelector, modal) : $(".modal-close", modal);
      if (target) target.focus({ preventScroll: true });
    }, 70);
  }

  function closeModal(modal) {
    if (!modal || !modal.classList.contains("is-open")) return;
    modal.classList.remove("is-open");
    modal.setAttribute("aria-hidden", "true");
    syncBodyLock();
    const active = document.activeElement;
    if (active && modal.contains(active)) active.blur();
    if (lastFocusedElement && document.contains(lastFocusedElement)) {
      lastFocusedElement.focus({ preventScroll: true });
    }
  }

  function anyOverlayOpen() {
    return Boolean(
      $(".modal.is-open") ||
      $("[data-cart-drawer].is-open") ||
      $("[data-mobile-menu].is-open")
    );
  }

  function syncBodyLock() {
    document.body.classList.toggle("has-dialog", anyOverlayOpen());
  }

  function closeTopOverlay() {
    const success = $("[data-success-modal]");
    const checkout = $("[data-checkout-modal]");
    const product = $("[data-product-modal]");
    const menu = $("[data-mobile-menu]");
    const cartDrawer = $("[data-cart-drawer]");

    if (success.classList.contains("is-open")) return closeModal(success);
    if (checkout.classList.contains("is-open")) return closeCheckout();
    if (product.classList.contains("is-open")) return closeModal(product);
    if (menu.classList.contains("is-open")) return closeMenu();
    if (cartDrawer.classList.contains("is-open")) return closeCart();
  }

  function trapFocus(event) {
    if (event.key !== "Tab") return;
    const candidates = $$(".modal.is-open, .cart-drawer.is-open, .mobile-menu.is-open");
    const dialog = candidates[candidates.length - 1];
    if (!dialog) return;
    const focusable = $$(
      'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
      dialog
    ).filter((el) => el.offsetParent !== null);
    if (!focusable.length) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  /* ---------- Мобильное меню ---------- */
  function openMenu() {
    lastFocusedElement = document.activeElement;
    const menu = $("[data-mobile-menu]");
    menu.classList.add("is-open");
    menu.setAttribute("aria-hidden", "false");
    syncBodyLock();
    setTimeout(() => $("[data-close-menu]", menu).focus({ preventScroll: true }), 80);
  }

  function closeMenu() {
    const menu = $("[data-mobile-menu]");
    menu.classList.remove("is-open");
    menu.setAttribute("aria-hidden", "true");
    syncBodyLock();
    if (lastFocusedElement && document.contains(lastFocusedElement)) {
      lastFocusedElement.focus({ preventScroll: true });
    }
  }

  function setupMenu() {
    $("[data-open-menu]").addEventListener("click", openMenu);
    $$("[data-close-menu]").forEach((el) => el.addEventListener("click", (event) => {
      if (el.tagName === "A") {
        event.preventDefault();
        const target = el.getAttribute("href");
        closeMenu();
        if (target && target.startsWith("#")) {
          setTimeout(() => {
            const section = document.querySelector(target);
            if (section) section.scrollIntoView({ behavior: "smooth", block: "start" });
          }, 60);
        } else if (target) {
          window.location.href = target;
        }
      } else {
        closeMenu();
      }
    }));
  }

  /* ---------- Тост ---------- */
  let toastTimer;
  function showToast(message) {
    const toast = $("[data-toast]");
    $("[data-toast-text]").textContent = t(message);
    toast.classList.add("is-visible");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.remove("is-visible"), 2800);
  }

  function hideToast() {
    const toast = $("[data-toast]");
    if (toast) toast.classList.remove("is-visible");
    clearTimeout(toastTimer);
  }

  /* ---------- Вспомогательные ---------- */
  function plural(number, forms) {
    const n = Math.abs(number) % 100;
    const n1 = n % 10;
    if (n > 10 && n < 20) return forms[2];
    if (n1 > 1 && n1 < 5) return forms[1];
    if (n1 === 1) return forms[0];
    return forms[2];
  }

  function setupReveal() {
    const elements = $$(".section-head, .how-card, .about-photo, .about-copy, .delivery-card, .insta-copy, .insta-tiles");
    if (!elements.length || !("IntersectionObserver" in window)) return;
    elements.forEach((el) => el.classList.add("reveal"));
    const observer = new IntersectionObserver((entries) => {
      entries.forEach((entry) => {
        if (entry.isIntersecting) {
          entry.target.classList.add("is-visible");
          observer.unobserve(entry.target);
        }
      });
    }, { threshold: 0.12, rootMargin: "0px 0px -40px 0px" });
    elements.forEach((el) => observer.observe(el));
  }

  window.addEventListener("pageshow", syncBodyLock);
  window.addEventListener("hashchange", syncBodyLock);

  function setupHeader() {
    const header = $("#siteHeader");
    const onScroll = () => header.classList.toggle("is-scrolled", window.scrollY > 12);
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });

    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape") closeTopOverlay();
      trapFocus(event);
    });
  }

  function setupCrossTabSync() {
    window.addEventListener("storage", (event) => {
      if (event.key === "nissomarket_pending_confirmation_v1") {
        refreshStateGuard().catch((error) => reportStateError(error));
        return;
      }
      if (event.key === cfg.storage.cart) {
        try {
          cart = JSON.parse(event.newValue) || [];
          updateCartUI();
        } catch (error) {
          /* ignore */
        }
      }
    });
  }

  document.addEventListener("nisso:langchange", () => {
    renderCategoryOptions();
    renderHeroProduct();
    renderProducts();
    updateCartUI();
    refreshProductModalText();
    if ($("[data-checkout-modal]").classList.contains("is-open")) {
      updateDeliveryUI();
      if (buyerAddresses.length) renderBuyerCheckoutAddressOptions(true);
      renderCheckoutSummary();
    }
  });

  window.NissoCategories = {
    get: () => (categoryLoadState === "ready" ? CATEGORIES : null),
    load: loadCategoriesFromApi
  };

  window.NissoStore = {
    openProduct,
    addToCart,
    hasValidDiscount,
    discountPercent,
    renderProductCard: productCard,
    syncProductCards: syncCardQuantities,
    getProducts: () => PRODUCTS,
    isSearchReady: () => productLoadSource === "api" && productLoadState === "ready",
    getSearchProducts: () => (productLoadSource === "api" && productLoadState === "ready" ? PRODUCTS : []),
    getCart: () => cart.map((line) => ({ ...line })),
    getCartLine,
    setLineQty,
    productNeedsChoice,
    quickAddVariant,
    getCatalogFilters,
    setCatalogFilters
  };

  /* ---------- Старт ---------- */
  document.addEventListener("DOMContentLoaded", async () => {
    const openCartRequested = new URLSearchParams(window.location.search).get("openCart") === "1";
    const checkoutStateLoad = refreshCheckoutState();
    window.addEventListener("pageshow", () => { void refreshCheckoutState(); });
    setupStateAvailability();
    if (OrderStore) {
      try {
        const migration = await OrderStore.migrateLegacyState();
        if (!migration.migrated && (migration.reason === "CART_INVALID" || migration.reason === "REVISION_INVALID")) {
          stateRecoveryError = { code: "CART_REVISION_INVALID" };
        }
      } catch (error) {
        stateRecoveryError = error;
      }
      try {
        const recovered = await OrderStore.recoverPending();
        if (recovered) cart = OrderStore.readCart();
      } catch (error) {
        stateRecoveryError = error;
      }
      if (OrderStore.readCart().length && !OrderStore.readCartRevisionState().valid) {
        stateRecoveryError = { code: "CART_REVISION_INVALID" };
      }
      setupStateAvailability();
    }
    await loadCategoriesFromApi();
    readCatalogUrlParams();
    renderCategoryOptions();
    beginCatalogLoading();
    await loadProductsFromApi();
    renderHeroProduct();
    setupConfigLinks();
    if (window.NissoI18n) window.NissoI18n.apply();
    setupCatalog();
    setupCart();
    setupProductModal();
    setupCheckout();
    setupSuccess();
    setupMenu();
    setupHeader();
    setupReveal();
    setupImageFallbacks();
    setupCrossTabSync();
    await checkoutStateLoad;
    if (openCartRequested && cart.length) {
      setTimeout(openCart, 250);
    }

    if (onlyDigits(cfg.whatsapp).length < 10) {
      console.warn("Проверьте номер WhatsApp в js/config.js — он должен быть в международном формате, только цифры.");
    }
    document.documentElement.dataset.nissoStoreReady = "1";
    window.dispatchEvent(new CustomEvent("nisso:store-ready"));
  });
})();
