(function () {
  "use strict";

  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));
  const labels = { guest: "Гостевой режим", authenticated: "Авторизация покупателей" };

  let state = null;
  let loading = false;

  function modeLabel(value) {
    return labels[value] || value || "—";
  }

  function setError(message) {
    const box = $("[data-settings-error]");
    if (!box) return;
    box.textContent = message || "";
    box.hidden = !message;
  }

  function setLogin(message) {
    const login = $("[data-settings-login]");
    const app = $("[data-settings-app]");
    const loadingBox = $("[data-settings-loading]");
    if (loadingBox) loadingBox.hidden = true;
    if (app) app.hidden = true;
    if (login) {
      if (message) login.innerHTML = message;
      login.hidden = false;
    }
  }

  function render() {
    const app = $("[data-settings-app]");
    const loadingBox = $("[data-settings-loading]");
    if (loadingBox) loadingBox.hidden = true;
    if (!state || !app) return;
    app.hidden = false;
    const current = $("[data-settings-current]");
    const effective = $("[data-settings-effective]");
    const readonly = $("[data-settings-readonly]");
    const note = $("[data-settings-auth-note]");
    const save = $("[data-settings-save]");
    if (current) current.textContent = modeLabel(state.mode);
    if (effective) effective.textContent = modeLabel(state.effectiveMode);
    if (readonly) readonly.hidden = Boolean(state.canWrite);
    if (note) {
      note.textContent = state.passwordAuthReady
        ? "Вход по паролю настроен. OTP, регистрация и восстановление остаются выключенными."
        : "Вход по паролю недоступен: не задан обязательный секрет авторизации покупателей.";
    }
    const form = $("[data-settings-form]");
    if (!form) return;
    $$('input[name="buyerAccessMode"]', form).forEach((input) => {
      input.checked = input.value === state.mode;
      input.disabled = !state.canWrite || (input.value === "authenticated" && !state.passwordAuthReady);
      const option = input.closest(".admin-settings-option");
      if (option) option.classList.toggle("is-disabled", input.disabled);
    });
    if (save) save.hidden = !state.canWrite;
  }

  async function load() {
    if (loading) return;
    loading = true;
    setError("");
    const loadingBox = $("[data-settings-loading]");
    const login = $("[data-settings-login]");
    if (loadingBox) loadingBox.hidden = false;
    if (login) login.hidden = true;
    try {
      const response = await fetch("/api/admin/settings/buyer-access-mode", {
        credentials: "same-origin",
        cache: "no-store",
        headers: { Accept: "application/json" }
      });
      if (response.status === 401) {
        setLogin("Войдите в админ-панель, чтобы увидеть настройки. <a href=\"admin.html\">Войти</a>");
        return;
      }
      if (response.status === 403) {
        setLogin("Недостаточно прав для просмотра настроек.");
        return;
      }
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        setLogin(data.error || "Не удалось загрузить настройки.");
        return;
      }
      state = data;
      render();
    } catch (error) {
      setLogin("Не удалось загрузить настройки.");
    } finally {
      loading = false;
    }
  }

  async function csrfToken() {
    const response = await fetch("/api/auth/me", {
      credentials: "same-origin",
      cache: "no-store",
      headers: { Accept: "application/json" }
    });
    if (!response.ok) throw new Error("AUTH_REQUIRED");
    const data = await response.json().catch(() => ({}));
    if (!data || !data.csrfToken) throw new Error("CSRF_MISSING");
    return data.csrfToken;
  }

  async function save(event) {
    event.preventDefault();
    if (!state || !state.canWrite) return;
    const form = $("[data-settings-form]");
    const checked = form ? $('input[name="buyerAccessMode"]:checked', form) : null;
    if (!checked) return;
    const mode = checked.value;
    if (mode === "authenticated" && !state.passwordAuthReady) {
      setError("Авторизация покупателей недоступна: не задан обязательный секрет.");
      return;
    }
    if (mode === state.mode) {
      setError("Режим уже установлен.");
      return;
    }
    const message = mode === "guest"
      ? "Переключить покупателей в гостевой режим? Активные сессии покупателей будут отозваны."
      : "Включить авторизацию покупателей? OTP, регистрация и восстановление останутся выключенными.";
    if (!window.confirm(message)) return;
    const saveButton = $("[data-settings-save]");
    if (saveButton) saveButton.disabled = true;
    setError("");
    try {
      const token = await csrfToken();
      const response = await fetch("/api/admin/settings/buyer-access-mode", {
        method: "PUT",
        credentials: "same-origin",
        cache: "no-store",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "X-CSRF-Token": token
        },
        body: JSON.stringify({ mode })
      });
      const data = await response.json().catch(() => ({}));
      if (response.status === 401) {
        setLogin("Сессия истекла. <a href=\"admin.html\">Войдите снова</a>.");
        return;
      }
      if (!response.ok) {
        setError(data.error || "Не удалось сохранить режим.");
        return;
      }
      state = { ...state, ...data };
      render();
      if (data.changed === false) setError("Режим не изменён.");
    } catch (error) {
      setError(error.message === "AUTH_REQUIRED" ? "Сессия истекла. Войдите снова." : "Не удалось сохранить режим.");
    } finally {
      if (saveButton) saveButton.disabled = false;
    }
  }

  const form = $("[data-settings-form]");
  if (form) form.addEventListener("submit", save);
  load();
})();
