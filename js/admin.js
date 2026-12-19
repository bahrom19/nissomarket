/* ============================================================
   Nissomarket — админ-панель
   ============================================================ */

(function () {
  "use strict";

  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));
  const I18n = window.NissoI18n || { t: (v) => v, categoryName: (v) => v, productBadge: (p) => (p && p.badge) || "" };
  const t = (value) => I18n.t(value);

  const state = {
    products: [],
    categories: [],
    filter: "all",
    query: "",
    editingId: null,
    uploading: false,
    csrfToken: ""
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

  const loginView = $("[data-login-view]");
  const adminView = $("[data-admin-view]");
  const formModal = $("[data-form-modal]");
  const productForm = $("[data-product-form]");
  const loginForm = $("[data-login-form]");
  let lastFocused = null;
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
      throw new Error(t("Сессия истекла. Войдите снова."));
    }
    if (!response.ok) {
      throw new Error(data.error ? t(data.error) : (t("Ошибка запроса") + " (" + response.status + ")"));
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
    closeForm();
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

  $("[data-logout]").addEventListener("click", async () => {
    try { await api("/api/auth/logout", { method: "POST" }); } catch { /* ignore */ }
    showLogin();
    showToast("Вы вышли из админ-панели");
  });

  /* ---------- Данные ---------- */
  async function loadProducts() {
    try {
      const data = await api("/api/admin/products");
      state.products = Array.isArray(data.products) ? data.products : [];
      render();
    } catch (error) {
      showToast(error.message);
    }
  }

  function populateCategoryControls() {
    const productCategory = $("#productCategory");
    const active = state.categories.filter((category) => category.isActive);
    if (productCategory) {
      productCategory.innerHTML = active.length
        ? active.map((category) => '<option value="' + esc(category.code) + '">' + esc(category.name) + "</option>").join("")
        : '<option value="">Нет активных категорий</option>';
      if (!active.some((category) => category.code === productCategory.value)) {
        productCategory.value = active.length ? active[0].code : "";
      }
    }
    const filter = $("[data-admin-filter]");
    if (filter) {
      filter.innerHTML = '<option value="all">Все категории</option>' + state.categories.map((category) =>
        '<option value="' + esc(category.code) + '">' + esc(category.name) + (category.isActive ? "" : " (неактивна)") + "</option>"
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
      const haystack = (product.name + " " + product.category + " " + (product.description || "")).toLowerCase();
      return categoryMatch && (!query || haystack.includes(query));
    });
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
      return;
    }

    empty.hidden = true;
    list.innerHTML = products.map((product) => {
      const greenBadge = ["New", "Сезон", "Свежее"].includes(product.badge);
      const badge = product.badge
        ? '<span class="' + (greenBadge ? "is-green" : "") + '">' + esc(I18n.productBadge(product)) + "</span>"
        : "";
      const oldPrice = product.oldPrice ? "<s>" + money(product.oldPrice) + "</s>" : "";
      return (
        '<div class="admin-product">' +
          '<div class="admin-product-img">' +
            (product.image ? '<img src="' + esc(product.image) + '" alt="' + esc(product.name) + '">' : "") +
          "</div>" +
          '<div class="admin-product-main">' +
            "<strong>" + esc(product.name) + "</strong>" +
            "<span>" + esc(I18n.categoryName(product.category)) + (product.color ? " · " + esc(I18n.productUnit ? I18n.productUnit(product) : product.color) : "") + "</span>" +
          "</div>" +
          '<div class="admin-product-price">' + money(product.price) + oldPrice + "</div>" +
          '<div class="admin-product-badge">' + badge + "</div>" +
          '<div class="admin-product-actions">' +
            '<button class="admin-icon-button" type="button" data-edit="' + esc(product.id) + '" aria-label="' + esc(t("Редактировать")) + ' ' + esc(product.name) + '">' +
              '<svg class="icon"><use href="#i-edit"/></svg>' +
            "</button>" +
            '<button class="admin-icon-button is-danger" type="button" data-delete="' + esc(product.id) + '" aria-label="' + esc(t("Удалить товар")) + ' ' + esc(product.name) + '">' +
              '<svg class="icon"><use href="#i-trash"/></svg>' +
            "</button>" +
          "</div>" +
        "</div>"
      );
    }).join("");
  }

  /* ---------- Фильтры ---------- */
  const adminFilter = $("[data-admin-filter]");
  if (adminFilter) {
    adminFilter.addEventListener("change", () => {
      state.filter = adminFilter.value;
      renderProducts();
    });
  }

  let searchTimer;
  $("[data-admin-search]").addEventListener("input", (event) => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      state.query = event.target.value;
      renderProducts();
    }, 120);
  });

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

  function openForm(product = null) {
    productForm.reset();
    state.editingId = product ? product.id : null;
    state.uploading = false;
    $("[data-form-mode]").textContent = product ? "Редактирование" : "Новый товар";
    $("[data-form-title]").textContent = product ? "Изменить товар" : "Добавить товар";
    $("[data-form-error]").hidden = true;
    $("[data-upload-status]").textContent = "";
    $("[data-upload-status]").style.color = "";

    if (product) {
      productForm.elements.name.value = product.name || "";
      const categoryValue = product.categoryCode || product.category || "";
      productForm.elements.category.value = state.categories.some((category) =>
        category.isActive && category.code === categoryValue) ? categoryValue : "";
      productForm.elements.unit.value = product.color || "";
      productForm.elements.price.value = product.price || "";
      productForm.elements.oldPrice.value = product.oldPrice || "";
      productForm.elements.badge.value = product.badge || "";
      productForm.elements.description.value = product.description || "";
      productForm.elements.details.value = (product.details || []).join("\n");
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
      const firstCategory = state.categories.find((category) => category.isActive);
      productForm.elements.category.value = firstCategory ? firstCategory.code : "";
      productForm.elements.image.value = "";
      setPreview("");
      $$('[data-home-sections] input[name="homeSections"]').forEach((input) => { input.checked = false; });
      productForm.elements.homeOrder.value = "";
    }

    lastFocused = document.activeElement;
    formModal.classList.add("is-open");
    formModal.setAttribute("aria-hidden", "false");
    document.body.classList.add("has-dialog");
    setTimeout(() => $("#productName").focus(), 80);
  }

  function closeForm() {
    if (!formModal.classList.contains("is-open")) return;
    formModal.classList.remove("is-open");
    formModal.setAttribute("aria-hidden", "true");
    document.body.classList.remove("has-dialog");
    state.editingId = null;
    state.uploading = false;
    if (lastFocused && document.contains(lastFocused)) lastFocused.focus({ preventScroll: true });
  }

  $$("[data-add-product]").forEach((button) => button.addEventListener("click", () => openForm()));
  $$("[data-close-form]").forEach((el) => el.addEventListener("click", closeForm));

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") closeForm();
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

  productForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const error = $("[data-form-error]");
    error.hidden = true;

    if (state.uploading) {
      error.textContent = "Дождитесь загрузки фото";
      error.hidden = false;
      return;
    }

    const form = productForm.elements;
    const payload = {
      name: form.name.value.trim(),
      category: form.category.value,
      unit: form.unit.value.trim(),
      price: form.price.value,
      oldPrice: form.oldPrice.value,
      badge: form.badge.value.trim(),
      description: form.description.value.trim(),
      details: form.details.value.split("\n").map((line) => line.trim()).filter(Boolean),
      image: form.image.value.trim(),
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
    if (!payload.image) {
      error.textContent = "Загрузите фото или укажите путь к нему";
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

  /* ---------- Редактирование / удаление ---------- */
  $("[data-admin-products]").addEventListener("click", async (event) => {
    const editButton = event.target.closest("[data-edit]");
    if (editButton) {
      const product = state.products.find((item) => item.id === editButton.dataset.edit);
      if (product) openForm(product);
      return;
    }

    const deleteButton = event.target.closest("[data-delete]");
    if (!deleteButton) return;
    const product = state.products.find((item) => item.id === deleteButton.dataset.delete);
    if (!product) return;
    if (!window.confirm(t("Удалить товар из каталога?"))) return;

    try {
      const data = await api("/api/admin/products/" + encodeURIComponent(product.id), { method: "DELETE" });
      state.products = Array.isArray(data.products) ? data.products : state.products.filter((item) => item.id !== product.id);
      render();
      showToast("Товар удалён");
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

  init();
})();
