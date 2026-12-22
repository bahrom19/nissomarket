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

  const state = {
    data: null,
    loading: false,
    requestId: 0,
    initialStock: null,
    initialStockPreview: null,
    initialStockCsv: "",
    initialStockResult: null,
    initialStockBusy: false
  };

  function cookie(name) {
    const match = document.cookie.match(new RegExp("(?:^|; )" + name.replace(/[.$?*|{}()\[\]\\\/+^]/g, "\\$&") + "=([^;]*)"));
    return match ? decodeURIComponent(match[1]) : "";
  }

  async function api(path, fallbackMessage = "Не удалось загрузить складскую аналитику") {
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
      const error = new Error(data.error ? t(data.error) : t(fallbackMessage));
      error.status = response.status;
      error.code = data.code || "";
      throw error;
    }
    return data;
  }

  async function apiPost(path, payload) {
    let response;
    try {
      response = await fetch(path, {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "X-Requested-With": "nissomarket-admin",
          "X-CSRF-Token": cookie("nissomarket_csrf")
        },
        body: JSON.stringify(payload)
      });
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
    if (!response.ok) {
      const error = new Error(data.error ? t(data.error) : t("Не удалось выполнить операцию"));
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


  function initialStockProblemLabel(code) {
    const labels = {
      DEFAULT_VARIANT_MISSING: "Нет default variant",
      DEFAULT_VARIANT_AMBIGUOUS: "Несколько default variants",
      DEFAULT_VARIANT_INACTIVE: "Default variant неактивен",
      CATEGORY_INACTIVE: "Категория неактивна",
      INVENTORY_ALREADY_CONFIGURED: "Складская запись уже есть",
      PRODUCT_NAME_MISSING: "Нет названия товара",
      CATEGORY_NAME_MISSING: "Нет названия категории"
    };
    return labels[code] ? t(labels[code]) : code;
  }

  function renderInitialStockReport() {
    const report = state.initialStock;
    const box = $("[data-initial-stock-report]");
    const problemsBox = $("[data-initial-stock-problems]");
    const importBox = $("[data-initial-stock-import]");
    const noAccess = $("[data-initial-stock-noaccess]");
    if (!report || !box) return;
    const summary = report.summary || {};
    box.innerHTML = '<div class="admin-initial-stock-summary">' +
      '<span>' + esc(t("Активных товаров")) + ': <b>' + esc(summary.activeProducts || 0) + "</b></span>" +
      '<span>' + esc(t("Готовы к импорту")) + ': <b>' + esc(summary.eligible || 0) + "</b></span>" +
      '<span>' + esc(t("Уже настроено")) + ': <b>' + esc(summary.alreadyConfigured || 0) + "</b></span>" +
      '<span>' + esc(t("Проблемы default variant")) + ': <b>' + esc(summary.defaultVariantProblems || 0) + "</b></span>" +
      "</div>";
    const canImport = report.canImport === true;
    if (importBox) importBox.hidden = !canImport;
    if (noAccess) noAccess.hidden = canImport;
    if (problemsBox) {
      const problems = Array.isArray(report.problems) ? report.problems : [];
      if (!problems.length) {
        problemsBox.innerHTML = '<p class="admin-hint">' + esc(t("Проблем с default variants нет")) + "</p>";
      } else {
        problemsBox.innerHTML = '<h3>' + esc(t("Не включены в CSV")) + '</h3><div class="admin-initial-stock-problem-list">' +
          problems.map((problem) =>
            '<div class="admin-initial-stock-problem">' +
              '<div><strong>' + esc(problem.name || problem.productId) + '</strong><span>' + esc(problem.productId || "") + "</span></div>" +
              '<span class="admin-initial-stock-problem-reasons">' +
                esc((problem.reasons || []).map(initialStockProblemLabel).join(" · ")) +
              "</span>" +
            "</div>"
          ).join("") + "</div>";
      }
    }
  }

  async function loadInitialStockReport() {
    const box = $("[data-initial-stock-report]");
    try {
      const data = await api("/api/admin/inventory/initial-stock/export", "Не удалось загрузить данные начальных остатков");
      state.initialStock = data;
      renderInitialStockReport();
    } catch (error) {
      if (box) box.innerHTML = '<p class="admin-form-error">' + esc(error.message) + "</p>";
      const importBox = $("[data-initial-stock-import]");
      if (importBox) importBox.hidden = true;
    }
  }

  function downloadCsv(filename, csv) {
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename || "nissomarket-initial-stock.csv";
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function exportInitialStockCsv() {
    const button = $("[data-initial-stock-export]");
    if (button) button.disabled = true;
    try {
      const data = await api("/api/admin/inventory/initial-stock/export", "Не удалось подготовить экспорт начальных остатков");
      state.initialStock = data;
      renderInitialStockReport();
      downloadCsv(data.filename, data.csv);
    } catch (error) {
      showInitialStockError(error.message);
    } finally {
      if (button) button.disabled = false;
    }
  }

  function showInitialStockError(message) {
    const box = $("[data-initial-stock-error]");
    if (!box) return;
    if (!message) {
      box.textContent = "";
      box.hidden = true;
      return;
    }
    box.textContent = message;
    box.hidden = false;
  }

  function renderInitialStockPreview() {
    const preview = state.initialStockPreview;
    const box = $("[data-initial-stock-preview]");
    const summary = $("[data-initial-stock-preview-summary]");
    const fatal = $("[data-initial-stock-fatal]");
    const errors = $("[data-initial-stock-errors]");
    const rows = $("[data-initial-stock-rows]");
    const apply = $("[data-initial-stock-apply]");
    const batch = $("[data-initial-stock-batch]");
    if (!box) return;
    if (!preview) {
      box.hidden = true;
      if (summary) summary.innerHTML = "";
      if (fatal) fatal.innerHTML = "";
      if (errors) errors.innerHTML = "";
      if (rows) rows.innerHTML = "";
      if (apply) apply.hidden = true;
      if (batch) batch.textContent = "";
      return;
    }
    box.hidden = false;
    if (summary) {
      summary.innerHTML =
        '<span>' + esc(t("Всего строк")) + ': <b>' + esc(preview.totalCount) + "</b></span>" +
        '<span>' + esc(t("Корректных строк")) + ': <b>' + esc(preview.validCount) + "</b></span>" +
        '<span>' + esc(t("Ошибочных строк")) + ': <b>' + esc(preview.errorCount) + "</b></span>";
    }
    if (fatal) {
      const list = Array.isArray(preview.fatalErrors) ? preview.fatalErrors : [];
      fatal.innerHTML = list.length
        ? '<div class="admin-form-error">' + list.map((item) => esc(t(item.message))).join("; ") + "</div>"
        : "";
    }
    if (errors) {
      const list = Array.isArray(preview.errors) ? preview.errors : [];
      errors.innerHTML = list.length
        ? '<ul class="admin-initial-stock-error-list">' + list.map((item) =>
            '<li>' + esc(t("Строка")) + " " + esc(item.line || item.row) + ": " + esc(t(item.message)) + "</li>"
          ).join("") + "</ul>"
        : "";
    }
    if (rows) {
      const validRows = Array.isArray(preview.rows) ? preview.rows : [];
      rows.innerHTML = validRows.map((row) =>
        "<tr>" +
          "<td>" + esc(row.line || row.row) + "</td>" +
          "<td><strong>" + esc(row.productName) + '</strong><span class="admin-initial-stock-row-id">' + esc(row.productId) + "</span></td>" +
          "<td>" + esc(row.sku) + "</td>" +
          "<td>" + esc(quantity(row.initialOnHand)) + "</td>" +
          "<td>" + esc(row.reason) + "</td>" +
        "</tr>"
      ).join("");
    }
    if (batch) batch.textContent = preview.batchId ? t("Batch ID") + ": " + preview.batchId : "";
    if (apply) apply.hidden = !(preview.canApply && preview.previewToken);
  }

  function renderInitialStockResult() {
    const result = state.initialStockResult;
    const box = $("[data-initial-stock-result]");
    if (!box) return;
    if (!result) {
      box.innerHTML = "";
      box.hidden = true;
      return;
    }
    box.hidden = false;
    box.innerHTML = '<strong>' + esc(t(result.replayed ? "Импорт уже был применён" : "Импорт начальных остатков применён")) + "</strong>" +
      "<p>" + esc(t("Импортировано строк")) + ": <b>" + esc(result.importedCount) + "</b></p>" +
      "<p>" + esc(t("Batch ID")) + ": <b>" + esc(result.batchId) + "</b></p>";
  }

  function resetInitialStockPreview() {
    state.initialStockPreview = null;
    state.initialStockCsv = "";
    state.initialStockResult = null;
    renderInitialStockPreview();
    renderInitialStockResult();
    showInitialStockError("");
  }

  function setInitialStockBusy(busy) {
    state.initialStockBusy = busy;
    const apply = $("[data-initial-stock-apply]");
    const check = $("[data-initial-stock-check]");
    if (apply) apply.disabled = busy;
    if (check) check.disabled = busy;
  }

  async function previewInitialStock() {
    const input = $("[data-initial-stock-file]");
    const file = input && input.files && input.files[0];
    if (!file) {
      showInitialStockError(t("Выберите CSV-файл"));
      return;
    }
    if (!/\.csv$/i.test(file.name)) {
      showInitialStockError(t("Можно загрузить только CSV-файл"));
      return;
    }
    if (file.size > 2 * 1024 * 1024) {
      showInitialStockError(t("CSV-файл слишком большой"));
      return;
    }
    setInitialStockBusy(true);
    showInitialStockError("");
    try {
      const text = await file.text();
      const data = await apiPost("/api/admin/inventory/initial-stock/preview", { csv: text });
      state.initialStockCsv = text;
      state.initialStockPreview = data;
      state.initialStockResult = null;
      renderInitialStockPreview();
      renderInitialStockResult();
    } catch (error) {
      state.initialStockPreview = null;
      state.initialStockCsv = "";
      renderInitialStockPreview();
      showInitialStockError(error.message);
    } finally {
      setInitialStockBusy(false);
    }
  }

  async function applyInitialStock() {
    const preview = state.initialStockPreview;
    if (!preview || !preview.canApply || !preview.previewToken || !state.initialStockCsv) return;
    const confirmed = window.confirm(
      t("Импортировать") + " " + preview.validCount + " " + t("строк начальных остатков?") + "\n\n" +
      t("Существующие остатки не будут перезаписаны.")
    );
    if (!confirmed) return;
    setInitialStockBusy(true);
    showInitialStockError("");
    try {
      const result = await apiPost("/api/admin/inventory/initial-stock/apply", {
        batchId: preview.batchId,
        previewToken: preview.previewToken,
        csv: state.initialStockCsv
      });
      state.initialStockResult = result;
      state.initialStockPreview = null;
      state.initialStockCsv = "";
      renderInitialStockPreview();
      renderInitialStockResult();
      await loadInitialStockReport();
      await load();
    } catch (error) {
      if (error.status === 409) {
        state.initialStockPreview = null;
        state.initialStockCsv = "";
        renderInitialStockPreview();
      }
      showInitialStockError(error.message);
    } finally {
      setInitialStockBusy(false);
    }
  }

  function attachEvents() {
    const refresh = $("[data-analytics-refresh]");
    if (refresh) refresh.addEventListener("click", () => { load(); loadInitialStockReport(); });
    const retry = $("[data-analytics-retry]");
    if (retry) retry.addEventListener("click", () => { load(); loadInitialStockReport(); });
    const exportButton = $("[data-initial-stock-export]");
    if (exportButton) exportButton.addEventListener("click", exportInitialStockCsv);
    const checkButton = $("[data-initial-stock-check]");
    if (checkButton) checkButton.addEventListener("click", previewInitialStock);
    const applyButton = $("[data-initial-stock-apply]");
    if (applyButton) applyButton.addEventListener("click", applyInitialStock);
    const fileInput = $("[data-initial-stock-file]");
    if (fileInput) fileInput.addEventListener("change", () => {
      resetInitialStockPreview();
      showInitialStockError("");
    });
    document.addEventListener("nisso:langchange", () => {
      if (state.data) render();
      if (state.initialStock) renderInitialStockReport();
      if (state.initialStockPreview) renderInitialStockPreview();
      if (state.initialStockResult) renderInitialStockResult();
      document.title = t("Складская аналитика") + " — Nissomarket";
    });
  }

  function init() {
    attachEvents();
    document.title = t("Складская аналитика") + " — Nissomarket";
    load();
    loadInitialStockReport();
  }

  init();
})();
