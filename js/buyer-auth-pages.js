/* Nissomarket buyer auth/account/order page controllers. */
(function () {
  "use strict";

  const I18n = window.NissoI18n;
  const buyer = window.NissoBuyer;
  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));
  const t = (text) => (I18n && typeof I18n.t === "function" ? I18n.t(text) : String(text));
  const isKz = () => Boolean(I18n && I18n.lang === "kz");
  const currency = (window.STORE_CONFIG && window.STORE_CONFIG.currency) || "₸";
  const PAGE_SIZE = 5;
  const LOGOUT_CHANNEL_NAME = "nissomarket-buyer-auth";
  const LOGOUT_STORAGE_KEY = "nissomarket_buyer_logout_v1";
  const PAGINATION_SETTLE_MS = 500;
  let sessionExpiredHandler = null;

  function escape(value) {
    return String(value == null ? "" : value).replace(/[&<>"']/g, (char) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#039;"
    }[char]));
  }

  function localizeMessage(message, fallback) {
    if (!message) return fallback;
    const translated = t(message);
    if (isKz() && translated === message) return fallback;
    return translated;
  }

  function errorText(error, fallback) {
    if (!error) return fallback;
    if (error.status === 401) return t("Сессия истекла. Войдите снова.");
    if (error.status === 0 || error.message === "NETWORK_UNAVAILABLE") return t("Нет соединения. Попробуйте ещё раз.");
    if (error.status === 429) return t("Слишком много попыток. Попробуйте позже.");
    if (error.status === 403) return t("Запрос отклонён. Обновите страницу и попробуйте снова.");
    if (error.status >= 500) return t("Сервис временно недоступен.");
    return localizeMessage(error.message, fallback);
  }

  function setAlert(element, message, type) {
    if (!element) return;
    element.textContent = message || "";
    element.hidden = !message;
    element.setAttribute("role", type === "error" ? "alert" : "status");
    element.classList.toggle("is-error", type === "error");
    element.classList.toggle("is-success", type === "success");
  }

  function setBusy(button, busy) {
    if (!button) return;
    if (busy) {
      if (!button.dataset.idleLabel) button.dataset.idleLabel = button.textContent;
      if (button.dataset.busyLabel) button.textContent = t(button.dataset.busyLabel);
    } else if (button.dataset.idleLabel) {
      button.textContent = button.dataset.idleLabel;
    }
    button.disabled = Boolean(busy);
    button.setAttribute("aria-busy", busy ? "true" : "false");
  }

  function money(value) {
    const locale = I18n && typeof I18n.dateLocale === "function" ? I18n.dateLocale() : "ru-RU";
    const amount = Number(value) / 100;
    return new Intl.NumberFormat(locale, { maximumFractionDigits: 0 }).format(Number.isFinite(amount) ? amount : 0) + " " + currency;
  }

  function formatDate(value) {
    if (!value) return "";
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return "";
    const locale = I18n && typeof I18n.dateLocale === "function" ? I18n.dateLocale() : "ru-RU";
    return new Intl.DateTimeFormat(locale, { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" }).format(date);
  }

  function deliveryWindowLabel(order) {
    if (!order || !order.deliveryWindowStart) return t("Не указано");
    const start = new Date(order.deliveryWindowStart);
    const end = new Date(order.deliveryWindowEnd || order.deliveryWindowStart);
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return t("Не указано");
    const locale = I18n && typeof I18n.dateLocale === "function" ? I18n.dateLocale() : "ru-RU";
    const day = new Intl.DateTimeFormat(locale, {
      timeZone: "Asia/Almaty", day: "2-digit", month: "2-digit", year: "numeric"
    }).format(start);
    const time = new Intl.DateTimeFormat(locale, {
      timeZone: "Asia/Almaty", hour: "2-digit", minute: "2-digit", hourCycle: "h23"
    });
    return day + ", " + time.format(start) + "–" + time.format(end);
  }

  function paymentLabel(status) {
    const labels = {
      unpaid: "Не оплачен",
      pending: "Ожидает оплаты",
      partially_paid: "Частично оплачен",
      paid: "Оплачен",
      partially_refunded: "Частично возвращён",
      refunded: "Возвращён",
      failed: "Ошибка оплаты"
    };
    return labels[status] ? t(labels[status]) : String(status || "");
  }

  function fulfillmentLabel(value) {
    return value === "pickup" ? t("Самовывоз") : t("Доставка");
  }

  function deliveryAddress(value) {
    if (!value) return "";
    if (typeof value === "string") {
      try {
        const parsed = JSON.parse(value);
        return parsed && typeof parsed.address === "string" ? parsed.address : value;
      } catch {
        return value;
      }
    }
    if (typeof value === "object" && typeof value.address === "string") return value.address;
    return "";
  }

  function redirectToLogin(query = "") {
    window.location.replace("login.html" + query);
  }

  function handleAuthError(error) {
    if (error && error.status === 401) {
      if (sessionExpiredHandler) sessionExpiredHandler();
      else redirectToLogin();
      return true;
    }
    return false;
  }

  function isVerificationTicketError(error) {
    return Boolean(error && (
      error.code === "CUSTOMER_VERIFICATION_TICKET_INVALID" ||
      (error.status === 400 && error.message === "Подтверждение недействительно")
    ));
  }

  function installSessionSync(onLogout) {
    let handled = false;
    let channel = null;
    function handle() {
      if (handled) return;
      handled = true;
      onLogout();
    }
    if (typeof window.BroadcastChannel === "function") {
      try {
        channel = new window.BroadcastChannel(LOGOUT_CHANNEL_NAME);
        channel.addEventListener("message", (event) => {
          if (event && event.data && event.data.type === "logout") handle();
        });
      } catch {
        channel = null;
      }
    }
    if (!channel) {
      window.addEventListener("storage", (event) => {
        if (event.key === LOGOUT_STORAGE_KEY) handle();
      });
    }
    return function notifyLogout() {
      if (channel) {
        try {
          channel.postMessage({ type: "logout" });
          return;
        } catch {
          /* fall through to storage fallback */
        }
      }
      try { window.localStorage.setItem(LOGOUT_STORAGE_KEY, String(Date.now())); } catch { /* ignore */ }
    };
  }

  function showPageError(element, message) {
    if (!element) return;
    element.textContent = message || "";
    element.hidden = !message;
  }

  function fieldError(input, message, alertElement) {
    if (input) {
      input.setAttribute("aria-invalid", message ? "true" : "false");
      input.focus();
    }
    setAlert(alertElement, message, "error");
  }

  function initLogin() {
    const form = $("[data-login-form]");
    if (!form) return;
    const alert = $("[data-login-alert]");
    const submit = $("[data-login-submit]");
    const params = new URLSearchParams(window.location.search);
    if (params.get("loggedOut") === "1") setAlert(alert, t("Вы вышли из аккаунта."), "success");
    if (params.get("recovered") === "1") setAlert(alert, t("Пароль изменён. Войдите с новым паролем."), "success");
    if (params.get("expired") === "1") setAlert(alert, t("Сессия истекла. Войдите снова."), "error");
    let busy = false;
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (busy) return;
      const phoneInput = form.elements.phone;
      const passwordInput = form.elements.password;
      const phone = phoneInput.value.trim();
      const password = passwordInput.value;
      setAlert(alert, "", "error");
      if (!phone) return fieldError(phoneInput, t("Введите телефон."), alert);
      if (!password) return fieldError(passwordInput, t("Введите пароль."), alert);
      busy = true;
      setBusy(submit, true);
      try {
        await buyer.api.login(phone, password);
        window.location.assign("account.html");
      } catch (error) {
        fieldError(null, error.status === 401 ? t("Неверный телефон или пароль.") : errorText(error, t("Не удалось выполнить операцию.")), alert);
      } finally {
        busy = false;
        setBusy(submit, false);
      }
    });
  }

  function stepController(prefix, onComplete) {
    const form = $(`[data-${prefix}-form]`);
    if (!form) return null;
    const alert = $(`[data-${prefix}-alert]`);
    const panels = $$(`[data-${prefix}-step]`);
    const indicators = $$(`[data-${prefix}-indicator]`);
    const state = { step: 1, busy: false, challengeId: "", ticket: "", phone: "" };
    function show(step) {
      state.step = step;
      panels.forEach((panel) => { panel.hidden = Number(panel.dataset[prefix + "Step"]) !== step; });
      indicators.forEach((item, index) => {
        item.classList.toggle("is-active", index + 1 === step);
        item.classList.toggle("is-done", index + 1 < step);
      });
      setAlert(alert, "", "error");
    }
    function restart(message, type = "error") {
      state.challengeId = "";
      state.ticket = "";
      for (const selector of [
        `[data-${prefix}-code]`,
        `[data-${prefix}-password]`,
        `[data-${prefix}-confirm]`
      ]) {
        const input = $(selector);
        if (input) input.value = "";
      }
      show(1);
      setAlert(alert, message, type);
      const phoneInput = $(`[data-${prefix}-phone-input]`);
      if (phoneInput) phoneInput.focus();
    }
    function begin(phoneInput, submit) {
      return (async () => {
        if (state.busy) return;
        const phone = phoneInput.value.trim();
        setAlert(alert, "", "error");
        if (!phone) return fieldError(phoneInput, t("Введите телефон."), alert);
        state.busy = true;
        setBusy(submit, true);
        try {
          const result = await buyer.api[`${prefix}Start`](phone);
          state.phone = phone;
          state.challengeId = result.challengeId || "";
          state.ticket = "";
          const phoneTarget = $(`[data-${prefix}-phone]`);
          if (phoneTarget) phoneTarget.textContent = phone;
          show(2);
          const code = $(`[data-${prefix}-code]`);
          if (code) {
            code.value = "";
            code.focus();
          }
          setAlert(alert, t("Код отправлен."), "success");
        } catch (error) {
          if (!handleAuthError(error)) fieldError(null, errorText(error, t("Не удалось отправить код.")), alert);
        } finally {
          state.busy = false;
          setBusy(submit, false);
        }
      })();
    }
    function verify(codeInput, submit) {
      return (async () => {
        if (state.busy) return;
        const code = codeInput.value.trim();
        setAlert(alert, "", "error");
        if (!/^\d{6}$/.test(code)) return fieldError(codeInput, t("Введите шестизначный код из SMS."), alert);
        state.busy = true;
        setBusy(submit, true);
        try {
          const result = await buyer.api[`${prefix}Verify`](state.challengeId, code);
          state.ticket = result.ticket || "";
          state.challengeId = "";
          codeInput.value = "";
          show(3);
          const name = $(`[data-${prefix}-name]`);
          const password = $(`[data-${prefix}-password]`);
          if (name) name.focus();
          else if (password) password.focus();
        } catch (error) {
          if (!handleAuthError(error)) fieldError(null, errorText(error, t("Неверный или просроченный код.")), alert);
        } finally {
          state.busy = false;
          setBusy(submit, false);
        }
      })();
    }
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      if (state.step === 1) {
        const phoneInput = $(`[data-${prefix}-phone-input]`);
        begin(phoneInput, $(`[data-${prefix}-start]`));
      } else if (state.step === 2) {
        verify($(`[data-${prefix}-code]`), $(`[data-${prefix}-verify]`));
      } else if (state.step === 3) {
        onComplete(state, form, submitFor(prefix, form, alert, state));
      }
    });
    $$(`[data-${prefix}-start]`).forEach((button) => {
      button.addEventListener("click", () => begin($(`[data-${prefix}-phone-input]`), button));
    });
    $$(`[data-${prefix}-verify]`).forEach((button) => {
      button.addEventListener("click", () => verify($(`[data-${prefix}-code]`), button));
    });
    $$(`[data-${prefix}-edit-phone]`).forEach((button) => {
      button.addEventListener("click", () => {
        state.challengeId = "";
        state.ticket = "";
        show(1);
        const phoneInput = $(`[data-${prefix}-phone-input]`);
        if (phoneInput) phoneInput.focus();
      });
    });
    $$(`[data-${prefix}-resend]`).forEach((button) => {
      button.addEventListener("click", () => {
        const phoneInput = $(`[data-${prefix}-phone-input]`);
        if (phoneInput) begin(phoneInput, button);
      });
    });
    $$(`[data-${prefix}-restart]`).forEach((button) => {
      button.addEventListener("click", () => {
        if (state.busy) return;
        restart(t("Введите телефон и запросите новый код."), "status");
      });
    });
    state.restart = restart;
    show(1);
    return state;
  }

  function submitFor(prefix, form, alert, state) {
    return async function finish() {
      if (state.busy) return;
      setAlert(alert, "", "error");
      if (prefix === "register") {
        const nameInput = $("[data-register-name]");
        const passwordInput = $("[data-register-password]");
        const confirmInput = $("[data-register-confirm]");
        const consent = $("[data-register-consent]");
        const name = nameInput.value.trim();
        const password = passwordInput.value;
        if (name.length < 2 || name.length > 120) return fieldError(nameInput, t("Укажите имя покупателя."), alert);
        if (password.length < 12) return fieldError(passwordInput, t("Пароль должен содержать минимум 12 символов."), alert);
        if (password !== confirmInput.value) return fieldError(confirmInput, t("Пароли не совпадают."), alert);
        if (!consent.checked) return fieldError(null, t("Необходимо согласие на обработку персональных данных."), alert);
        state.busy = true;
        setBusy($("[data-register-complete]"), true);
        try {
          await buyer.api.registerComplete({
            ticket: state.ticket,
            password,
            name,
            consents: {
              personalData: true,
              marketing: Boolean($("[data-register-marketing]").checked),
              whatsappNotifications: Boolean($("[data-register-whatsapp]").checked)
            }
          });
          state.ticket = "";
          window.location.assign("account.html");
        } catch (error) {
          if (isVerificationTicketError(error) && state.restart) {
            state.restart(t("Срок подтверждения истёк. Введите телефон и запросите новый код."));
            return;
          }
          if (!handleAuthError(error)) fieldError(null, errorText(error, t("Не удалось создать аккаунт.")), alert);
        } finally {
          state.busy = false;
          setBusy($("[data-register-complete]"), false);
        }
      } else {
        const passwordInput = $("[data-recovery-password]");
        const confirmInput = $("[data-recovery-confirm]");
        const password = passwordInput.value;
        if (password.length < 12) return fieldError(passwordInput, t("Пароль должен содержать минимум 12 символов."), alert);
        if (password !== confirmInput.value) return fieldError(confirmInput, t("Пароли не совпадают."), alert);
        state.busy = true;
        setBusy($("[data-recovery-complete]"), true);
        try {
          await buyer.api.recoveryComplete({ ticket: state.ticket, password });
          state.ticket = "";
          window.location.assign("login.html?recovered=1");
        } catch (error) {
          if (isVerificationTicketError(error) && state.restart) {
            state.restart(t("Срок подтверждения истёк. Введите телефон и запросите новый код."));
            return;
          }
          if (!handleAuthError(error)) fieldError(null, errorText(error, t("Не удалось изменить пароль.")), alert);
        } finally {
          state.busy = false;
          setBusy($("[data-recovery-complete]"), false);
        }
      }
    };
  }

  function initRegister() {
    stepController("register", (state, form, finish) => finish());
  }

  function initRecovery() {
    stepController("recovery", (state, form, finish) => finish());
  }

  function initAccount() {
    const root = $("[data-account-root]");
    if (!root) return;
    const loading = $("[data-account-loading]");
    const content = $("[data-account-content]");
    const errorBox = $("[data-account-error]");
    const profileForm = $("[data-profile-form]");
    const profileAlert = $("[data-profile-alert]");
    const profileName = $("[data-profile-name]");
    const profilePhone = $("[data-profile-phone]");
    const avatar = $("[data-profile-avatar]");
    const logoutButton = $("[data-logout]");
    const ordersList = $("[data-orders-list]");
    const ordersEmpty = $("[data-orders-empty]");
    const ordersLoading = $("[data-orders-loading]");
    const ordersError = $("[data-orders-error]");
    const pagination = $("[data-orders-pagination]");
    const prev = $("[data-orders-prev]");
    const next = $("[data-orders-next]");
    const state = {
      profile: null,
      orders: [],
      pagination: null,
      offset: 0,
      busy: false,
      ordersBusy: false,
      listMinHeightTimer: null,
      booted: false,
      revalidating: false,
      redirecting: false,
      sessionPhone: ""
    };
    let notifyLogout = () => {};

    function clearSensitive() {
      state.profile = null;
      state.orders = [];
      state.pagination = null;
      state.offset = 0;
      state.booted = false;
      state.sessionPhone = "";
      state.ordersBusy = false;
      if (state.listMinHeightTimer) {
        window.clearTimeout(state.listMinHeightTimer);
        state.listMinHeightTimer = null;
      }
      if (profileName) profileName.value = "";
      if (profilePhone) profilePhone.value = "";
      if (avatar) avatar.textContent = "N";
      if (ordersList) {
        ordersList.innerHTML = "";
        ordersList.style.minHeight = "";
      }
      if (ordersEmpty) ordersEmpty.hidden = true;
      if (ordersError) ordersError.hidden = true;
      if (ordersLoading) ordersLoading.hidden = true;
      if (pagination) pagination.hidden = true;
      if (prev) prev.disabled = true;
      if (next) next.disabled = true;
      if (profileAlert) setAlert(profileAlert, "", "error");
      if (errorBox) errorBox.hidden = true;
      if (content) content.hidden = true;
      if (loading) loading.hidden = true;
    }

    function forceLogout(query) {
      if (state.redirecting) return;
      state.redirecting = true;
      clearSensitive();
      redirectToLogin(query);
    }

    function expireSession() {
      forceLogout("?expired=1");
    }

    async function revalidateSession() {
      if (state.redirecting || state.revalidating || !state.booted) return;
      state.revalidating = true;
      try {
        const me = await buyer.api.me();
        if (state.redirecting) return;
        if (!me || !me.authenticated) {
          expireSession();
          return;
        }
        if (state.sessionPhone && me.customer && me.customer.phone && me.customer.phone !== state.sessionPhone) {
          expireSession();
        }
      } catch (error) {
        if (error && error.status === 401) expireSession();
      } finally {
        state.revalidating = false;
      }
    }

    function syncPagination() {
      const pag = state.pagination;
      const hasPagination = Boolean(pag && (pag.offset > 0 || pag.hasMore));
      if (pagination) {
        pagination.hidden = !hasPagination;
        pagination.setAttribute("aria-busy", state.ordersBusy ? "true" : "false");
      }
      if (prev) {
        prev.disabled = state.ordersBusy || !pag || pag.offset <= 0;
        prev.setAttribute("aria-busy", state.ordersBusy ? "true" : "false");
      }
      if (next) {
        next.disabled = state.ordersBusy || !pag || !pag.hasMore;
        next.setAttribute("aria-busy", state.ordersBusy ? "true" : "false");
      }
    }

    function renderOrders() {
      if (!ordersList) return;
      const items = state.orders || [];
      ordersList.innerHTML = items.map((order) => {
        const number = escape(order.number);
        const status = escape(I18n && I18n.statusLabel ? I18n.statusLabel(order.status) : order.status);
        const placed = escape(formatDate(order.placedAt));
        const method = fulfillmentLabel(order.fulfillmentType);
        const methodDetail = order.fulfillmentType === "delivery" && order.deliveryWindowStart
          ? `${escape(method)}: ${escape(deliveryWindowLabel(order))}`
          : escape(method);
        return `<a class="buyer-order-card" href="order.html?id=${encodeURIComponent(order.id)}" data-order-card="${escape(order.id)}" data-order-number="${number}" data-order-method="${escape(order.fulfillmentType || "")}">` +
          `<div class="buyer-order-top"><span class="buyer-order-number">${number}</span><span class="buyer-order-status">${status}</span></div>` +
          `<div class="buyer-order-meta"><span>${escape(t("Дата создания"))}: ${placed}</span>` +
          `<span>${methodDetail}</span>` +
          `<span>${escape(t("Товаров"))}: ${Number(order.itemCount) || 0}</span>` +
          `<span class="buyer-order-total">${escape(money(order.totalMinor))}</span></div></a>`;
      }).join("");
      if (ordersEmpty) ordersEmpty.hidden = items.length > 0;
      syncPagination();
    }

    async function loadOrders(offset) {
      if (state.ordersBusy || state.redirecting) return;
      const isInitial = state.orders.length === 0 && offset === 0;
      state.ordersBusy = true;
      if (state.listMinHeightTimer) {
        window.clearTimeout(state.listMinHeightTimer);
        state.listMinHeightTimer = null;
      }
      if (ordersList) {
        const height = ordersList.getBoundingClientRect().height;
        if (height > 0) ordersList.style.minHeight = height + "px";
        ordersList.setAttribute("aria-busy", "true");
      }
      if (ordersLoading) ordersLoading.hidden = !isInitial;
      if (ordersError) ordersError.hidden = true;
      syncPagination();
      try {
        const data = await buyer.api.listOrders(PAGE_SIZE, offset);
        if (state.redirecting) return;
        state.orders = Array.isArray(data.orders) ? data.orders : [];
        state.pagination = data.pagination || null;
        state.offset = offset;
        renderOrders();
      } catch (error) {
        if (handleAuthError(error)) return;
        if (ordersError) {
          ordersError.textContent = errorText(error, t("Не удалось загрузить заказы."));
          ordersError.hidden = false;
        }
      } finally {
        state.ordersBusy = false;
        if (ordersList) ordersList.removeAttribute("aria-busy");
        if (ordersLoading) ordersLoading.hidden = true;
        syncPagination();
        state.listMinHeightTimer = window.setTimeout(() => {
          if (ordersList) ordersList.style.minHeight = "";
          state.listMinHeightTimer = null;
        }, PAGINATION_SETTLE_MS);
      }
    }

    function renderProfile() {
      if (!state.profile) return;
      if (profileName) profileName.value = state.profile.displayName || "";
      if (profilePhone) profilePhone.value = state.profile.phone || "";
      if (avatar) avatar.textContent = String(state.profile.displayName || "N").trim().charAt(0).toUpperCase() || "N";
    }

    async function boot() {
      try {
        const me = await buyer.api.me();
        if (state.redirecting) return;
        if (!me || !me.authenticated) return expireSession();
        state.sessionPhone = (me.customer && me.customer.phone) || "";
        const profile = await buyer.api.getProfile();
        if (state.redirecting) return;
        state.profile = profile.profile || null;
        if (!state.profile) return expireSession();
        if (loading) loading.hidden = true;
        if (content) content.hidden = false;
        state.booted = true;
        renderProfile();
        await loadOrders(0);
      } catch (error) {
        if (handleAuthError(error)) return;
        if (loading) loading.hidden = true;
        showPageError(errorBox, errorText(error, t("Не удалось загрузить личный кабинет.")));
      }
    }

    if (profileForm) {
      profileForm.addEventListener("submit", async (event) => {
        event.preventDefault();
        if (state.busy || state.redirecting) return;
        const name = profileName.value.trim();
        setAlert(profileAlert, "", "error");
        if (name.length < 2 || name.length > 120) return fieldError(profileName, t("Укажите имя покупателя."), profileAlert);
        state.busy = true;
        setBusy($("[data-profile-save]"), true);
        try {
          const result = await buyer.api.updateProfile(name);
          if (state.redirecting) return;
          state.profile = result.profile || state.profile;
          renderProfile();
          setAlert(profileAlert, t("Имя сохранено."), "success");
        } catch (error) {
          if (!handleAuthError(error)) fieldError(null, errorText(error, t("Не удалось сохранить имя.")), profileAlert);
        } finally {
          state.busy = false;
          setBusy($("[data-profile-save]"), false);
        }
      });
    }

    if (logoutButton) {
      logoutButton.addEventListener("click", async () => {
        if (state.busy || state.redirecting) return;
        state.busy = true;
        setBusy(logoutButton, true);
        try {
          await buyer.api.logout();
          notifyLogout();
          forceLogout("?loggedOut=1");
        } catch (error) {
          if (!handleAuthError(error)) setAlert(profileAlert, errorText(error, t("Не удалось выйти.")), "error");
        } finally {
          state.busy = false;
          setBusy(logoutButton, false);
        }
      });
    }

    function canNavigatePages(event) {
      return !state.ordersBusy && !state.redirecting && (!event || event.detail <= 1);
    }
    if (prev) prev.addEventListener("click", (event) => {
      if (!canNavigatePages(event) || !state.pagination) return;
      const limit = Number(state.pagination.limit) || PAGE_SIZE;
      loadOrders(Math.max(0, state.pagination.offset - limit));
    });
    if (next) next.addEventListener("click", (event) => {
      if (!canNavigatePages(event) || !state.pagination || !state.pagination.hasMore) return;
      loadOrders(Number.isInteger(state.pagination.nextOffset) ? state.pagination.nextOffset : state.pagination.offset + state.orders.length);
    });
    document.addEventListener("nisso:langchange", () => {
      if (state.redirecting) return;
      renderOrders();
      if (state.profile) renderProfile();
    });

    sessionExpiredHandler = expireSession;
    notifyLogout = installSessionSync(() => forceLogout("?loggedOut=1"));
    window.addEventListener("pageshow", revalidateSession);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") revalidateSession();
    });
    boot();
  }

  function initOrder() {
    const root = $("[data-order-root]");
    if (!root) return;
    const loading = $("[data-order-loading]");
    const detail = $("[data-order-detail]");
    const errorBox = $("[data-order-error]");
    const params = new URLSearchParams(window.location.search);
    const id = params.get("id") || "";
    const valid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
    let order = null;
    const state = { redirecting: false, revalidating: false, booted: false, sessionPhone: "", guestOrder: false };

    function clearSensitive() {
      order = null;
      state.booted = false;
      state.sessionPhone = "";
      state.guestOrder = false;
      if (detail) {
        detail.innerHTML = "";
        detail.hidden = true;
      }
      if (errorBox) errorBox.hidden = true;
      if (loading) loading.hidden = true;
    }

    function forceLogout(query) {
      if (state.guestOrder || state.redirecting) return;
      state.redirecting = true;
      clearSensitive();
      redirectToLogin(query);
    }

    function expireSession() {
      if (state.guestOrder) return;
      forceLogout("?expired=1");
    }

    async function revalidateSession() {
      if (state.guestOrder || state.redirecting || state.revalidating || !state.booted) return;
      state.revalidating = true;
      try {
        const me = await buyer.api.me();
        if (state.redirecting) return;
        if (!me || !me.authenticated) {
          expireSession();
          return;
        }
        if (state.sessionPhone && me.customer && me.customer.phone && me.customer.phone !== state.sessionPhone) {
          expireSession();
        }
      } catch (error) {
        if (error && error.status === 401) expireSession();
      } finally {
        state.revalidating = false;
      }
    }

    function render() {
      if (!order) return;
      const customer = order.customer || {};
      const items = Array.isArray(order.items) ? order.items : [];
      const itemHtml = items.map((item) => {
        const image = item.image ? `<img src="${escape(item.image)}" alt="" loading="lazy">` : "";
        return `<div class="buyer-order-item">${image}<div class="buyer-order-item-main"><strong>${escape(item.name)}</strong>` +
          `<span>${escape(t("Количество"))}: ${Number(item.quantity) || 0}</span>` +
          `<span>${escape(item.unitLabel || "")}</span></div>` +
          `<span class="buyer-order-item-price">${escape(money(item.lineTotalMinor))}</span></div>`;
      }).join("");
      detail.innerHTML =
        `<p class="buyer-eyebrow">${escape(t("Заказ"))} ${escape(order.number)}</p>` +
        `<h1 class="buyer-title">${escape(order.number)}</h1>` +
        `<p class="buyer-subtitle">${escape(formatDate(order.placedAt))}</p>` +
        `<div class="buyer-detail-grid"><div class="buyer-detail-box"><h3>${escape(t("Статус"))}</h3><p>${escape(I18n.statusLabel(order.status))}</p></div>` +
        `<div class="buyer-detail-box"><h3>${escape(t("Оплата"))}</h3><p>${escape(paymentLabel(order.paymentStatus))}</p></div>` +
        `<div class="buyer-detail-box"><h3>${escape(t("Получение"))}</h3><p>${escape(fulfillmentLabel(order.fulfillmentType))}</p></div>` +
        `<div class="buyer-detail-box"><h3>${escape(t("Получатель"))}</h3><p>${escape(customer.name || "")}</p></div></div>` +
        (order.fulfillmentType === "delivery"
          ? `<div class="buyer-detail-box" style="margin-top:14px"><h3>${escape(t("Интервал доставки"))}</h3><p>${escape(deliveryWindowLabel(order))}</p></div>`
          : "") +
        `<div class="buyer-detail-box" style="margin-top:14px"><h3>${escape(t("Адрес"))}</h3><p>${escape(deliveryAddress(customer.address))}</p></div>` +
        (customer.comment ? `<div class="buyer-detail-box" style="margin-top:14px"><h3>${escape(t("Комментарий"))}</h3><p>${escape(customer.comment)}</p></div>` : "") +
        `<div class="buyer-detail-box" style="margin-top:14px"><h3>${escape(t("Товары"))}</h3>${itemHtml}</div>` +
        `<div class="buyer-summary"><div><span>${escape(t("Товары"))}</span><span>${escape(money(order.subtotalMinor))}</span></div>` +
        `<div><span>${escape(t("Доставка"))}</span><span>${escape(money(order.deliveryMinor))}</span></div>` +
        `<div><span>${escape(t("Скидка"))}</span><span>${escape(money(order.discountMinor))}</span></div>` +
        `<div class="is-total"><span>${escape(t("Итого"))}</span><span>${escape(money(order.totalMinor))}</span></div></div>`;
    }

    function localOrderForId() {
      const store = window.NissoOrderStore;
      if (!store || typeof store.readOrders !== "function") return null;
      return store.readOrders().find((item) => item && item.serverId === id && item.accessToken) || null;
    }

    function setGuestNavigation() {
      const back = $(".buyer-back");
      if (back) back.href = "orders.html";
      $$('a[href="account.html#orders"]').forEach((link) => { link.href = "orders.html"; });
    }

    async function loadLocalOrder(local) {
      state.guestOrder = true;
      const response = await fetch("/api/orders/" + encodeURIComponent(id), {
        headers: { Accept: "application/json", "X-Order-Token": local.accessToken }
      });
      if (!response.ok) throw Object.assign(new Error("ORDER_NOT_FOUND"), { status: response.status });
      const data = await response.json();
      if (!data || !data.order) throw Object.assign(new Error("ORDER_NOT_FOUND"), { status: 404 });
      order = data.order;
      if (loading) loading.hidden = true;
      if (detail) detail.hidden = false;
      if (errorBox) errorBox.hidden = true;
      setGuestNavigation();
      state.booted = true;
      render();
    }

    async function boot() {
      if (!valid) {
        if (loading) loading.hidden = true;
        if (errorBox) { errorBox.textContent = t("Заказ не найден."); errorBox.hidden = false; }
        return;
      }
      const localOrder = localOrderForId();
      try {
        let me = null;
        try {
          me = await buyer.api.me();
        } catch (error) {
          if (!error || error.status !== 401) throw error;
        }
        if (state.redirecting) return;
        if (!me || !me.authenticated) {
          if (localOrder) return loadLocalOrder(localOrder);
          return expireSession();
        }
        state.sessionPhone = (me.customer && me.customer.phone) || "";
        try {
          const result = await buyer.api.getOrder(id);
          if (state.redirecting) return;
          order = result.order || null;
          if (!order) throw Object.assign(new Error("ORDER_NOT_FOUND"), { status: 404 });
          if (loading) loading.hidden = true;
          if (detail) detail.hidden = false;
          state.booted = true;
          render();
        } catch (error) {
          if (localOrder && (error.status === 404 || error.status === 403)) return loadLocalOrder(localOrder);
          throw error;
        }
      } catch (error) {
        if (!state.guestOrder && handleAuthError(error)) return;
        if (loading) loading.hidden = true;
        if (errorBox) {
          errorBox.textContent = error && error.status === 404 ? t("Заказ не найден.") : errorText(error, t("Не удалось загрузить заказ."));
          errorBox.hidden = false;
        }
      }
    }

    document.addEventListener("nisso:langchange", () => {
      if (!state.redirecting) render();
    });
    sessionExpiredHandler = expireSession;
    installSessionSync(() => forceLogout("?loggedOut=1"));
    window.addEventListener("pageshow", revalidateSession);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") revalidateSession();
    });
    boot();
  }

  function init() {
    const page = document.body && document.body.dataset ? document.body.dataset.buyerPage : "";
    if (page === "login") initLogin();
    else if (page === "register") initRegister();
    else if (page === "recovery") initRecovery();
    else if (page === "account") initAccount();
    else if (page === "order") initOrder();
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
