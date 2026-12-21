(function () {
  "use strict";

  const $ = (selector, root = document) => root.querySelector(selector);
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

  function formatMoney(minor, currency) {
    try {
      return new Intl.NumberFormat(I18n.dateLocale ? I18n.dateLocale() : "ru-RU", {
        style: "currency",
        currency: currency || "KZT",
        minimumFractionDigits: 2,
        maximumFractionDigits: 2
      }).format(Number(minor) / 100);
    } catch {
      return quantity(Number(minor) / 100) + " " + (currency || "");
    }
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

  function productName(product) {
    if (!product) return "—";
    if (I18n.isKz && I18n.isKz() && product.nameKk) return product.nameKk;
    return product.nameRu || product.nameKk || product.productId || "—";
  }

  function productStatusLabel(status) {
    if (status === "draft") return t("Черновик");
    if (status === "archived") return t("В архиве");
    return t("Активен");
  }

  function movementLabel(type) {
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

  const state = { data: null, loading: false, requestId: 0 };

  async function api(path) {
    let response;
    try {
      response = await fetch(path, { credentials: "same-origin", cache: "no-store", headers: { Accept: "application/json" } });
    } catch {
      throw new Error(t("Не удалось связаться с сервером. Запустите его командой npm start."));
    }
    let data = {};
    try { data = await response.json(); } catch { /* ignore */ }
    if (response.status === 401) {
      const error = new Error(t("Войдите в админ-панель, чтобы увидеть складскую аналитику"));
      error.status = 401;
      throw error;
    }
    if (response.status === 403) {
      const error = new Error(data.error ? t(data.error) : t("Недостаточно прав"));
      error.status = 403;
      throw error;
    }
    if (!response.ok) {
      const error = new Error(data.error ? t(data.error) : t("Не удалось загрузить складскую аналитику"));
      error.status = response.status;
      error.code = data.code || "";
      throw error;
    }
    return data;
  }

  function setLoading(isLoading) {
    state.loading = isLoading;
    const button = $("[data-analytics-refresh]");
    if (button) button.disabled = isLoading;
  }

  function showLoading() {
    setLoading(true);
    if ($("[data-analytics-loading]")) $("[data-analytics-loading]").hidden = false;
    if ($("[data-analytics-error]")) $("[data-analytics-error]").hidden = true;
    if ($("[data-analytics-app]")) $("[data-analytics-app]").hidden = true;
    if ($("[data-analytics-generated]")) $("[data-analytics-generated]").hidden = true;
  }

  function showError(message) {
    setLoading(false);
    if ($("[data-analytics-loading]")) $("[data-analytics-loading]").hidden = true;
    if ($("[data-analytics-app]")) $("[data-analytics-app]").hidden = true;
    if ($("[data-analytics-generated]")) $("[data-analytics-generated]").hidden = true;
    const box = $("[data-analytics-error]");
    if (box) {
      const messageEl = $("[data-analytics-error-message]");
      if (messageEl) messageEl.textContent = t(message || "Не удалось загрузить складскую аналитику");
      box.hidden = false;
    }
  }

  function summaryCard(label, value) {
    return '<div class="admin-analytics-summary-card"><span>' + esc(label) + '</span><b>' + value + '</b></div>';
  }

  function renderSummary() {
    const box = $("[data-analytics-summary]");
    if (!box) return;
    const summary = state.data.summary || {};
    box.innerHTML =
      summaryCard(t("Товаров с учётом"), esc(summary.configuredProducts)) +
      summaryCard(t("Общее количество единиц"), esc(quantity(summary.totalOnHand))) +
      summaryCard(t("Доступный остаток"), esc(signedQuantity(summary.available))) +
      summaryCard(t("Зарезервировано"), esc(quantity(summary.reserved))) +
      summaryCard(t("Страховой запас"), esc(quantity(summary.safetyStock))) +
      summaryCard(t("Товаров с низким запасом"), esc(summary.lowStockCount)) +
      summaryCard(t("Без складского учёта"), esc(summary.unconfiguredCount));
  }

  function statusBadge(status) {
    return '<span class="admin-analytics-product-status" data-status="' + esc(status) + '">' + esc(productStatusLabel(status)) + '</span>';
  }

  function renderLowStock() {
    const box = $("[data-analytics-low-stock]");
    const count = $("[data-analytics-low-stock-count]");
    if (!box) return;
    const items = Array.isArray(state.data.lowStock) ? state.data.lowStock : [];
    if (count) {
      count.textContent = String(items.length);
      count.hidden = !items.length;
    }
    if (!items.length) {
      box.innerHTML = '<p class="admin-analytics-empty">' + esc(t("Низких остатков нет")) + '</p>';
      return;
    }
    box.innerHTML = items.map((item) => {
      const available = Number(item.available);
      const availableClass = available < 0 ? " is-negative" : (available === 0 ? " is-zero" : "");
      return '<article class="admin-analytics-low-stock-row">' +
        '<div class="admin-analytics-low-stock-main">' +
          '<strong>' + esc(productName(item)) + '</strong>' +
          '<span>' + statusBadge(item.status) + (item.sku ? ' · ' + esc(item.sku) : '') + '</span>' +
        '</div>' +
        '<div class="admin-analytics-metric"><span>' + esc(t("Фактический остаток")) + '</span><b>' + esc(quantity(item.onHand)) + '</b></div>' +
        '<div class="admin-analytics-metric"><span>' + esc(t("Резерв")) + '</span><b>' + esc(quantity(item.reserved)) + '</b></div>' +
        '<div class="admin-analytics-metric"><span>' + esc(t("Страховой запас")) + '</span><b>' + esc(quantity(item.safetyStock)) + '</b></div>' +
        '<div class="admin-analytics-metric"><span>' + esc(t("Доступно")) + '</span><b class="admin-analytics-available' + availableClass + '">' + esc(signedQuantity(available)) + '</b></div>' +
      '</article>';
    }).join("");
  }

  function renderValuation() {
    const box = $("[data-analytics-valuation]");
    if (!box) return;
    const valuation = state.data.retailValuation || {};
    const currencies = Array.isArray(valuation.currencies) ? valuation.currencies : [];
    const zeroPrice = Number(valuation.zeroPriceProducts) || 0;
    if (!currencies.length) {
      box.innerHTML = '<p class="admin-analytics-empty">' + esc(t("Нет данных для оценки")) + '</p>';
      return;
    }
    const zeroNote = zeroPrice > 0
      ? '<p class="admin-analytics-zero-note">' + esc(t("Товаров с нулевой ценой")) + ': ' + esc(zeroPrice) + '</p>'
      : "";
    box.innerHTML = '<div class="admin-analytics-currency-grid">' + currencies.map((entry) =>
      '<article class="admin-analytics-currency-card">' +
        '<span>' + esc(t("Розничная оценка")) + ' · ' + esc(entry.currency) + '</span>' +
        '<b>' + esc(formatMoney(entry.retailValueMinor, entry.currency)) + '</b>' +
        '<small>' + esc(t("Единиц на складе")) + ': ' + esc(quantity(entry.onHandUnits)) + '</small>' +
      '</article>'
    ).join('') + '</div>' + zeroNote;
  }

  function renderMovements() {
    const box = $("[data-analytics-movements]");
    if (!box) return;
    const items = Array.isArray(state.data.recentMovements) ? state.data.recentMovements : [];
    if (!items.length) {
      box.innerHTML = '<p class="admin-analytics-empty">' + esc(t("Движений пока нет")) + '</p>';
      return;
    }
    box.innerHTML = items.map((movement) =>
      '<article class="admin-analytics-movement">' +
        '<div class="admin-analytics-movement-head">' +
          '<strong>' + esc(movementLabel(movement.movementType)) + '</strong>' +
          '<span>' + esc(dateTimeLabel(movement.createdAt)) + '</span>' +
        '</div>' +
        '<p class="admin-analytics-movement-product">' + esc(productName({ nameRu: movement.nameRu, nameKk: movement.nameKk, productId: movement.productId })) +
          (movement.sku ? ' · ' + esc(movement.sku) : '') + '</p>' +
        '<div class="admin-analytics-movement-deltas">' +
          '<span>' + esc(t("Изменение остатка")) + ': <b>' + esc(signedQuantity(movement.onHandDelta)) + '</b></span>' +
          '<span>' + esc(t("Изменение резерва")) + ': <b>' + esc(signedQuantity(movement.reservedDelta)) + '</b></span>' +
        '</div>' +
        '<p class="admin-analytics-movement-reason">' + esc(t("Причина")) + ': ' +
          esc(movement.reason === null || movement.reason === undefined ? "—" : movement.reason) + '</p>' +
      '</article>'
    ).join("");
  }

  function renderUnconfigured() {
    const box = $("[data-analytics-unconfigured]");
    if (!box) return;
    const items = Array.isArray(state.data.unconfiguredProducts) ? state.data.unconfiguredProducts : [];
    if (!items.length) {
      box.innerHTML = '<p class="admin-analytics-empty">' + esc(t("Все товары имеют настроенный складской учёт")) + '</p>';
      return;
    }
    box.innerHTML = items.map((product) =>
      '<article class="admin-analytics-unconfigured-row">' +
        '<div><strong>' + esc(productName(product)) + '</strong><span>' + esc(product.productId) + '</span></div>' +
        statusBadge(product.status) +
      '</article>'
    ).join("");
  }

  function render() {
    if (!state.data) return;
    const generated = $("[data-analytics-generated]");
    if (generated) {
      generated.textContent = t("Данные на") + ': ' + dateTimeLabel(state.data.generatedAt);
      generated.hidden = false;
    }
    renderSummary();
    renderLowStock();
    renderValuation();
    renderMovements();
    renderUnconfigured();
  }

  async function load() {
    const requestId = ++state.requestId;
    showLoading();
    try {
      const data = await api("/api/admin/inventory/analytics?limit=50");
      if (requestId !== state.requestId) return;
      state.data = data;
      setLoading(false);
      if ($("[data-analytics-loading]")) $("[data-analytics-loading]").hidden = true;
      if ($("[data-analytics-error]")) $("[data-analytics-error]").hidden = true;
      if ($("[data-analytics-app]")) $("[data-analytics-app]").hidden = false;
      render();
    } catch (error) {
      if (requestId !== state.requestId) return;
      showError(error.message);
    }
  }

  function attachEvents() {
    const refresh = $("[data-analytics-refresh]");
    if (refresh) refresh.addEventListener("click", load);
    const retry = $("[data-analytics-retry]");
    if (retry) retry.addEventListener("click", load);
    document.addEventListener("nisso:langchange", () => {
      if (state.data) render();
      document.title = t("Складская аналитика") + " — Nissomarket";
    });
  }

  function init() {
    attachEvents();
    document.title = t("Складская аналитика") + " — Nissomarket";
    load();
  }

  init();
})();
