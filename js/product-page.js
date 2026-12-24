/* ============================================================
   Phase 25.1–25.2 — Product Detail Page
   Loads the public product API and reuses the shared cart/checkout.
   ============================================================ */
(function () {
  "use strict";

  const I18n = window.NissoI18n;
  const cfg = window.STORE_CONFIG || {};
  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));
  const t = (value) => (I18n && typeof I18n.t === "function" ? I18n.t(value) : String(value || ""));
  const esc = (value) => String(value == null ? "" : value).replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#039;"
  }[char]));
  const money = (value) => Number(value || 0).toLocaleString("ru-RU").replace(/\s/g, " ") + " " + (cfg.currency || "₸");

  const root = $("[data-pdp]");
  if (!root) return;

  const productId = new URLSearchParams(window.location.search).get("id") || "";
  const state = {
    products: [],
    product: null,
    err: null,
    notFound: false,
    selectedQty: 1,
    inCart: false,
    cartReady: false,
    busy: false,
    selectedVariantId: null,
    requestId: 0,
    relatedBusy: new Set(),
    galleryImages: [],
    galleryIndex: 0,
    galleryFailed: new Set()
  };

  const productPanel = $("[data-pdp-product]", root);
  const loadingPanel = $("[data-pdp-loading]", root);
  const notFoundPanel = $("[data-pdp-not-found]", root);
  const errorPanel = $("[data-pdp-error]", root);

  function hasValidDiscount(product) {
    const price = Number(product && product.price);
    const oldPrice = Number(product && product.oldPrice);
    return Number.isFinite(price) && price >= 0 && Number.isFinite(oldPrice) && oldPrice > 0 && oldPrice > price;
  }

  function discountPercent(product) {
    if (!hasValidDiscount(product)) return 0;
    const price = Number(product.price);
    const oldPrice = Number(product.oldPrice);
    const percent = Math.round(((oldPrice - price) / oldPrice) * 100);
    return percent > 0 ? percent : 0;
  }

  function displayName(product) {
    return I18n && typeof I18n.productName === "function" ? I18n.productName(product) : (product.name || "");
  }

  function displayDescription(product) {
    return I18n && typeof I18n.productDescription === "function" ? I18n.productDescription(product) : (product.description || "");
  }

  function displayDetails(product) {
    return I18n && typeof I18n.productDetails === "function" ? I18n.productDetails(product) : (product.details || []);
  }

  function displayPackage(product) {
    return I18n && typeof I18n.productPackage === "function" ? I18n.productPackage(product) : (product.color || "");
  }

  function displaySaleUnit(product) {
    return I18n && typeof I18n.productUnit === "function" ? I18n.productUnit(product) : (product.unitLabel || product.color || "");
  }

  function displayCategory(product) {
    if (I18n && typeof I18n.isKz === "function" && I18n.isKz()) {
      return product.categoryKz || (typeof I18n.categoryName === "function" ? I18n.categoryName(product.category) : product.category) || "";
    }
    return I18n && typeof I18n.categoryName === "function" ? I18n.categoryName(product.category) : (product.category || "");
  }

  function displayBadge(product) {
    return I18n && typeof I18n.productBadge === "function" ? I18n.productBadge(product) : (product.badge || "");
  }

  function activeVariants(product) {
    return (Array.isArray(product && product.variants) ? product.variants : [])
      .filter((variant) => variant && variant.id && variant.isActive !== false);
  }

  function variantDisplayProduct(product, variant) {
    if (!variant) return product;
    return {
      ...product,
      price: variant.price == null ? product.price : variant.price,
      oldPrice: variant.oldPrice === undefined ? product.oldPrice : variant.oldPrice,
      color: variant.sizeLabel || product.color || "",
      unitLabel: variant.unitLabel || product.unitLabel || ""
    };
  }

  function variantOptionLabels(variants) {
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

  function initializeVariantSelection(product) {
    const variants = activeVariants(product);
    const selected = variants.find((variant) => variant.isDefault) || variants[0] || null;
    state.selectedVariantId = selected ? selected.id : null;
  }

  function selectedVariantFor(product) {
    const variants = activeVariants(product);
    const selected = variants.find((variant) => variant.id === state.selectedVariantId) ||
      variants.find((variant) => variant.isDefault) ||
      variants[0] ||
      null;
    if (selected && state.selectedVariantId !== selected.id) state.selectedVariantId = selected.id;
    return selected;
  }

  function renderVariantSelector(product, variants, selected) {
    const wrap = $("[data-pdp-variants]", productPanel);
    const options = $("[data-pdp-variant-options]", productPanel);
    if (!wrap || !options) return;
    const show = variants.length > 1;
    wrap.hidden = !show;
    if (show) {
      const labels = variantOptionLabels(variants);
      options.innerHTML = variants.map((variant, index) => {
        const isSelected = Boolean(selected && selected.id === variant.id);
        const aria = [variant.sizeLabel || "", variant.unitLabel || ""].filter(Boolean).join(" · ") || variant.variantKey || "";
        return '<button type="button" class="size-option' + (isSelected ? " is-active" : "") +
          '" data-pdp-variant="' + esc(variant.id) + '" aria-pressed="' + String(isSelected) +
          '" aria-label="' + esc(aria) + '">' + esc(labels[index]) + "</button>";
      }).join("");
    } else {
      options.innerHTML = "";
    }
    if (selected) productPanel.dataset.selectedVariantId = selected.id;
    else delete productPanel.dataset.selectedVariantId;
  }

  function setPageState(value) {
    root.dataset.state = value;
    if (value === "loading") root.setAttribute("aria-busy", "true");
    else root.removeAttribute("aria-busy");
  }

  function showLoading() {
    setPageState("loading");
    loadingPanel.hidden = false;
    productPanel.hidden = true;
    notFoundPanel.hidden = true;
    errorPanel.hidden = true;
  }

  function showNotFound() {
    setPageState("not-found");
    loadingPanel.hidden = true;
    productPanel.hidden = true;
    notFoundPanel.hidden = false;
    errorPanel.hidden = true;
    setPageMeta(t("Товар не найден") + " — Nissomarket", t("Товар не найден или больше недоступен. Проверьте ссылку или вернитесь в каталог."), "");
  }

  function showError() {
    setPageState("error");
    loadingPanel.hidden = true;
    productPanel.hidden = true;
    notFoundPanel.hidden = true;
    errorPanel.hidden = false;
    setPageMeta(t("Не удалось загрузить товар") + " — Nissomarket", t("Проверьте подключение и попробуйте ещё раз."), "");
  }

  function setPageMeta(title, description, image) {
    document.title = title;
    const metaDescription = document.querySelector('meta[name="description"]');
    if (metaDescription) metaDescription.setAttribute("content", description || "");
    const ogTitle = document.querySelector('meta[property="og:title"]');
    if (ogTitle) ogTitle.setAttribute("content", title);
    const ogDescription = document.querySelector('meta[property="og:description"]');
    if (ogDescription) ogDescription.setAttribute("content", description || "");
    const ogImage = document.querySelector('meta[property="og:image"]');
    if (ogImage && image) ogImage.setAttribute("content", image);
  }

  function renderBreadcrumbs(product) {
    const nav = $("[data-pdp-breadcrumbs]", productPanel);
    if (!nav) return;
    const crumbs = [
      '<a href="index.html">' + esc(t("Главная")) + "</a>",
      '<a href="catalog.html">' + esc(t("Каталог")) + "</a>"
    ];
    if (product.category) {
      crumbs.push('<a href="catalog.html?category=' + encodeURIComponent(product.category) + '">' + esc(displayCategory(product)) + "</a>");
    }
    crumbs.push('<span aria-current="page">' + esc(displayName(product)) + "</span>");
    nav.innerHTML = crumbs.join('<span class="pdp-crumb-sep" aria-hidden="true">/</span>');
    const back = $("[data-pdp-back]", productPanel);
    if (back) back.href = product.category
      ? "catalog.html?category=" + encodeURIComponent(product.category)
      : "catalog.html";
  }

  function initializeGallery(product) {
    const images = Array.isArray(product && product.images)
      ? product.images.filter((image) => image && image.url).map((image, index) => ({
        ...image,
        sortOrder: Number.isFinite(Number(image.sortOrder)) ? Number(image.sortOrder) : index
      }))
      : [];
    if (!images.length && product && product.image) {
      images.push({
        url: product.image,
        alt: displayName(product),
        isPrimary: true,
        sortOrder: 0
      });
    }
    images.sort((left, right) =>
      Number(Boolean(right.isPrimary)) - Number(Boolean(left.isPrimary)) ||
      Number(left.sortOrder || 0) - Number(right.sortOrder || 0)
    );
    state.galleryImages = images;
    state.galleryIndex = 0;
    state.galleryFailed = new Set();
  }

  function findGalleryIndex(start, delta) {
    const length = state.galleryImages.length;
    if (!length) return 0;
    for (let step = 1; step <= length; step += 1) {
      const index = ((start + delta * step) % length + length) % length;
      const image = state.galleryImages[index];
      if (image && !state.galleryFailed.has(image.url)) return index;
    }
    return start;
  }

  function setGalleryIndex(index) {
    const length = state.galleryImages.length;
    if (!length) return;
    const normalized = ((index % length) + length) % length;
    const image = state.galleryImages[normalized];
    if (!image || state.galleryFailed.has(image.url)) return;
    state.galleryIndex = normalized;
    renderGallery();
  }

  function galleryStep(delta) {
    const next = findGalleryIndex(state.galleryIndex, delta);
    if (next !== state.galleryIndex) {
      state.galleryIndex = next;
      renderGallery();
    }
  }

  function handleGalleryImageError() {
    const current = state.galleryImages[state.galleryIndex];
    if (!current) return;
    state.galleryFailed.add(current.url);
    const remaining = state.galleryImages.length - state.galleryFailed.size;
    if (state.galleryImages.length > 1 && remaining > 0) {
      const next = findGalleryIndex(state.galleryIndex, 1);
      if (next !== state.galleryIndex) {
        state.galleryIndex = next;
        renderGallery();
        return;
      }
    }
    renderGallery();
  }

  function handleGalleryImageLoad() {
    const current = state.galleryImages[state.galleryIndex];
    if (current && state.galleryFailed.has(current.url)) {
      state.galleryFailed.delete(current.url);
      renderGallery();
    }
  }

  function renderGallery() {
    const media = $("[data-pdp-media]", productPanel);
    const image = $("[data-pdp-image]", productPanel);
    if (!media || !image) return;
    const images = state.galleryImages;
    const current = images[state.galleryIndex] || null;
    const failed = Boolean(current && state.galleryFailed.has(current.url));
    media.classList.toggle("is-image-missing", !current || failed);
    image.alt = current && current.alt ? current.alt : displayName(state.product);
    if (current && !failed) {
      if (image.getAttribute("src") !== current.url) image.src = current.url;
    } else {
      image.removeAttribute("src");
    }

    const allFailed = images.length > 0 && images.every((item) => state.galleryFailed.has(item.url));
    const multiple = images.length > 1 && !allFailed;
    const prev = $("[data-pdp-gallery-prev]", productPanel);
    const next = $("[data-pdp-gallery-next]", productPanel);
    const counter = $("[data-pdp-gallery-counter]", productPanel);
    const thumbs = $("[data-pdp-gallery-thumbs]", productPanel);
    const dots = $("[data-pdp-gallery-dots]", productPanel);
    if (prev) {
      prev.hidden = !multiple;
      prev.setAttribute("aria-label", t("Предыдущее фото"));
    }
    if (next) {
      next.hidden = !multiple;
      next.setAttribute("aria-label", t("Следующее фото"));
    }
    if (counter) {
      counter.hidden = !multiple;
      counter.textContent = multiple ? (state.galleryIndex + 1) + " / " + images.length : "";
    }
    if (thumbs) {
      thumbs.hidden = !multiple;
      thumbs.innerHTML = multiple
        ? images.map((item, index) =>
          '<button type="button" class="pdp-gallery-thumb' + (index === state.galleryIndex ? " is-active" : "") +
          '" data-pdp-gallery-thumb="' + index + '" aria-label="' + esc(t("Фото") + " " + (index + 1)) + '">' +
          '<img src="' + esc(item.url) + '" alt="' + esc(item.alt || image.alt) + '" loading="lazy" draggable="false"></button>'
        ).join("")
        : "";
    }
    if (dots) {
      dots.hidden = !multiple;
      dots.innerHTML = multiple
        ? images.map((_, index) =>
          '<button type="button" class="pdp-gallery-dot' + (index === state.galleryIndex ? " is-active" : "") +
          '" data-pdp-gallery-dot="' + index + '" aria-label="' + esc(t("Фото") + " " + (index + 1)) + '"></button>'
        ).join("")
        : "";
    }
  }

  function renderProduct() {
    const product = state.product;
    if (!product) return;
    if (!productPanel) return;

    const variants = activeVariants(product);
    const selectedVariant = selectedVariantFor(product);
    const useVariantFields = variants.length > 1 || Boolean(selectedVariant && !selectedVariant.isDefault);
    const viewProduct = useVariantFields ? variantDisplayProduct(product, selectedVariant) : product;
    renderVariantSelector(product, variants, selectedVariant);

    setPageState("product");
    loadingPanel.hidden = true;
    notFoundPanel.hidden = true;
    errorPanel.hidden = true;
    productPanel.hidden = false;

    renderBreadcrumbs(product);
    renderGallery();

    const badge = $("[data-pdp-badge]", productPanel);
    if (badge) {
      badge.hidden = !product.badge;
      badge.textContent = product.badge ? displayBadge(product) : "";
      badge.dataset.tone = product.badge === "Хит"
        ? "accent"
        : (["New", "Сезон", "Свежее"].includes(product.badge) ? "green" : "");
    }

    const favorite = $("[data-pdp-favorite]", productPanel);
    if (favorite) {
      favorite.dataset.favoriteToggle = product.id;
      favorite.dataset.favoriteName = displayName(product);
      favorite.dataset.favoriteImage = product.image || "";
    }

    const category = $("[data-pdp-category]", productPanel);
    if (category) category.textContent = displayCategory(product);

    const name = $("[data-pdp-name]", productPanel);
    if (name) name.textContent = displayName(product);

    const currentPrice = $("[data-pdp-price]", productPanel);
    if (currentPrice) currentPrice.textContent = money(viewProduct.price);

    const oldPrice = $("[data-pdp-old-price]", productPanel);
    if (oldPrice) {
      oldPrice.hidden = !hasValidDiscount(viewProduct);
      oldPrice.textContent = hasValidDiscount(viewProduct) ? money(viewProduct.oldPrice) : "";
    }

    const discount = $("[data-pdp-discount]", productPanel);
    if (discount) {
      const percent = discountPercent(viewProduct);
      discount.hidden = !percent;
      discount.textContent = percent ? "−" + percent + "%" : "";
      if (percent) discount.dataset.productDiscount = String(percent);
    }

    const unit = $("[data-pdp-unit]", productPanel);
    if (unit) {
      const label = displayPackage(viewProduct);
      unit.hidden = !label;
      const unitLabel = $("[data-pdp-unit-label]", productPanel);
      const unitValue = $("[data-pdp-unit-value]", productPanel);
      if (unitLabel) unitLabel.textContent = t("Фасовка");
      if (unitValue) unitValue.textContent = label;
    }
    const saleUnit = $("[data-pdp-sale-unit]", productPanel);
    if (saleUnit) {
      const label = viewProduct.unitLabel && viewProduct.unitLabel !== viewProduct.color ? displaySaleUnit(viewProduct) : "";
      saleUnit.hidden = !label;
      const saleUnitLabel = $("[data-pdp-sale-unit-label]", productPanel);
      const saleUnitValue = $("[data-pdp-sale-unit-value]", productPanel);
      if (saleUnitLabel) saleUnitLabel.textContent = t("Единица продажи");
      if (saleUnitValue) saleUnitValue.textContent = label;
    }

    const description = $("[data-pdp-description]", productPanel);
    if (description) {
      const text = String(displayDescription(product) || "").trim();
      description.textContent = text;
      description.hidden = !text;
    }

    const characteristics = $("[data-pdp-characteristics]", productPanel);
    const details = $("[data-pdp-details]", productPanel);
    const detailsTitle = $("[data-pdp-characteristics-title]", productPanel);
    const detailItems = (Array.isArray(displayDetails(product)) ? displayDetails(product) : [])
      .filter((item) => item != null && String(item).trim() !== "");
    if (characteristics && details) {
      characteristics.hidden = detailItems.length === 0;
      if (detailsTitle) detailsTitle.textContent = t("Характеристики");
      details.innerHTML = detailItems.map((item) => "<li>" + esc(item) + "</li>").join("");
    }

    setPageMeta(
      displayName(product) + " — Nissomarket",
      String(displayDescription(product) || "").trim() || displayName(product),
      product.image || ""
    );
    renderRelated(product);
    if (window.NissoFavoritesUI) window.NissoFavoritesUI.sync();
    syncCartState();
  }

  function productPageUrl(id) {
    return "product.html?id=" + encodeURIComponent(id);
  }

  function renderRelated(product) {
    const section = $("[data-pdp-related]", productPanel);
    const grid = $("[data-pdp-related-grid]", productPanel);
    const link = $("[data-pdp-related-link]", productPanel);
    if (!section || !grid) return;
    const store = window.NissoStore;
    const renderCard = store && typeof store.renderProductCard === "function" ? store.renderProductCard : null;
    const related = renderCard && state.cartReady && product.category
      ? state.products.filter((item) => item && item.id !== product.id && item.category === product.category).slice(0, 4)
      : [];
    section.hidden = related.length === 0;
    if (!related.length) {
      grid.innerHTML = "";
      return;
    }
    if (link) link.href = "catalog.html?category=" + encodeURIComponent(product.category);
    grid.innerHTML = related.map((item, index) => renderCard(item, index)).join("");
    if (store && typeof store.syncProductCards === "function") store.syncProductCards();
    if (window.NissoFavoritesUI) window.NissoFavoritesUI.sync();
  }

  function relatedProduct(id) {
    return state.products.find((item) => item.id === id) || null;
  }

  function relatedVariant(item) {
    const variants = activeVariants(item);
    return variants.length === 1 ? variants[0] : null;
  }

  function relatedNeedsChoice(item) {
    const variants = activeVariants(item);
    if (variants.length > 1) return true;
    if (variants.length === 1) return false;
    return Boolean(item && Array.isArray(item.sizes) && item.sizes.length);
  }

  async function addRelatedProduct(id, button) {
    if (state.relatedBusy.has(id)) return;
    const item = relatedProduct(id);
    const store = window.NissoStore;
    if (!item || !store || !state.cartReady || typeof store.addToCart !== "function") return;
    if (relatedNeedsChoice(item)) {
      window.location.href = productPageUrl(item.id);
      return;
    }
    const variant = relatedVariant(item);
    if (!variant) return;
    state.relatedBusy.add(id);
    if (button) {
      button.disabled = true;
      button.setAttribute("aria-busy", "true");
    }
    try {
      await store.addToCart(item.id, null, 1, variant.id);
    } finally {
      state.relatedBusy.delete(id);
      if (button && button.isConnected) {
        button.disabled = false;
        button.removeAttribute("aria-busy");
      }
    }
  }

  async function changeRelatedQty(id, delta) {
    if (state.relatedBusy.has(id)) return;
    const item = relatedProduct(id);
    const store = window.NissoStore;
    if (!item || !store || !state.cartReady) return;
    if (relatedNeedsChoice(item)) {
      window.location.href = productPageUrl(item.id);
      return;
    }
    const variant = relatedVariant(item);
    if (!variant) return;
    state.relatedBusy.add(id);
    try {
      const line = typeof store.getCartLine === "function" ? store.getCartLine(id, null, variant.id) : null;
      if (delta > 0) {
        if (line && typeof store.setLineQty === "function") await store.setLineQty(id, null, Math.min(99, line.qty + 1), variant.id);
        else if (typeof store.addToCart === "function") await store.addToCart(id, null, 1, variant.id);
      } else if (line && typeof store.setLineQty === "function") {
        await store.setLineQty(id, null, Math.max(0, line.qty - 1), variant.id);
      }
    } finally {
      state.relatedBusy.delete(id);
    }
  }

  function bindRelated() {
    const grid = $("[data-pdp-related-grid]", productPanel);
    if (!grid) return;
    grid.addEventListener("click", async (event) => {
      const view = event.target.closest("[data-quick-view]");
      if (view) {
        window.location.href = productPageUrl(view.dataset.quickView);
        return;
      }
      const add = event.target.closest("[data-quick-add]");
      if (add) {
        await addRelatedProduct(add.dataset.quickAdd, add);
        return;
      }
      const plus = event.target.closest("[data-card-plus]");
      if (plus) {
        await changeRelatedQty(plus.dataset.cardPlus, 1);
        return;
      }
      const minus = event.target.closest("[data-card-minus]");
      if (minus) await changeRelatedQty(minus.dataset.cardMinus, -1);
    });
  }

  function rerenderState() {
    if (state.product) {
      renderProduct();
      return;
    }
    if (state.notFound) {
      showNotFound();
      return;
    }
    if (state.err) {
      showError();
      return;
    }
    showLoading();
  }

  function getCartLine() {
    const store = window.NissoStore;
    if (!state.product || !store || typeof store.getCartLine !== "function") return null;
    return store.getCartLine(state.product.id, null, state.selectedVariantId);
  }

  function storeHasProduct() {
    const store = window.NissoStore;
    if (!store || typeof store.getProducts !== "function") return false;
    return store.getProducts().some((product) => product.id === state.product.id);
  }

  function syncCartState() {
    if (!state.product) return;
    const line = getCartLine();
    if (line) {
      state.inCart = true;
      state.selectedQty = line.qty;
    } else if (state.inCart) {
      state.inCart = false;
      state.selectedQty = 1;
    }

    const qty = line ? line.qty : state.selectedQty;
    const minus = $("[data-pdp-minus]", productPanel);
    const plus = $("[data-pdp-plus]", productPanel);
    const qtyValue = $("[data-pdp-qty]", productPanel);
    const add = $("[data-pdp-add]", productPanel);
    const addLabel = $("[data-pdp-add-label]", productPanel);
    const addIcon = $("[data-pdp-add-icon]", productPanel);
    const iconUse = addIcon ? addIcon.querySelector("use") : null;

    if (qtyValue) qtyValue.textContent = String(qty);
    if (minus) {
      minus.disabled = qty <= 1;
      minus.setAttribute("aria-label", t("Уменьшить количество"));
    }
    if (plus) {
      plus.disabled = qty >= 99;
      plus.setAttribute("aria-label", t("Увеличить количество"));
    }
    const buy = $(".pdp-buy", productPanel);
    if (buy) buy.querySelector(".pdp-qty")?.setAttribute("aria-label", t("Количество"));

    if (add) {
      add.disabled = Boolean(line) || !state.cartReady || state.busy || !storeHasProduct() || !state.selectedVariantId;
      add.setAttribute("aria-busy", state.busy ? "true" : "false");
    }
    if (addLabel) {
      addLabel.textContent = line ? t("В корзине:") + " " + line.qty : t("В корзину");
    }
    if (iconUse) iconUse.setAttribute("href", line ? "#i-check" : "#i-plus");
  }

  async function changeQty(delta) {
    if (!state.product) return;
    const line = getCartLine();
    if (line) {
      const next = Math.max(1, Math.min(99, line.qty + delta));
      if (next === line.qty) return;
      const store = window.NissoStore;
      if (!store || typeof store.setLineQty !== "function") return;
      await store.setLineQty(state.product.id, null, next, state.selectedVariantId);
    } else {
      state.selectedQty = Math.max(1, Math.min(99, state.selectedQty + delta));
    }
    syncCartState();
  }

  async function addCurrentProduct() {
    if (!state.product || state.busy || !state.cartReady || !state.selectedVariantId || getCartLine()) return;
    const store = window.NissoStore;
    if (!store || typeof store.addToCart !== "function" || !storeHasProduct()) return;
    state.busy = true;
    syncCartState();
    try {
      await store.addToCart(state.product.id, null, state.selectedQty, state.selectedVariantId);
    } finally {
      state.busy = false;
      syncCartState();
    }
  }

  function waitForStore() {
    if (document.documentElement.dataset.nissoStoreReady === "1" && window.NissoStore) {
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      let finished = false;
      const cleanup = () => {
        window.removeEventListener("nisso:store-ready", onReady);
        clearTimeout(timer);
      };
      const finish = (value) => {
        if (finished) return;
        finished = true;
        cleanup();
        resolve(value);
      };
      const onReady = () => finish(Boolean(window.NissoStore));
      const timer = setTimeout(() => finish(false), 15000);
      window.addEventListener("nisso:store-ready", onReady);
      if (document.documentElement.dataset.nissoStoreReady === "1" && window.NissoStore) finish(true);
    });
  }

  function markStoreReady() {
    state.cartReady = Boolean(window.NissoStore && state.product && storeHasProduct());
    if (state.product) renderProduct();
    else rerenderState();
  }

  async function loadProduct() {
    const requestId = ++state.requestId;
    state.products = [];
    state.product = null;
    state.err = null;
    state.notFound = false;
    state.inCart = false;
    state.cartReady = false;
    state.selectedQty = 1;
    state.selectedVariantId = null;
    state.galleryImages = [];
    state.galleryIndex = 0;
    state.galleryFailed = new Set();
    showLoading();

    if (!productId) {
      state.notFound = true;
      showNotFound();
      return;
    }

    try {
      const response = await fetch("/api/products", {
        cache: "no-store",
        headers: { Accept: "application/json" }
      });
      if (!response.ok) throw new Error("HTTP " + response.status);
      const data = await response.json();
      if (requestId !== state.requestId) return;
      const products = Array.isArray(data.products) ? data.products : [];
      state.products = products;
      const product = products.find((item) => item.id === productId) || null;
      if (!product) {
        state.notFound = true;
        showNotFound();
        return;
      }
      state.product = product;
      initializeVariantSelection(product);
      initializeGallery(product);
      renderProduct();
      const ready = await waitForStore();
      if (requestId !== state.requestId) return;
      state.cartReady = Boolean(ready && storeHasProduct());
      if (state.cartReady) renderRelated(state.product);
      syncCartState();
    } catch (error) {
      if (requestId !== state.requestId) return;
      state.err = error;
      showError();
    }
  }

  function bind() {
    productPanel.addEventListener("click", (event) => {
      const variantButton = event.target.closest("[data-pdp-variant]");
      if (!variantButton || !state.product) return;
      const variants = activeVariants(state.product);
      const next = variants.find((variant) => variant.id === variantButton.dataset.pdpVariant);
      if (!next) return;
      state.selectedVariantId = next.id;
      renderProduct();
    });
    const minus = $("[data-pdp-minus]", productPanel);
    const plus = $("[data-pdp-plus]", productPanel);
    const add = $("[data-pdp-add]", productPanel);
    const retry = $("[data-pdp-retry]", root);
    if (minus) minus.addEventListener("click", () => changeQty(-1));
    if (plus) plus.addEventListener("click", () => changeQty(1));
    if (add) add.addEventListener("click", addCurrentProduct);
    if (retry) retry.addEventListener("click", loadProduct);

    const gallery = $("[data-pdp-gallery]", productPanel);
    const image = $("[data-pdp-image]", productPanel);
    if (image) {
      image.addEventListener("error", handleGalleryImageError);
      image.addEventListener("load", handleGalleryImageLoad);
    }
    if (gallery) {
      gallery.addEventListener("click", (event) => {
        const thumb = event.target.closest("[data-pdp-gallery-thumb]");
        if (thumb) {
          setGalleryIndex(Number(thumb.dataset.pdpGalleryThumb));
          return;
        }
        const dot = event.target.closest("[data-pdp-gallery-dot]");
        if (dot) {
          setGalleryIndex(Number(dot.dataset.pdpGalleryDot));
          return;
        }
        if (event.target.closest("[data-pdp-gallery-prev]")) {
          galleryStep(-1);
          return;
        }
        if (event.target.closest("[data-pdp-gallery-next]")) {
          galleryStep(1);
        }
      });
      let pointerStartX = null;
      let pointerStartY = null;
      gallery.addEventListener("pointerdown", (event) => {
        if (event.pointerType === "mouse" && event.button !== 0) return;
        pointerStartX = event.clientX;
        pointerStartY = event.clientY;
      });
      gallery.addEventListener("pointerup", (event) => {
        if (pointerStartX === null || pointerStartY === null) return;
        const deltaX = event.clientX - pointerStartX;
        const deltaY = event.clientY - pointerStartY;
        pointerStartX = null;
        pointerStartY = null;
        if (Math.abs(deltaX) < 40 || Math.abs(deltaX) <= Math.abs(deltaY)) return;
        galleryStep(deltaX < 0 ? 1 : -1);
      });
      gallery.addEventListener("pointercancel", () => {
        pointerStartX = null;
        pointerStartY = null;
      });
    }
    bindRelated();
  }

  function init() {
    bind();
    window.addEventListener("nisso:cart-changed", syncCartState);
    window.addEventListener("nisso:store-ready", markStoreReady);
    document.addEventListener("nisso:langchange", rerenderState);
    if (document.documentElement.dataset.nissoStoreReady === "1" && window.NissoStore) {
      state.cartReady = true;
    }
    loadProduct();
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init, { once: true });
  else init();
})();
