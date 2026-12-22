(function () {
  "use strict";

  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));
  const labels = { guest: "Гостевой режим", authenticated: "Авторизация покупателей" };

  let state = null;
  let checkoutState = null;
  let loading = false;

  const t = (text) => (window.NissoI18n && typeof window.NissoI18n.t === "function"
    ? window.NissoI18n.t(text)
    : text);

  function modeLabel(value) {
    return t(labels[value] || value || "—");
  }

  function setError(message) {
    const box = $("[data-settings-error]");
    if (!box) return;
    box.textContent = message ? t(message) : "";
    box.hidden = !message;
  }

  function setCheckoutError(message) {
    const box = $("[data-checkout-error]");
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

  function renderCheckout() {
    const section = $("[data-checkout-settings]");
    if (!section) return;
    if (!checkoutState) {
      section.hidden = true;
      return;
    }
    section.hidden = false;
    const enabled = checkoutState.checkoutEnabled !== false;
    const current = $("[data-checkout-current]");
    const readonly = $("[data-checkout-readonly]");
    const input = $("[data-checkout-enabled]");
    const label = $("[data-checkout-label]");
    const hint = $("[data-checkout-hint]");
    const save = $("[data-checkout-save]");
    if (current) current.textContent = t(enabled ? "Приём заказов включён" : "Приём заказов приостановлен");
    if (readonly) readonly.hidden = Boolean(checkoutState.canWrite);
    if (input) {
      input.checked = enabled;
      input.disabled = !checkoutState.canWrite;
    }
    if (label) label.textContent = t(enabled ? "Приём заказов включён" : "Приём заказов приостановлен");
    if (hint) {
      hint.textContent = t(enabled
        ? "Покупатели могут оформлять новые заказы."
        : "Новые заказы не создаются. Уже начатые checkout завершатся перед применением паузы.");
    }
    if (save) save.hidden = !checkoutState.canWrite;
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
      note.textContent = t(state.passwordAuthReady
        ? "Вход по паролю настроен. OTP, регистрация и восстановление остаются выключенными."
        : "Вход по паролю недоступен: не задан обязательный секрет авторизации покупателей.");
    }
    renderCheckout();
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
      try {
        const checkoutResponse = await fetch("/api/admin/settings/checkout", {
          credentials: "same-origin",
          cache: "no-store",
          headers: { Accept: "application/json" }
        });
        if (checkoutResponse.status === 401) {
          setLogin("Войдите в админ-панель, чтобы увидеть настройки. <a href=\"admin.html\">Войти</a>");
          return;
        }
        const checkoutData = await checkoutResponse.json().catch(() => ({}));
        if (!checkoutResponse.ok) {
          checkoutState = null;
          setCheckoutError(t(checkoutData.error || "Не удалось загрузить приём заказов."));
        } else {
          checkoutState = checkoutData;
        }
      } catch (error) {
        checkoutState = null;
        setCheckoutError(t("Не удалось загрузить приём заказов."));
      }
      render();
      if (window.NissoI18n && typeof window.NissoI18n.apply === "function") window.NissoI18n.apply();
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

  async function saveCheckout(event) {
    event.preventDefault();
    if (!checkoutState || !checkoutState.canWrite) return;
    const input = $("[data-checkout-enabled]");
    const saveButton = $("[data-checkout-save]");
    if (!input) return;
    const enabled = Boolean(input.checked);
    if (enabled === checkoutState.checkoutEnabled) {
      setCheckoutError(t("Состояние уже установлено."));
      return;
    }
    const message = enabled
      ? "Возобновить приём заказов?"
      : "Приостановить приём заказов? Новые заказы не будут создаваться; уже начатые checkout завершатся перед подтверждением паузы.";
    if (!window.confirm(t(message))) return;
    if (saveButton) saveButton.disabled = true;
    setCheckoutError("");
    try {
      const token = await csrfToken();
      const response = await fetch("/api/admin/settings/checkout", {
        method: "PUT",
        credentials: "same-origin",
        cache: "no-store",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "X-CSRF-Token": token
        },
        body: JSON.stringify({ enabled })
      });
      const data = await response.json().catch(() => ({}));
      if (response.status === 401) {
        setLogin("Сессия истекла. <a href=\"admin.html\">Войдите снова</a>.");
        return;
      }
      if (response.status === 503 && data.code === "CHECKOUT_MAINTENANCE_MIGRATION_REQUIRED") {
        setCheckoutError(t("Механизм приостановки заказов ещё не установлен."));
        return;
      }
      if (!response.ok) {
        setCheckoutError(t(data.error || "Не удалось изменить приём заказов."));
        return;
      }
      checkoutState = { ...checkoutState, ...data };
      renderCheckout();
      if (window.NissoI18n && typeof window.NissoI18n.apply === "function") window.NissoI18n.apply();
      if (data.changed === false) setCheckoutError(t("Состояние не изменено."));
    } catch (error) {
      setCheckoutError(error.message === "AUTH_REQUIRED"
        ? t("Сессия истекла. Войдите снова.")
        : t("Не удалось изменить приём заказов."));
    } finally {
      if (saveButton) saveButton.disabled = false;
    }
  }

  const form = $("[data-settings-form]");
  if (form) form.addEventListener("submit", save);
  const checkoutForm = $("[data-checkout-form]");
  if (checkoutForm) checkoutForm.addEventListener("submit", saveCheckout);
  document.addEventListener("nisso:langchange", () => {
    if (state) render();
  });
  load();
})();
