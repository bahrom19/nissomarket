(function () {
  "use strict";
  const $ = (s) => document.querySelector(s);
  const I18n = window.NissoI18n || { t: (v) => v };
  const t = (value) => I18n.t(value);
  const esc = (v) => String(v == null ? "" : v).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#039;"
  }[c]));
  const state = { categories: [], csrfToken: "" };
  let statusTimer = null;

  function status(message) {
    const box = $("[data-categories-status]");
    if (!box) return;
    box.textContent = message || "";
    box.hidden = !message;
    if (statusTimer) clearTimeout(statusTimer);
    if (message) statusTimer = setTimeout(() => { box.textContent = ""; box.hidden = true; }, 3000);
  }

  function showEmpty(message) {
    const loading = $("[data-categories-loading]");
    const app = $("[data-categories-app]");
    const empty = $("[data-categories-empty]");
    if (loading) loading.hidden = true;
    if (app) app.hidden = true;
    if (empty) {
      const messageBox = $("[data-categories-empty-message]");
      if (message && messageBox) messageBox.textContent = t(message);
      empty.hidden = false;
    }
  }

  async function api(path, options = {}) {
    const headers = {
      Accept: "application/json",
      ...(options.body ? { "Content-Type": "application/json" } : {})
    };
    if (state.csrfToken && options.method && options.method !== "GET") {
      headers["X-CSRF-Token"] = state.csrfToken;
    }
    if (options.method && options.method !== "GET") headers["X-Requested-With"] = "nissomarket-admin";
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
      showEmpty();
      throw new Error(t("Сессия истекла. Войдите снова."));
    }
    if (response.status === 403) {
      throw new Error(data.error || t("Недостаточно прав"));
    }
    if (!response.ok) {
      throw new Error(data.error ? t(data.error) : t("Ошибка запроса") + " (" + response.status + ")");
    }
    return data;
  }

  function categoryRow(category) {
    return '<article class="admin-category-row' + (category.isActive ? "" : " is-inactive") + '" data-category-row="' + esc(category.id) + '">' +
      '<label class="admin-category-field admin-category-field-wide">' +
        '<span>Название</span>' +
        '<input type="text" data-category-name value="' + esc(category.name) + '" maxlength="120" autocomplete="off">' +
      "</label>" +
      '<label class="admin-category-field admin-category-field-wide">' +
        '<span>Название (KZ)</span>' +
        '<input type="text" data-category-name-kz value="' + esc(category.nameKz || "") + '" maxlength="120" autocomplete="off">' +
      "</label>" +
      '<div class="admin-category-count"><span>Активных товаров</span><b>' + esc(Number(category.activeProducts) || 0) + "</b></div>" +
      '<label class="admin-category-field">' +
        '<span>Порядок</span>' +
        '<input type="number" data-category-sort value="' + esc(category.sortOrder) + '" min="0" step="1">' +
      "</label>" +
      '<label class="admin-category-check">' +
        '<input type="checkbox" data-category-show-home' + (category.showOnHome ? " checked" : "") + '>' +
        "<span>На главной</span>" +
      "</label>" +
      '<label class="admin-category-check">' +
        '<input type="checkbox" data-category-active' + (category.isActive ? " checked" : "") + '>' +
        "<span>Активна</span>" +
      "</label>" +
      '<button class="btn btn-dark btn-sm admin-category-save" type="button" data-category-save>Сохранить</button>' +
    "</article>";
  }

  function render() {
    const list = $("[data-categories-list]");
    const empty = $("[data-categories-no-results]");
    const loading = $("[data-categories-loading]");
    const app = $("[data-categories-app]");
    if (!list) return;
    if (loading) loading.hidden = true;
    if (app) app.hidden = false;
    if (empty) empty.hidden = state.categories.length > 0;
    list.innerHTML = state.categories.map(categoryRow).join("");
  }

  async function loadCategories() {
    const data = await api("/api/admin/categories");
    state.categories = Array.isArray(data.categories) ? data.categories : [];
    render();
  }

  async function init() {
    try {
      const response = await fetch("/api/auth/me", { credentials: "same-origin", headers: { Accept: "application/json" } });
      if (response.status === 401) return showEmpty();
      if (!response.ok) return showEmpty("Не удалось проверить сессию");
      const session = await response.json();
      if (!session.authenticated) return showEmpty();
      state.csrfToken = session.csrfToken || "";
      await loadCategories();
    } catch (error) {
      showEmpty(error.message || "Не удалось загрузить категории");
    }
  }

  const createForm = $("[data-category-create]");
  if (createForm) createForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const button = createForm.querySelector("button[type=submit]");
    const fields = createForm.elements;
    const body = {
      name: fields.name.value.trim(),
      nameKz: fields.nameKz.value.trim(),
      showOnHome: fields.showOnHome.checked,
      isActive: fields.isActive.checked
    };
    if (fields.sortOrder.value !== "") body.sortOrder = fields.sortOrder.value;
    if (button) button.disabled = true;
    try {
      const result = await api("/api/admin/categories", { method: "POST", body: JSON.stringify(body) });
      state.categories = Array.isArray(result.categories) ? result.categories : state.categories;
      createForm.reset();
      render();
      status("Категория добавлена");
    } catch (error) {
      status(error.message);
    } finally {
      if (button) button.disabled = false;
    }
  });

  const list = $("[data-categories-list]");
  if (list) list.addEventListener("click", async (event) => {
    const button = event.target.closest("[data-category-save]");
    if (!button) return;
    const row = button.closest("[data-category-row]");
    if (!row) return;
    const name = row.querySelector("[data-category-name]").value.trim();
    const nameKz = row.querySelector("[data-category-name-kz]").value.trim();
    const sortOrder = row.querySelector("[data-category-sort]").value;
    const showOnHome = row.querySelector("[data-category-show-home]").checked;
    const isActive = row.querySelector("[data-category-active]").checked;
    button.disabled = true;
    try {
      const result = await api("/api/admin/categories/" + encodeURIComponent(row.dataset.categoryRow), {
        method: "PATCH",
        body: JSON.stringify({ name, nameKz, sortOrder, showOnHome, isActive })
      });
      state.categories = Array.isArray(result.categories) ? result.categories : state.categories;
      render();
      status("Категория сохранена");
    } catch (error) {
      status(error.message);
    } finally {
      button.disabled = false;
    }
  });

  init();
})();
