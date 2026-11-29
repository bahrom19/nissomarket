/* ============================================================
   NISSOMARKET — логика магазина
   Корзина, каталог, оформление заказа и отправка в WhatsApp.
   ============================================================ */

(function () {
  "use strict";

  const cfg = window.STORE_CONFIG;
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

  const I18n = window.NissoI18n;
  const t = (text) => (I18n ? I18n.t(text) : text);
  const pName = (product) => (I18n ? I18n.productName(product) : (product.name || ""));
  const pDesc = (product) => (I18n ? I18n.productDescription(product) : (product.description || ""));
  const pDetails = (product) => (I18n ? I18n.productDetails(product) : (product.details || []));
  const pUnit = (product) => (I18n ? I18n.productUnit(product) : (product.color || ""));
  const pCategory = (product, short = false) => (I18n ? I18n.categoryName(product.category, short) : product.category);
  const pBadge = (product) => (I18n ? I18n.productBadge(product) : (product.badge || ""));
  const itemWord = (count) => (I18n ? I18n.productWord(count) : (count === 1 ? "товар" : "товаров"));
  const CATEGORY_LIST = Array.isArray(window.PRODUCT_CATEGORIES) && window.PRODUCT_CATEGORIES.length
    ? window.PRODUCT_CATEGORIES
    : [...new Set(PRODUCTS.map((product) => product.category))];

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
  const writeStorage = (key, value) => {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch (error) {
      console.warn("Не удалось сохранить данные в localStorage", error);
    }
  };

  const getProduct = (id) => PRODUCTS.find((product) => product.id === id);
  const toNumber = (value) => Math.max(0, Math.min(99, parseInt(value, 10) || 0));

  /* ---------- Состояние ---------- */
  let cart = readStorage(cfg.storage.cart, []);
  if (!Array.isArray(cart)) cart = [];
  cart = cart
    .filter((line) => line && getProduct(line.id))
    .map((line) => ({
      id: line.id,
      size: line.size || null,
      qty: Math.max(1, toNumber(line.qty))
    }));

  let activeFilter = "all";
  let searchQuery = "";
  let currentProduct = null;
  let currentSize = null;
  let productQty = 1;
  let lastOrder = null;
  let previousCartCount = 0;
  let lastFocusedElement = null;

  const cartCount = () => cart.reduce((sum, line) => sum + line.qty, 0);
  const cartSubtotal = () =>
    cart.reduce((sum, line) => {
      const product = getProduct(line.id);
      return sum + (product ? product.price * line.qty : 0);
    }, 0);

  const deliveryFor = (method) => {
    if (method === "pickup") return 0;
    if (cartSubtotal() >= Number(cfg.freeDeliveryFrom || 0)) return 0;
    return Number(cfg.deliveryFee || 0);
  };
  const checkoutMethod = () => {
    const checked = $('input[name="method"]:checked', $("#checkoutForm"));
    return checked ? checked.value : "delivery";
  };

  function saveCart() {
    writeStorage(cfg.storage.cart, cart);
  }

  /* ---------- Данные с сервера ---------- */
  async function loadProductsFromApi() {
    if (location.protocol === "file:") return;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2500);
    try {
      const response = await fetch("/api/products", { cache: "no-store", signal: controller.signal });
      if (!response.ok) return;
      const data = await response.json();
      if (Array.isArray(data.products)) PRODUCTS = data.products;
    } catch (error) {
      // Статический режим или сервер недоступен — остаются товары из products.js.
    } finally {
      clearTimeout(timer);
    }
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
      link.dataset.quickView = product.id;
      link.setAttribute("aria-label", t("Посмотреть ") + pName(product));
    }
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
  function productCard(product, index) {
    const badgeTone = product.badge === "Хит"
      ? "accent"
      : (["New", "Сезон", "Свежее"].includes(product.badge) ? "green" : "");
    const badge = product.badge
      ? '<span class="product-badge" data-tone="' + badgeTone + '">' + esc(pBadge(product)) + "</span>"
      : "";
    const oldPrice = product.oldPrice ? "<s>" + money(product.oldPrice) + "</s>" : "";

    return (
      '<article class="product-card" style="animation-delay:' + Math.min(index * 55, 330) + 'ms">' +
        '<div class="card-media">' +
          '<img src="' + esc(product.image) + '" alt="' + esc(pName(product)) + '" width="800" height="1000">' +
          '<button class="card-open" type="button" data-quick-view="' + esc(product.id) + '" aria-label="' + esc(t("Открыть ")) + esc(pName(product)) + '"></button>' +
          badge +
          '<button class="quick-add" type="button" data-quick-add="' + esc(product.id) + '" aria-label="' + esc(t("Добавить ")) + esc(pName(product)) + esc(t(" в корзину")) + '">' +
            '<svg class="icon"><use href="#i-plus"/></svg>' +
          "</button>" +
        "</div>" +
        '<div class="card-info">' +
          '<p class="product-category">' + esc(pCategory(product)) + "</p>" +
          '<h3 class="product-name"><button type="button" data-quick-view="' + esc(product.id) + '">' + esc(pName(product)) + "</button></h3>" +
          '<div class="product-price-row"><span>' + money(product.price) + "</span>" + oldPrice +
            '<span class="product-color">' + esc(pUnit(product)) + "</span>" +
          "</div>" +
        "</div>" +
      "</article>"
    );
  }

  function renderProducts() {
    const grid = $("[data-products-grid]");
    if (!grid) return;
    const query = searchQuery.trim().toLowerCase();
    const filtered = PRODUCTS.filter((product) => {
      const matchesCategory = activeFilter === "all" || product.category === activeFilter;
      const haystack = [
        product.name, product.nameKz, product.description, product.descriptionKz,
        product.category, pCategory(product), product.color, pUnit(product)
      ].filter(Boolean).join(" ").toLowerCase();
      return matchesCategory && (!query || haystack.includes(query));
    });

    grid.innerHTML = filtered.map(productCard).join("");
    grid.hidden = filtered.length === 0;
    const emptyBox = $("[data-catalog-empty]");
    emptyBox.hidden = filtered.length !== 0;
    if (filtered.length === 0) {
      const categoryEmpty = activeFilter !== "all" && !query;
      $("h3", emptyBox).textContent = categoryEmpty
        ? t("В этой категории пока нет товаров")
        : t("Ничего не нашлось");
      $("p", emptyBox).textContent = categoryEmpty
        ? t("Мы уже работаем над этим. Пока посмотрите другие продукты.")
        : t("Попробуйте другой запрос или посмотрите все продукты.");
      $("[data-reset-filters]", emptyBox).textContent = categoryEmpty
        ? t("Показать все категории")
        : t("Сбросить фильтры");
    }

    const categorySelect = $("[data-category-filter]");
    if (categorySelect) categorySelect.value = activeFilter;
    $("[data-search-clear]").hidden = !searchQuery;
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
    const categorySelect = $("[data-category-filter]");
    renderCategoryOptions();
    if (categorySelect) {
      categorySelect.addEventListener("change", () => {
        activeFilter = categorySelect.value;
        renderProducts();
      });
    }

    const search = $("[data-search]");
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
      renderCategoryOptions();
      renderProducts();
    });

    $("[data-products-grid]").addEventListener("click", (event) => {
      const viewButton = event.target.closest("[data-quick-view]");
      if (viewButton) {
        openProduct(viewButton.dataset.quickView);
        return;
      }
      const addButton = event.target.closest("[data-quick-add]");
      if (addButton) {
        const product = getProduct(addButton.dataset.quickAdd);
        if (!product) return;
        if (product.sizes && product.sizes.length) {
          openProduct(product.id);
        } else {
          addToCart(product.id, null, 1);
        }
      }
    });

    renderProducts();
  }

  /* ---------- Карточка товара ---------- */
  function openProduct(id) {
    const product = getProduct(id);
    if (!product) return;
    currentProduct = product;
    currentSize = null;
    productQty = 1;

    const image = $("[data-product-image]");
    image.src = product.image;
    image.alt = pName(product);
    $("[data-product-category]").textContent = pCategory(product);
    $("[data-product-name]").textContent = pName(product);
    $("[data-product-price]").textContent = money(product.price);
    const oldPrice = $("[data-product-old-price]");
    oldPrice.hidden = !product.oldPrice;
    oldPrice.textContent = product.oldPrice ? money(product.oldPrice) : "";
    $("[data-product-description]").textContent = pDesc(product);

    const badge = $("[data-product-badge]");
    badge.hidden = !product.badge;
    badge.textContent = pBadge(product);
    badge.dataset.tone = product.badge === "Хит"
      ? "accent"
      : (["New", "Сезон", "Свежее"].includes(product.badge) ? "green" : "");

    const sizesWrap = $("[data-product-sizes]");
    const options = $("[data-size-options]");
    const hasSizes = product.sizes && product.sizes.length > 0;
    sizesWrap.hidden = !hasSizes;
    options.innerHTML = "";
    $("[data-size-error]").hidden = true;
    if (hasSizes) {
      product.sizes.forEach((size) => {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "size-option";
        button.textContent = size;
        button.addEventListener("click", () => {
          currentSize = size;
          $$(".size-option", options).forEach((item) => item.classList.toggle("is-active", item === button));
          $("[data-size-error]").hidden = true;
        });
        options.appendChild(button);
      });
    }

    const details = $("[data-product-details]");
    details.innerHTML = pDetails(product).map((detail) => "<li>" + esc(detail) + "</li>").join("");

    $("[data-product-qty]").textContent = productQty;
    openModal($("[data-product-modal]"), "[data-close-product]");
  }

  function refreshProductModalText() {
    const product = currentProduct;
    if (!product) return;
    const image = $("[data-product-image]");
    if (image) image.alt = pName(product);
    $("[data-product-category]").textContent = pCategory(product);
    $("[data-product-name]").textContent = pName(product);
    $("[data-product-description]").textContent = pDesc(product);
    const badge = $("[data-product-badge]");
    badge.hidden = !product.badge;
    badge.textContent = pBadge(product);
    const details = $("[data-product-details]");
    details.innerHTML = pDetails(product).map((detail) => "<li>" + esc(detail) + "</li>").join("");
  }

  function setupProductModal() {
    const modal = $("[data-product-modal]");
    $$("[data-close-product]", modal).forEach((el) => el.addEventListener("click", () => closeModal(modal)));
    $("[data-product-minus]", modal).addEventListener("click", () => {
      productQty = Math.max(1, productQty - 1);
      $("[data-product-qty]", modal).textContent = productQty;
    });
    $("[data-product-plus]", modal).addEventListener("click", () => {
      productQty = Math.min(20, productQty + 1);
      $("[data-product-qty]", modal).textContent = productQty;
    });
    $("[data-add-to-cart]", modal).addEventListener("click", () => {
      if (!currentProduct) return;
      if (currentProduct.sizes && currentProduct.sizes.length && !currentSize) {
        $("[data-size-error]").hidden = false;
        $("[data-size-options]").scrollIntoView({ behavior: "smooth", block: "center" });
        return;
      }
      addToCart(currentProduct.id, currentSize, productQty);
      closeModal(modal);
      setTimeout(openCart, 180);
    });
    $("[data-size-guide]").addEventListener("click", () => {
      window.open(waLink("Здравствуйте! Уточните, пожалуйста, наличие и фасовку «" + (currentProduct ? pName(currentProduct) : "") + "»."), "_blank");
    });
  }

  /* ---------- Корзина ---------- */
  function addToCart(id, size, qty) {
    const product = getProduct(id);
    if (!product) return;
    const normalizedSize = size || null;
    const existing = cart.find((line) => line.id === id && line.size === normalizedSize);
    if (existing) {
      existing.qty = Math.min(99, existing.qty + qty);
    } else {
      cart.push({ id, size: normalizedSize, qty: Math.min(99, Math.max(1, qty)) });
    }
    saveCart();
    updateCartUI();
    showToast(pName(product) + t(" — в корзине"));
  }

  function changeQty(key, delta) {
    const line = cart.find((item) => cartKey(item) === key);
    if (!line) return;
    line.qty += delta;
    if (line.qty <= 0) {
      cart = cart.filter((item) => item !== line);
    } else {
      line.qty = Math.min(99, line.qty);
    }
    saveCart();
    updateCartUI();
  }

  function removeLine(key) {
    const line = cart.find((item) => cartKey(item) === key);
    cart = cart.filter((item) => item !== line);
    saveCart();
    updateCartUI();
    showToast(t("Товар удалён из корзины"));
  }

  const cartKey = (line) => line.id + "::" + (line.size || "");
  const attrKey = (line) => encodeURIComponent(cartKey(line));

  function renderCart() {
    const items = $("[data-cart-items]");
    const empty = $("[data-cart-empty]");
    const foot = $("[data-cart-foot]");
    const shipping = $("[data-shipping-progress]");
    const count = cartCount();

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
      return (
        '<div class="cart-item">' +
          '<div class="cart-item-media"><img src="' + esc(product.image) + '" alt="' + esc(pName(product)) + '"></div>' +
          '<div class="cart-item-info">' +
            '<p class="cart-item-name">' + esc(pName(product)) + "</p>" +
            '<p class="cart-item-meta">' + (line.size ? esc(t("Размер")) + " " + esc(line.size) + " · " : "") + esc(pUnit(product)) + "</p>" +
            '<div class="cart-item-controls">' +
              '<div class="qty-stepper">' +
                '<button type="button" data-cart-minus="' + attrKey(line) + '" aria-label="Уменьшить количество"><svg class="icon"><use href="#i-minus"/></svg></button>' +
                "<span>" + line.qty + "</span>" +
                '<button type="button" data-cart-plus="' + attrKey(line) + '" aria-label="Увеличить количество"><svg class="icon"><use href="#i-plus"/></svg></button>' +
              "</div>" +
              '<button class="cart-item-remove" type="button" data-cart-remove="' + attrKey(line) + '"><svg class="icon"><use href="#i-trash"/></svg> ' + esc(t("Удалить")) + '' +
            "</div>" +
          "</div>" +
          '<div class="cart-item-price">' + money(product.price * line.qty) + "</div>" +
        "</div>"
      );
    }).join("");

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
  }

  function setupCart() {
    $("[data-cart-items]").addEventListener("click", (event) => {
      const plus = event.target.closest("[data-cart-plus]");
      const minus = event.target.closest("[data-cart-minus]");
      const remove = event.target.closest("[data-cart-remove]");
      if (plus) changeQty(decodeURIComponent(plus.dataset.cartPlus), 1);
      if (minus) changeQty(decodeURIComponent(minus.dataset.cartMinus), -1);
      if (remove) removeLine(decodeURIComponent(remove.dataset.cartRemove));
    });

    $$("[data-open-cart]").forEach((button) => button.addEventListener("click", openCart));
    $$("[data-close-cart]").forEach((button) => button.addEventListener("click", closeCart));
    $("[data-overlay]").addEventListener("click", closeCart);
    $("[data-checkout]").addEventListener("click", openCheckout);

    updateCartUI();
  }

  function openCart() {
    if ($("[data-checkout-modal]").classList.contains("is-open")) return;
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
  function renderCheckoutSummary() {
    const container = $("[data-checkout-items]");
    if (!container) return;
    const count = cartCount();
    $("[data-summary-count]").textContent = count + " " + itemWord(count);

    container.innerHTML = cart.map((line) => {
      const product = getProduct(line.id);
      return (
        '<div class="summary-item">' +
          '<img src="' + esc(product.image) + '" alt="">' +
          '<div class="summary-item-info"><strong>' + esc(pName(product)) + "</strong><span>" +
            (line.size ? esc(t("Размер")) + " " + esc(line.size) + " · " : "") +
            (pUnit(product) ? esc(pUnit(product)) + " · " : "") + "× " + line.qty +
          "</span></div>" +
          '<span class="summary-item-price">' + money(product.price * line.qty) + "</span>" +
        "</div>"
      );
    }).join("");

    const subtotal = cartSubtotal();
    const delivery = deliveryFor(checkoutMethod());
    $("[data-summary-subtotal]").textContent = money(subtotal);
    $("[data-summary-delivery]").textContent = delivery === 0 ? t("Бесплатно") : money(delivery);
    $("[data-summary-total]").textContent = money(subtotal + delivery);
  }

  function openCheckout() {
    if (!cart.length) {
      showToast(t("Сначала добавьте что-нибудь в корзину"));
      return;
    }
    hideToast();
    closeCart(false);
    lastFocusedElement = $("[data-open-cart]");
    const modal = $("[data-checkout-modal]");
    updateDeliveryUI();
    renderCheckoutSummary();
    openModal(modal, "#customerName");
  }

  function updateDeliveryUI() {
    const method = checkoutMethod();
    $("[data-address-field]").hidden = method === "pickup";
    $("[data-pickup-note]").hidden = method !== "pickup";
    const addressInput = $("#customerAddress");
    addressInput.required = method === "delivery";
    if (method === "pickup") {
      clearError("address");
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

  function validateCheckout() {
    const name = $("#customerName").value.trim();
    const phone = $("#customerPhone").value.trim();
    const address = $("#customerAddress").value.trim();
    const method = checkoutMethod();
    let firstInvalid = null;

    ["name", "phone", "address"].forEach(clearError);

    if (name.length < 2) {
      setError("name", t("Укажите имя"));
      firstInvalid = firstInvalid || $("#customerName");
    }
    if (onlyDigits(phone).length < 10 || onlyDigits(phone).length > 15) {
      setError("phone", t("Введите телефон в формате +7 700 000 00 00"));
      firstInvalid = firstInvalid || $("#customerPhone");
    }
    if (method === "delivery" && address.length < 5) {
      setError("address", t("Укажите улицу, дом и квартиру"));
      firstInvalid = firstInvalid || $("#customerAddress");
    }
    if (firstInvalid) {
      firstInvalid.focus();
      return null;
    }

    return { name, phone, address, method };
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

  function buildOrderMessage(order) {
    const lines = [];
    lines.push("Новый заказ " + cfg.name);
    lines.push("№ " + order.id);
    lines.push(order.dateLabel);
    lines.push("");
    lines.push("Состав заказа:");
    order.items.forEach((item, index) => {
      lines.push(
        (index + 1) + ". " + item.name +
        (item.size ? " — " + item.size : "") +
        (item.unit ? " — " + item.unit : "") +
        " × " + item.qty + " — " + money(item.price * item.qty)
      );
    });
    lines.push("");
    lines.push("Товары: " + money(order.subtotal));
    lines.push("Доставка: " + (order.delivery === 0 ? "бесплатно" : money(order.delivery)));
    lines.push("Итого: " + money(order.total));
    lines.push("");
    lines.push("Клиент: " + order.customer.name);
    lines.push("Телефон: " + order.customer.phone);
    lines.push("Получение: " + (order.customer.method === "pickup" ? "самовывоз" : "доставка"));
    if (order.customer.method === "pickup") {
      lines.push("Адрес: " + cfg.pickupAddress);
    } else {
      lines.push("Адрес: " + order.customer.address);
    }
    lines.push("Оплата: " + order.customer.payment);
    if (order.customer.comment) lines.push("Комментарий: " + order.customer.comment);
    lines.push("");
    lines.push("Отправлено с сайта " + cfg.name);
    return lines.join("\n");
  }

  function saveOrder(order) {
    const orders = readStorage(cfg.storage.orders, []);
    const list = Array.isArray(orders) ? orders : [];
    list.unshift(order);
    writeStorage(cfg.storage.orders, list.slice(0, 60));
  }

  function setupCheckout() {
    const form = $("#checkoutForm");
    $$('input[name="method"]', form).forEach((input) => input.addEventListener("change", updateDeliveryUI));
    ["name", "phone", "address"].forEach((field) => {
      const input = $("#customer" + field.charAt(0).toUpperCase() + field.slice(1));
      input.addEventListener("input", () => clearError(field));
    });

    $$("[data-close-checkout]").forEach((el) => el.addEventListener("click", () => closeModal($("[data-checkout-modal]"))));

    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const customer = validateCheckout();
      if (!customer) return;

      const now = new Date();
      const items = cart.map((line) => {
        const product = getProduct(line.id);
        return {
          id: line.id,
          name: product.name,
          size: line.size,
          qty: line.qty,
          price: product.price,
          unit: product.color || "",
          nameKz: pName(product),
          unitKz: pUnit(product),
          image: product.image
        };
      });
      const subtotal = cartSubtotal();
      const delivery = deliveryFor(customer.method);
      const paymentInput = $('input[name="payment"]:checked', form);
      const payment = paymentInput ? paymentInput.value : "Наличные";
      const comment = $("#customerComment").value.trim();

      const order = {
        id: makeOrderId(),
        createdAt: now.toISOString(),
        dateLabel: now.toLocaleString("ru-RU", {
          day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit"
        }),
        items,
        subtotal,
        delivery,
        total: subtotal + delivery,
        customer: {
          name: customer.name,
          phone: customer.phone,
          method: customer.method,
          address: customer.method === "pickup" ? cfg.pickupAddress : customer.address,
          payment,
          comment
        },
        status: "sent"
      };

      const message = buildOrderMessage(order);
      order.message = message;
      saveOrder(order);
      lastOrder = order;

      cart = [];
      saveCart();
      updateCartUI();
      hideToast();
      closeModal($("[data-checkout-modal]"));
      showSuccess(order, message);

      // Открываем WhatsApp сразу из обработчика клика, чтобы браузер не блокировал окно.
      const url = waLink(message);
      const popup = window.open(url, "_blank");
      if (popup) {
        try { popup.opener = null; } catch (error) { /* cross-origin */ }
      }
    });

    updateDeliveryUI();
  }

  function showSuccess(order, message) {
    $("[data-success-id]").textContent = order.id;
    $("[data-success-total]").textContent = money(order.total);
    $("[data-success-wa]").href = waLink(message);
    $("[data-copy-order]").dataset.orderMessage = message;
    const modal = $("[data-success-modal]");
    openModal(modal, "[data-success-wa]");
    lastFocusedElement = $("[data-open-cart]");
  }

  function setupSuccess() {
    const modal = $("[data-success-modal]");
    $$("[data-close-success]").forEach((el) => el.addEventListener("click", () => closeModal(modal)));
    $("[data-copy-order]").addEventListener("click", async (event) => {
      const message = event.currentTarget.dataset.orderMessage || (lastOrder && lastOrder.message) || "";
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
    if (checkout.classList.contains("is-open")) return closeModal(checkout);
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
    $("[data-toast-text]").textContent = message;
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
      renderCheckoutSummary();
    }
  });

  /* ---------- Старт ---------- */
  document.addEventListener("DOMContentLoaded", async () => {
    renderCategoryOptions();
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
    setupCrossTabSync();

    if (onlyDigits(cfg.whatsapp).length < 10) {
      console.warn("Проверьте номер WhatsApp в js/config.js — он должен быть в международном формате, только цифры.");
    }
  });
})();
