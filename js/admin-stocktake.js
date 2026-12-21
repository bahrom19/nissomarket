(function () {
  "use strict";

  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));
  const I18n = window.NissoI18n || {
    t: (value) => value,
    dateLocale: () => "ru-RU",
    isKz: () => false
  };
  const t = (value) => I18n.t(value);
  const esc = (value) => String(value == null ? "" : value).replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#039;"
  }[char]));

  const quantity = (value) => new Intl.NumberFormat(
    I18n.dateLocale ? I18n.dateLocale() : "ru-RU",
    { maximumFractionDigits: 3 }
  ).format(Number(value) || 0);

  function signedQuantity(value) {
    const amount = Number(value);
    if (!Number.isFinite(amount)) return "—";
    const sign = amount > 0 ? "+" : (amount < 0 ? "−" : "");
    return sign + quantity(Math.abs(amount));
  }

  const dateTimeLabel = (value) => {
    const date = new Date(value);
    if (!Number.isFinite(date.getTime())) return "—";
    try {
      return new Intl.DateTimeFormat(I18n.dateLocale ? I18n.dateLocale() : "ru-RU", {
        dateStyle: "short", timeStyle: "short"
      }).format(date);
    } catch {
      return date.toLocaleString();
    }
  };

  const state = {
    csrfToken: "",
    user: null,
    stocktake: null,
    productsByVariant: new Map(),
    productsById: new Map(),
    canAdjust: false,
    filter: "all",
    query: "",
    drafts: new Map(),
    rowErrors: new Map(),
    saving: new Set(),
    completeSubmitting: false,
    completionPreparing: false,
    cancelSubmitting: false,
    completionBlocked: false,
    completeSummarySignature: "",
    statusTimer: null
  };

  let refreshPromise = null;
  let focusRefreshTimer = null;

  function stocktakeStatusLabel(status) {
    if (status === "completed") return t("Завершён");
    if (status === "cancelled") return t("Отменён");
    return t("Открыт");
  }

  function scopeLabel(scope) {
    return scope === "selected" ? t("Выбранные товары") : t("Весь склад");
  }

  function productName(product) {
    if (!product) return "";
    if (I18n.isKz && I18n.isKz() && product.nameKz) return product.nameKz;
    return product.name || product.id;
  }

  function itemName(item) {
    if (!item) return "";
    if (I18n.isKz && I18n.isKz() && item.productNameKz) return item.productNameKz;
    return item.productName || item.productId || "";
  }

  function userLabel(userId) {
    if (!userId) return "—";
    const current = state.user && state.user.id === userId ? state.user : null;
    if (current) return current.full_name || current.email || ("ID " + String(userId).slice(0, 8));
    return "ID " + String(userId).slice(0, 8);
  }

  function shortId(value) {
    return String(value || "").slice(0, 8);
  }

  function productFor(item) {
    return state.productsByVariant.get(item.variantId) || state.productsById.get(item.productId) || null;
  }

  function currentVersion(item) {
    const product = productFor(item);
    return product && product.inventoryVersion !== null && product.inventoryVersion !== undefined
      ? Number(product.inventoryVersion)
      : null;
  }

  function isConflict(item) {
    if (!state.stocktake || state.stocktake.status !== "open") return false;
    const version = currentVersion(item);
    return version !== null && version !== Number(item.baselineVersion);
  }

  function actualValue(item) {
    return item.actualOnHand === null || item.actualOnHand === undefined ? null : Number(item.actualOnHand);
  }

  function difference(item) {
    const actual = actualValue(item);
    return actual === null ? null : actual - Number(item.baselineOnHand);
  }

  function uncountedCount() {
    if (!state.stocktake) return 0;
    return state.stocktake.items.filter((item) => actualValue(item) === null).length;
  }

  function documentSignature(stocktake) {
    if (!stocktake) return "";
    return JSON.stringify({
      status: stocktake.status,
      completedAt: stocktake.completedAt || null,
      cancelledAt: stocktake.cancelledAt || null,
      items: (stocktake.items || []).map((item) => [
        item.id,
        item.actualOnHand,
        item.appliedDelta,
        item.adjustmentMovementId
      ])
    });
  }

  function inventorySignature() {
    return JSON.stringify(Array.from(state.productsByVariant.entries())
      .sort(([left], [right]) => String(left).localeCompare(String(right)))
      .map(([variantId, product]) => [
        variantId,
        product.inventoryVersion,
        product.onHand,
        product.reserved,
        product.safetyStock
      ]));
  }

  function completionSummarySignature() {
    return JSON.stringify({
      document: documentSignature(state.stocktake),
      summary: completionSummary()
    });
  }

  function applyProducts(products) {
    state.productsByVariant.clear();
    state.productsById.clear();
    (Array.isArray(products.products) ? products.products : []).forEach((product) => {
      if (product.variantId) state.productsByVariant.set(product.variantId, product);
      state.productsById.set(product.id, product);
    });
    state.canAdjust = Boolean(products.inventoryAdjustAccess);
  }

  function syncNotificationMessage({ documentChanged, inventoryChanged, statusChanged, status }) {
    if (statusChanged && status === "completed") return t("Инвентаризация завершена другим пользователем.");
    if (statusChanged && status === "cancelled") return t("Инвентаризация отменена другим пользователем.");
    if (documentChanged && inventoryChanged) return t("Документ и текущие остатки изменены другим пользователем. Данные обновлены.");
    if (documentChanged) return t("Документ изменён другим пользователем. Строки и прогресс обновлены.");
    if (inventoryChanged) return t("Текущие остатки изменились. Версии и конфликты обновлены.");
    return "";
  }

  async function refreshFromServer({ notify = false, allowWhenBusy = false } = {}) {
    if (refreshPromise) return refreshPromise;
    if (!state.stocktake) return null;
    if (!allowWhenBusy && (state.saving.size || state.completeSubmitting || state.cancelSubmitting || state.completionPreparing)) return null;
    const id = state.stocktake.id;
    const previousDocument = documentSignature(state.stocktake);
    const previousInventory = inventorySignature();
    const previousStatus = state.stocktake.status;
    refreshPromise = (async () => {
      const detailPromise = api("/api/admin/stocktakes/" + encodeURIComponent(id));
      const productsPromise = api("/api/admin/products").catch(() => null);
      const [detail, products] = await Promise.all([detailPromise, productsPromise]);
      if (!detail || !detail.stocktake) throw new Error(t("Не удалось получить актуальные данные."));
      if (products) applyProducts(products);
      state.stocktake = detail.stocktake;
      const documentChanged = previousDocument !== documentSignature(state.stocktake);
      const inventoryChanged = Boolean(products) && previousInventory !== inventorySignature();
      const statusChanged = previousStatus !== state.stocktake.status;
      if (statusChanged && state.stocktake.status !== "open") {
        state.completionBlocked = false;
        closeCompleteModal(true);
      }
      render();
      const modal = $("[data-stocktake-complete-modal]");
      const modalOpen = Boolean(modal && modal.classList.contains("is-open"));
      if (modalOpen) {
        renderCompleteSummary();
        state.completeSummarySignature = completionSummarySignature();
      }
      if (notify && (documentChanged || inventoryChanged || statusChanged)) {
        const message = syncNotificationMessage({
          documentChanged,
          inventoryChanged,
          statusChanged,
          status: state.stocktake.status
        });
        if (message) showStatus(message, statusChanged && state.stocktake.status !== "open");
        if (modalOpen && documentChanged) {
          const errorBox = $("[data-stocktake-complete-error]");
          if (errorBox) {
            errorBox.textContent = t("Данные изменены другим пользователем. Сводка обновлена.");
            errorBox.hidden = false;
          }
        }
      }
      return { documentChanged, inventoryChanged, statusChanged, stocktake: state.stocktake };
    })();
    try {
      return await refreshPromise;
    } finally {
      refreshPromise = null;
    }
  }

  function scheduleFocusRefresh() {
    if (document.hidden || !state.stocktake) return;
    if (focusRefreshTimer) clearTimeout(focusRefreshTimer);
    focusRefreshTimer = setTimeout(() => {
      focusRefreshTimer = null;
      refreshFromServer({ notify: true }).catch((error) => {
        if (error && (error.status === 401 || error.status === 403 || error.status === 404)) {
          showStatus(error.message || t("Не удалось получить актуальные данные."), true);
        }
      });
    }, 120);
  }

  async function api(path, options = {}) {
    const headers = {
      Accept: "application/json",
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...(state.csrfToken && options.method && options.method !== "GET" ? { "X-CSRF-Token": state.csrfToken } : {}),
      ...(options.method && options.method !== "GET" ? { "X-Requested-With": "nissomarket-admin" } : {}),
      ...(options.headers || {})
    };
    let response;
    try {
      response = await fetch(path, { ...options, headers, credentials: "same-origin", cache: "no-store" });
    } catch (error) {
      throw new Error(t("Не удалось связаться с сервером. Запустите его командой npm start."));
    }
    let data = {};
    try { data = await response.json(); } catch { /* ignore */ }
    if (response.status === 401) {
      state.csrfToken = "";
      const error = new Error(data.error ? t(data.error) : t("Сессия истекла. Войдите снова."));
      error.status = 401;
      throw error;
    }
    if (!response.ok) {
      const error = new Error(data.error ? t(data.error) : t("Ошибка запроса") + " (" + response.status + ")");
      error.status = response.status;
      error.code = data.code || "";
      error.details = data.details || null;
      throw error;
    }
    return data;
  }

  function showStatus(message, sticky = false) {
    const box = $("[data-stocktake-status]");
    if (!box) return;
    box.textContent = message || "";
    box.hidden = !message;
    if (state.statusTimer) clearTimeout(state.statusTimer);
    if (message && !sticky) {
      state.statusTimer = setTimeout(() => {
        box.textContent = "";
        box.hidden = true;
      }, 3500);
    }
  }

  function showLoading() {
    if ($("[data-stocktake-loading]")) $("[data-stocktake-loading]").hidden = false;
    if ($("[data-stocktake-error]")) $("[data-stocktake-error]").hidden = true;
    if ($("[data-stocktake-summary]")) $("[data-stocktake-summary]").hidden = true;
    if ($("[data-stocktake-toolbar]")) $("[data-stocktake-toolbar]").hidden = true;
    if ($("[data-stocktake-items]")) $("[data-stocktake-items]").hidden = true;
    if ($("[data-stocktake-empty]")) $("[data-stocktake-empty]").hidden = true;
    if ($("[data-stocktake-result]")) $("[data-stocktake-result]").hidden = true;
  }

  function showError(message) {
    if ($("[data-stocktake-loading]")) $("[data-stocktake-loading]").hidden = true;
    if ($("[data-stocktake-summary]")) $("[data-stocktake-summary]").hidden = true;
    if ($("[data-stocktake-toolbar]")) $("[data-stocktake-toolbar]").hidden = true;
    if ($("[data-stocktake-items]")) $("[data-stocktake-items]").hidden = true;
    if ($("[data-stocktake-result]")) $("[data-stocktake-result]").hidden = true;
    const box = $("[data-stocktake-error]");
    if (box) {
      const messageEl = $("[data-stocktake-error-message]");
      if (messageEl) messageEl.textContent = t(message || "Не удалось загрузить инвентаризацию");
      box.hidden = false;
    }
    if ($("[data-stocktake-complete]")) $("[data-stocktake-complete]").hidden = true;
    if ($("[data-stocktake-cancel]")) $("[data-stocktake-cancel]").hidden = true;
  }

  function renderHeader() {
    const stocktake = state.stocktake;
    if (!stocktake) return;
    const title = $("[data-stocktake-title]");
    const subtitle = $("[data-stocktake-subtitle]");
    if (title) title.textContent = t("Инвентаризация") + " № " + shortId(stocktake.id).toUpperCase();
    if (subtitle) {
      const parts = [
        dateTimeLabel(stocktake.createdAt),
        scopeLabel(stocktake.scope),
        stocktakeStatusLabel(stocktake.status)
      ];
      if (stocktake.note) parts.push(stocktake.note);
      subtitle.textContent = parts.join(" · ");
    }
    const complete = $("[data-stocktake-complete]");
    const cancel = $("[data-stocktake-cancel]");
    const open = stocktake.status === "open";
    if (complete) {
      complete.hidden = !(open && state.canAdjust);
      complete.disabled = state.completeSubmitting || state.completionPreparing || state.completionBlocked || uncountedCount() > 0;
    }
    if (cancel) {
      cancel.hidden = !(open && state.canAdjust);
      cancel.disabled = state.completeSubmitting || state.completionPreparing || state.cancelSubmitting;
    }
  }

  function renderSummary() {
    const box = $("[data-stocktake-summary]");
    const stocktake = state.stocktake;
    if (!box || !stocktake) return;
    box.hidden = false;
    const total = stocktake.completionResult && stocktake.completionResult.totalDelta !== undefined
      ? signedQuantity(stocktake.completionResult.totalDelta)
      : "—";
    const executorId = stocktake.status === "completed"
      ? stocktake.completedBy
      : (stocktake.status === "cancelled" ? stocktake.cancelledBy : stocktake.createdBy);
    box.innerHTML =
      '<div class="admin-stocktake-summary-card"><span>' + esc(t("Статус")) + '</span><b>' +
        '<span class="admin-stocktake-status-badge is-' + esc(stocktake.status) + '">' + esc(stocktakeStatusLabel(stocktake.status)) + '</span></b></div>' +
      '<div class="admin-stocktake-summary-card"><span>' + esc(t("Количество позиций")) + '</span><b>' + esc(stocktake.itemsCount) + '</b></div>' +
      '<div class="admin-stocktake-summary-card"><span>' + esc(t("Пересчитано")) + '</span><b>' + esc(stocktake.countedCount) + ' / ' + esc(stocktake.itemsCount) + '</b></div>' +
      '<div class="admin-stocktake-summary-card"><span>' + esc(t("Исполнитель")) + '</span><b>' + esc(userLabel(executorId)) + '</b></div>' +
      '<div class="admin-stocktake-summary-card"><span>' + esc(t("Суммарное расхождение")) + '</span><b>' + esc(total) + '</b></div>';
  }

  function renderResult() {
    const box = $("[data-stocktake-result]");
    const stocktake = state.stocktake;
    if (!box || !stocktake) return;
    if (stocktake.status !== "completed") {
      box.hidden = true;
      return;
    }
    const result = stocktake.completionResult || {};
    const items = stocktake.items.filter((item) => item.adjustmentMovementId);
    box.hidden = false;
    box.innerHTML =
      '<div class="admin-stocktake-result-head"><div><p class="eyebrow">' + esc(t("Итог инвентаризации")) + '</p>' +
        '<h2>' + esc(t("Инвентаризация завершена")) + '</h2></div>' +
        '<span>' + esc(t("Применено")) + ': ' + esc(result.appliedCount || 0) + ' · ' +
        esc(t("Без изменений")) + ': ' + esc(result.unchangedCount || 0) + '</span></div>' +
      '<p class="admin-stocktake-result-total">' + esc(t("Итоговое расхождение")) + ': <b>' +
        esc(signedQuantity(result.totalDelta || 0)) + '</b></p>' +
      (items.length
        ? '<div class="admin-stocktake-movements">' + items.map((item) =>
            '<div class="admin-stocktake-movement">' +
              '<strong>' + esc(itemName(item)) + '</strong>' +
              '<span class="admin-stocktake-delta">' + esc(signedQuantity(item.appliedDelta || 0)) + '</span>' +
              '<code>' + esc(shortId(item.adjustmentMovementId)) + '</code>' +
            '</div>'
          ).join('') + '</div>'
        : '<p class="admin-hint">' + esc(t("Движений не было")) + '</p>');
  }

  function renderToolbar() {
    const toolbar = $("[data-stocktake-toolbar]");
    const stocktake = state.stocktake;
    if (!toolbar || !stocktake) return;
    toolbar.hidden = !stocktake.items.length;
    $$("[data-stocktake-filter]").forEach((button) => {
      button.classList.toggle("is-active", button.dataset.stocktakeFilter === state.filter);
    });
  }

  function filteredItems() {
    const stocktake = state.stocktake;
    if (!stocktake) return [];
    const needle = state.query.trim().toLowerCase();
    return stocktake.items.filter((item) => {
      if (needle) {
        const haystack = [item.productName, item.productNameKz, item.productId].filter(Boolean).join(" ").toLowerCase();
        if (!haystack.includes(needle)) return false;
      }
      if (state.filter === "uncounted") return actualValue(item) === null;
      if (state.filter === "difference") {
        const diff = difference(item);
        return diff !== null && Math.abs(diff) > 0.0000001;
      }
      if (state.filter === "same") {
        const diff = difference(item);
        return diff !== null && Math.abs(diff) <= 0.0000001;
      }
      return true;
    });
  }

  function renderItems() {
    const list = $("[data-stocktake-items]");
    const empty = $("[data-stocktake-empty]");
    const stocktake = state.stocktake;
    if (!list || !stocktake) return;
    if ($("[data-stocktake-loading]")) $("[data-stocktake-loading]").hidden = true;
    const items = filteredItems();
    if (!items.length) {
      list.hidden = true;
      list.innerHTML = "";
      if (empty) empty.hidden = false;
      return;
    }
    if (empty) empty.hidden = true;
    const open = stocktake.status === "open";
    const editable = open && state.canAdjust;
    list.hidden = false;
    list.innerHTML = items.map((item) => {
      const value = actualValue(item);
      const draft = state.drafts.has(item.id) ? state.drafts.get(item.id) : null;
      const inputValue = draft !== null ? draft : (value === null ? "" : String(value));
      const diff = difference(item);
      const conflict = isConflict(item);
      const current = currentVersion(item);
      const currentProduct = productFor(item);
      const saving = state.saving.has(item.id);
      const errorText = state.rowErrors.get(item.id);
      const applied = item.appliedDelta === null || item.appliedDelta === undefined
        ? null
        : Number(item.appliedDelta);
      return '<article class="admin-stocktake-item" data-stocktake-item="' + esc(item.id) + '">' +
        '<div class="admin-stocktake-item-head">' +
          '<div><strong>' + esc(itemName(item)) + '</strong><span>' + esc(item.productId) + '</span></div>' +
          '<div class="admin-stocktake-item-badges">' +
            (conflict ? '<span class="admin-stocktake-conflict-badge">' + esc(t("Конфликт версии")) + '</span>' : '') +
            (value === null ? '<span class="admin-stocktake-pending-badge">' + esc(t("Не пересчитан")) + '</span>' : '') +
          '</div>' +
        '</div>' +
        '<div class="admin-stocktake-item-grid">' +
          '<div><span>' + esc(t("Исходный остаток")) + '</span><b>' + esc(quantity(item.baselineOnHand)) + '</b></div>' +
          '<div><span>' + esc(t("Фактический остаток")) + '</span>' +
            (editable
              ? '<input class="admin-stocktake-actual-input" type="number" min="0" step="0.001" inputmode="decimal" data-stocktake-actual value="' + esc(inputValue) + '"' + (saving ? " disabled" : "") + '>'
              : '<b>' + esc(value === null ? "—" : quantity(value)) + '</b>') +
          '</div>' +
          '<div><span>' + esc(t("Разница")) + '</span><b class="admin-stocktake-delta' + (diff > 0 ? " is-positive" : (diff < 0 ? " is-negative" : "")) + '">' + esc(diff === null ? "—" : signedQuantity(diff)) + '</b></div>' +
          '<div><span>' + esc(t("Резерв")) + '</span><b>' + esc(quantity(item.baselineReserved)) + '</b></div>' +
          '<div><span>' + esc(t("Страховой запас")) + '</span><b>' + esc(quantity(item.baselineSafetyStock)) + '</b></div>' +
          '<div><span>' + esc(t("Текущая версия")) + '</span><b>' + esc(current === null ? "—" : current) + ' <small>(' + esc(item.baselineVersion) + ')</small></b></div>' +
        '</div>' +
        (currentProduct
          ? '<p class="admin-stocktake-item-meta">' + esc(t("Текущий остаток")) + ': ' + esc(quantity(currentProduct.onHand)) + ' · ' +
            esc(t("Текущий резерв")) + ': ' + esc(quantity(currentProduct.reserved)) + '</p>'
          : '') +
        (applied !== null
          ? '<div class="admin-stocktake-item-applied">' + esc(t("Применено")) + ': ' + esc(signedQuantity(applied)) +
            (item.adjustmentMovementId ? ' · ' + esc(t("Движение")) + ': ' + esc(shortId(item.adjustmentMovementId)) : ' · ' + esc(t("Без движения"))) +
          '</div>'
          : '') +
        (editable
          ? '<div class="admin-stocktake-item-actions">' +
              '<button class="btn btn-dark btn-sm" type="button" data-stocktake-save' + (saving ? " disabled" : "") + '>' +
                esc(saving ? t("Сохранение...") : t("Сохранить")) +
              '</button>' +
              (saving ? '<span class="admin-hint">' + esc(t("Сохранение...")) + '</span>' : '') +
            '</div>'
          : '') +
        (errorText ? '<p class="admin-form-error">' + esc(errorText) + '</p>' : '') +
      '</article>';
    }).join("");
  }

  function render() {
    if (!state.stocktake) return;
    if ($("[data-stocktake-loading]")) $("[data-stocktake-loading]").hidden = true;
    if ($("[data-stocktake-error]")) $("[data-stocktake-error]").hidden = true;
    renderHeader();
    renderSummary();
    renderResult();
    renderToolbar();
    renderItems();
  }

  function completionSummary() {
    const items = state.stocktake ? state.stocktake.items : [];
    let positiveCount = 0, negativeCount = 0, zeroCount = 0, uncounted = 0;
    let positiveTotal = 0, negativeTotal = 0;
    items.forEach((item) => {
      const diff = difference(item);
      if (diff === null) {
        uncounted += 1;
      } else if (diff > 0.0000001) {
        positiveCount += 1;
        positiveTotal += diff;
      } else if (diff < -0.0000001) {
        negativeCount += 1;
        negativeTotal += diff;
      } else {
        zeroCount += 1;
      }
    });
    return { positiveCount, negativeCount, zeroCount, uncounted, positiveTotal, negativeTotal };
  }

  function renderCompleteSummary() {
    const box = $("[data-stocktake-complete-summary]");
    if (!box) return;
    const summary = completionSummary();
    box.innerHTML =
      '<div class="admin-stocktake-confirm-grid">' +
        '<div><span>' + esc(t("Положительные расхождения")) + '</span><b>' + esc(summary.positiveCount) + ' · ' + esc(signedQuantity(summary.positiveTotal)) + '</b></div>' +
        '<div><span>' + esc(t("Отрицательные расхождения")) + '</span><b>' + esc(summary.negativeCount) + ' · ' + esc(signedQuantity(summary.negativeTotal)) + '</b></div>' +
        '<div><span>' + esc(t("Нулевые расхождения")) + '</span><b>' + esc(summary.zeroCount) + '</b></div>' +
        '<div><span>' + esc(t("Не пересчитаны")) + '</span><b>' + esc(summary.uncounted) + '</b></div>' +
      '</div>';
  }

  function issueProductName(issue) {
    const product = state.productsByVariant.get(issue.variantId) || state.productsById.get(issue.productId);
    return product ? productName(product) : (issue.productId || issue.variantId || "—");
  }

  function renderCompleteDetails(type, details) {
    const box = $("[data-stocktake-complete-details]");
    if (!box) return;
    if (!details) {
      box.hidden = true;
      box.innerHTML = "";
      return;
    }
    let title = "";
    let rows = [];
    if (type === "conflicts" && Array.isArray(details.conflicts)) {
      title = t("Конфликт версий");
      rows = details.conflicts.map((issue) =>
        '<li><strong>' + esc(issueProductName(issue)) + '</strong>' +
        '<span>' + esc(t("Версия")) + ': ' + esc(issue.baselineVersion) + ' → ' + esc(issue.currentVersion === null || issue.currentVersion === undefined ? "—" : issue.currentVersion) + '</span>' +
        '<span>' + esc(t("Остаток")) + ': ' + esc(quantity(issue.baselineOnHand)) + ' → ' + esc(issue.currentOnHand === null ? "—" : quantity(issue.currentOnHand)) + '</span>' +
        '<span>' + esc(t("Фактический остаток")) + ': ' + esc(quantity(issue.actualOnHand)) + '</span></li>'
      );
    } else if (type === "positions" && Array.isArray(details.positions)) {
      title = t("Фактический остаток ниже резерва");
      rows = details.positions.map((issue) =>
        '<li><strong>' + esc(issueProductName(issue)) + '</strong>' +
        '<span>' + esc(t("Фактический остаток")) + ': ' + esc(quantity(issue.actualOnHand)) + ' · ' +
          esc(t("Резерв")) + ': ' + esc(quantity(issue.currentReserved)) + '</span>' +
        '<span>' + esc(t("Текущий остаток")) + ': ' + esc(quantity(issue.currentOnHand)) + '</span></li>'
      );
    } else if (type === "uncounted" && Array.isArray(details.uncounted)) {
      title = t("Не пересчитаны");
      rows = details.uncounted.map((issue) =>
        '<li><strong>' + esc(issueProductName(issue)) + '</strong><span>' + esc(issue.productId || issue.variantId) + '</span></li>'
      );
    }
    if (!rows.length) {
      box.hidden = true;
      box.innerHTML = "";
      return;
    }
    box.hidden = false;
    box.innerHTML = '<h3>' + esc(title) + '</h3><ul>' + rows.join("") + '</ul>';
  }

  async function openCompleteModal() {
    if (!state.stocktake || state.stocktake.status !== "open" || !state.canAdjust) return;
    if (state.completionPreparing) return;
    if (state.completionBlocked) {
      showStatus(t("Завершение заблокировано из-за изменения остатков. Отмените инвентаризацию и создайте новую."), true);
      return;
    }
    state.completionPreparing = true;
    renderHeader();
    try {
      await refreshFromServer({ notify: true, allowWhenBusy: true });
      if (!state.stocktake || state.stocktake.status !== "open") {
        showStatus(state.stocktake && state.stocktake.status === "completed"
          ? t("Инвентаризация уже завершена другим пользователем.")
          : t("Инвентаризация уже отменена другим пользователем."), true);
        return;
      }
      if (state.completionBlocked) {
        showStatus(t("Завершение заблокировано из-за изменения остатков. Отмените инвентаризацию и создайте новую."), true);
        return;
      }
      if (uncountedCount() > 0) {
        showStatus(t("Пересчитайте все позиции перед завершением"), true);
        return;
      }
      const modal = $("[data-stocktake-complete-modal]");
      if (!modal) return;
      renderCompleteSummary();
      state.completeSummarySignature = completionSummarySignature();
      renderCompleteDetails(null, null);
      const error = $("[data-stocktake-complete-error]");
      if (error) { error.hidden = true; error.textContent = ""; }
      const confirm = $("[data-confirm-stocktake-complete]");
      if (confirm) confirm.disabled = false;
      modal.classList.add("is-open");
      modal.setAttribute("aria-hidden", "false");
      document.body.classList.add("has-dialog");
    } catch (error) {
      showStatus(error.message || t("Не удалось получить актуальные данные."), true);
    } finally {
      state.completionPreparing = false;
      renderHeader();
    }
  }

  function closeCompleteModal(force = false) {
    const modal = $("[data-stocktake-complete-modal]");
    if (!modal || !modal.classList.contains("is-open")) return;
    if (state.completeSubmitting && !force) return;
    modal.classList.remove("is-open");
    modal.setAttribute("aria-hidden", "true");
    if (!document.body.classList.contains("has-form-dialog")) document.body.classList.remove("has-dialog");
  }

  async function confirmComplete() {
    if (state.completeSubmitting || state.completionBlocked) return;
    const errorBox = $("[data-stocktake-complete-error]");
    const confirm = $("[data-confirm-stocktake-complete]");
    const detailsBox = $("[data-stocktake-complete-details]");
    state.completeSubmitting = true;
    if (confirm) confirm.disabled = true;
    if (errorBox) { errorBox.hidden = true; errorBox.textContent = ""; }
    if (detailsBox) { detailsBox.hidden = true; detailsBox.innerHTML = ""; }
    renderHeader();
    try {
      const previousSignature = state.completeSummarySignature;
      await refreshFromServer({ notify: false, allowWhenBusy: true });
      if (!state.stocktake || state.stocktake.status !== "open") {
        state.completeSubmitting = false;
        closeCompleteModal(true);
        renderHeader();
        showStatus(state.stocktake && state.stocktake.status === "completed"
          ? t("Инвентаризация уже завершена другим пользователем.")
          : t("Инвентаризация уже отменена другим пользователем."), true);
        return;
      }
      const currentSignature = completionSummarySignature();
      if (previousSignature && previousSignature !== currentSignature) {
        state.completeSummarySignature = currentSignature;
        renderCompleteSummary();
        if (errorBox) {
          errorBox.textContent = t("Данные изменены другим пользователем. Сводка обновлена; проверьте и подтвердите ещё раз.");
          errorBox.hidden = false;
        }
        if (confirm) confirm.disabled = false;
        state.completeSubmitting = false;
        renderHeader();
        return;
      }
      state.completeSummarySignature = currentSignature;
      const data = await api("/api/admin/stocktakes/" + encodeURIComponent(state.stocktake.id) + "/complete", {
        method: "POST"
      });
      state.completeSubmitting = false;
      state.completionBlocked = false;
      state.completeSummarySignature = "";
      state.stocktake = data.stocktake;
      closeCompleteModal(true);
      await load();
      showStatus(t("Инвентаризация завершена"));
    } catch (error) {
      state.completeSubmitting = false;
      if (error.code === "STOCKTAKE_VERSION_CONFLICT") {
        state.completionBlocked = true;
        renderCompleteDetails("conflicts", error.details);
        if (errorBox) {
          errorBox.textContent = t("Остаток изменился после начала инвентаризации. Baseline не обновлён.");
          errorBox.hidden = false;
        }
        if (confirm) confirm.disabled = true;
        renderHeader();
        showStatus(t("Завершение заблокировано из-за изменения остатков. Отмените инвентаризацию и создайте новую."), true);
      } else if (error.code === "STOCKTAKE_BELOW_RESERVED") {
        renderCompleteDetails("positions", error.details);
        if (errorBox) {
          errorBox.textContent = t("Фактический остаток ниже резерва. Исправьте количество и повторите.");
          errorBox.hidden = false;
        }
        if (confirm) confirm.disabled = true;
      } else if (error.code === "STOCKTAKE_INCOMPLETE") {
        renderCompleteDetails("uncounted", error.details);
        if (errorBox) {
          errorBox.textContent = t("Не все позиции пересчитаны.");
          errorBox.hidden = false;
        }
        if (confirm) confirm.disabled = true;
      } else if (error.code === "STOCKTAKE_ALREADY_CANCELLED" || error.code === "STOCKTAKE_CLOSED") {
        closeCompleteModal(true);
        await load();
        showStatus(error.message, true);
      } else {
        if (errorBox) {
          errorBox.textContent = error.message || t("Не удалось завершить инвентаризацию");
          errorBox.hidden = false;
        }
        if (confirm) confirm.disabled = false;
      }
      renderHeader();
    }
  }

  async function saveItem(itemId) {
    if (!state.canAdjust || !state.stocktake || state.stocktake.status !== "open" || state.saving.has(itemId)) return;
    const item = state.stocktake.items.find((entry) => entry.id === itemId);
    if (!item) return;
    const input = $('[data-stocktake-item="' + itemId + '"] [data-stocktake-actual]');
    const raw = input ? input.value.trim() : "";
    if (raw === "") {
      state.rowErrors.set(itemId, t("Укажите фактический остаток"));
      renderItems();
      return;
    }
    const value = Number(raw);
    if (!Number.isFinite(value) || value < 0) {
      state.rowErrors.set(itemId, t("Укажите фактический остаток"));
      renderItems();
      return;
    }
    state.saving.add(itemId);
    state.rowErrors.delete(itemId);
    renderItems();
    try {
      const localActual = actualValue(item);
      await refreshFromServer({ notify: false, allowWhenBusy: true });
      if (!state.stocktake || state.stocktake.status !== "open") {
        state.saving.delete(itemId);
        render();
        showStatus(state.stocktake && state.stocktake.status === "completed"
          ? t("Инвентаризация уже завершена другим пользователем.")
          : t("Инвентаризация уже отменена другим пользователем."), true);
        return;
      }
      const refreshedItem = state.stocktake.items.find((entry) => entry.id === itemId);
      if (!refreshedItem) {
        state.saving.delete(itemId);
        state.rowErrors.set(itemId, t("Позиция не найдена в актуальном документе"));
        render();
        return;
      }
      if (actualValue(refreshedItem) !== localActual) {
        state.saving.delete(itemId);
        state.rowErrors.set(itemId, t("Позиция уже изменена другим пользователем. Данные обновлены; проверьте фактический остаток."));
        render();
        showStatus(t("Документ изменён другим пользователем. Данные обновлены."), true);
        return;
      }
      const data = await api("/api/admin/stocktakes/" + encodeURIComponent(state.stocktake.id) + "/items/" + encodeURIComponent(itemId), {
        method: "PATCH",
        body: JSON.stringify({ actualOnHand: raw, version: refreshedItem.version })
      });
      state.saving.delete(itemId);
      state.drafts.delete(itemId);
      state.stocktake = data.stocktake;
      try {
        await refreshFromServer({ notify: false, allowWhenBusy: true });
      } catch { /* keep the saved result visible */ }
      if (state.stocktake && state.stocktake.status !== "open") {
        showStatus(state.stocktake.status === "completed"
          ? t("Инвентаризация завершена другим пользователем.")
          : t("Инвентаризация отменена другим пользователем."), true);
        return;
      }
      render();
      showStatus(t("Сохранено"));
    } catch (error) {
      state.saving.delete(itemId);
      if (error.code === "STOCKTAKE_ITEM_VERSION_CONFLICT") {
        try {
          await refreshFromServer({ notify: true, allowWhenBusy: true });
        } catch { /* keep the draft and the server conflict message */ }
        state.rowErrors.set(itemId, t("Позиция уже изменена другим пользователем. Данные обновлены; проверьте фактический остаток."));
        renderItems();
        showStatus(t("Позиция уже изменена другим пользователем. Данные обновлены; проверьте фактический остаток."), true);
        return;
      }
      state.rowErrors.set(itemId, error.message || t("Не удалось сохранить фактический остаток"));
      if (error.code === "STOCKTAKE_CLOSED" || error.code === "STOCKTAKE_ALREADY_CANCELLED") {
        await load();
        showStatus(error.message, true);
        return;
      }
      renderItems();
      showStatus(error.message || t("Не удалось сохранить фактический остаток"), true);
    }
  }

  async function cancelStocktake() {
    if (!state.canAdjust || !state.stocktake || state.stocktake.status !== "open" || state.completeSubmitting || state.cancelSubmitting) return;
    if (!window.confirm(t("Отменить инвентаризацию? Введённые данные не будут применены."))) return;
    state.cancelSubmitting = true;
    renderHeader();
    try {
      const data = await api("/api/admin/stocktakes/" + encodeURIComponent(state.stocktake.id) + "/cancel", { method: "POST" });
      state.cancelSubmitting = false;
      state.stocktake = data.stocktake;
      render();
      showStatus(t("Инвентаризация отменена"));
    } catch (error) {
      state.cancelSubmitting = false;
      renderHeader();
      showStatus(error.message || t("Не удалось отменить инвентаризацию"), true);
    }
  }

  async function load() {
    const id = new URLSearchParams(window.location.search).get("id");
    if (!id) return showError("Не указан идентификатор инвентаризации");
    showLoading();
    try {
      const meResponse = await fetch("/api/auth/me", { credentials: "same-origin", headers: { Accept: "application/json" } });
      if (meResponse.status === 401) return showError("Войдите в админ-панель, чтобы увидеть инвентаризацию");
      if (!meResponse.ok) return showError("Не удалось проверить сессию");
      const session = await meResponse.json();
      if (!session.authenticated) return showError("Войдите в админ-панель, чтобы увидеть инвентаризацию");
      state.csrfToken = session.csrfToken || "";
      state.user = session.user || null;

      const detail = await api("/api/admin/stocktakes/" + encodeURIComponent(id));
      state.stocktake = detail.stocktake;
      state.drafts.clear();
      state.rowErrors.clear();
      state.saving.clear();
      state.completionBlocked = false;
      state.completionPreparing = false;
      state.completeSummarySignature = "";

      try {
        const products = await api("/api/admin/products");
        applyProducts(products);
      } catch (error) {
        state.canAdjust = false;
      }
      render();
    } catch (error) {
      showError(error.status === 404 ? "Инвентаризация не найдена" : error.message);
    }
  }

  function attachEvents() {
    const search = $("[data-stocktake-search]");
    if (search) {
      search.addEventListener("input", () => {
        state.query = search.value;
        renderItems();
      });
    }
    $$("[data-stocktake-filter]").forEach((button) => {
      button.addEventListener("click", () => {
        state.filter = button.dataset.stocktakeFilter || "all";
        renderToolbar();
        renderItems();
      });
    });
    const items = $("[data-stocktake-items]");
    if (items) {
      items.addEventListener("input", (event) => {
        const input = event.target.closest("[data-stocktake-actual]");
        if (!input) return;
        const row = input.closest("[data-stocktake-item]");
        if (row) state.drafts.set(row.dataset.stocktakeItem, input.value);
      });
      items.addEventListener("click", (event) => {
        const button = event.target.closest("[data-stocktake-save]");
        if (!button) return;
        const row = button.closest("[data-stocktake-item]");
        if (row) saveItem(row.dataset.stocktakeItem);
      });
      items.addEventListener("keydown", (event) => {
        if (event.key !== "Enter") return;
        const input = event.target.closest("[data-stocktake-actual]");
        if (!input) return;
        event.preventDefault();
        const row = input.closest("[data-stocktake-item]");
        if (row) saveItem(row.dataset.stocktakeItem);
      });
    }
    const complete = $("[data-stocktake-complete]");
    if (complete) complete.addEventListener("click", openCompleteModal);
    $$("[data-close-stocktake-complete]").forEach((el) => {
      el.addEventListener("click", () => closeCompleteModal());
    });
    const confirm = $("[data-confirm-stocktake-complete]");
    if (confirm) confirm.addEventListener("click", confirmComplete);
    const cancel = $("[data-stocktake-cancel]");
    if (cancel) cancel.addEventListener("click", cancelStocktake);
    const retry = $("[data-stocktake-retry]");
    if (retry) retry.addEventListener("click", load);
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape") closeCompleteModal();
    });
    window.addEventListener("focus", scheduleFocusRefresh);
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) scheduleFocusRefresh();
    });
  }

  function init() {
    attachEvents();
    load();
    document.addEventListener("nisso:langchange", () => {
      render();
      const modal = $("[data-stocktake-complete-modal]");
      if (modal && modal.classList.contains("is-open")) {
        renderCompleteSummary();
      }
    });
  }

  init();
})();
