/* ============================================================
   Nissomarket — админ-панель
   ============================================================ */

(function () {
  "use strict";

  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));
  const I18n = window.NissoI18n || { t: (v) => v, categoryName: (v) => v, productBadge: (p) => (p && p.badge) || "" };
  const t = (value) => I18n.t(value);
  const SALE_UNIT_LABELS = {
    piece: "шт",
    kilogram: "кг",
    litre: "л",
    package: "упаковка"
  };
  const SALE_UNIT_BY_LABEL = Object.fromEntries(Object.entries(SALE_UNIT_LABELS).map(([unit, label]) => [label, unit]));

  const state = {
    products: [],
    categories: [],
    filter: "all",
    statusFilter: "all",
    query: "",
    selectedIds: new Set(),
    inventoryAccess: false,
    inventoryAdjustAccess: false,
    editingId: null,
    editingProduct: null,
    uploading: false,
    galleryImages: [],
    pendingImages: [],
    galleryUploading: false,
    galleryBusy: false,
    csrfToken: "",
    unitBaselineSaleUnit: null,
    unitBaselineUnitLabel: ""
  };

  const esc = (value) =>
    String(value == null ? "" : value).replace(/[&<>"']/g, (char) => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#039;"
    }[char]));

  const money = (value) =>
    new Intl.NumberFormat(I18n.dateLocale ? I18n.dateLocale() : "ru-RU", { maximumFractionDigits: 0 }).format(Number(value) || 0) + " ₸";

  const quantity = (value) =>
    new Intl.NumberFormat(I18n.dateLocale ? I18n.dateLocale() : "ru-RU", { maximumFractionDigits: 3 }).format(Number(value) || 0);

  function signedQuantity(value) {
    const amount = Number(value);
    if (!Number.isFinite(amount)) return "—";
    const sign = amount > 0 ? "+" : (amount < 0 ? "−" : "");
    return sign + quantity(Math.abs(amount));
  }

  function dateTimeLabel(value) {
    const date = new Date(value);
    if (!Number.isFinite(date.getTime())) return "—";
    try {
      return new Intl.DateTimeFormat(I18n.dateLocale ? I18n.dateLocale() : "ru-RU", {
        dateStyle: "short",
        timeStyle: "short"
      }).format(date);
    } catch {
      return date.toLocaleString();
    }
  }

  function inventoryMovementLabel(type) {
    const keys = {
      receipt: "Поступление",
      allocation: "Распределение",
      reservation: "Резерв",
      reservation_release: "Снятие резерва",
      sale: "Продажа",
      return: "Возврат",
      adjustment: "Корректировка",
      transfer_in: "Перемещение (вход)",
      transfer_out: "Перемещение (выход)",
      waste: "Списание",
      stocktake: "Инвентаризация"
    };
    return keys[type] ? t(keys[type]) : String(type || "");
  }

  function statusLabel(status) {
    if (status === "draft") return t("Черновик");
    if (status === "archived") return t("В архиве");
    return t("Активен");
  }

  function categoryOptionLabel(category) {
    const translatedName = I18n && typeof I18n.isKz === "function" && I18n.isKz() && category.nameKz
      ? category.nameKz
      : category.name;
    return translatedName + (category.isActive ? "" : " (" + t("неактивна") + ")");
  }

  function populateProductCategoryOptions(includeCode = "") {
    const productCategory = $("#productCategory");
    if (!productCategory) return;
    const options = state.categories.filter((category) => category.isActive || category.code === includeCode);
    productCategory.innerHTML = options.length
      ? options.map((category) => '<option value="' + esc(category.code) + '">' + esc(categoryOptionLabel(category)) + "</option>").join("")
      : '<option value="">' + esc(t("Нет активных категорий")) + "</option>";
    const selected = options.find((category) => category.code === includeCode) || options.find((category) => category.isActive);
    productCategory.value = selected ? selected.code : "";
  }

  const loginView = $("[data-login-view]");
  const adminView = $("[data-admin-view]");
  const formModal = $("[data-form-modal]");
  const productForm = $("[data-product-form]");
  const loginForm = $("[data-login-form]");
  const bulkPriceModal = $("[data-bulk-price-modal]");
  const bulkPriceForm = $("[data-bulk-price-form]");
  const bulkPricePreview = $("[data-bulk-price-preview]");
  const bulkPriceResult = $("[data-bulk-price-result]");
  const bulkPriceError = $("[data-bulk-price-error]");
  const bulkResultSummary = $("[data-bulk-result-summary]");
  const bulkResultList = $("[data-bulk-result-list]");
  const bulkSelectedCount = $("[data-admin-selected-count]");
  const bulkSelectVisible = $("[data-admin-select-visible]");
  const bulkClearSelection = $("[data-admin-clear-selection]");
  const bulkPriceButton = $("[data-admin-bulk-price]");
  const bulkPriceApply = $("[data-apply-bulk-price]");
  const bulkPriceAmountLabel = $("[data-bulk-price-amount-label]");
  const bulkConflictNote = $("[data-bulk-conflict-note]");
  const bulkFormRefresh = $("[data-bulk-refresh-preview]");
  const bulkResultRefresh = $("[data-bulk-result-refresh]");
  const bulkStatusButton = $("[data-admin-bulk-status]");
  const bulkStatusModal = $("[data-bulk-status-modal]");
  const bulkStatusForm = $("[data-bulk-status-form]");
  const bulkStatusPreview = $("[data-bulk-status-preview]");
  const bulkStatusResult = $("[data-bulk-status-result]");
  const bulkStatusError = $("[data-bulk-status-error]");
  const bulkStatusResultSummary = $("[data-bulk-status-result-summary]");
  const bulkStatusResultList = $("[data-bulk-status-result-list]");
  const bulkStatusApply = $("[data-apply-bulk-status]");
  const bulkStatusConflictNote = $("[data-bulk-status-conflict-note]");
  const bulkStatusFormRefresh = $("[data-bulk-status-refresh-preview]");
  const bulkStatusResultRefresh = $("[data-bulk-status-result-refresh]");
  const inventoryReceiptModal = $("[data-inventory-receipt-modal]");
  const inventoryReceiptForm = $("[data-inventory-receipt-form]");
  const inventoryReceiptError = $("[data-inventory-receipt-error]");
  const inventoryWasteModal = $("[data-inventory-waste-modal]");
  const inventoryWasteForm = $("[data-inventory-waste-form]");
  const inventoryWasteError = $("[data-inventory-waste-error]");
  const inventoryAdjustmentModal = $("[data-inventory-adjustment-modal]");
  const inventoryAdjustmentForm = $("[data-inventory-adjustment-form]");
  const inventoryAdjustmentError = $("[data-inventory-adjustment-error]");
  const variantsSection = $("[data-variants-section]");
  const variantsList = $("[data-variants-list]");
  const variantsEmpty = $("[data-variants-empty]");
  const variantModal = $("[data-variant-modal]");
  const variantForm = $("[data-variant-form]");
  const variantError = $("[data-variant-error]");
  const variantSubmit = $("[data-variant-submit]");
  let lastFocused = null;
  let bulkLastFocused = null;
  let bulkApplying = false;
  let bulkLoading = false;
  let bulkChecking = false;
  let bulkCurrentPlan = null;
  let bulkPreviewVersions = new Map();
  let bulkStatusLastFocused = null;
  let bulkStatusApplying = false;
  let bulkStatusLoading = false;
  let bulkStatusChecking = false;
  let bulkStatusCurrentPlan = null;
  let bulkStatusPreviewVersions = new Map();
  let inventoryHistoryRequest = 0;
  let inventoryReceiptProduct = null;
  let inventoryReceiptLastFocused = null;
  let inventoryReceiptKey = "";
  let inventoryReceiptSubmitting = false;
  let inventoryWasteProduct = null;
  let inventoryWasteLastFocused = null;
  let inventoryWasteKey = "";
  let inventoryWasteSubmitting = false;
  let inventoryAdjustmentProduct = null;
  let inventoryAdjustmentLastFocused = null;
  let variantEditingId = null;
  let variantSubmitting = false;
  let variantLastFocused = null;
  let inventoryAdjustmentKey = "";
  let inventoryAdjustmentSubmitting = false;
  let toastTimer;

  /* ---------- API ---------- */
  async function api(path, options = {}) {
    const headers = {
      Accept: "application/json",
      "X-Requested-With": "nissomarket-admin",
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...(state.csrfToken && options.method && options.method !== "GET" ? { "X-CSRF-Token": state.csrfToken } : {}),
      ...(options.headers || {})
    };
    let response;
    try {
      response = await fetch(path, {
        ...options,
        headers,
        credentials: "same-origin",
        cache: "no-store"
      });
    } catch (error) {
      throw new Error("Не удалось связаться с сервером. Запустите его командой npm start.");
    }

    let data = {};
    try { data = await response.json(); } catch { /* ignore */ }

    if (response.status === 401 && path !== "/api/auth/login" && path !== "/api/admin/login") {
      state.csrfToken = "";
      showLogin();
      const error = new Error(t("Сессия истекла. Войдите снова."));
      error.status = 401;
      throw error;
    }
    if (!response.ok) {
      const error = new Error(data.error ? t(data.error) : (t("Ошибка запроса") + " (" + response.status + ")"));
      error.status = response.status;
      error.code = data.code || "";
      throw error;
    }
    return data;
  }

  /* ---------- Экран входа ---------- */
  function showLogin() {
    adminView.hidden = true;
    loginView.hidden = false;
    document.body.classList.remove("has-dialog");
    const password = $("#adminPassword");
    if (password) password.value = "";
    state.csrfToken = "";
    state.selectedIds.clear();
    if (bulkStatusModal && bulkStatusModal.classList.contains("is-open")) closeBulkStatusModal(true);
    if (bulkPriceModal && bulkPriceModal.classList.contains("is-open")) closeBulkPriceModal(true);
    if (inventoryAdjustmentModal && inventoryAdjustmentModal.classList.contains("is-open")) closeInventoryAdjustmentModal(true);
    if (inventoryWasteModal && inventoryWasteModal.classList.contains("is-open")) closeInventoryWasteModal(true);
    if (inventoryReceiptModal && inventoryReceiptModal.classList.contains("is-open")) closeInventoryReceiptModal(true);
    closeForm();
    updateBulkUI();
  }

  function showAdmin(user) {
    loginView.hidden = true;
    adminView.hidden = false;
    const label = $("[data-current-user]");
    if (label) label.textContent = user && (user.full_name || user.email || user.phone) ? (user.full_name || user.email || user.phone) : "";
  }

  function loginError(message) {
    const el = $("[data-login-error]");
    el.textContent = t(message);
    el.hidden = false;
  }

  loginForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const error = $("[data-login-error]");
    error.hidden = true;
    const button = $("[data-login-submit]");
    const login = $("#adminLogin").value.trim();
    const password = $("#adminPassword").value;
    if (!login || !password) {
      loginError("Введите логин и пароль");
      return;
    }

    button.disabled = true;
    button.style.opacity = ".7";
    try {
      const session = await api("/api/auth/login", {
        method: "POST",
        body: JSON.stringify({ login, password })
      });
      state.csrfToken = session.csrfToken || "";
      showAdmin(session.user);
      await loadCategories();
      await loadProducts();
    } catch (err) {
      loginError(err.message);
    } finally {
      button.disabled = false;
      button.style.opacity = "";
    }
  });

  $("[data-toggle-password]").addEventListener("click", (event) => {
    const input = $("#adminPassword");
    const show = input.type === "password";
    input.type = show ? "text" : "password";
    event.currentTarget.textContent = show ? "Скрыть" : "Показать";
  });

  /* ---------- Данные ---------- */
  async function loadProducts() {
    try {
      const data = await api("/api/admin/products");
      state.products = Array.isArray(data.products) ? data.products : [];
      if (typeof data.inventoryAccess === "boolean") state.inventoryAccess = data.inventoryAccess;
      if (typeof data.inventoryAdjustAccess === "boolean") state.inventoryAdjustAccess = data.inventoryAdjustAccess;
      pruneSelection();
      render();
    } catch (error) {
      showToast(error.message);
    }
  }

  function populateCategoryControls() {
    populateProductCategoryOptions();
    const filter = $("[data-admin-filter]");
    if (filter) {
      filter.innerHTML = '<option value="all">Все категории</option>' + state.categories.map((category) =>
        '<option value="' + esc(category.code) + '">' + esc(categoryOptionLabel(category)) + "</option>"
      ).join("");
      filter.value = state.categories.some((category) => category.code === state.filter) ? state.filter : "all";
      state.filter = filter.value;
    }
    renderStats();
  }

  async function loadCategories() {
    try {
      const data = await api("/api/admin/categories");
      state.categories = Array.isArray(data.categories) ? data.categories : [];
    } catch (error) {
      state.categories = [];
      showToast(error.message);
    }
    populateCategoryControls();
  }

  function visibleProducts() {
    const query = state.query.trim().toLowerCase();
    return state.products.filter((product) => {
      const categoryMatch = state.filter === "all" || product.categoryCode === state.filter;
      const statusMatch = state.statusFilter === "all" || product.status === state.statusFilter;
      const haystack = [
        product.name,
        product.nameKz,
        product.category,
        product.categoryKz,
        product.description,
        product.descriptionKz
      ].filter(Boolean).join(" ").toLowerCase();
      return categoryMatch && statusMatch && (!query || haystack.includes(query));
    });
  }

  function productWord(count) {
    return I18n && typeof I18n.productWord === "function" ? I18n.productWord(count) : "товаров";
  }

  function selectedCountLabel(count) {
    return t("Выбрано") + ": " + count + " " + productWord(count);
  }

  function pruneSelection() {
    const ids = new Set(state.products.map((product) => product.id));
    Array.from(state.selectedIds).forEach((id) => {
      if (!ids.has(id)) state.selectedIds.delete(id);
    });
  }

  function updateBulkUI() {
    const count = state.selectedIds.size;
    if (bulkSelectedCount) bulkSelectedCount.textContent = selectedCountLabel(count);
    if (bulkClearSelection) bulkClearSelection.disabled = count === 0;
    if (bulkPriceButton) bulkPriceButton.disabled = count === 0;
    if (bulkStatusButton) bulkStatusButton.disabled = count === 0;
    if (bulkSelectVisible) bulkSelectVisible.disabled = visibleProducts().length === 0;
  }

  function syncSelectionUI() {
    $$("[data-select-product]").forEach((checkbox) => {
      checkbox.checked = state.selectedIds.has(checkbox.dataset.selectProduct);
    });
    updateBulkUI();
  }

  function inventorySummaryLine(product) {
    if (!state.inventoryAccess || !product || product.inventoryConfigured === undefined) return "";
    if (!product.inventoryConfigured) {
      return '<span class="admin-product-inventory is-empty" data-inventory-summary>' + esc(t("Остаток не настроен")) + "</span>";
    }
    const available = Number(product.available);
    const low = Number.isFinite(available) && available < 0;
    const title = t("В резерве") + ": " + quantity(product.reserved) +
      " · " + t("Страховой запас") + ": " + quantity(product.safetyStock);
    return '<span class="admin-product-inventory' + (low ? " is-low" : "") + '" data-inventory-summary title="' + esc(title) + '">' +
      esc(t("Доступно")) + ": " + esc(quantity(available)) +
      " · " + esc(t("На складе")) + ": " + esc(quantity(product.onHand)) +
      (low ? " · " + esc(t("Ниже safety stock")) : "") +
    "</span>";
  }

  function setInventoryHistoryMessage(message) {
    const history = $("[data-inventory-history]");
    if (history) history.innerHTML = '<p class="admin-hint">' + esc(message) + "</p>";
  }

  function renderInventorySection(product) {
    const section = $("[data-inventory-section]");
    if (!section) return false;
    const visible = Boolean(product && state.inventoryAccess && product.inventoryConfigured !== undefined);
    section.hidden = !visible;
    const receiptButton = $("[data-inventory-receipt]");
    if (receiptButton) {
      receiptButton.hidden = !(visible && state.inventoryAdjustAccess && product.variantId);
    }
    const wasteButton = $("[data-inventory-waste]");
    if (wasteButton) {
      wasteButton.hidden = !(visible && state.inventoryAdjustAccess && product.variantId);
    }
    const adjustmentButton = $("[data-inventory-adjustment]");
    if (adjustmentButton) {
      adjustmentButton.hidden = !(visible && state.inventoryAdjustAccess && product.variantId);
    }
    if (!visible) {
      setInventoryHistoryMessage("");
      return false;
    }
    const configured = Boolean(product.inventoryConfigured);
    const available = configured ? Number(product.available) : null;
    const low = configured && Number.isFinite(available) && available < 0;
    const stateEl = $("[data-inventory-state]");
    if (stateEl) {
      stateEl.textContent = configured ? (low ? t("Ниже safety stock") : t("Настроен")) : t("Не настроен");
      stateEl.classList.toggle("is-empty", !configured);
      stateEl.classList.toggle("is-low", low);
    }
    const setMetric = (selector, value) => {
      const el = $(selector);
      if (el) el.textContent = configured ? quantity(value) : "—";
    };
    setMetric("[data-inventory-available]", product.available);
    setMetric("[data-inventory-on-hand]", product.onHand);
    setMetric("[data-inventory-reserved]", product.reserved);
    setMetric("[data-inventory-safety-stock]", product.safetyStock);
    const availableEl = $("[data-inventory-available]");
    if (availableEl) availableEl.classList.toggle("is-low", low);
    return true;
  }

  function renderInventoryHistory(movements) {
    const history = $("[data-inventory-history]");
    if (!history) return;
    if (!movements.length) {
      history.innerHTML = '<p class="admin-hint">' + esc(t("Движений пока нет")) + "</p>";
      return;
    }
    history.innerHTML = movements.map((movement) => {
      const onHand = Number(movement.onHandDelta);
      const reserved = Number(movement.reservedDelta);
      const onHandClass = onHand > 0 ? " is-positive" : (onHand < 0 ? " is-negative" : "");
      const reservedClass = reserved > 0 ? " is-positive" : (reserved < 0 ? " is-negative" : "");
      return '<div class="admin-inventory-movement" data-inventory-movement-id="' + esc(movement.id) + '">' +
        '<div class="admin-inventory-movement-head">' +
          "<strong>" + esc(inventoryMovementLabel(movement.movementType)) + "</strong>" +
          "<span>" + esc(dateTimeLabel(movement.createdAt)) + "</span>" +
        "</div>" +
        '<div class="admin-inventory-movement-deltas">' +
          "<span>" + esc(t("Остаток")) + ': <b class="' + onHandClass.trim() + '">' + esc(signedQuantity(onHand)) + "</b></span>" +
          "<span>" + esc(t("Резерв")) + ': <b class="' + reservedClass.trim() + '">' + esc(signedQuantity(reserved)) + "</b></span>" +
        "</div>" +
        (movement.reason ? '<p class="admin-inventory-movement-meta">' + esc(t("Причина")) + ": " + esc(movement.reason) + "</p>" : "") +
      "</div>";
    }).join("");
  }

  async function loadInventoryHistory(product, requestId) {
    if (!product || !state.inventoryAccess) return;
    if (!product.variantId) {
      setInventoryHistoryMessage(t("Остаток не настроен"));
      return;
    }
    setInventoryHistoryMessage(t("Загрузка истории…"));
    try {
      const data = await api("/api/admin/inventory/movements?variantId=" + encodeURIComponent(product.variantId) + "&limit=50");
      if (requestId !== inventoryHistoryRequest || state.editingId !== product.id) return;
      renderInventoryHistory(Array.isArray(data.movements) ? data.movements : []);
    } catch (error) {
      if (requestId !== inventoryHistoryRequest || state.editingId !== product.id) return;
      const history = $("[data-inventory-history]");
      if (history) history.innerHTML = '<p class="admin-form-error">' + esc(error.message || t("Не удалось загрузить историю")) + "</p>";
    }
  }

  function newInventoryReceiptKey() {
    if (window.crypto && typeof window.crypto.randomUUID === "function") return window.crypto.randomUUID();
    return "receipt-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2);
  }

  function receiptQuantityInput() {
    return inventoryReceiptForm ? inventoryReceiptForm.elements.quantity : null;
  }

  function renderInventoryReceiptPreview() {
    if (!inventoryReceiptProduct) return;
    const product = inventoryReceiptProduct;
    const configured = Boolean(product.inventoryConfigured);
    const currentOnHand = configured ? Number(product.onHand) : 0;
    const currentReserved = configured ? Number(product.reserved) : 0;
    const currentSafetyStock = configured ? Number(product.safetyStock) : 0;
    const currentAvailable = configured ? Number(product.available) : 0;
    const input = receiptQuantityInput();
    const quantityValue = input ? Number(input.value) : NaN;
    const validQuantity = Number.isFinite(quantityValue) && quantityValue > 0;
    const newOnHand = validQuantity ? currentOnHand + quantityValue : null;
    const newAvailable = validQuantity ? newOnHand - currentReserved - currentSafetyStock : null;
    const setMetric = (selector, value) => {
      const el = $(selector);
      if (el) el.textContent = value === null || value === undefined || !Number.isFinite(Number(value)) ? "—" : quantity(value);
    };
    setMetric("[data-receipt-current-on-hand]", configured ? currentOnHand : 0);
    setMetric("[data-receipt-new-on-hand]", newOnHand);
    setMetric("[data-receipt-current-available]", configured ? currentAvailable : 0);
    setMetric("[data-receipt-new-available]", newAvailable);
    const hint = $("[data-inventory-receipt-hint]");
    if (hint) hint.hidden = configured;
    const submit = $("[data-submit-inventory-receipt]");
    if (submit) submit.disabled = inventoryReceiptSubmitting || !validQuantity;
  }

  function openInventoryReceiptModal() {
    const product = state.editingId ? state.products.find((item) => item.id === state.editingId) : null;
    if (!product || !state.inventoryAccess || !state.inventoryAdjustAccess || !product.variantId) return;
    inventoryReceiptProduct = product;
    inventoryReceiptKey = "";
    inventoryReceiptSubmitting = false;
    inventoryReceiptLastFocused = document.activeElement;
    if (inventoryReceiptForm) inventoryReceiptForm.reset();
    if (inventoryReceiptError) {
      inventoryReceiptError.hidden = true;
      inventoryReceiptError.textContent = "";
    }
    if (inventoryReceiptModal) {
      inventoryReceiptModal.classList.add("is-open");
      inventoryReceiptModal.setAttribute("aria-hidden", "false");
    }
    document.body.classList.add("has-dialog");
    renderInventoryReceiptPreview();
    setTimeout(() => {
      const input = receiptQuantityInput();
      if (input) input.focus();
    }, 80);
  }

  function closeInventoryReceiptModal(force = false) {
    if (!inventoryReceiptModal || !inventoryReceiptModal.classList.contains("is-open")) return;
    if (inventoryReceiptSubmitting && !force) return;
    inventoryReceiptModal.classList.remove("is-open");
    inventoryReceiptModal.setAttribute("aria-hidden", "true");
    inventoryReceiptSubmitting = false;
    inventoryReceiptKey = "";
    inventoryReceiptProduct = null;
    if (inventoryReceiptError) {
      inventoryReceiptError.hidden = true;
      inventoryReceiptError.textContent = "";
    }
    if (!formModal.classList.contains("is-open") &&
        !(bulkStatusModal && bulkStatusModal.classList.contains("is-open")) &&
        !(bulkPriceModal && bulkPriceModal.classList.contains("is-open"))) {
      document.body.classList.remove("has-dialog");
    }
    if (inventoryReceiptLastFocused && document.contains(inventoryReceiptLastFocused) && formModal.classList.contains("is-open")) {
      inventoryReceiptLastFocused.focus({ preventScroll: true });
    }
    inventoryReceiptLastFocused = null;
  }

  function newInventoryWasteKey() {
    return newInventoryReceiptKey();
  }

  function wasteQuantityInput() {
    return inventoryWasteForm ? inventoryWasteForm.elements.quantity : null;
  }

  function wasteReasonInput() {
    return inventoryWasteForm ? inventoryWasteForm.elements.reason : null;
  }

  function renderInventoryWastePreview() {
    if (!inventoryWasteProduct) return;
    const product = inventoryWasteProduct;
    const configured = Boolean(product.inventoryConfigured);
    const currentOnHand = configured ? Number(product.onHand) : 0;
    const currentReserved = configured ? Number(product.reserved) : 0;
    const currentSafetyStock = configured ? Number(product.safetyStock) : 0;
    const currentAvailable = configured ? Number(product.available) : 0;
    const maxWaste = configured ? Math.max(0, currentOnHand - currentReserved) : 0;
    const input = wasteQuantityInput();
    const quantityValue = input ? Number(input.value) : NaN;
    const positiveQuantity = Number.isFinite(quantityValue) && quantityValue > 0;
    const withinLimit = configured && positiveQuantity && quantityValue <= maxWaste + 0.0000001;
    const newOnHand = configured && positiveQuantity ? currentOnHand - quantityValue : null;
    const newAvailable = newOnHand === null ? null : newOnHand - currentReserved - currentSafetyStock;
    const setMetric = (selector, value) => {
      const el = $(selector);
      if (el) el.textContent = value === null || value === undefined || !Number.isFinite(Number(value)) ? "—" : quantity(value);
    };
    setMetric("[data-waste-current-on-hand]", configured ? currentOnHand : null);
    setMetric("[data-waste-quantity]", positiveQuantity ? quantityValue : null);
    setMetric("[data-waste-new-on-hand]", newOnHand);
    setMetric("[data-waste-reserved]", configured ? currentReserved : null);
    setMetric("[data-waste-current-available]", configured ? currentAvailable : null);
    setMetric("[data-waste-new-available]", newAvailable);
    const hint = $("[data-inventory-waste-hint]");
    if (hint) {
      hint.hidden = false;
      if (!configured) {
        hint.textContent = t("Остаток не настроен. Сначала оформите поступление.");
      } else if (positiveQuantity && !withinLimit) {
        hint.textContent = t("Недостаточно остатка") + ". " + t("Максимум к списанию") + ": " + quantity(maxWaste);
      } else {
        hint.textContent = t("Максимум к списанию") + ": " + quantity(maxWaste);
      }
    }
    const reason = wasteReasonInput();
    const submit = $("[data-submit-inventory-waste]");
    if (submit) {
      submit.disabled = inventoryWasteSubmitting || !configured || !withinLimit || !(reason && reason.value.trim());
    }
  }

  function openInventoryWasteModal() {
    const product = state.editingId ? state.products.find((item) => item.id === state.editingId) : null;
    if (!product || !state.inventoryAccess || !state.inventoryAdjustAccess || !product.variantId) return;
    inventoryWasteProduct = product;
    inventoryWasteKey = "";
    inventoryWasteSubmitting = false;
    inventoryWasteLastFocused = document.activeElement;
    if (inventoryWasteForm) inventoryWasteForm.reset();
    if (inventoryWasteError) {
      inventoryWasteError.hidden = true;
      inventoryWasteError.textContent = "";
    }
    if (inventoryWasteModal) {
      inventoryWasteModal.classList.add("is-open");
      inventoryWasteModal.setAttribute("aria-hidden", "false");
    }
    document.body.classList.add("has-dialog");
    renderInventoryWastePreview();
    setTimeout(() => {
      if (!inventoryWasteModal || !inventoryWasteModal.classList.contains("is-open")) return;
      if (inventoryWasteModal.contains(document.activeElement)) return;
      const input = wasteQuantityInput();
      if (input) input.focus();
    }, 80);
  }

  function closeInventoryWasteModal(force = false) {
    if (!inventoryWasteModal || !inventoryWasteModal.classList.contains("is-open")) return;
    if (inventoryWasteSubmitting && !force) return;
    inventoryWasteModal.classList.remove("is-open");
    inventoryWasteModal.setAttribute("aria-hidden", "true");
    inventoryWasteSubmitting = false;
    inventoryWasteKey = "";
    inventoryWasteProduct = null;
    if (inventoryWasteError) {
      inventoryWasteError.hidden = true;
      inventoryWasteError.textContent = "";
    }
    if (!formModal.classList.contains("is-open") &&
        !(inventoryReceiptModal && inventoryReceiptModal.classList.contains("is-open")) &&
        !(bulkStatusModal && bulkStatusModal.classList.contains("is-open")) &&
        !(bulkPriceModal && bulkPriceModal.classList.contains("is-open"))) {
      document.body.classList.remove("has-dialog");
    }
    if (inventoryWasteLastFocused && document.contains(inventoryWasteLastFocused) && formModal.classList.contains("is-open")) {
      inventoryWasteLastFocused.focus({ preventScroll: true });
    }
    inventoryWasteLastFocused = null;
  }

  function newInventoryAdjustmentKey() {
    return newInventoryReceiptKey();
  }

  function adjustmentActualInput() {
    return inventoryAdjustmentForm ? inventoryAdjustmentForm.elements.actualOnHand : null;
  }

  function adjustmentReasonInput() {
    return inventoryAdjustmentForm ? inventoryAdjustmentForm.elements.reason : null;
  }

  function renderInventoryAdjustmentPreview() {
    if (!inventoryAdjustmentProduct) return;
    const product = inventoryAdjustmentProduct;
    const configured = Boolean(product.inventoryConfigured);
    const currentOnHand = configured ? Number(product.onHand) : 0;
    const currentReserved = configured ? Number(product.reserved) : 0;
    const currentSafetyStock = configured ? Number(product.safetyStock) : 0;
    const input = adjustmentActualInput();
    const rawActual = input ? input.value.trim() : "";
    const actualValue = Number(rawActual);
    const validFormat = /^(?:\d+(?:\.\d{1,3})?|\.\d{1,3})$/.test(rawActual);
    const validActual = configured && validFormat && Number.isFinite(actualValue) && actualValue >= 0;
    const sameAsCurrent = validActual && Math.abs(actualValue - currentOnHand) < 0.0000001;
    const belowReserved = validActual && actualValue < currentReserved - 0.0000001;
    const hasVersion = product.inventoryVersion !== null && product.inventoryVersion !== undefined;
    const difference = validActual ? actualValue - currentOnHand : null;
    const newAvailable = validActual ? actualValue - currentReserved - currentSafetyStock : null;
    const setMetric = (selector, value) => {
      const el = $(selector);
      if (el) el.textContent = value === null || value === undefined || !Number.isFinite(Number(value)) ? "—" : quantity(value);
    };
    setMetric("[data-adjustment-current-on-hand]", configured ? currentOnHand : null);
    setMetric("[data-adjustment-new-on-hand]", validActual ? actualValue : null);
    setMetric("[data-adjustment-reserved]", configured ? currentReserved : null);
    setMetric("[data-adjustment-safety-stock]", configured ? currentSafetyStock : null);
    setMetric("[data-adjustment-new-available]", newAvailable);
    const differenceEl = $("[data-adjustment-difference]");
    if (differenceEl) differenceEl.textContent = difference === null ? "—" : signedQuantity(difference);
    const hint = $("[data-inventory-adjustment-hint]");
    if (hint) {
      hint.hidden = true;
      if (!configured) {
        hint.textContent = t("Остаток не настроен. Сначала оформите поступление.");
        hint.hidden = false;
      } else if (belowReserved) {
        hint.textContent = t("Фактический остаток не может быть меньше резерва") + ": " + quantity(currentReserved);
        hint.hidden = false;
      } else if (sameAsCurrent) {
        hint.textContent = t("Фактический остаток совпадает с текущим");
        hint.hidden = false;
      }
    }
    const reason = adjustmentReasonInput();
    const submit = $("[data-submit-inventory-adjustment]");
    if (submit) {
      submit.disabled = inventoryAdjustmentSubmitting ||
        !configured ||
        !validActual ||
        sameAsCurrent ||
        belowReserved ||
        !hasVersion ||
        !(reason && reason.value.trim());
    }
  }

  function openInventoryAdjustmentModal() {
    const product = state.editingId ? state.products.find((item) => item.id === state.editingId) : null;
    if (!product || !state.inventoryAccess || !state.inventoryAdjustAccess || !product.variantId) return;
    inventoryAdjustmentProduct = product;
    inventoryAdjustmentKey = "";
    inventoryAdjustmentSubmitting = false;
    inventoryAdjustmentLastFocused = document.activeElement;
    if (inventoryAdjustmentForm) inventoryAdjustmentForm.reset();
    if (inventoryAdjustmentError) {
      inventoryAdjustmentError.hidden = true;
      inventoryAdjustmentError.textContent = "";
    }
    if (inventoryAdjustmentModal) {
      inventoryAdjustmentModal.classList.add("is-open");
      inventoryAdjustmentModal.setAttribute("aria-hidden", "false");
    }
    document.body.classList.add("has-dialog");
    renderInventoryAdjustmentPreview();
    setTimeout(() => {
      if (!inventoryAdjustmentModal || !inventoryAdjustmentModal.classList.contains("is-open")) return;
      if (inventoryAdjustmentModal.contains(document.activeElement)) return;
      const input = adjustmentActualInput();
      if (input) input.focus();
    }, 80);
  }

  function closeInventoryAdjustmentModal(force = false) {
    if (!inventoryAdjustmentModal || !inventoryAdjustmentModal.classList.contains("is-open")) return;
    if (inventoryAdjustmentSubmitting && !force) return;
    inventoryAdjustmentModal.classList.remove("is-open");
    inventoryAdjustmentModal.setAttribute("aria-hidden", "true");
    inventoryAdjustmentSubmitting = false;
    inventoryAdjustmentKey = "";
    inventoryAdjustmentProduct = null;
    if (inventoryAdjustmentError) {
      inventoryAdjustmentError.hidden = true;
      inventoryAdjustmentError.textContent = "";
    }
    if (!formModal.classList.contains("is-open") &&
        !(inventoryReceiptModal && inventoryReceiptModal.classList.contains("is-open")) &&
        !(inventoryWasteModal && inventoryWasteModal.classList.contains("is-open")) &&
        !(bulkStatusModal && bulkStatusModal.classList.contains("is-open")) &&
        !(bulkPriceModal && bulkPriceModal.classList.contains("is-open"))) {
      document.body.classList.remove("has-dialog");
    }
    if (inventoryAdjustmentLastFocused && document.contains(inventoryAdjustmentLastFocused) && formModal.classList.contains("is-open")) {
      inventoryAdjustmentLastFocused.focus({ preventScroll: true });
    }
    inventoryAdjustmentLastFocused = null;
  }

  function updateProductInventory(product, inventory) {
    if (!product || !inventory) return product;
    const updated = {
      ...product,
      variantId: inventory.variantId || product.variantId,
      onHand: inventory.onHand,
      reserved: inventory.reserved,
      safetyStock: inventory.safetyStock,
      available: inventory.available,
      inventoryConfigured: inventory.inventoryConfigured,
      inventoryVersion: inventory.inventoryVersion
    };
    state.products = state.products.map((item) => item.id === product.id ? updated : item);
    return updated;
  }

  function render() {
    renderStats();
    renderProducts();
  }

  function renderStats() {
    const count = state.products.length;
    const categoryCount = state.categories.length;
    const average = count
      ? Math.round(state.products.reduce((sum, product) => sum + (Number(product.price) || 0), 0) / count)
      : 0;
    $("[data-stat-count]").textContent = count;
    $("[data-stat-categories]").textContent = categoryCount;
    $("[data-stat-average]").textContent = money(average);
  }

  function renderProducts() {
    const list = $("[data-admin-products]");
    const empty = $("[data-admin-empty]");
    const products = visibleProducts();

    if (!products.length) {
      list.innerHTML = "";
      empty.hidden = false;
      updateBulkUI();
      return;
    }

    empty.hidden = true;
    list.innerHTML = products.map((product) => {
      const displayName = I18n && typeof I18n.productName === "function" ? I18n.productName(product) : product.name;
      const displayCategory = I18n && typeof I18n.isKz === "function" && I18n.isKz() && product.categoryKz
        ? product.categoryKz
        : I18n.categoryName(product.category);
      const greenBadge = ["New", "Сезон", "Свежее"].includes(product.badge);
      const badge = product.badge
        ? '<span class="' + (greenBadge ? "is-green" : "") + '">' + esc(I18n.productBadge(product)) + "</span>"
        : "";
      const oldPrice = product.oldPrice ? "<s>" + money(product.oldPrice) + "</s>" : "";
      const status = ["active", "draft", "archived"].includes(product.status) ? product.status : "active";
      const selected = state.selectedIds.has(product.id);
      const select = '<label class="admin-product-select-cell" title="' + esc(t("Выбрать товар")) + '">' +
        '<input class="admin-product-select" type="checkbox" data-select-product="' + esc(product.id) + '"' + (selected ? " checked" : "") + ' aria-label="' + esc(t("Выбрать товар") + ": " + displayName) + '">' +
      "</label>";
      const restore = status === "archived"
        ? '<span class="admin-restore">' +
            '<span class="admin-restore-label">' + esc(t("Восстановить")) + ":</span>" +
            '<button class="admin-restore-button" type="button" data-restore="' + esc(product.id) + '" data-restore-status="active" aria-label="' + esc(t("Восстановить") + " " + t("Активен") + ": " + displayName) + '">' + esc(t("Активен")) + "</button>" +
            '<button class="admin-restore-button" type="button" data-restore="' + esc(product.id) + '" data-restore-status="draft" aria-label="' + esc(t("Восстановить") + " " + t("Черновик") + ": " + displayName) + '">' + esc(t("Черновик")) + "</button>" +
          "</span>"
        : "";
      const archiveButton = status !== "archived"
        ? '<button class="admin-icon-button is-danger" type="button" data-delete="' + esc(product.id) + '" aria-label="' + esc(t("Архивировать товар") + " " + displayName) + '" title="' + esc(t("Архивировать товар")) + '">' +
            '<svg class="icon"><use href="#i-archive"/></svg>' +
          "</button>"
        : "";
      return (
        '<div class="admin-product' + (selected ? " is-selected" : "") + '" data-admin-product="' + esc(product.id) + '" data-product-status="' + status + '">' +
          select +
          '<div class="admin-product-img">' +
            (product.image ? '<img src="' + esc(product.image) + '" alt="' + esc(product.name) + '">' : "") +
          "</div>" +
          '<div class="admin-product-main">' +
            "<strong>" + esc(displayName) + "</strong>" +
            "<span>" + esc(displayCategory) +
            (I18n.productPackage ? (I18n.productPackage(product) ? " · " + esc(I18n.productPackage(product)) : "") : (product.color ? " · " + esc(product.color) : "")) +
            (product.unitLabel && product.unitLabel !== product.color ? " · " + esc(I18n.productUnit(product)) : "") + "</span>" +
            '<span class="admin-product-status-row">' +
              '<span class="admin-product-status" data-status="' + status + '" data-product-status="' + status + '">' + esc(statusLabel(status)) + "</span>" +
              restore +
            "</span>" +
            inventorySummaryLine(product) +
          "</div>" +
          '<div class="admin-product-price">' + money(product.price) + oldPrice + "</div>" +
          '<div class="admin-product-badge">' + badge + "</div>" +
          '<div class="admin-product-actions">' +
            '<button class="admin-icon-button" type="button" data-edit="' + esc(product.id) + '" aria-label="' + esc(t("Редактировать")) + ' ' + esc(displayName) + '">' +
              '<svg class="icon"><use href="#i-edit"/></svg>' +
            "</button>" +
            archiveButton +
          "</div>" +
        "</div>"
      );
    }).join("");
    updateBulkUI();
  }

  /* ---------- Фильтры ---------- */
  const adminFilter = $("[data-admin-filter]");
  if (adminFilter) {
    adminFilter.addEventListener("change", () => {
      state.filter = adminFilter.value;
      renderProducts();
    });
  }

  const adminStatusFilter = $("[data-admin-status-filter]");
  if (adminStatusFilter) {
    adminStatusFilter.addEventListener("change", () => {
      state.statusFilter = adminStatusFilter.value;
      renderProducts();
    });
  }

  let searchTimer;
  $("[data-admin-search]").addEventListener("input", (event) => {
    state.query = event.target.value;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(renderProducts, 120);
  });

  $("[data-admin-products]").addEventListener("change", (event) => {
    const checkbox = event.target.closest("[data-select-product]");
    if (!checkbox) return;
    if (checkbox.checked) state.selectedIds.add(checkbox.dataset.selectProduct);
    else state.selectedIds.delete(checkbox.dataset.selectProduct);
    updateBulkUI();
  });

  if (bulkSelectVisible) {
    bulkSelectVisible.addEventListener("click", () => {
      visibleProducts().forEach((product) => state.selectedIds.add(product.id));
      syncSelectionUI();
    });
  }
  if (bulkClearSelection) {
    bulkClearSelection.addEventListener("click", () => {
      state.selectedIds.clear();
      syncSelectionUI();
    });
  }
  if (bulkPriceButton) {
    bulkPriceButton.addEventListener("click", () => openBulkPriceModal());
  }
  if (bulkStatusButton) {
    bulkStatusButton.addEventListener("click", () => openBulkStatusModal());
  }

  /* ---------- Форма ---------- */
  function setPreview(src) {
    const preview = $("[data-image-preview]");
    const image = $("img", preview);
    const placeholder = $("span", preview);
    if (src) {
      image.src = src;
      image.hidden = false;
      placeholder.hidden = true;
    } else {
      image.removeAttribute("src");
      image.hidden = true;
      placeholder.hidden = false;
    }
  }

  function galleryPrimaryPath() {
    return productForm && productForm.elements.image ? productForm.elements.image.value.trim() : "";
  }

  function setMainImagePath(path) {
    if (!productForm || !productForm.elements.image) return;
    const value = String(path || "").trim();
    productForm.elements.image.value = value;
    setPreview(value);
  }

  function galleryItemsForRender() {
    if (state.editingId) {
      return state.galleryImages.map((image, index) => ({
        id: image.id || "",
        url: image.url || "",
        alt: image.alt || "",
        isPrimary: Boolean(image.isPrimary),
        sortOrder: Number(image.sortOrder || index),
        index
      }));
    }
    const primary = galleryPrimaryPath();
    return state.pendingImages.map((url, index) => ({
      id: "",
      url,
      alt: productForm && productForm.elements.name ? productForm.elements.name.value.trim() : "",
      isPrimary: url === primary || (!primary && index === 0),
      sortOrder: index,
      index
    }));
  }

  function renderGallery() {
    const list = $("[data-gallery-list]");
    const empty = $("[data-gallery-empty]");
    if (!list) return;
    const items = galleryItemsForRender();
    if (empty) empty.hidden = items.length > 0;
    list.innerHTML = items.map((item) => {
      const disabled = state.galleryBusy ? " disabled" : "";
      const primaryDisabled = item.isPrimary || state.galleryBusy ? " disabled" : "";
      const upDisabled = item.index === 0 || state.galleryBusy ? " disabled" : "";
      const downDisabled = item.index === items.length - 1 || state.galleryBusy ? " disabled" : "";
      return (
        '<article class="admin-gallery-item' + (item.isPrimary ? " is-primary" : "") + '" data-gallery-item data-gallery-index="' + item.index + '" data-gallery-id="' + esc(item.id) + '" data-gallery-url="' + esc(item.url) + '">' +
          '<div class="admin-gallery-thumb">' +
            '<img src="' + esc(item.url) + '" alt="' + esc(item.alt || t("Фото")) + '" loading="lazy">' +
          '</div>' +
          '<div class="admin-gallery-meta">' +
            '<span class="admin-gallery-primary-label">' + (item.isPrimary ? esc(t("Главное")) : "") + '</span>' +
            '<div class="admin-gallery-actions">' +
              '<button type="button" class="btn btn-ghost btn-sm" data-gallery-action="primary" aria-label="' + esc(t("Сделать главной")) + '" title="' + esc(t("Сделать главной")) + '"' + primaryDisabled + '>' + esc(t("Главное")) + '</button>' +
              '<button type="button" class="btn btn-ghost btn-sm" data-gallery-action="up" aria-label="' + esc(t("Вверх")) + '" title="' + esc(t("Вверх")) + '"' + upDisabled + '>↑</button>' +
              '<button type="button" class="btn btn-ghost btn-sm" data-gallery-action="down" aria-label="' + esc(t("Вниз")) + '" title="' + esc(t("Вниз")) + '"' + downDisabled + '>↓</button>' +
              '<button type="button" class="btn btn-ghost btn-sm" data-gallery-action="remove" aria-label="' + esc(t("Удалить")) + '" title="' + esc(t("Удалить")) + '"' + disabled + '>' + esc(t("Удалить")) + '</button>' +
            '</div>' +
          '</div>' +
        '</article>'
      );
    }).join("");
  }

  function applyGalleryPayload(productId, payload) {
    state.galleryImages = Array.isArray(payload && payload.images) ? payload.images.slice() : [];
    const primary = (payload && payload.image) ||
      (state.galleryImages.find((image) => image.isPrimary) || {}).url || "";
    setMainImagePath(primary);
    const product = state.products.find((item) => item.id === productId);
    if (product) {
      product.images = state.galleryImages.slice();
      product.image = primary;
    }
    renderGallery();
    render();
  }

  function setGalleryStatus(message, isError = false) {
    const status = $("[data-gallery-status]");
    if (!status) return;
    status.textContent = message || "";
    status.style.color = isError ? "var(--accent)" : "";
  }

  async function handleGalleryAction(action, index) {
    if (state.galleryBusy) return;
    const items = galleryItemsForRender();
    const item = items[index];
    if (!item) return;
    if (!state.editingId) {
      if (action === "primary") {
        setMainImagePath(item.url);
      } else if (action === "up" && index > 0) {
        const current = state.pendingImages[index];
        state.pendingImages[index] = state.pendingImages[index - 1];
        state.pendingImages[index - 1] = current;
      } else if (action === "down" && index < state.pendingImages.length - 1) {
        const current = state.pendingImages[index];
        state.pendingImages[index] = state.pendingImages[index + 1];
        state.pendingImages[index + 1] = current;
      } else if (action === "remove") {
        state.pendingImages.splice(index, 1);
        if (galleryPrimaryPath() === item.url) {
          setMainImagePath(state.pendingImages[0] || "");
        }
      }
      renderGallery();
      return;
    }

    state.galleryBusy = true;
    renderGallery();
    setGalleryStatus(t("Сохраняем…"));
    try {
      let payload;
      if (action === "primary") {
        payload = await api("/api/admin/products/" + encodeURIComponent(state.editingId) + "/images/" + encodeURIComponent(item.id) + "/primary", { method: "POST" });
      } else if (action === "up" || action === "down") {
        const ids = items.map((entry) => entry.id);
        const target = action === "up" ? index - 1 : index + 1;
        if (target < 0 || target >= ids.length) return;
        const current = ids[index];
        ids[index] = ids[target];
        ids[target] = current;
        payload = await api("/api/admin/products/" + encodeURIComponent(state.editingId) + "/images/reorder", {
          method: "POST",
          body: JSON.stringify({ imageIds: ids })
        });
      } else if (action === "remove") {
        payload = await api("/api/admin/products/" + encodeURIComponent(state.editingId) + "/images/" + encodeURIComponent(item.id), { method: "DELETE" });
      }
      if (payload) applyGalleryPayload(state.editingId, payload);
      setGalleryStatus("");
    } catch (error) {
      setGalleryStatus(error.message, true);
      showToast(error.message);
    } finally {
      state.galleryBusy = false;
      renderGallery();
    }
  }

  function bindGallery() {
    const list = $("[data-gallery-list]");
    if (list) {
      list.addEventListener("click", (event) => {
        const control = event.target.closest("[data-gallery-action]");
        if (!control) return;
        const card = control.closest("[data-gallery-item]");
        if (!card) return;
        handleGalleryAction(control.dataset.galleryAction, Number(card.dataset.galleryIndex));
      });
    }
    const file = $("[data-gallery-file]");
    if (file) {
      file.addEventListener("change", async (event) => {
        const files = Array.from(event.target.files || []);
        if (!files.length || !productForm) return;
        state.galleryUploading = true;
        setGalleryStatus(t("Готовим фото…"));
        try {
          for (const fileItem of files) {
            if (!fileItem.type.startsWith("image/")) {
              setGalleryStatus(t("Выберите файл изображения"), true);
              continue;
            }
            if (fileItem.size > 20 * 1024 * 1024) {
              setGalleryStatus(t("Файл больше 20 МБ"), true);
              continue;
            }
            setGalleryStatus(t("Загружаем фото…"));
            const dataUrl = await compressImage(fileItem);
            const uploaded = await api("/api/admin/upload", {
              method: "POST",
              body: JSON.stringify({ filename: fileItem.name, data: dataUrl })
            });
            if (state.editingId) {
              const payload = await api("/api/admin/products/" + encodeURIComponent(state.editingId) + "/images", {
                method: "POST",
                body: JSON.stringify({ image: uploaded.path })
              });
              applyGalleryPayload(state.editingId, payload);
            } else {
              state.pendingImages.push(uploaded.path);
              if (!galleryPrimaryPath()) setMainImagePath(uploaded.path);
              renderGallery();
            }
          }
          setGalleryStatus(t("Фото загружено"));
          showToast(t("Фото загружено"));
        } catch (error) {
          setGalleryStatus(error.message, true);
          showToast(error.message);
        } finally {
          state.galleryUploading = false;
          event.target.value = "";
        }
      });
    }
  }

  function variantPrice(value) {
    return value == null ? "—" : money(Number(value) / 100);
  }

  function renderVariants(product) {
    if (!variantsSection || !variantsList) return;
    variantsSection.hidden = !product;
    if (!product) {
      variantsList.innerHTML = "";
      if (variantsEmpty) variantsEmpty.hidden = true;
      return;
    }
    const variants = Array.isArray(product.variants) ? product.variants : [];
    if (variantsEmpty) variantsEmpty.hidden = variants.length > 0;
    variantsList.innerHTML = variants.map((variant) => {
      const defaultBadge = variant.is_default
        ? '<span class="admin-variant-badge is-default">' + esc(t("Основной")) + "</span>"
        : "";
      const inactiveBadge = !variant.is_active
        ? '<span class="admin-variant-badge is-inactive">' + esc(t("Неактивен")) + "</span>"
        : "";
      const oldPrice = variant.compare_at_price_minor == null
        ? ""
        : '<span class="admin-variant-meta">' + esc(t("Старая цена")) + ": " + esc(variantPrice(variant.compare_at_price_minor)) + "</span>";
      const actions = [];
      actions.push('<button class="btn btn-ghost btn-sm" type="button" data-variant-edit="' + esc(variant.id) + '">' + esc(t("Редактировать")) + "</button>");
      if (variant.is_active && !variant.is_default) {
        actions.push('<button class="btn btn-ghost btn-sm" type="button" data-variant-default="' + esc(variant.id) + '">' + esc(t("Сделать основным")) + "</button>");
        actions.push('<button class="btn btn-ghost btn-sm" type="button" data-variant-deactivate="' + esc(variant.id) + '">' + esc(t("Деактивировать")) + "</button>");
      }
      return (
        '<div class="admin-variant-row" data-variant-row="' + esc(variant.id) + '">' +
          '<div class="admin-variant-main">' +
            "<strong>" + esc(variant.variant_key) + "</strong>" +
            defaultBadge + inactiveBadge +
            '<span class="admin-variant-price">' + esc(variantPrice(variant.price_minor)) + "</span>" +
            oldPrice +
          "</div>" +
          '<div class="admin-variant-meta">' +
            "<span>SKU: " + esc(variant.sku) + "</span>" +
            "<span>" + esc(t("Фасовка")) + ": " + esc(variant.size_label || "—") + "</span>" +
            "<span>" + esc(t("Единица учёта")) + ": " + esc(variant.unit_label || "—") + "</span>" +
          "</div>" +
          '<div class="admin-variant-actions">' + actions.join("") + "</div>" +
        "</div>"
      );
    }).join("");
  }

  function applyVariantResult(data) {
    const product = state.editingProduct;
    if (!product) return;
    const variants = Array.isArray(data && data.variants) ? data.variants : (product.variants || []);
    product.variants = variants;
    const listProduct = state.products.find((item) => item.id === product.id);
    if (listProduct) listProduct.variants = variants;
    const variant = data && data.variant;
    if (variant && variant.is_default) {
      const saleUnit = SALE_UNIT_BY_LABEL[variant.unit_label] || product.saleUnit;
      const updated = {
        price: Number(variant.price_minor) / 100,
        oldPrice: variant.compare_at_price_minor == null ? null : Number(variant.compare_at_price_minor) / 100,
        color: variant.size_label || "",
        saleUnit,
        unitLabel: variant.unit_label || "",
        gtin: variant.gtin == null ? "" : variant.gtin,
        costPrice: variant.cost_price_minor == null ? null : Number(variant.cost_price_minor) / 100
      };
      Object.assign(product, updated);
      if (listProduct) Object.assign(listProduct, updated);
      if (productForm) {
        productForm.elements.price.value = updated.price;
        productForm.elements.oldPrice.value = updated.oldPrice == null ? "" : updated.oldPrice;
        productForm.elements.unit.value = updated.color;
        productForm.elements.saleUnit.value = updated.saleUnit || "";
        productForm.elements.unitLabel.value = updated.unitLabel;
        productForm.elements.gtin.value = updated.gtin;
        productForm.elements.costPrice.value = updated.costPrice == null ? "" : updated.costPrice;
        state.unitBaselineSaleUnit = updated.saleUnit || null;
        state.unitBaselineUnitLabel = updated.unitLabel;
      }
    }
    renderVariants(product);
    render();
  }

  function setVariantError(message) {
    if (!variantError) return;
    variantError.textContent = message || "";
    variantError.hidden = !message;
  }

  function openVariantModal(variant = null) {
    if (!state.editingProduct || !variantModal || !variantForm) return;
    variantEditingId = variant ? variant.id : null;
    variantLastFocused = document.activeElement;
    variantForm.reset();
    setVariantError("");
    const form = variantForm.elements;
    const title = $("[data-variant-title]");
    if (title) title.textContent = t(variant ? "Редактировать вариант" : "Добавить вариант");
    form.variantKey.value = variant ? variant.variant_key : "";
    form.sku.value = variant ? variant.sku : "";
    form.sizeLabel.value = variant ? (variant.size_label || "") : "";
    form.unitLabel.value = variant
      ? (variant.unit_label || SALE_UNIT_LABELS[state.editingProduct.saleUnit] || "упаковка")
      : (SALE_UNIT_LABELS[state.editingProduct.saleUnit] || "упаковка");
    form.price.value = variant && variant.price_minor != null ? String(Number(variant.price_minor) / 100) : "";
    form.compareAtPrice.value = variant && variant.compare_at_price_minor != null
      ? String(Number(variant.compare_at_price_minor) / 100)
      : "";
    form.gtin.value = variant && variant.gtin != null ? variant.gtin : "";
    form.cost.value = variant && variant.cost_price_minor != null
      ? String(Number(variant.cost_price_minor) / 100)
      : "";
    form.isActive.checked = variant ? Boolean(variant.is_active) : true;
    form.isDefault.checked = variant ? Boolean(variant.is_default) : false;
    form.isActive.disabled = Boolean(variant && variant.is_default);
    form.isDefault.disabled = Boolean(variant && variant.is_default);
    variantModal.classList.add("is-open");
    variantModal.setAttribute("aria-hidden", "false");
    document.body.classList.add("has-dialog");
    setTimeout(() => form.variantKey.focus(), 80);
  }

  function closeVariantModal(force = false) {
    if (!variantModal || !variantModal.classList.contains("is-open")) return;
    if (variantSubmitting && !force) return;
    variantModal.classList.remove("is-open");
    variantModal.setAttribute("aria-hidden", "true");
    variantEditingId = null;
    variantSubmitting = false;
    setVariantError("");
    if (!formModal.classList.contains("is-open") &&
        !(inventoryReceiptModal && inventoryReceiptModal.classList.contains("is-open")) &&
        !(inventoryWasteModal && inventoryWasteModal.classList.contains("is-open")) &&
        !(inventoryAdjustmentModal && inventoryAdjustmentModal.classList.contains("is-open"))) {
      document.body.classList.remove("has-dialog");
    }
    if (variantLastFocused && document.contains(variantLastFocused) && formModal.classList.contains("is-open")) {
      variantLastFocused.focus({ preventScroll: true });
    }
    variantLastFocused = null;
  }

  function openForm(product = null) {
    const historyRequest = ++inventoryHistoryRequest;
    productForm.reset();
    state.editingId = product ? product.id : null;
    state.editingProduct = product || null;
    state.uploading = false;
    state.galleryImages = product && Array.isArray(product.images) ? product.images.slice() : [];
    state.pendingImages = [];
    state.galleryUploading = false;
    state.galleryBusy = false;
    setGalleryStatus("");
    $("[data-form-mode]").textContent = product ? "Редактирование" : "Новый товар";
    $("[data-form-title]").textContent = product ? "Изменить товар" : "Добавить товар";
    $("[data-form-error]").hidden = true;
    $("[data-upload-status]").textContent = "";
    $("[data-upload-status]").style.color = "";
    const categoryValue = product ? (product.categoryCode || product.category || "") : "";
    populateProductCategoryOptions(categoryValue);
    const saleUnitValue = product && SALE_UNIT_LABELS[product.saleUnit] ? product.saleUnit : "";
    const storedUnitLabel = product && typeof product.unitLabel === "string" ? product.unitLabel : "";
    productForm.elements.saleUnit.value = saleUnitValue;
    productForm.elements.unitLabel.value = product ? storedUnitLabel : "";
    state.unitBaselineSaleUnit = product ? saleUnitValue : null;
    state.unitBaselineUnitLabel = product ? storedUnitLabel : "";

    if (product) {
      productForm.elements.name.value = product.name || "";
      productForm.elements.nameKz.value = product.nameKz || "";
      productForm.elements.category.value = categoryValue;
      productForm.elements.unit.value = product.color || "";
      productForm.elements.price.value = product.price || "";
      productForm.elements.oldPrice.value = product.oldPrice || "";
      productForm.elements.gtin.value = product.gtin || "";
      productForm.elements.costPrice.value = product.costPrice == null ? "" : product.costPrice;
      productForm.elements.badge.value = product.badge || "";
      productForm.elements.status.value = ["active", "draft", "archived"].includes(product.status)
        ? product.status
        : "active";
      productForm.elements.description.value = product.description || "";
      productForm.elements.descriptionKz.value = product.descriptionKz || "";
      productForm.elements.details.value = (product.details || []).join("\n");
      productForm.elements.detailsKz.value = (product.detailsKz || []).join("\n");
      productForm.elements.image.value = product.image || "";
      setPreview(product.image || "");
      const homeSections = Array.isArray(product.homeSections) ? product.homeSections : [];
      $$('[data-home-sections] input[name="homeSections"]').forEach((input) => {
        input.checked = homeSections.includes(input.value);
      });
      productForm.elements.homeOrder.value = product.homeOrder !== null &&
        product.homeOrder !== undefined && Number.isFinite(Number(product.homeOrder))
        ? String(product.homeOrder)
        : "";
    } else {
      productForm.elements.image.value = "";
      setPreview("");
      productForm.elements.status.value = "active";
      $$('[data-home-sections] input[name="homeSections"]').forEach((input) => { input.checked = false; });
      productForm.elements.homeOrder.value = "";
    }

    const inventoryVisible = renderInventorySection(product);
    lastFocused = document.activeElement;
    formModal.classList.add("is-open");
    formModal.setAttribute("aria-hidden", "false");
    document.body.classList.add("has-dialog");
    renderGallery();
    renderVariants(product);
    if (inventoryVisible) loadInventoryHistory(product, historyRequest);
    setTimeout(() => $("#productName").focus(), 80);
  }

  function closeForm() {
    closeVariantModal(true);
    if (inventoryAdjustmentModal && inventoryAdjustmentModal.classList.contains("is-open")) closeInventoryAdjustmentModal(true);
    if (inventoryWasteModal && inventoryWasteModal.classList.contains("is-open")) closeInventoryWasteModal(true);
    if (inventoryReceiptModal && inventoryReceiptModal.classList.contains("is-open")) closeInventoryReceiptModal(true);
    if (!formModal.classList.contains("is-open")) return;
    inventoryHistoryRequest += 1;
    formModal.classList.remove("is-open");
    formModal.setAttribute("aria-hidden", "true");
    document.body.classList.remove("has-dialog");
    state.editingId = null;
    state.editingProduct = null;
    state.uploading = false;
    state.galleryImages = [];
    state.pendingImages = [];
    state.galleryUploading = false;
    state.galleryBusy = false;
    if (lastFocused && document.contains(lastFocused)) lastFocused.focus({ preventScroll: true });
  }

  $$("[data-add-product]").forEach((button) => button.addEventListener("click", () => openForm()));
  $$("[data-close-form]").forEach((el) => el.addEventListener("click", closeForm));

  const variantAddButton = $("[data-variant-add]");
  if (variantAddButton) {
    variantAddButton.addEventListener("click", () => openVariantModal());
  }
  if (variantsList) {
    variantsList.addEventListener("click", async (event) => {
      const editButton = event.target.closest("[data-variant-edit]");
      if (editButton) {
        const variant = (state.editingProduct && Array.isArray(state.editingProduct.variants) ? state.editingProduct.variants : [])
          .find((item) => item.id === editButton.dataset.variantEdit);
        if (variant) openVariantModal(variant);
        return;
      }
      const defaultButton = event.target.closest("[data-variant-default]");
      if (defaultButton) {
        if (!state.editingProduct) return;
        defaultButton.disabled = true;
        try {
          const data = await api(
            "/api/admin/products/" + encodeURIComponent(state.editingProduct.id) + "/variants/" + encodeURIComponent(defaultButton.dataset.variantDefault),
            { method: "PATCH", body: JSON.stringify({ is_default: true, is_active: true }) }
          );
          applyVariantResult(data);
          showToast("Вариант назначен основным");
        } catch (error) {
          showToast(error.message || "Не удалось назначить основной вариант");
          defaultButton.disabled = false;
        }
        return;
      }
      const deactivateButton = event.target.closest("[data-variant-deactivate]");
      if (deactivateButton) {
        if (!state.editingProduct) return;
        deactivateButton.disabled = true;
        try {
          const data = await api(
            "/api/admin/products/" + encodeURIComponent(state.editingProduct.id) + "/variants/" + encodeURIComponent(deactivateButton.dataset.variantDeactivate),
            { method: "DELETE" }
          );
          applyVariantResult(data);
          showToast("Вариант деактивирован");
        } catch (error) {
          showToast(error.message || "Не удалось деактивировать вариант");
          deactivateButton.disabled = false;
        }
      }
    });
  }
  document.addEventListener("click", (event) => {
    if (event.target.closest("[data-close-variant-modal]")) closeVariantModal();
  });
  if (variantForm) {
    variantForm.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (variantSubmitting || !state.editingProduct) return;
      const form = variantForm.elements;
      const variantKey = form.variantKey.value.trim();
      const sku = form.sku.value.trim();
      const priceRaw = form.price.value.trim();
      const compareRaw = form.compareAtPrice.value.trim();
      const costRaw = form.cost.value.trim();
      const price = Number(priceRaw);
      const compare = compareRaw === "" ? null : Number(compareRaw);
      const cost = costRaw === "" ? null : Number(costRaw);
      if (!variantKey) return setVariantError("Укажите ключ варианта");
      if (!sku) return setVariantError("Укажите SKU варианта");
      if (priceRaw === "" || !Number.isFinite(price) || price < 0) return setVariantError("Укажите цену варианта");
      if (compareRaw !== "" && (!Number.isFinite(compare) || compare < 0)) return setVariantError("Укажите корректную старую цену");
      if (costRaw !== "" && (!Number.isFinite(cost) || cost < 0)) return setVariantError("Укажите корректную закупочную цену");
      const body = {
        variant_key: variantKey,
        sku,
        size_label: form.sizeLabel.value.trim(),
        unit_label: form.unitLabel.value,
        gtin: form.gtin.value,
        cost_price_minor: cost === null ? null : Math.round(cost * 100),
        price_minor: Math.round(price * 100),
        compare_at_price_minor: compare === null ? null : Math.round(compare * 100),
        is_active: form.isActive.checked,
        is_default: form.isDefault.checked
      };
      variantSubmitting = true;
      if (variantSubmit) variantSubmit.disabled = true;
      setVariantError("");
      try {
        const path = "/api/admin/products/" + encodeURIComponent(state.editingProduct.id) + "/variants" +
          (variantEditingId ? "/" + encodeURIComponent(variantEditingId) : "");
        const data = await api(path, { method: variantEditingId ? "PATCH" : "POST", body: JSON.stringify(body) });
        applyVariantResult(data);
        closeVariantModal(true);
        showToast("Вариант сохранён");
      } catch (error) {
        setVariantError(error.message || "Не удалось сохранить вариант");
      } finally {
        variantSubmitting = false;
        if (variantSubmit) variantSubmit.disabled = false;
      }
    });
  }

  const inventoryReceiptButton = $("[data-inventory-receipt]");
  if (inventoryReceiptButton) {
    inventoryReceiptButton.addEventListener("click", openInventoryReceiptModal);
  }
  $$("[data-close-inventory-receipt]").forEach((el) => {
    el.addEventListener("click", () => closeInventoryReceiptModal());
  });
  if (inventoryReceiptForm) {
    inventoryReceiptForm.addEventListener("input", () => {
      inventoryReceiptKey = "";
      if (inventoryReceiptError) {
        inventoryReceiptError.hidden = true;
        inventoryReceiptError.textContent = "";
      }
      renderInventoryReceiptPreview();
    });
    inventoryReceiptForm.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (inventoryReceiptSubmitting) return;
      const product = inventoryReceiptProduct;
      const input = receiptQuantityInput();
      const rawQuantity = input ? input.value.trim() : "";
      const quantityValue = Number(rawQuantity);
      const showReceiptError = (message) => {
        if (!inventoryReceiptError) return;
        inventoryReceiptError.textContent = t(message);
        inventoryReceiptError.hidden = false;
      };
      if (!product) return;
      if (!rawQuantity || !Number.isFinite(quantityValue) || quantityValue <= 0) {
        showReceiptError("Укажите положительное количество");
        return;
      }
      if (!inventoryReceiptKey) inventoryReceiptKey = newInventoryReceiptKey();
      const reason = inventoryReceiptForm.elements.reason ? inventoryReceiptForm.elements.reason.value.trim() : "";
      const expectedVersion = product.inventoryVersion === null || product.inventoryVersion === undefined
        ? null
        : product.inventoryVersion;
      inventoryReceiptSubmitting = true;
      const submit = $("[data-submit-inventory-receipt]");
      if (submit) submit.disabled = true;
      if (inventoryReceiptError) {
        inventoryReceiptError.hidden = true;
        inventoryReceiptError.textContent = "";
      }
      try {
        const data = await api("/api/admin/products/" + encodeURIComponent(product.id) + "/inventory/operations", {
          method: "POST",
          headers: { "Idempotency-Key": inventoryReceiptKey },
          body: JSON.stringify({
            operation: "receipt",
            quantity: rawQuantity,
            reason,
            expectedVersion
          })
        });
        inventoryReceiptKey = "";
        const updated = updateProductInventory(product, data.inventory);
        closeInventoryReceiptModal(true);
        render();
        if (state.editingId === updated.id) {
          renderInventorySection(updated);
          const historyRequest = ++inventoryHistoryRequest;
          loadInventoryHistory(updated, historyRequest);
        }
        showToast(data.replayed
          ? t("Поступление уже обработано")
          : t("Поступление оформлено") + ": +" + quantity(quantityValue));
      } catch (error) {
        showReceiptError(error.message || "Не удалось выполнить поступление");
        if (error.status === 409) inventoryReceiptKey = "";
      } finally {
        inventoryReceiptSubmitting = false;
        if (inventoryReceiptModal && inventoryReceiptModal.classList.contains("is-open")) {
          renderInventoryReceiptPreview();
        }
      }
    });
  }

  const inventoryWasteButton = $("[data-inventory-waste]");
  if (inventoryWasteButton) {
    inventoryWasteButton.addEventListener("click", openInventoryWasteModal);
  }
  $$("[data-close-inventory-waste]").forEach((el) => {
    el.addEventListener("click", () => closeInventoryWasteModal());
  });
  if (inventoryWasteForm) {
    inventoryWasteForm.addEventListener("input", () => {
      inventoryWasteKey = "";
      if (inventoryWasteError) {
        inventoryWasteError.hidden = true;
        inventoryWasteError.textContent = "";
      }
      renderInventoryWastePreview();
    });
    inventoryWasteForm.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (inventoryWasteSubmitting) return;
      const product = inventoryWasteProduct;
      const input = wasteQuantityInput();
      const reasonInput = wasteReasonInput();
      const rawQuantity = input ? input.value.trim() : "";
      const quantityValue = Number(rawQuantity);
      const reason = reasonInput ? reasonInput.value.trim() : "";
      const showWasteError = (message) => {
        if (!inventoryWasteError) return;
        inventoryWasteError.textContent = t(message);
        inventoryWasteError.hidden = false;
      };
      if (!product) return;
      if (!product.inventoryConfigured) {
        showWasteError("Остаток не настроен");
        return;
      }
      if (!rawQuantity || !Number.isFinite(quantityValue) || quantityValue <= 0) {
        showWasteError("Укажите положительное количество");
        return;
      }
      const maxWaste = Math.max(0, Number(product.onHand) - Number(product.reserved));
      if (quantityValue > maxWaste + 0.0000001) {
        showWasteError("Недостаточно остатка для списания");
        return;
      }
      if (!reason) {
        showWasteError("Укажите причину списания");
        return;
      }
      if (!inventoryWasteKey) inventoryWasteKey = newInventoryWasteKey();
      const expectedVersion = product.inventoryVersion === null || product.inventoryVersion === undefined
        ? null
        : product.inventoryVersion;
      inventoryWasteSubmitting = true;
      const submit = $("[data-submit-inventory-waste]");
      if (submit) submit.disabled = true;
      if (inventoryWasteError) {
        inventoryWasteError.hidden = true;
        inventoryWasteError.textContent = "";
      }
      try {
        const data = await api("/api/admin/products/" + encodeURIComponent(product.id) + "/inventory/operations", {
          method: "POST",
          headers: { "Idempotency-Key": inventoryWasteKey },
          body: JSON.stringify({
            operation: "waste",
            quantity: rawQuantity,
            reason,
            expectedVersion
          })
        });
        inventoryWasteKey = "";
        const updated = updateProductInventory(product, data.inventory);
        closeInventoryWasteModal(true);
        render();
        if (state.editingId === updated.id) {
          renderInventorySection(updated);
          const historyRequest = ++inventoryHistoryRequest;
          loadInventoryHistory(updated, historyRequest);
        }
        showToast(data.replayed
          ? t("Списание уже обработано")
          : t("Списание оформлено") + ": −" + quantity(quantityValue));
      } catch (error) {
        showWasteError(error.message || "Не удалось выполнить списание");
        if (error.status === 409) inventoryWasteKey = "";
      } finally {
        inventoryWasteSubmitting = false;
        if (inventoryWasteModal && inventoryWasteModal.classList.contains("is-open")) {
          renderInventoryWastePreview();
        }
      }
    });
  }

  const inventoryAdjustmentButton = $("[data-inventory-adjustment]");
  if (inventoryAdjustmentButton) {
    inventoryAdjustmentButton.addEventListener("click", openInventoryAdjustmentModal);
  }
  $$("[data-close-inventory-adjustment]").forEach((el) => {
    el.addEventListener("click", () => closeInventoryAdjustmentModal());
  });
  if (inventoryAdjustmentForm) {
    inventoryAdjustmentForm.addEventListener("input", () => {
      inventoryAdjustmentKey = "";
      if (inventoryAdjustmentError) {
        inventoryAdjustmentError.hidden = true;
        inventoryAdjustmentError.textContent = "";
      }
      renderInventoryAdjustmentPreview();
    });
    inventoryAdjustmentForm.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (inventoryAdjustmentSubmitting) return;
      const product = inventoryAdjustmentProduct;
      const input = adjustmentActualInput();
      const reasonInput = adjustmentReasonInput();
      const rawActual = input ? input.value.trim() : "";
      const actualValue = Number(rawActual);
      const reason = reasonInput ? reasonInput.value.trim() : "";
      const validFormat = /^(?:\d+(?:\.\d{1,3})?|\.\d{1,3})$/.test(rawActual);
      const showAdjustmentError = (message) => {
        if (!inventoryAdjustmentError) return;
        inventoryAdjustmentError.textContent = t(message);
        inventoryAdjustmentError.hidden = false;
      };
      if (!product) return;
      if (!product.inventoryConfigured) {
        showAdjustmentError("Остаток не настроен");
        return;
      }
      if (!rawActual || !validFormat || !Number.isFinite(actualValue) || actualValue < 0) {
        showAdjustmentError("Укажите фактический остаток");
        return;
      }
      const currentOnHand = Number(product.onHand);
      const currentReserved = Number(product.reserved);
      if (actualValue < currentReserved - 0.0000001) {
        showAdjustmentError("Фактический остаток не может быть меньше резерва");
        return;
      }
      if (Math.abs(actualValue - currentOnHand) < 0.0000001) {
        showAdjustmentError("Фактический остаток совпадает с текущим");
        return;
      }
      if (!reason) {
        showAdjustmentError("Укажите причину корректировки");
        return;
      }
      const expectedVersion = product.inventoryVersion;
      if (expectedVersion === null || expectedVersion === undefined) {
        showAdjustmentError("Укажите версию остатка");
        return;
      }
      if (!inventoryAdjustmentKey) inventoryAdjustmentKey = newInventoryAdjustmentKey();
      inventoryAdjustmentSubmitting = true;
      const submit = $("[data-submit-inventory-adjustment]");
      if (submit) submit.disabled = true;
      if (inventoryAdjustmentError) {
        inventoryAdjustmentError.hidden = true;
        inventoryAdjustmentError.textContent = "";
      }
      try {
        const data = await api("/api/admin/products/" + encodeURIComponent(product.id) + "/inventory/operations", {
          method: "POST",
          headers: { "Idempotency-Key": inventoryAdjustmentKey },
          body: JSON.stringify({
            operation: "adjustment",
            actualOnHand: rawActual,
            reason,
            expectedVersion
          })
        });
        inventoryAdjustmentKey = "";
        const updated = updateProductInventory(product, data.inventory);
        closeInventoryAdjustmentModal(true);
        render();
        if (state.editingId === updated.id) {
          renderInventorySection(updated);
          const historyRequest = ++inventoryHistoryRequest;
          loadInventoryHistory(updated, historyRequest);
        }
        const deltaValue = Number(data.movement && data.movement.onHandDelta);
        const deltaLabel = Number.isFinite(deltaValue)
          ? signedQuantity(deltaValue)
          : signedQuantity(actualValue - currentOnHand);
        showToast(data.replayed
          ? t("Корректировка уже обработана")
          : t("Корректировка оформлена") + ": " + deltaLabel);
      } catch (error) {
        showAdjustmentError(error.message || "Не удалось выполнить корректировку");
        if (error.status === 409) inventoryAdjustmentKey = "";
      } finally {
        inventoryAdjustmentSubmitting = false;
        if (inventoryAdjustmentModal && inventoryAdjustmentModal.classList.contains("is-open")) {
          renderInventoryAdjustmentPreview();
        }
      }
    });
  }

  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    if (variantModal && variantModal.classList.contains("is-open")) closeVariantModal();
    else if (inventoryAdjustmentModal && inventoryAdjustmentModal.classList.contains("is-open")) closeInventoryAdjustmentModal();
    else if (inventoryWasteModal && inventoryWasteModal.classList.contains("is-open")) closeInventoryWasteModal();
    else if (inventoryReceiptModal && inventoryReceiptModal.classList.contains("is-open")) closeInventoryReceiptModal();
    else if (bulkStatusModal && bulkStatusModal.classList.contains("is-open")) closeBulkStatusModal();
    else if (bulkPriceModal && bulkPriceModal.classList.contains("is-open")) closeBulkPriceModal();
    else closeForm();
  });

  $("[data-image-path]").addEventListener("input", (event) => {
    setPreview(event.target.value.trim());
  });

  async function compressImage(file) {
    const url = URL.createObjectURL(file);
    try {
      const image = await new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => reject(new Error("Браузер не смог открыть этот формат. Сохраните фото как JPG, PNG или WebP."));
        img.src = url;
      });

      const width = 1000;
      const height = 1250;
      const scale = Math.max(width / image.naturalWidth, height / image.naturalHeight);
      const sourceWidth = width / scale;
      const sourceHeight = height / scale;
      const sourceX = (image.naturalWidth - sourceWidth) / 2;
      const sourceY = (image.naturalHeight - sourceHeight) / 2;

      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "#f3ebdd";
      ctx.fillRect(0, 0, width, height);
      ctx.drawImage(image, sourceX, sourceY, sourceWidth, sourceHeight, 0, 0, width, height);
      return canvas.toDataURL("image/jpeg", 0.86);
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  $("[data-image-file]").addEventListener("change", async (event) => {
    const file = event.target.files && event.target.files[0];
    if (!file) return;
    const status = $("[data-upload-status]");
    status.style.color = "";
    if (!file.type.startsWith("image/")) {
      status.textContent = "Выберите файл изображения";
      status.style.color = "var(--accent)";
      event.target.value = "";
      return;
    }
    if (file.size > 20 * 1024 * 1024) {
      status.textContent = "Файл больше 20 МБ";
      status.style.color = "var(--accent)";
      event.target.value = "";
      return;
    }

    state.uploading = true;
    status.textContent = "Готовим фото…";
    try {
      const dataUrl = await compressImage(file);
      setPreview(dataUrl);
      status.textContent = "Загружаем фото…";
      const data = await api("/api/admin/upload", {
        method: "POST",
        body: JSON.stringify({ filename: file.name, data: dataUrl })
      });
      productForm.elements.image.value = data.path;
      setPreview(data.path);
      status.textContent = "Фото загружено";
      showToast("Фото загружено");
    } catch (error) {
      status.textContent = error.message;
      status.style.color = "var(--accent)";
      showToast(error.message);
    } finally {
      state.uploading = false;
      event.target.value = "";
    }
  });

  productForm.elements.saleUnit.addEventListener("change", () => {
    const saleUnit = productForm.elements.saleUnit.value;
    productForm.elements.unitLabel.value = SALE_UNIT_LABELS[saleUnit] || "";
  });

  productForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const error = $("[data-form-error]");
    error.hidden = true;

    if (state.uploading || state.galleryUploading) {
      error.textContent = "Дождитесь загрузки фото";
      error.hidden = false;
      return;
    }

    const form = productForm.elements;
    const primaryImage = form.image.value.trim() || (!state.editingId ? (state.pendingImages[0] || "") : "");
    const includeUnit = !state.editingId ||
      form.saleUnit.value !== state.unitBaselineSaleUnit ||
      form.unitLabel.value !== state.unitBaselineUnitLabel;
    const payload = {
      name: form.name.value.trim(),
      nameKz: form.nameKz.value.trim(),
      category: form.category.value,
      unit: form.unit.value.trim(),
      ...(includeUnit ? { saleUnit: form.saleUnit.value, unitLabel: form.unitLabel.value } : {}),
      price: form.price.value,
      oldPrice: form.oldPrice.value,
      gtin: form.gtin.value,
      costPrice: form.costPrice.value,
      badge: form.badge.value.trim(),
      description: form.description.value.trim(),
      descriptionKz: form.descriptionKz.value.trim(),
      details: form.details.value.split("\n").map((line) => line.trim()).filter(Boolean),
      detailsKz: form.detailsKz.value.split("\n").map((line) => line.trim()).filter(Boolean),
      image: primaryImage,
      ...(state.editingId ? {} : { images: state.pendingImages.slice() }),
      status: form.status.value,
      homeSections: $$('[data-home-sections] input[name="homeSections"]:checked').map((input) => input.value),
      homeOrder: form.homeOrder.value === "" ? null : form.homeOrder.value
    };

    if (!payload.name || payload.name.length < 2) {
      error.textContent = "Укажите название товара";
      error.hidden = false;
      return;
    }
    if (!payload.price || Number(payload.price) <= 0) {
      error.textContent = "Укажите цену больше нуля";
      error.hidden = false;
      return;
    }
    if (includeUnit && !SALE_UNIT_LABELS[payload.saleUnit]) {
      error.textContent = "Выберите единицу продажи";
      error.hidden = false;
      return;
    }
    const button = $("[data-save-product]");
    button.disabled = true;
    button.style.opacity = ".7";
    try {
      const path = state.editingId
        ? "/api/admin/products/" + encodeURIComponent(state.editingId)
        : "/api/admin/products";
      const data = await api(path, {
        method: state.editingId ? "PUT" : "POST",
        body: JSON.stringify(payload)
      });
      state.products = Array.isArray(data.products) ? data.products : state.products;
      if (typeof data.inventoryAccess === "boolean") state.inventoryAccess = data.inventoryAccess;
      if (typeof data.inventoryAdjustAccess === "boolean") state.inventoryAdjustAccess = data.inventoryAdjustAccess;
      const wasEditing = Boolean(state.editingId);
      closeForm();
      render();
      showToast(wasEditing ? "Товар обновлён" : "Товар добавлен");
    } catch (err) {
      error.textContent = err.message;
      error.hidden = false;
    } finally {
      button.disabled = false;
      button.style.opacity = "";
    }
  });

  function productUpdatePayload(product, overrides = {}) {
    const payload = {
      name: product.name,
      category: product.categoryCode || product.category || "",
      unit: product.color || "",
      price: product.price,
      oldPrice: product.oldPrice == null ? "" : product.oldPrice,
      ...(Object.prototype.hasOwnProperty.call(product, "gtin") ? { gtin: product.gtin || "" } : {}),
      ...(Object.prototype.hasOwnProperty.call(product, "costPrice") ? { costPrice: product.costPrice == null ? "" : product.costPrice } : {}),
      badge: product.badge || "",
      description: product.description || "",
      details: Array.isArray(product.details) ? product.details : [],
      image: product.image || "",
      status: product.status || "active",
      ...overrides
    };
    if (Array.isArray(product.homeSections)) payload.homeSections = product.homeSections;
    if (product.homeOrder !== null && product.homeOrder !== undefined) payload.homeOrder = product.homeOrder;
    return payload;
  }

  async function restoreProduct(product, status, button) {
    if (!product || product.status !== "archived" || !["active", "draft"].includes(status)) return;
    if (button) {
      button.disabled = true;
      button.setAttribute("aria-busy", "true");
    }
    try {
      const data = await api("/api/admin/products/" + encodeURIComponent(product.id), {
        method: "PUT",
        body: JSON.stringify(productUpdatePayload(product, { status }))
      });
      state.products = Array.isArray(data.products) ? data.products : state.products;
      render();
      showToast(t("Товар восстановлен") + ": " + statusLabel(status));
    } catch (error) {
      showToast(error.message);
    } finally {
      if (button && button.isConnected) {
        button.disabled = false;
        button.removeAttribute("aria-busy");
      }
    }
  }

  /* ---------- Массовое изменение цен ---------- */
  function selectedProductList() {
    return state.products.filter((product) => state.selectedIds.has(product.id));
  }

  function bulkPriceSettings() {
    const form = bulkPriceForm.elements;
    return {
      mode: form.mode.value,
      direction: form.direction.value,
      amount: form.amount.value
    };
  }

  function signedMoney(value) {
    const amount = Number(value);
    if (!Number.isFinite(amount)) return "—";
    const sign = amount > 0 ? "+" : (amount < 0 ? "−" : "");
    return sign + money(Math.abs(amount));
  }

  function updateBulkAmountLabel(mode) {
    if (bulkPriceAmountLabel) {
      bulkPriceAmountLabel.textContent = t(mode === "percent" ? "На процент, %" : "На сумму, ₸");
    }
  }

  function sameProductVersion(expected, actual) {
    if (!expected || !actual) return false;
    const expectedTime = new Date(expected).getTime();
    const actualTime = new Date(actual).getTime();
    if (Number.isFinite(expectedTime) && Number.isFinite(actualTime)) return expectedTime === actualTime;
    return String(expected) === String(actual);
  }

  function snapshotBulkPreviewVersions() {
    bulkPreviewVersions = new Map(selectedProductList().map((product) => [product.id, product.updatedAt]));
  }

  function applyBulkPreviewVersions(plan, versions = bulkPreviewVersions) {
    const valid = [];
    const skipped = [];
    const conflicts = [];
    const classify = (entry, kind) => {
      const expected = versions.get(entry.product.id);
      const actual = entry.product.updatedAt;
      if (!expected || !sameProductVersion(expected, actual)) {
        conflicts.push({
          ...entry,
          reason: "version_conflict",
          expectedUpdatedAt: expected || null,
          actualUpdatedAt: actual || null
        });
      } else if (kind === "valid") {
        valid.push({ ...entry, expectedUpdatedAt: expected });
      } else {
        skipped.push(entry);
      }
    };
    plan.valid.forEach((entry) => classify(entry, "valid"));
    plan.skipped.forEach((entry) => classify(entry, "skipped"));
    return { ...plan, valid, skipped, conflicts };
  }

  function bulkVersionConflictMessage() {
    return t("Товар был изменён после открытия предпросмотра. Обновите предпросмотр.");
  }

  function bulkPreviewMarkup(plan) {
    const validById = new Map(plan.valid.map((entry) => [entry.product.id, entry]));
    const skippedById = new Map(plan.skipped.map((entry) => [entry.product.id, entry]));
    const conflictById = new Map(plan.conflicts.map((entry) => [entry.product.id, entry]));
    const rows = selectedProductList().map((product) => {
      const valid = validById.get(product.id);
      const skipped = skippedById.get(product.id);
      const conflict = conflictById.get(product.id);
      const entry = valid || skipped || conflict;
      if (!entry) return "";
      const currentValue = Number(entry.currentPrice);
      const currentLabel = Number.isFinite(currentValue) ? money(currentValue) : "—";
      const nextLabel = Number.isFinite(Number(entry.newPrice)) ? money(entry.newPrice) : "—";
      const deltaLabel = valid
        ? signedMoney(valid.delta)
        : (Number.isFinite(Number(entry.newPrice)) && Number.isFinite(currentValue)
          ? signedMoney(Number(entry.newPrice) - currentValue)
          : "—");
      let warning = "";
      if (conflict) {
        warning = esc(bulkVersionConflictMessage());
      } else if (skipped) {
        if (skipped.reason === "old_price_conflict") {
          warning = esc(t("Конфликт старой цены")) + ": " +
            esc(t("Старая цена")) + " " + esc(money(skipped.oldPrice)) + " < " +
            esc(t("Новая цена")) + " " + esc(money(skipped.newPrice)) + ". " +
            esc(t("Товар не будет изменён."));
        } else {
          warning = esc(t("Новая цена должна быть больше нуля."));
        }
      }
      const rowClass = conflict ? " is-conflict" : (skipped ? " is-skipped" : "");
      return '<div class="admin-bulk-preview-row' + rowClass + '" data-bulk-preview-id="' + esc(product.id) + '">' +
        '<div class="admin-bulk-preview-name"><strong>' + esc(product.name) + "</strong></div>" +
        '<div class="admin-bulk-preview-values">' +
          "<span><em>" + esc(t("Текущая цена")) + "</em><b>" + esc(currentLabel) + "</b></span>" +
          "<span><em>" + esc(t("Новая цена")) + "</em><b>" + esc(nextLabel) + "</b></span>" +
          "<span><em>" + esc(t("Изменение")) + "</em><b>" + esc(deltaLabel) + "</b></span>" +
        "</div>" +
        (warning ? '<p class="admin-bulk-preview-warning">' + warning + "</p>" : "") +
      "</div>";
    }).join("");
    return '<div class="admin-bulk-preview-summary">' +
      "<span>" + esc(selectedCountLabel(plan.total)) + "</span>" +
      "<span>" + esc(t("К обновлению")) + ": " + plan.valid.length + "</span>" +
      (plan.conflicts.length ? '<span class="is-conflict">' + esc(t("Конфликтов")) + ": " + plan.conflicts.length + "</span>" : "") +
      (plan.skipped.length ? '<span class="is-skipped">' + esc(t("Пропущено")) + ": " + plan.skipped.length + "</span>" : "") +
    "</div>" + rows;
  }

  function refreshBulkPricePreview(showEmptyError = true) {
    if (!bulkPriceForm || !bulkPricePreview) return null;
    const settings = bulkPriceSettings();
    updateBulkAmountLabel(settings.mode);
    const calculator = window.NissoBulkPrice;
    if (!calculator || typeof calculator.evaluateProducts !== "function") {
      bulkPricePreview.innerHTML = "";
      if (bulkPriceApply) bulkPriceApply.disabled = true;
      if (bulkPriceError) {
        bulkPriceError.textContent = t("Не удалось обновить цены");
        bulkPriceError.hidden = false;
      }
      bulkCurrentPlan = null;
      if (bulkConflictNote) bulkConflictNote.hidden = true;
      return null;
    }
    const rawPlan = calculator.evaluateProducts(selectedProductList(), settings);
    const plan = rawPlan.settingsError ? { ...rawPlan, conflicts: [] } : applyBulkPreviewVersions(rawPlan);
    bulkCurrentPlan = plan;
    bulkPricePreview.innerHTML = plan.settingsError ? "" : bulkPreviewMarkup(plan);
    if (bulkConflictNote) bulkConflictNote.hidden = plan.settingsError || !plan.conflicts.length;
    const amount = Number(settings.amount);
    const amountValid = Number.isFinite(amount) && amount > 0;
    let message = "";
    if (!amountValid) {
      if (showEmptyError) {
        message = settings.mode === "percent" ? t("Укажите процент больше нуля") : t("Укажите сумму больше нуля");
      }
    } else if (!plan.valid.length) {
      message = t("Нет товаров для обновления");
    }
    if (bulkPriceApply) bulkPriceApply.disabled = !plan.valid.length || plan.settingsError;
    if (bulkPriceError) {
      bulkPriceError.textContent = message;
      bulkPriceError.hidden = !message;
    }
    return plan;
  }

  function resetBulkPriceModal() {
    if (bulkPriceForm) {
      bulkPriceForm.reset();
      bulkPriceForm.hidden = false;
      $$("input, select, button", bulkPriceForm).forEach((control) => { control.disabled = false; });
    }
    if (bulkPriceResult) bulkPriceResult.hidden = true;
    if (bulkResultSummary) bulkResultSummary.textContent = "";
    if (bulkResultList) bulkResultList.innerHTML = "";
    if (bulkPricePreview) bulkPricePreview.innerHTML = "";
    if (bulkPriceError) {
      bulkPriceError.textContent = "";
      bulkPriceError.hidden = true;
    }
    if (bulkConflictNote) bulkConflictNote.hidden = true;
    if (bulkResultRefresh) bulkResultRefresh.hidden = true;
    if (bulkPriceApply) bulkPriceApply.disabled = true;
    bulkCurrentPlan = null;
    bulkApplying = false;
    updateBulkAmountLabel("fixed");
  }

  async function openBulkPriceModal() {
    if (!bulkPriceModal || bulkLoading || bulkApplying || !state.selectedIds.size) return;
    bulkLoading = true;
    if (bulkPriceButton) bulkPriceButton.disabled = true;
    try {
      const data = await api("/api/admin/products");
      state.products = Array.isArray(data.products) ? data.products : state.products;
      pruneSelection();
      render();
      if (!state.selectedIds.size) {
        showToast(t("Выбранные товары не найдены"));
        return;
      }
      snapshotBulkPreviewVersions();
      bulkLastFocused = bulkPriceButton || document.activeElement;
      resetBulkPriceModal();
      bulkPriceModal.classList.add("is-open");
      bulkPriceModal.setAttribute("aria-hidden", "false");
      document.body.classList.add("has-dialog");
      refreshBulkPricePreview(false);
      setTimeout(() => {
        const amount = $("#bulkPriceAmount");
        if (amount) amount.focus();
      }, 80);
    } catch (error) {
      showToast(error.message);
    } finally {
      bulkLoading = false;
      updateBulkUI();
    }
  }

  async function refreshBulkPreviewFromServer() {
    if (!bulkPriceModal || bulkLoading || bulkApplying || bulkChecking) return;
    bulkLoading = true;
    try {
      const data = await api("/api/admin/products");
      state.products = Array.isArray(data.products) ? data.products : state.products;
      pruneSelection();
      render();
      if (!state.selectedIds.size) {
        showToast(t("Выбранные товары не найдены"));
        return;
      }
      snapshotBulkPreviewVersions();
      if (bulkPriceForm) {
        bulkPriceForm.hidden = false;
        $$("input, select, button", bulkPriceForm).forEach((control) => { control.disabled = false; });
      }
      if (bulkPriceResult) bulkPriceResult.hidden = true;
      if (bulkResultSummary) bulkResultSummary.textContent = "";
      if (bulkResultList) bulkResultList.innerHTML = "";
      if (bulkResultRefresh) bulkResultRefresh.hidden = true;
      refreshBulkPricePreview(false);
    } catch (error) {
      showToast(error.message);
    } finally {
      bulkLoading = false;
      updateBulkUI();
    }
  }

  function closeBulkPriceModal(force = false) {
    if (!bulkPriceModal || !bulkPriceModal.classList.contains("is-open")) return;
    if ((bulkApplying || bulkChecking || bulkLoading) && !force) return;
    bulkPriceModal.classList.remove("is-open");
    bulkPriceModal.setAttribute("aria-hidden", "true");
    if (!formModal.classList.contains("is-open")) {
      const statusOpen = bulkStatusModal && bulkStatusModal.classList.contains("is-open");
      if (!statusOpen) document.body.classList.remove("has-dialog");
    }
    bulkCurrentPlan = null;
    if (!force && bulkLastFocused && document.contains(bulkLastFocused)) {
      bulkLastFocused.focus({ preventScroll: true });
    }
  }

  function bulkResultDetail(result) {
    if (result.status === "error") return result.message || t("Ошибка");
    if (result.status === "conflict") {
      return result.message || t("Товар был изменён. Обновите предпросмотр и повторите попытку.");
    }
    if (result.status === "skipped") {
      if (result.reason === "old_price_conflict") {
        return t("Конфликт старой цены") + ": " + money(result.oldPrice) + " < " + money(result.newPrice);
      }
      return t("Новая цена должна быть больше нуля.");
    }
    return money(result.currentPrice) + " → " + money(result.newPrice);
  }

  function showBulkPriceResult(results) {
    const success = results.filter((result) => result.status === "success").length;
    const errors = results.filter((result) => result.status === "error").length;
    const conflicts = results.filter((result) => result.status === "conflict").length;
    const skipped = results.filter((result) => result.status === "skipped").length;
    if (bulkResultSummary) {
      bulkResultSummary.textContent = t("Успешно") + ": " + success + " · " +
        t("Ошибок") + ": " + errors +
        (conflicts ? " · " + t("Конфликтов") + ": " + conflicts : "") +
        (skipped ? " · " + t("Пропущено") + ": " + skipped : "");
    }
    if (bulkResultList) {
      bulkResultList.innerHTML = results.map((result) => {
        const statusLabelText = result.status === "success"
          ? t("Успешно")
          : (result.status === "error"
            ? t("Ошибка")
            : (result.status === "conflict" ? t("Конфликт") : t("Пропущено")));
        return '<div class="admin-bulk-result-row is-' + result.status + '" data-bulk-result-id="' + esc(result.productId) + '">' +
          "<div><strong>" + esc(result.name) + "</strong><span>" + esc(bulkResultDetail(result)) + "</span></div>" +
          "<b>" + esc(statusLabelText) + "</b>" +
        "</div>";
      }).join("");
    }
    if (bulkResultRefresh) bulkResultRefresh.hidden = conflicts === 0;
    if (bulkPriceForm) bulkPriceForm.hidden = true;
    if (bulkPriceResult) bulkPriceResult.hidden = false;
  }

  async function applyBulkPrice(plan) {
    if (bulkApplying) return;
    bulkApplying = true;
    $$("input, select, button", bulkPriceForm).forEach((control) => { control.disabled = true; });
    if (bulkPriceApply) bulkPriceApply.disabled = true;
    const validById = new Map(plan.valid.map((entry) => [entry.product.id, entry]));
    const skippedById = new Map(plan.skipped.map((entry) => [entry.product.id, entry]));
    const conflictById = new Map((plan.conflicts || []).map((entry) => [entry.product.id, entry]));
    const results = [];
    try {
      for (const product of selectedProductList()) {
        const valid = validById.get(product.id);
        const skipped = skippedById.get(product.id);
        const conflict = conflictById.get(product.id);
        if (conflict) {
          results.push({
            productId: product.id,
            name: product.name,
            status: "conflict",
            reason: "version_conflict",
            message: bulkVersionConflictMessage(),
            currentPrice: conflict.currentPrice,
            newPrice: conflict.newPrice
          });
          continue;
        }
        if (skipped) {
          results.push({
            productId: product.id,
            name: product.name,
            status: "skipped",
            reason: skipped.reason,
            currentPrice: skipped.currentPrice,
            newPrice: skipped.newPrice,
            oldPrice: skipped.oldPrice
          });
          continue;
        }
        if (!valid) continue;
        try {
          const data = await api("/api/admin/products/" + encodeURIComponent(product.id), {
            method: "PUT",
            body: JSON.stringify(productUpdatePayload(product, {
              price: valid.newPrice,
              expectedUpdatedAt: valid.expectedUpdatedAt
            }))
          });
          if (Array.isArray(data.products)) state.products = data.products;
          results.push({
            productId: product.id,
            name: product.name,
            status: "success",
            currentPrice: valid.currentPrice,
            newPrice: valid.newPrice
          });
        } catch (error) {
          const isConflict = error.status === 409 || error.code === "PRODUCT_VERSION_CONFLICT";
          results.push({
            productId: product.id,
            name: product.name,
            status: isConflict ? "conflict" : "error",
            reason: isConflict ? "version_conflict" : undefined,
            message: error.message,
            currentPrice: valid.currentPrice,
            newPrice: valid.newPrice
          });
        }
      }
    } finally {
      state.selectedIds = new Set(results.filter((result) => result.status !== "success").map((result) => result.productId));
      bulkApplying = false;
      render();
      showBulkPriceResult(results);
    }
  }

  if (bulkPriceForm) {
    bulkPriceForm.addEventListener("input", () => refreshBulkPricePreview());
    bulkPriceForm.addEventListener("change", () => refreshBulkPricePreview());
    bulkPriceForm.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (bulkApplying || bulkChecking) return;
      bulkChecking = true;
      if (bulkPriceApply) bulkPriceApply.disabled = true;
      try {
        const data = await api("/api/admin/products");
        state.products = Array.isArray(data.products) ? data.products : state.products;
        pruneSelection();
        render();
        if (!state.selectedIds.size) {
          showToast(t("Выбранные товары не найдены"));
          return;
        }
        const plan = refreshBulkPricePreview();
        if (!plan || plan.settingsError) return;
        const conflicts = plan.conflicts || [];
        if (!plan.valid.length) {
          if (conflicts.length) await applyBulkPrice(plan);
          return;
        }
        const message = t("Обновить цены") + ": " + plan.valid.length + " " + productWord(plan.valid.length) +
          (conflicts.length ? " · " + t("Конфликтов") + ": " + conflicts.length : "") +
          (plan.skipped.length ? " · " + t("Пропущено") + ": " + plan.skipped.length : "") + "?";
        if (!window.confirm(message)) return;
        await applyBulkPrice(plan);
      } catch (error) {
        showToast(error.message);
      } finally {
        bulkChecking = false;
        if (bulkPriceForm && !bulkPriceForm.hidden) refreshBulkPricePreview();
        updateBulkUI();
      }
    });
  }
  if (bulkFormRefresh) {
    bulkFormRefresh.addEventListener("click", () => refreshBulkPreviewFromServer());
  }
  if (bulkResultRefresh) {
    bulkResultRefresh.addEventListener("click", () => refreshBulkPreviewFromServer());
  }
  $$("[data-close-bulk-price]").forEach((element) => {
    element.addEventListener("click", () => closeBulkPriceModal());
  });

  /* ---------- Массовое управление статусами ---------- */
  function bulkStatusActionLabel(action) {
    const keys = {
      activate: "Активировать",
      draft: "Перевести в черновик",
      archive: "Архивировать",
      "restore-active": "Восстановить в активные",
      "restore-draft": "Восстановить в черновики"
    };
    return keys[action] ? t(keys[action]) : "";
  }

  function bulkStatusActionValue() {
    return bulkStatusForm && bulkStatusForm.elements.action ? bulkStatusForm.elements.action.value : "";
  }

  function snapshotBulkStatusVersions() {
    bulkStatusPreviewVersions = new Map(selectedProductList().map((product) => [product.id, product.updatedAt]));
  }

  function bulkStatusSkipMessage(entry) {
    if (!entry) return "";
    if (entry.reason === "version_conflict") return bulkVersionConflictMessage();
    if (entry.reason === "already_target") return t("Уже в этом статусе");
    if (entry.reason === "requires_restore") {
      return t("Архивный товар: используйте восстановление в активные или черновик.");
    }
    if (entry.reason === "not_archived") return t("Только для архивных товаров");
    return t("Недопустимый переход");
  }

  function bulkStatusPreviewMarkup(plan) {
    const validById = new Map(plan.valid.map((entry) => [entry.product.id, entry]));
    const skippedById = new Map(plan.skipped.map((entry) => [entry.product.id, entry]));
    const conflictById = new Map(plan.conflicts.map((entry) => [entry.product.id, entry]));
    const rows = selectedProductList().map((product) => {
      const valid = validById.get(product.id);
      const skipped = skippedById.get(product.id);
      const conflict = conflictById.get(product.id);
      const entry = valid || skipped || conflict;
      if (!entry) return "";
      const resultLabel = valid ? t("К изменению") : (conflict ? t("Конфликт") : t("Пропущено"));
      const nextLabel = (valid || conflict) ? statusLabel(entry.newStatus) : "—";
      const warning = conflict ? bulkVersionConflictMessage() : (skipped ? bulkStatusSkipMessage(skipped) : "");
      const rowClass = conflict ? " is-conflict" : (skipped ? " is-skipped" : "");
      return '<div class="admin-bulk-preview-row' + rowClass + '" data-bulk-status-preview-id="' + esc(product.id) + '">' +
        '<div class="admin-bulk-preview-name"><strong>' + esc(product.name) + "</strong></div>" +
        '<div class="admin-bulk-preview-values">' +
          "<span><em>" + esc(t("Статус")) + "</em><b>" + esc(statusLabel(entry.currentStatus)) + "</b></span>" +
          "<span><em>" + esc(t("Новый статус")) + "</em><b>" + esc(nextLabel) + "</b></span>" +
          "<span><em>" + esc(t("Результат")) + "</em><b>" + esc(resultLabel) + "</b></span>" +
        "</div>" +
        (warning ? '<p class="admin-bulk-preview-warning">' + esc(warning) + "</p>" : "") +
      "</div>";
    }).join("");
    return '<div class="admin-bulk-preview-summary">' +
      "<span>" + esc(selectedCountLabel(plan.total)) + "</span>" +
      "<span>" + esc(t("К изменению")) + ": " + plan.valid.length + "</span>" +
      '<span class="is-skipped">' + esc(t("Пропущено")) + ": " + plan.skipped.length + "</span>" +
      '<span class="is-conflict">' + esc(t("Конфликтов")) + ": " + plan.conflicts.length + "</span>" +
    "</div>" + rows;
  }

  function refreshBulkStatusPreview(showActionError = true) {
    if (!bulkStatusForm || !bulkStatusPreview) return null;
    const action = bulkStatusActionValue();
    const calculator = window.NissoBulkStatus;
    if (!calculator || typeof calculator.evaluateProducts !== "function") {
      bulkStatusPreview.innerHTML = "";
      if (bulkStatusApply) bulkStatusApply.disabled = true;
      if (bulkStatusConflictNote) bulkStatusConflictNote.hidden = true;
      if (bulkStatusError) {
        bulkStatusError.textContent = t("Не удалось изменить статусы");
        bulkStatusError.hidden = false;
      }
      bulkStatusCurrentPlan = null;
      return null;
    }
    if (!action) {
      bulkStatusPreview.innerHTML = "";
      if (bulkStatusApply) bulkStatusApply.disabled = true;
      if (bulkStatusConflictNote) bulkStatusConflictNote.hidden = true;
      bulkStatusCurrentPlan = null;
      if (bulkStatusError) {
        bulkStatusError.textContent = showActionError ? t("Выберите действие") : "";
        bulkStatusError.hidden = !showActionError;
      }
      return null;
    }
    const plan = applyBulkPreviewVersions(
      calculator.evaluateProducts(selectedProductList(), action),
      bulkStatusPreviewVersions
    );
    bulkStatusCurrentPlan = plan;
    bulkStatusPreview.innerHTML = bulkStatusPreviewMarkup(plan);
    if (bulkStatusConflictNote) bulkStatusConflictNote.hidden = !plan.conflicts.length;
    if (bulkStatusApply) bulkStatusApply.disabled = !plan.valid.length || plan.settingsError;
    if (bulkStatusError) {
      const message = plan.valid.length ? "" : t("Нет товаров для изменения");
      bulkStatusError.textContent = message;
      bulkStatusError.hidden = !message;
    }
    return plan;
  }

  function resetBulkStatusModal() {
    if (bulkStatusForm) {
      bulkStatusForm.reset();
      bulkStatusForm.hidden = false;
      $$("input, select, button", bulkStatusForm).forEach((control) => { control.disabled = false; });
    }
    if (bulkStatusResult) bulkStatusResult.hidden = true;
    if (bulkStatusResultSummary) bulkStatusResultSummary.textContent = "";
    if (bulkStatusResultList) bulkStatusResultList.innerHTML = "";
    if (bulkStatusPreview) bulkStatusPreview.innerHTML = "";
    if (bulkStatusError) {
      bulkStatusError.textContent = "";
      bulkStatusError.hidden = true;
    }
    if (bulkStatusConflictNote) bulkStatusConflictNote.hidden = true;
    if (bulkStatusResultRefresh) bulkStatusResultRefresh.hidden = true;
    if (bulkStatusApply) bulkStatusApply.disabled = true;
    bulkStatusCurrentPlan = null;
    bulkStatusApplying = false;
  }

  async function openBulkStatusModal() {
    if (!bulkStatusModal || bulkStatusLoading || bulkStatusApplying || bulkStatusChecking || !state.selectedIds.size) return;
    bulkStatusLoading = true;
    if (bulkStatusButton) bulkStatusButton.disabled = true;
    try {
      const data = await api("/api/admin/products");
      state.products = Array.isArray(data.products) ? data.products : state.products;
      pruneSelection();
      render();
      if (!state.selectedIds.size) {
        showToast(t("Выбранные товары не найдены"));
        return;
      }
      snapshotBulkStatusVersions();
      bulkStatusLastFocused = bulkStatusButton || document.activeElement;
      resetBulkStatusModal();
      bulkStatusModal.classList.add("is-open");
      bulkStatusModal.setAttribute("aria-hidden", "false");
      document.body.classList.add("has-dialog");
      refreshBulkStatusPreview(false);
      setTimeout(() => {
        const action = $("#bulkStatusAction");
        if (action) action.focus();
      }, 80);
    } catch (error) {
      showToast(error.message);
    } finally {
      bulkStatusLoading = false;
      updateBulkUI();
    }
  }

  async function refreshBulkStatusPreviewFromServer() {
    if (!bulkStatusModal || bulkStatusLoading || bulkStatusApplying || bulkStatusChecking) return;
    bulkStatusLoading = true;
    try {
      const data = await api("/api/admin/products");
      state.products = Array.isArray(data.products) ? data.products : state.products;
      pruneSelection();
      render();
      if (!state.selectedIds.size) {
        showToast(t("Выбранные товары не найдены"));
        return;
      }
      snapshotBulkStatusVersions();
      if (bulkStatusForm) {
        bulkStatusForm.hidden = false;
        $$("input, select, button", bulkStatusForm).forEach((control) => { control.disabled = false; });
      }
      if (bulkStatusResult) bulkStatusResult.hidden = true;
      if (bulkStatusResultSummary) bulkStatusResultSummary.textContent = "";
      if (bulkStatusResultList) bulkStatusResultList.innerHTML = "";
      if (bulkStatusResultRefresh) bulkStatusResultRefresh.hidden = true;
      refreshBulkStatusPreview(false);
    } catch (error) {
      showToast(error.message);
    } finally {
      bulkStatusLoading = false;
      updateBulkUI();
    }
  }

  function closeBulkStatusModal(force = false) {
    if (!bulkStatusModal || !bulkStatusModal.classList.contains("is-open")) return;
    if ((bulkStatusApplying || bulkStatusChecking || bulkStatusLoading) && !force) return;
    bulkStatusModal.classList.remove("is-open");
    bulkStatusModal.setAttribute("aria-hidden", "true");
    if (!formModal.classList.contains("is-open")) {
      const priceOpen = bulkPriceModal && bulkPriceModal.classList.contains("is-open");
      if (!priceOpen) document.body.classList.remove("has-dialog");
    }
    bulkStatusCurrentPlan = null;
    if (!force && bulkStatusLastFocused && document.contains(bulkStatusLastFocused)) {
      bulkStatusLastFocused.focus({ preventScroll: true });
    }
  }

  function bulkStatusResultDetail(result) {
    if (result.status === "success") {
      return statusLabel(result.currentStatus) + " → " + statusLabel(result.newStatus);
    }
    if (result.status === "conflict") {
      return result.message || t("Товар был изменён. Обновите предпросмотр и повторите попытку.");
    }
    if (result.status === "error") return result.message || t("Ошибка");
    return bulkStatusSkipMessage(result);
  }

  function showBulkStatusResult(results) {
    const success = results.filter((result) => result.status === "success").length;
    const errors = results.filter((result) => result.status === "error").length;
    const conflicts = results.filter((result) => result.status === "conflict").length;
    const skipped = results.filter((result) => result.status === "skipped").length;
    if (bulkStatusResultSummary) {
      bulkStatusResultSummary.textContent = t("Успешно") + ": " + success + " · " +
        t("Ошибок") + ": " + errors + " · " + t("Конфликтов") + ": " + conflicts + " · " +
        t("Пропущено") + ": " + skipped;
    }
    if (bulkStatusResultList) {
      bulkStatusResultList.innerHTML = results.map((result) => {
        const statusLabelText = result.status === "success"
          ? t("Успешно")
          : (result.status === "error"
            ? t("Ошибка")
            : (result.status === "conflict" ? t("Конфликт") : t("Пропущено")));
        return '<div class="admin-bulk-result-row is-' + result.status + '" data-bulk-status-result-id="' + esc(result.productId) + '">' +
          "<div><strong>" + esc(result.name) + "</strong><span>" + esc(bulkStatusResultDetail(result)) + "</span></div>" +
          "<b>" + esc(statusLabelText) + "</b>" +
        "</div>";
      }).join("");
    }
    if (bulkStatusResultRefresh) bulkStatusResultRefresh.hidden = conflicts === 0;
    if (bulkStatusForm) bulkStatusForm.hidden = true;
    if (bulkStatusResult) bulkStatusResult.hidden = false;
  }

  async function applyBulkStatus(plan) {
    if (bulkStatusApplying) return;
    bulkStatusApplying = true;
    $$("input, select, button", bulkStatusForm).forEach((control) => { control.disabled = true; });
    if (bulkStatusApply) bulkStatusApply.disabled = true;
    const validById = new Map(plan.valid.map((entry) => [entry.product.id, entry]));
    const skippedById = new Map(plan.skipped.map((entry) => [entry.product.id, entry]));
    const conflictById = new Map((plan.conflicts || []).map((entry) => [entry.product.id, entry]));
    const results = [];
    try {
      for (const product of selectedProductList()) {
        const valid = validById.get(product.id);
        const skipped = skippedById.get(product.id);
        const conflict = conflictById.get(product.id);
        if (conflict) {
          results.push({
            productId: product.id,
            name: product.name,
            status: "conflict",
            reason: "version_conflict",
            message: bulkVersionConflictMessage(),
            currentStatus: conflict.currentStatus,
            newStatus: conflict.newStatus
          });
          continue;
        }
        if (skipped) {
          results.push({
            productId: product.id,
            name: product.name,
            status: "skipped",
            reason: skipped.reason,
            currentStatus: skipped.currentStatus,
            newStatus: skipped.newStatus
          });
          continue;
        }
        if (!valid) continue;
        try {
          const data = await api("/api/admin/products/" + encodeURIComponent(product.id), {
            method: "PUT",
            body: JSON.stringify(productUpdatePayload(product, {
              status: valid.newStatus,
              expectedUpdatedAt: valid.expectedUpdatedAt
            }))
          });
          if (Array.isArray(data.products)) state.products = data.products;
          results.push({
            productId: product.id,
            name: product.name,
            status: "success",
            currentStatus: valid.currentStatus,
            newStatus: valid.newStatus
          });
        } catch (error) {
          const isConflict = error.status === 409 || error.code === "PRODUCT_VERSION_CONFLICT";
          results.push({
            productId: product.id,
            name: product.name,
            status: isConflict ? "conflict" : "error",
            reason: isConflict ? "version_conflict" : undefined,
            message: error.message,
            currentStatus: valid.currentStatus,
            newStatus: valid.newStatus
          });
        }
      }
    } finally {
      state.selectedIds = new Set(results.filter((result) => result.status !== "success").map((result) => result.productId));
      bulkStatusApplying = false;
      render();
      showBulkStatusResult(results);
    }
  }

  if (bulkStatusForm) {
    bulkStatusForm.addEventListener("change", () => refreshBulkStatusPreview());
    bulkStatusForm.addEventListener("input", () => refreshBulkStatusPreview());
    bulkStatusForm.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (bulkStatusApplying || bulkStatusChecking) return;
      bulkStatusChecking = true;
      if (bulkStatusApply) bulkStatusApply.disabled = true;
      try {
        const data = await api("/api/admin/products");
        state.products = Array.isArray(data.products) ? data.products : state.products;
        pruneSelection();
        render();
        if (!state.selectedIds.size) {
          showToast(t("Выбранные товары не найдены"));
          return;
        }
        const plan = refreshBulkStatusPreview();
        if (!plan || plan.settingsError) return;
        const conflicts = plan.conflicts || [];
        if (!plan.valid.length) {
          if (conflicts.length) await applyBulkStatus(plan);
          return;
        }
        const actionLabel = bulkStatusActionLabel(plan.action);
        const message = actionLabel + ": " + plan.valid.length + " " + productWord(plan.valid.length) +
          (conflicts.length ? " · " + t("Конфликтов") + ": " + conflicts.length : "") +
          (plan.skipped.length ? " · " + t("Пропущено") + ": " + plan.skipped.length : "") + "?";
        if (!window.confirm(message)) return;
        await applyBulkStatus(plan);
      } catch (error) {
        showToast(error.message);
      } finally {
        bulkStatusChecking = false;
        if (bulkStatusForm && !bulkStatusForm.hidden) refreshBulkStatusPreview();
        updateBulkUI();
      }
    });
  }
  if (bulkStatusFormRefresh) {
    bulkStatusFormRefresh.addEventListener("click", () => refreshBulkStatusPreviewFromServer());
  }
  if (bulkStatusResultRefresh) {
    bulkStatusResultRefresh.addEventListener("click", () => refreshBulkStatusPreviewFromServer());
  }
  $$("[data-close-bulk-status]").forEach((element) => {
    element.addEventListener("click", () => closeBulkStatusModal());
  });

  /* ---------- Редактирование / архивирование ---------- */
  $("[data-admin-products]").addEventListener("click", async (event) => {
    const editButton = event.target.closest("[data-edit]");
    if (editButton) {
      const product = state.products.find((item) => item.id === editButton.dataset.edit);
      if (product) openForm(product);
      return;
    }

    const restoreButton = event.target.closest("[data-restore]");
    if (restoreButton) {
      const product = state.products.find((item) => item.id === restoreButton.dataset.restore);
      await restoreProduct(product, restoreButton.dataset.restoreStatus, restoreButton);
      return;
    }

    const deleteButton = event.target.closest("[data-delete]");
    if (!deleteButton) return;
    const product = state.products.find((item) => item.id === deleteButton.dataset.delete);
    if (!product) return;
    if (!window.confirm(t("Архивировать товар? Он перестанет быть доступен покупателям."))) return;

    try {
      const data = await api("/api/admin/products/" + encodeURIComponent(product.id), { method: "DELETE" });
      state.products = Array.isArray(data.products) ? data.products : state.products.filter((item) => item.id !== product.id);
      render();
      showToast(t("Товар архивирован"));
    } catch (error) {
      showToast(error.message);
    }
  });

  /* ---------- Тост ---------- */
  function showToast(message) {
    const toast = $("[data-toast]");
    $("[data-toast-text]").textContent = t(message);
    toast.classList.add("is-visible");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.remove("is-visible"), 2800);
  }

  /* ---------- Старт ---------- */
  async function init() {
    try {
      const session = await api("/api/auth/me");
      if (session.authenticated) {
        state.csrfToken = session.csrfToken || "";
        showAdmin(session.user);
        await loadCategories();
        await loadProducts();
      } else {
        showLogin();
      }
    } catch (error) {
      showLogin();
      if (!/Сессия истекла/.test(error.message)) loginError(t(error.message));
    }
  }

  document.addEventListener("nisso:langchange", () => {
    if (adminView && !adminView.hidden) render();
  });

  bindGallery();
  init();
})();
