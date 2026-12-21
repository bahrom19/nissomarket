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

  const state = {
    csrfToken: "",
    user: null,
    products: [],
    stocktakes: [],
    canAdjust: false,
    selected: new Set(),
    creating: false,
    createdId: null
  };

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

  function stocktakeStatusLabel(status) {
    if (status === "completed") return t("Завершён");
    if (status === "cancelled") return t("Отменён");
    return t("Открыт");
  }

  function scopeLabel(scope) {
    return scope === "selected" ? t("Выбранные товары") : t("Весь склад");
  }

  function productStatusLabel(status) {
    if (status === "draft") return t("Черновик");
    if (status === "archived") return t("В архиве");
    return t("Активен");
  }

  function userLabel(userId) {
    if (!userId) return "—";
    const current = state.user && state.user.id === userId ? state.user : null;
    if (current) return current.full_name || current.email || ("ID " + String(userId).slice(0, 8));
    return "ID " + String(userId).slice(0, 8);
  }

  function productName(product) {
    if (!product) return "";
    if (I18n.isKz && I18n.isKz() && product.nameKz) return product.nameKz;
    return product.name || product.id;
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
      throw error;
    }
    return data;
  }

  function showLoading() {
    const loading = $("[data-stocktakes-loading]");
    if (loading) loading.hidden = false;
    if ($("[data-stocktakes-empty]")) $("[data-stocktakes-empty]").hidden = true;
    if ($("[data-stocktakes-error]")) $("[data-stocktakes-error]").hidden = true;
    if ($("[data-stocktakes-list]")) $("[data-stocktakes-list]").hidden = true;
  }

  function showError(message) {
    if ($("[data-stocktakes-loading]")) $("[data-stocktakes-loading]").hidden = true;
    if ($("[data-stocktakes-empty]")) $("[data-stocktakes-empty]").hidden = true;
    if ($("[data-stocktakes-list]")) $("[data-stocktakes-list]").hidden = true;
    const box = $("[data-stocktakes-error]");
    if (box) {
      const messageEl = $("[data-stocktakes-error-message]");
      if (messageEl) messageEl.textContent = t(message || "Не удалось загрузить инвентаризации");
      box.hidden = false;
    }
  }

  function showEmpty() {
    if ($("[data-stocktakes-loading]")) $("[data-stocktakes-loading]").hidden = true;
    if ($("[data-stocktakes-error]")) $("[data-stocktakes-error]").hidden = true;
    if ($("[data-stocktakes-list]")) $("[data-stocktakes-list]").hidden = true;
    if ($("[data-stocktakes-empty]")) $("[data-stocktakes-empty]").hidden = false;
  }

  function renderList() {
    const list = $("[data-stocktakes-list]");
    if (!list) return;
    if ($("[data-stocktakes-loading]")) $("[data-stocktakes-loading]").hidden = true;
    if ($("[data-stocktakes-error]")) $("[data-stocktakes-error]").hidden = true;
    if (!state.stocktakes.length) return showEmpty();
    if ($("[data-stocktakes-empty]")) $("[data-stocktakes-empty]").hidden = true;
    list.hidden = false;
    list.innerHTML = state.stocktakes.map((stocktake) => {
      const total = stocktake.completionResult && stocktake.completionResult.totalDelta !== undefined
        ? signedQuantity(stocktake.completionResult.totalDelta)
        : "—";
      const executorId = stocktake.status === "completed"
        ? stocktake.completedBy
        : (stocktake.status === "cancelled" ? stocktake.cancelledBy : stocktake.createdBy);
      return '<article class="admin-stocktake-card">' +
        '<div class="admin-stocktake-card-head">' +
          '<div><p class="eyebrow">' + esc(t("Документ")) + '</p><h2>№ ' + esc(String(stocktake.id).slice(0, 8).toUpperCase()) + '</h2></div>' +
          '<span class="admin-stocktake-status-badge is-' + esc(stocktake.status) + '">' + esc(stocktakeStatusLabel(stocktake.status)) + '</span>' +
        '</div>' +
        '<div class="admin-stocktake-card-meta">' +
          '<span>' + esc(dateTimeLabel(stocktake.createdAt)) + '</span>' +
          '<span>' + esc(scopeLabel(stocktake.scope)) + '</span>' +
          '<span>' + esc(t("Исполнитель")) + ": " + esc(userLabel(executorId)) + '</span>' +
        '</div>' +
        '<div class="admin-stocktake-card-stats">' +
          '<div><span>' + esc(t("Количество позиций")) + '</span><b>' + esc(stocktake.itemsCount) + '</b></div>' +
          '<div><span>' + esc(t("Пересчитано")) + '</span><b>' + esc(stocktake.countedCount) + '</b></div>' +
          '<div><span>' + esc(t("Суммарное расхождение")) + '</span><b>' + esc(total) + '</b></div>' +
        '</div>' +
        '<div class="admin-stocktake-card-actions">' +
          (stocktake.note ? '<p>' + esc(stocktake.note) + '</p>' : '<span></span>') +
          '<a class="btn btn-ghost btn-sm" href="admin-stocktake.html?id=' + encodeURIComponent(stocktake.id) + '">' + esc(t("Открыть")) + '</a>' +
        '</div>' +
      '</article>';
    }).join("");
  }

  async function load() {
    showLoading();
    try {
      const meResponse = await fetch("/api/auth/me", { credentials: "same-origin", headers: { Accept: "application/json" } });
      if (meResponse.status === 401) return showError("Войдите в админ-панель, чтобы увидеть инвентаризации");
      if (!meResponse.ok) return showError("Не удалось проверить сессию");
      const session = await meResponse.json();
      if (!session.authenticated) return showError("Войдите в админ-панель, чтобы увидеть инвентаризации");
      state.csrfToken = session.csrfToken || "";
      state.user = session.user || null;

      const stocktakes = await api("/api/admin/stocktakes");
      state.stocktakes = Array.isArray(stocktakes.stocktakes) ? stocktakes.stocktakes : [];

      try {
        const products = await api("/api/admin/products");
        state.products = Array.isArray(products.products) ? products.products : [];
        state.canAdjust = Boolean(products.inventoryAdjustAccess);
      } catch (error) {
        state.products = [];
        state.canAdjust = false;
      }
      const createButton = $("[data-stocktake-create]");
      if (createButton) createButton.hidden = !state.canAdjust;
      renderList();
    } catch (error) {
      showError(error.status === 403 ? "Недостаточно прав" : error.message);
    }
  }

  function resetCreateForm() {
    const form = $("[data-stocktake-create-form]");
    if (!form) return;
    form.reset();
    state.selected.clear();
    state.creating = false;
    state.createdId = null;
    if ($("[data-stocktake-create-result]")) $("[data-stocktake-create-result]").hidden = true;
    if ($("[data-stocktake-create-error]")) {
      $("[data-stocktake-create-error]").hidden = true;
      $("[data-stocktake-create-error]").textContent = "";
    }
    const submit = $("[data-submit-stocktake-create]");
    if (submit) {
      submit.hidden = false;
      submit.disabled = false;
    }
    const search = $("[data-stocktake-product-search]");
    if (search) search.value = "";
    updateCreateMode();
    renderProductOptions();
  }

  function currentScope() {
    const form = $("[data-stocktake-create-form]");
    const selected = form ? form.querySelector('input[name="scope"]:checked') : null;
    return selected ? selected.value : "all";
  }

  function updateCreateMode() {
    const selection = $("[data-stocktake-selection]");
    if (selection) selection.hidden = currentScope() !== "selected";
    updateCreateButton();
  }

  function updateCreateButton() {
    const submit = $("[data-submit-stocktake-create]");
    if (!submit) return;
    const count = state.selected.size;
    const selectedMode = currentScope() === "selected";
    const countEl = $("[data-stocktake-selected-count]");
    if (countEl) countEl.textContent = t("Выбрано") + ": " + count;
    submit.disabled = state.creating || Boolean(state.createdId) || (selectedMode && count === 0);
  }

  function renderProductOptions() {
    const list = $("[data-stocktake-products]");
    if (!list) return;
    const query = ($("[data-stocktake-product-search]") || {}).value || "";
    const needle = query.trim().toLowerCase();
    const products = state.products.filter((product) => {
      if (!needle) return true;
      const haystack = [product.name, product.nameKz, product.id].filter(Boolean).join(" ").toLowerCase();
      return haystack.includes(needle);
    });
    if (!products.length) {
      list.innerHTML = '<p class="admin-hint">' + esc(t("Товары не найдены")) + '</p>';
      updateCreateButton();
      return;
    }
    list.innerHTML = products.map((product) => {
      const id = product.id;
      const checked = state.selected.has(id);
      const configured = product.inventoryConfigured !== false;
      return '<label class="admin-stocktake-product-option' + (configured ? "" : " is-unconfigured") + '">' +
        '<input type="checkbox" data-stocktake-product value="' + esc(id) + '"' + (checked ? " checked" : "") + '>' +
        '<span class="admin-stocktake-product-main">' +
          '<strong>' + esc(productName(product)) + '</strong>' +
          '<small>' + esc(productStatusLabel(product.status)) + ' · ' + esc(id) + '</small>' +
        '</span>' +
        '<span class="admin-stocktake-product-inventory">' +
          (configured ? esc(t("Остаток")) + ': ' + esc(quantity(product.onHand)) : esc(t("Остаток не настроен"))) +
        '</span>' +
      '</label>';
    }).join("");
    updateCreateButton();
  }

  function openCreateModal() {
    if (!state.canAdjust) return;
    const modal = $("[data-stocktake-create-modal]");
    if (!modal) return;
    resetCreateForm();
    modal.classList.add("is-open");
    modal.setAttribute("aria-hidden", "false");
    document.body.classList.add("has-dialog");
    const search = $("[data-stocktake-product-search]");
    if (search) search.focus();
  }

  function closeCreateModal(force = false) {
    const modal = $("[data-stocktake-create-modal]");
    if (!modal || !modal.classList.contains("is-open")) return;
    if (state.creating && !force) return;
    modal.classList.remove("is-open");
    modal.setAttribute("aria-hidden", "true");
    document.body.classList.remove("has-dialog");
  }

  function renderCreateResult(result) {
    const box = $("[data-stocktake-create-result]");
    if (!box) return;
    const skipped = Array.isArray(result.skipped) ? result.skipped : [];
    const title = $("[data-stocktake-create-result-title]");
    const message = $("[data-stocktake-create-result-message]");
    const list = $("[data-stocktake-create-skipped]");
    if (title) title.textContent = t("Инвентаризация создана");
    if (message) message.textContent = t("Товары без настроенного остатка не включены:");
    if (list) {
      list.innerHTML = skipped.map((item) => {
        const product = state.products.find((entry) => entry.id === item.productId);
        const label = product ? productName(product) : item.productId;
        return '<li><strong>' + esc(label) + '</strong><span>' + esc(item.productId) + ' · ' + esc(item.reason) + '</span></li>';
      }).join("");
    }
    box.hidden = false;
    const submit = $("[data-submit-stocktake-create]");
    if (submit) submit.disabled = true;
  }

  function attachEvents() {
    const createButton = $("[data-stocktake-create]");
    if (createButton) createButton.addEventListener("click", openCreateModal);
    $$("[data-close-stocktake-create]").forEach((el) => {
      el.addEventListener("click", () => closeCreateModal());
    });
    const form = $("[data-stocktake-create-form]");
    if (form) {
      form.addEventListener("change", (event) => {
        if (event.target.matches('input[name="scope"]')) updateCreateMode();
        if (event.target.matches("[data-stocktake-product]")) {
          if (event.target.checked) state.selected.add(event.target.value);
          else state.selected.delete(event.target.value);
          updateCreateButton();
        }
      });
      form.addEventListener("input", (event) => {
        if (event.target.matches("[data-stocktake-product-search]")) renderProductOptions();
      });
      form.addEventListener("submit", async (event) => {
        event.preventDefault();
        if (state.creating || state.createdId) return;
        const error = $("[data-stocktake-create-error]");
        const submit = $("[data-submit-stocktake-create]");
        const scope = currentScope();
        if (scope === "selected" && !state.selected.size) {
          if (error) { error.textContent = t("Выберите товары"); error.hidden = false; }
          return;
        }
        const note = form.elements.note ? form.elements.note.value.trim() : "";
        const body = { scope, note };
        if (scope === "selected") body.productIds = Array.from(state.selected);
        state.creating = true;
        if (submit) submit.disabled = true;
        if (error) { error.hidden = true; error.textContent = ""; }
        try {
          const result = await api("/api/admin/stocktakes", { method: "POST", body: JSON.stringify(body) });
          state.creating = false;
          state.createdId = result.stocktake && result.stocktake.id;
          if (!state.createdId) throw new Error(t("Инвентаризация не создана"));
          const skipped = Array.isArray(result.skipped) ? result.skipped : [];
          if (!skipped.length) {
            window.location.href = "admin-stocktake.html?id=" + encodeURIComponent(state.createdId);
            return;
          }
          renderCreateResult(result);
        } catch (requestError) {
          state.creating = false;
          if (error) {
            error.textContent = requestError.message || t("Не удалось создать инвентаризацию");
            error.hidden = false;
          }
          if (submit) submit.disabled = currentScope() === "selected" && !state.selected.size;
        }
      });
    }
    const openCreated = $("[data-open-created-stocktake]");
    if (openCreated) {
      openCreated.addEventListener("click", () => {
        if (state.createdId) window.location.href = "admin-stocktake.html?id=" + encodeURIComponent(state.createdId);
      });
    }
    const retry = $("[data-stocktakes-retry]");
    if (retry) retry.addEventListener("click", load);
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape") closeCreateModal();
    });
    const search = $("[data-stocktake-product-search]");
    if (search) search.addEventListener("input", renderProductOptions);
  }

  function init() {
    attachEvents();
    load();
    document.addEventListener("nisso:langchange", () => {
      renderList();
      renderProductOptions();
    });
  }

  init();
})();
