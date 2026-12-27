"use strict";

(function () {
  const MIN_PASSWORD_LENGTH = 16;

  function validatePasswordChange({ currentPassword, newPassword, confirmPassword } = {}) {
    if (typeof currentPassword !== "string" || currentPassword.length === 0) {
      return { ok: false, field: "currentPassword", code: "CURRENT_REQUIRED", message: "Введите текущий пароль." };
    }
    if (typeof newPassword !== "string" || newPassword.length < MIN_PASSWORD_LENGTH) {
      return { ok: false, field: "newPassword", code: "NEW_TOO_SHORT", message: "Новый пароль должен содержать минимум 16 символов." };
    }
    if (newPassword === currentPassword) {
      return { ok: false, field: "newPassword", code: "NEW_SAME_AS_CURRENT", message: "Новый пароль должен отличаться от текущего." };
    }
    if (newPassword !== confirmPassword) {
      return { ok: false, field: "confirmPassword", code: "CONFIRM_MISMATCH", message: "Пароли не совпадают." };
    }
    return { ok: true, field: null, code: null, message: null };
  }

  // Keep the validation policy directly testable without loading browser code.
  if (typeof module === "object" && module.exports) {
    module.exports = { MIN_PASSWORD_LENGTH, validatePasswordChange };
    return;
  }

  const doc = window.document;
  const form = doc.querySelector("[data-password-form]");
  if (!form) return;

  const loadingBox = doc.querySelector("[data-password-loading]");
  const loginBox = doc.querySelector("[data-password-login]");
  const loginMessage = doc.querySelector("[data-password-login-message]");
  const appBox = doc.querySelector("[data-password-app]");
  const currentInput = doc.querySelector("[data-password-current]");
  const newInput = doc.querySelector("[data-password-new]");
  const confirmInput = doc.querySelector("[data-password-confirm]");
  const submitButton = doc.querySelector("[data-password-submit]");
  const errorBox = doc.querySelector("[data-password-error]");
  const successBox = doc.querySelector("[data-password-success]");
  const i18n = window.NissoI18n;
  const t = (value) => (i18n && typeof i18n.t === "function" ? i18n.t(value) : String(value || ""));

  let busy = false;
  let loginMessageKey = "Войдите в админ-панель, чтобы изменить пароль.";
  let result = null;

  function setVisible(element, visible) {
    if (element) element.hidden = !visible;
  }

  function showLoading() {
    setVisible(loadingBox, true);
    setVisible(loginBox, false);
    setVisible(appBox, false);
  }

  function showLogin(messageKey) {
    loginMessageKey = messageKey || loginMessageKey;
    if (loginMessage) loginMessage.textContent = t(loginMessageKey);
    setVisible(loadingBox, false);
    setVisible(loginBox, true);
    setVisible(appBox, false);
    setVisible(errorBox, false);
    setVisible(successBox, false);
  }

  function showForm() {
    setVisible(loadingBox, false);
    setVisible(loginBox, false);
    setVisible(appBox, true);
  }

  function renderResult() {
    if (!result) {
      errorBox.textContent = "";
      successBox.textContent = "";
      setVisible(errorBox, false);
      setVisible(successBox, false);
      return;
    }
    const target = result.type === "error" ? errorBox : successBox;
    const other = result.type === "error" ? successBox : errorBox;
    other.textContent = "";
    setVisible(other, false);
    target.textContent = t(result.key);
    setVisible(target, true);
  }

  function setResult(type, key) {
    result = type && key ? { type, key } : null;
    renderResult();
  }

  function focusField(field) {
    const target = field === "currentPassword" ? currentInput : field === "newPassword" ? newInput : confirmInput;
    if (target) target.focus();
  }

  function clearFields() {
    currentInput.value = "";
    newInput.value = "";
    confirmInput.value = "";
  }

  function setBusy(next) {
    busy = next;
    submitButton.disabled = next;
    form.setAttribute("aria-busy", next ? "true" : "false");
  }

  async function checkSession() {
    try {
      const response = await fetch("/api/auth/me", {
        credentials: "same-origin",
        cache: "no-store",
        headers: { Accept: "application/json" }
      });
      if (response.status === 401) {
        showLogin("Войдите в админ-панель, чтобы изменить пароль.");
        return;
      }
      if (!response.ok) {
        showLogin("Не удалось проверить сессию. Попробуйте обновить страницу.");
        return;
      }
      const session = await response.json().catch(() => null);
      if (!session || session.authenticated !== true) {
        showLogin("Войдите в админ-панель, чтобы изменить пароль.");
        return;
      }
      showForm();
    } catch (error) {
      showLogin("Не удалось проверить сессию. Попробуйте обновить страницу.");
    }
  }

  async function handleSubmit(event) {
    event.preventDefault();
    if (busy) return;
    setResult(null, null);

    const validation = validatePasswordChange({
      currentPassword: currentInput.value,
      newPassword: newInput.value,
      confirmPassword: confirmInput.value
    });
    if (!validation.ok) {
      setResult("error", validation.message);
      focusField(validation.field);
      return;
    }

    setBusy(true);
    try {
      const meResponse = await fetch("/api/auth/me", {
        credentials: "same-origin",
        cache: "no-store",
        headers: { Accept: "application/json" }
      });
      if (meResponse.status === 401) {
        showLogin("Сессия истекла. Войдите снова.");
        return;
      }
      if (!meResponse.ok) {
        setResult("error", "Не удалось проверить сессию. Попробуйте обновить страницу.");
        return;
      }
      const session = await meResponse.json().catch(() => null);
      if (!session || session.authenticated !== true || typeof session.csrfToken !== "string" || !session.csrfToken) {
        setResult("error", "Не удалось подтвердить сессию. Войдите снова.");
        return;
      }

      const response = await fetch("/api/auth/password", {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "X-CSRF-Token": session.csrfToken
        },
        body: JSON.stringify({
          currentPassword: currentInput.value,
          newPassword: newInput.value
        })
      });

      if (response.ok) {
        setResult("success", "Пароль изменён. Текущая сессия сохранена; остальные сессии завершены.");
        return;
      }
      if (response.status === 400) {
        setResult("error", "Проверьте текущий и новый пароль.");
        return;
      }
      if (response.status === 401) {
        setResult("error", "Неверный текущий пароль.");
        return;
      }
      if (response.status === 403) {
        setResult("error", "Сессия недействительна. Войдите снова.");
        return;
      }
      setResult("error", "Не удалось изменить пароль. Попробуйте ещё раз.");
    } catch (error) {
      setResult("error", "Нет связи с сервером. Попробуйте ещё раз.");
    } finally {
      clearFields();
      setBusy(false);
    }
  }

  form.addEventListener("submit", handleSubmit);
  doc.addEventListener("nisso:langchange", () => {
    renderResult();
    if (loginMessage) loginMessage.textContent = t(loginMessageKey);
  });

  showLoading();
  checkSession();
})();
