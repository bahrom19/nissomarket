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
  const cfg = window.STORE_CONFIG || {};
  const PAGE_SIZE = 5;
  const ACTIVE_ORDER_STATUSES = new Set(["pending", "confirmed", "preparing", "ready", "out_for_delivery"]);
  const ORDER_FILTER_STATUSES = {
    active: ACTIVE_ORDER_STATUSES,
    completed: new Set(["completed"]),
    cancelled: new Set(["cancelled", "expired"])
  };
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
    if (!order) return t("Не указано");
    const locale = I18n && typeof I18n.dateLocale === "function" ? I18n.dateLocale() : "ru-RU";
    if (!order.deliveryWindowStart) {
      if (!order.deliveryDate) return t("Не указано");
      const fallbackDate = new Date(String(order.deliveryDate) + "T00:00:00Z");
      if (Number.isNaN(fallbackDate.getTime())) return t("Не указано");
      return new Intl.DateTimeFormat(locale, {
        timeZone: "Asia/Almaty", day: "2-digit", month: "2-digit", year: "numeric"
      }).format(fallbackDate);
    }
    const start = new Date(order.deliveryWindowStart);
    const end = new Date(order.deliveryWindowEnd || order.deliveryWindowStart);
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return t("Не указано");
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

  function paymentMethodLabel(method) {
    const labels = { cash: "Наличные", remote: "Удалённая оплата", qr: "QR" };
    if (!method) return "";
    return labels[method] ? t(labels[method]) : String(method);
  }

  const ORDER_STATUS_DESCRIPTIONS = {
    pending: "Заказ получен и ожидает подтверждения магазином.",
    confirmed: "Магазин подтвердил заказ и передал его в обработку.",
    preparing: "Магазин собирает ваш заказ.",
    ready: "Заказ готов к получению или отправке.",
    out_for_delivery: "Заказ передан курьеру и уже в пути.",
    completed: "Заказ выполнен. Спасибо, что выбрали Nissomarket!",
    cancelled: "Заказ отменён. Если это ошибка, свяжитесь с магазином.",
    expired: "Срок действия заказа истёк. Свяжитесь с магазином для уточнения."
  };

  function orderStatusDescription(code) {
    return ORDER_STATUS_DESCRIPTIONS[code] ? t(ORDER_STATUS_DESCRIPTIONS[code]) : "";
  }

  function orderStatusTone(code) {
    if (code === "cancelled" || code === "expired") return "danger";
    if (code === "pending") return "warning";
    if (code === "completed") return "success";
    return "progress";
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

  function setupOrderItemImages(root) {
    if (!root) return;
    $$(".buyer-order-item-media img", root).forEach((image) => {
      if (image.dataset.orderFallbackBound === "1") return;
      image.dataset.orderFallbackBound = "1";
      const media = image.closest(".buyer-order-item-media");
      if (!media) return;
      const markMissing = () => media.classList.add("is-image-missing");
      const markLoaded = () => media.classList.remove("is-image-missing");
      image.addEventListener("error", markMissing);
      image.addEventListener("load", markLoaded);
      if (image.complete && image.naturalWidth === 0) markMissing();
    });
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
    const ordersNoResults = $("[data-orders-no-results]", root);
    const ordersFeedback = $("[data-orders-feedback]", root);
    const orderFilters = $$("[data-order-filter]", root);
    const ordersSearch = $("[data-orders-search]", root);
    const pagination = $("[data-orders-pagination]");
    const prev = $("[data-orders-prev]");
    const next = $("[data-orders-next]");
    const dashboardActive = $("[data-dashboard-active]", root);
    const dashboardRecent = $("[data-dashboard-recent]", root);
    const dashboardLatest = $("[data-dashboard-latest]", root);
    const dashboardName = $("[data-dashboard-name]", root);
    const dashboardPhone = $("[data-dashboard-phone]", root);
    const state = {
      profile: null,
      orders: [],
      latestOrders: [],
      latestLoaded: false,
      allOrders: [],
      allOrdersLoaded: false,
      allOrdersPromise: null,
      orderFilter: "all",
      orderSearch: "",
      historyMode: "server",
      clientFiltered: [],
      clientOffset: 0,
      clientRequestId: 0,
      clientBusy: false,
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
    let searchTimer = null;

    function clearSensitive() {
      state.profile = null;
      state.orders = [];
      state.latestOrders = [];
      state.latestLoaded = false;
      state.allOrders = [];
      state.allOrdersLoaded = false;
      state.allOrdersPromise = null;
      state.orderFilter = "all";
      state.orderSearch = "";
      state.historyMode = "server";
      state.clientFiltered = [];
      state.clientOffset = 0;
      state.clientRequestId += 1;
      state.clientBusy = false;
      state.pagination = null;
      state.offset = 0;
      if (searchTimer) {
        window.clearTimeout(searchTimer);
        searchTimer = null;
      }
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
      if (ordersNoResults) ordersNoResults.hidden = true;
      if (ordersError) ordersError.hidden = true;
      if (ordersLoading) ordersLoading.hidden = true;
      if (ordersSearch) ordersSearch.value = "";
      if (ordersFeedback) {
        if (window.NissoReorder) window.NissoReorder.clearFeedback(ordersFeedback);
        else setAlert(ordersFeedback, "", "error");
      }
      updateOrderFilterButtons();
      if (dashboardName) dashboardName.textContent = "";
      if (dashboardPhone) dashboardPhone.textContent = "";
      if (dashboardActive) dashboardActive.innerHTML = '<div class="buyer-loading">' + escape(t("Загрузка заказов...")) + '</div>';
      if (dashboardLatest) dashboardLatest.innerHTML = "";
      if (dashboardRecent) dashboardRecent.hidden = true;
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
      const busy = state.ordersBusy || state.clientBusy;
      const hasPagination = Boolean(pag && (pag.offset > 0 || pag.hasMore));
      if (pagination) {
        pagination.hidden = !hasPagination;
        pagination.setAttribute("aria-busy", busy ? "true" : "false");
      }
      if (prev) {
        prev.disabled = busy || !pag || pag.offset <= 0;
        prev.setAttribute("aria-busy", busy ? "true" : "false");
      }
      if (next) {
        next.disabled = busy || !pag || !pag.hasMore;
        next.setAttribute("aria-busy", busy ? "true" : "false");
      }
    }

    function updateOrderFilterButtons() {
      orderFilters.forEach((button) => {
        const active = button.dataset.orderFilter === state.orderFilter;
        button.classList.toggle("is-active", active);
        button.setAttribute("aria-pressed", active ? "true" : "false");
      });
    }

    function orderMatchesFilter(order) {
      const allowed = ORDER_FILTER_STATUSES[state.orderFilter];
      return !allowed || allowed.has(order.status);
    }

    function orderMatchesSearch(order) {
      const query = state.orderSearch.trim().toLowerCase();
      return !query || String(order.number || "").toLowerCase().includes(query);
    }

    function renderClientPage(offset = 0) {
      const filtered = state.allOrders.filter((order) => orderMatchesFilter(order) && orderMatchesSearch(order));
      const limit = PAGE_SIZE;
      const maxOffset = filtered.length ? Math.floor((filtered.length - 1) / limit) * limit : 0;
      const safeOffset = Math.min(Math.max(0, Number(offset) || 0), maxOffset);
      state.clientFiltered = filtered;
      state.clientOffset = safeOffset;
      state.orders = filtered.slice(safeOffset, safeOffset + limit);
      state.offset = safeOffset;
      state.pagination = {
        limit,
        offset: safeOffset,
        hasMore: safeOffset + limit < filtered.length,
        nextOffset: safeOffset + limit < filtered.length ? safeOffset + limit : null
      };
      renderOrders();
    }

    function ensureAllOrders() {
      if (state.allOrdersLoaded) return Promise.resolve(state.allOrders);
      if (state.allOrdersPromise) return state.allOrdersPromise;
      state.allOrdersPromise = (async () => {
        const all = [];
        let offset = 0;
        const limit = 100;
        for (let page = 0; page < 1000; page += 1) {
          const data = await buyer.api.listOrders(limit, offset);
          const batch = Array.isArray(data.orders) ? data.orders : [];
          all.push(...batch);
          const pag = data.pagination || {};
          if (!pag.hasMore || !batch.length) break;
          const next = Number.isInteger(pag.nextOffset) ? pag.nextOffset : offset + batch.length;
          if (!Number.isSafeInteger(next) || next <= offset) break;
          offset = next;
        }
        state.allOrders = all;
        state.allOrdersLoaded = true;
        state.latestOrders = all.slice(0, 5);
        state.latestLoaded = true;
        renderDashboardOrders();
        return all;
      })().finally(() => {
        state.allOrdersPromise = null;
      });
      return state.allOrdersPromise;
    }

    async function loadClientOrders(offset = 0) {
      if (state.redirecting) return;
      const requestId = ++state.clientRequestId;
      state.historyMode = "client";
      if (state.allOrdersLoaded) {
        state.clientBusy = false;
        if (ordersLoading) ordersLoading.hidden = true;
        if (ordersError) ordersError.hidden = true;
        renderClientPage(offset);
        syncPagination();
        return;
      }
      state.clientBusy = true;
      if (ordersList) ordersList.setAttribute("aria-busy", "true");
      if (ordersLoading) ordersLoading.hidden = false;
      if (ordersError) ordersError.hidden = true;
      if (ordersEmpty) ordersEmpty.hidden = true;
      if (ordersNoResults) ordersNoResults.hidden = true;
      syncPagination();
      try {
        await ensureAllOrders();
        if (requestId !== state.clientRequestId || state.historyMode !== "client" || state.redirecting) return;
        renderClientPage(offset);
      } catch (error) {
        if (requestId !== state.clientRequestId || state.historyMode !== "client") return;
        if (handleAuthError(error)) return;
        const message = errorText(error, t("Не удалось загрузить заказы."));
        if (ordersError) {
          ordersError.textContent = message;
          ordersError.hidden = false;
        }
        if (ordersEmpty) ordersEmpty.hidden = true;
        if (ordersNoResults) ordersNoResults.hidden = true;
      } finally {
        if (requestId === state.clientRequestId) {
          state.clientBusy = false;
          if (ordersList) ordersList.removeAttribute("aria-busy");
          if (ordersLoading) ordersLoading.hidden = true;
          syncPagination();
        }
      }
    }

    function applyHistoryView() {
      if (state.orderFilter === "all" && !state.orderSearch.trim() && !state.allOrdersLoaded) {
        state.historyMode = "server";
        state.clientRequestId += 1;
        state.clientBusy = false;
        state.clientFiltered = [];
        state.clientOffset = 0;
        if (ordersNoResults) ordersNoResults.hidden = true;
        loadOrders(0);
        return;
      }
      loadClientOrders(0);
    }

    async function repeatOrder(orderId, button) {
      if (state.redirecting || !window.NissoReorder) return;
      await window.NissoReorder.run({
        button,
        feedback: ordersFeedback,
        getItems: async () => {
          const orderData = await buyer.api.getOrder(orderId);
          const items = orderData && orderData.order && orderData.order.items;
          return Array.isArray(items) ? items : [];
        },
        onError: (error) => handleAuthError(error)
      });
    }

    function dashboardStatusMarkup(order) {
      const label = I18n && I18n.statusLabel ? I18n.statusLabel(order.status) : order.status;
      const tone = orderStatusTone(order.status);
      return '<span class="buyer-order-status" data-tone="' + tone + '">' + escape(label) + "</span>";
    }

    function renderDashboardOrders() {
      if (!dashboardActive || !dashboardLatest || (!state.latestLoaded && !state.allOrdersLoaded)) return;
      const source = state.allOrdersLoaded ? state.allOrders : state.latestOrders;
      const latest = source.slice(0, 5);
      const active = source.find((order) => ACTIVE_ORDER_STATUSES.has(order.status));
      if (active) {
        dashboardActive.innerHTML =
          '<p class="buyer-eyebrow">' + escape(t("Активный заказ")) + "</p>" +
          '<article class="buyer-dashboard-active-card" data-dashboard-active-order="' + escape(active.id) + '">' +
            '<div class="buyer-dashboard-active-top"><span class="buyer-dashboard-active-number">' + escape(active.number) + "</span>" +
              dashboardStatusMarkup(active) +
            "</div>" +
            '<div class="buyer-dashboard-active-meta"><span>' + escape(t("Дата создания")) + ": " + escape(formatDate(active.placedAt)) + "</span>" +
              "<span>" + escape(t("Итого")) + ": " + escape(money(active.totalMinor)) + "</span></div>" +
            '<a class="btn btn-dark btn-sm" href="order.html?id=' + encodeURIComponent(active.id) + '">' + escape(t("Открыть заказ")) + "</a>" +
          "</article>";
      } else {
        dashboardActive.innerHTML =
          '<p class="buyer-eyebrow">' + escape(t("Активный заказ")) + "</p>" +
          '<div class="buyer-dashboard-active-empty" data-dashboard-no-active>' +
            "<p>" + escape(t("Сейчас нет активных заказов.")) + "</p>" +
            '<a class="btn btn-ghost btn-sm" href="catalog.html">' + escape(t("Перейти в каталог")) + "</a>" +
          "</div>";
      }
      if (dashboardRecent) dashboardRecent.hidden = latest.length === 0;
      dashboardLatest.innerHTML = latest.slice(0, 3).map((order) =>
        '<a class="buyer-dashboard-order" href="order.html?id=' + encodeURIComponent(order.id) + '" data-dashboard-order="' + escape(order.id) + '">' +
          '<div class="buyer-dashboard-order-top"><span class="buyer-dashboard-order-number">' + escape(order.number) + "</span>" +
            dashboardStatusMarkup(order) +
          "</div>" +
          '<div class="buyer-dashboard-order-meta"><span>' + escape(t("Дата создания")) + ": " + escape(formatDate(order.placedAt)) + "</span>" +
            "<span>" + escape(t("Итого")) + ": " + escape(money(order.totalMinor)) + "</span></div>" +
        "</a>"
      ).join("");
    }

    function renderOrders() {
      if (!ordersList) return;
      const items = state.orders || [];
      ordersList.innerHTML = items.map((order) => {
        const number = escape(order.number);
        const status = escape(I18n && I18n.statusLabel ? I18n.statusLabel(order.status) : order.status);
        const statusTone = orderStatusTone(order.status);
        const placed = escape(formatDate(order.placedAt));
        const method = fulfillmentLabel(order.fulfillmentType);
        const methodDetail = order.fulfillmentType === "delivery" && order.deliveryWindowStart
          ? `${escape(method)}: ${escape(deliveryWindowLabel(order))}`
          : escape(method);
        return `<div class="buyer-order-card-wrap">` +
          `<a class="buyer-order-card" href="order.html?id=${encodeURIComponent(order.id)}" data-order-card="${escape(order.id)}" data-order-number="${number}" data-order-method="${escape(order.fulfillmentType || "")}">` +
            `<div class="buyer-order-top"><span class="buyer-order-number">${number}</span><span class="buyer-order-status" data-tone="${statusTone}">${status}</span></div>` +
            `<div class="buyer-order-meta"><span>${escape(t("Дата создания"))}: ${placed}</span>` +
            `<span>${methodDetail}</span>` +
            `<span>${escape(t("Товаров"))}: ${Number(order.itemCount) || 0}</span>` +
            `<span class="buyer-order-total">${escape(money(order.totalMinor))}</span></div>` +
          `</a>` +
          `<a class="buyer-order-more" href="order.html?id=${encodeURIComponent(order.id)}" data-order-details="${escape(order.id)}">${escape(t("Подробнее"))}</a>` +
          `<button class="btn btn-ghost btn-sm buyer-order-repeat" type="button" data-repeat-order="${escape(order.id)}">${escape(t("Повторить заказ"))}</button>` +
        `</div>`;
      }).join("");
      const hasAnyOrders = state.historyMode === "client" ? state.allOrders.length > 0 : items.length > 0;
      if (ordersEmpty) ordersEmpty.hidden = hasAnyOrders;
      if (ordersNoResults) {
        ordersNoResults.hidden = !(state.historyMode === "client" && state.allOrders.length > 0 && items.length === 0);
      }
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
      if (ordersNoResults) ordersNoResults.hidden = true;
      syncPagination();
      try {
        const data = await buyer.api.listOrders(PAGE_SIZE, offset);
        if (state.redirecting || state.historyMode !== "server") return;
        state.orders = Array.isArray(data.orders) ? data.orders : [];
        state.pagination = data.pagination || null;
        state.offset = offset;
        if (offset === 0) {
          state.latestOrders = state.orders.slice(0, 5);
          state.latestLoaded = true;
          renderDashboardOrders();
        }
        renderOrders();
      } catch (error) {
        if (state.historyMode !== "server") return;
        if (handleAuthError(error)) return;
        const message = errorText(error, t("Не удалось загрузить заказы."));
        if (ordersError) {
          ordersError.textContent = message;
          ordersError.hidden = false;
        }
        if (offset === 0 && !state.latestLoaded) {
          if (dashboardRecent) dashboardRecent.hidden = true;
          if (dashboardActive) {
            dashboardActive.innerHTML = '<div class="buyer-error" data-dashboard-error role="alert">' + escape(message) + "</div>";
          }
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
      const displayName = String(state.profile.displayName || "").trim() || t("Покупатель");
      if (profileName) profileName.value = state.profile.displayName || "";
      if (profilePhone) profilePhone.value = state.profile.phone || "";
      if (avatar) avatar.textContent = displayName.charAt(0).toUpperCase() || "N";
      if (dashboardName) dashboardName.textContent = displayName;
      if (dashboardPhone) dashboardPhone.textContent = state.profile.phone || "";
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
      return !state.ordersBusy && !state.clientBusy && !state.redirecting && (!event || event.detail <= 1);
    }
    function goToOrdersPage(offset) {
      if (state.historyMode === "client") loadClientOrders(offset);
      else loadOrders(offset);
    }
    if (prev) prev.addEventListener("click", (event) => {
      if (!canNavigatePages(event) || !state.pagination) return;
      const limit = Number(state.pagination.limit) || PAGE_SIZE;
      goToOrdersPage(Math.max(0, state.pagination.offset - limit));
    });
    if (next) next.addEventListener("click", (event) => {
      if (!canNavigatePages(event) || !state.pagination || !state.pagination.hasMore) return;
      goToOrdersPage(Number.isInteger(state.pagination.nextOffset) ? state.pagination.nextOffset : state.pagination.offset + state.orders.length);
    });
    orderFilters.forEach((button) => {
      button.addEventListener("click", () => {
        const nextFilter = button.dataset.orderFilter;
        if (!["all", "active", "completed", "cancelled"].includes(nextFilter) || nextFilter === state.orderFilter) return;
        state.orderFilter = nextFilter;
        updateOrderFilterButtons();
        applyHistoryView();
      });
    });
    if (ordersSearch) {
      ordersSearch.addEventListener("input", () => {
        state.orderSearch = ordersSearch.value;
        if (searchTimer) window.clearTimeout(searchTimer);
        searchTimer = window.setTimeout(() => {
          searchTimer = null;
          applyHistoryView();
        }, 200);
      });
    }
    if (ordersList) {
      ordersList.addEventListener("click", async (event) => {
        const repeat = event.target.closest("[data-repeat-order]");
        if (!repeat) return;
        event.preventDefault();
        await repeatOrder(repeat.dataset.repeatOrder, repeat);
      });
    }
    document.addEventListener("nisso:langchange", () => {
      if (state.redirecting) return;
      renderOrders();
      if (state.profile) renderProfile();
      renderDashboardOrders();
      updateOrderFilterButtons();
    });

    updateOrderFilterButtons();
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

    function showAccessError() {
      if (loading) loading.hidden = true;
      if (detail) {
        detail.innerHTML = "";
        detail.hidden = true;
      }
      if (!errorBox) return;
      errorBox.textContent = t("Заказ недоступен. Войдите в аккаунт или откройте заказ с устройства, где он был оформлен.");
      const login = document.createElement("a");
      login.href = "login.html";
      login.className = "buyer-error-link";
      login.textContent = t("Войти");
      errorBox.append(" ", login);
      errorBox.hidden = false;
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
      const statusTone = orderStatusTone(order.status);
      const statusDescription = orderStatusDescription(order.status);
      const isPickup = order.fulfillmentType === "pickup";
      const itemHtml = items.map((item) => {
        const itemTitle = isKz() && I18n && typeof I18n.productName === "function"
          ? I18n.productName({ id: item.productId, name: item.name, nameKz: item.nameKz })
          : item.name;
        const itemUnit = I18n && typeof I18n.productUnit === "function"
          ? I18n.productUnit({ id: item.productId, color: item.unitLabel, unitLabel: item.unitLabel })
          : item.unitLabel;
        const packageLabel = item.packageLabel || item.sizeLabel || itemUnit || "";
        const imageMarkup = `<div class="buyer-order-item-media${item.image ? "" : " is-image-missing"}">` +
          (item.image ? `<img src="${escape(item.image)}" alt="${escape(itemTitle)}" loading="lazy" decoding="async">` : "") +
          `<span class="card-photo-fallback">${escape(t("Нет фото"))}</span></div>`;
        const lines = [];
        lines.push(`<span class="buyer-order-item-quantity">${escape(t("Количество"))}: ${Number(item.quantity) || 0}</span>`);
        if (packageLabel) lines.push(`<span class="buyer-order-item-unit">${escape(t("Фасовка"))}: ${escape(packageLabel)}</span>`);
        if (itemUnit && itemUnit !== packageLabel) lines.push(`<span class="buyer-order-item-unit">${escape(t("Единица продажи"))}: ${escape(itemUnit)}</span>`);
        if (item.sku) lines.push(`<span class="buyer-order-item-sku">SKU: ${escape(item.sku)}</span>`);
        if (item.unitPriceMinor != null) lines.push(`<span class="buyer-order-item-unit-price">${escape(t("Цена за единицу"))}: ${escape(money(item.unitPriceMinor))}</span>`);
        return `<div class="buyer-order-item" data-order-item>${imageMarkup}` +
          `<div class="buyer-order-item-main"><strong>${escape(itemTitle)}</strong>${lines.join("")}</div>` +
          `<span class="buyer-order-item-price"><small>${escape(t("Стоимость"))}</small><b>${escape(money(item.lineTotalMinor))}</b></span></div>`;
      }).join("");

      const detailBox = (title, value) => value
        ? `<div class="buyer-detail-box"><h3>${escape(title)}</h3><p>${escape(value)}</p></div>`
        : "";
      const detailBoxes = [];
      detailBoxes.push(detailBox(t("Способ получения"), fulfillmentLabel(order.fulfillmentType)));
      detailBoxes.push(detailBox(t("Способ оплаты"), paymentMethodLabel(order.paymentMethod) || t("Не указан")));
      if (order.paymentStatus) detailBoxes.push(detailBox(t("Статус оплаты"), paymentLabel(order.paymentStatus)));
      if (customer.name) detailBoxes.push(detailBox(t("Получатель"), customer.name));

      const pickupAddress = cfg.pickupAddress || deliveryAddress(customer.address) || "";
      const address = isPickup ? pickupAddress : deliveryAddress(customer.address);
      const addressLabel = isPickup ? t("Пункт самовывоза") : t("Адрес доставки");
      const schedule = deliveryWindowLabel(order);
      const discount = Number(order.discountMinor) || 0;

      detail.innerHTML =
        `<header class="buyer-order-hero"><div class="buyer-order-hero-main">` +
          `<p class="buyer-eyebrow">${escape(t("Заказ"))}</p>` +
          `<h1 class="buyer-title">${escape(order.number)}</h1>` +
        `</div>` +
        `<span class="buyer-order-status buyer-order-status--detail" data-order-status="${escape(order.status || "")}" data-tone="${statusTone}">${escape(I18n.statusLabel(order.status))}</span>` +
        `</header>` +
        `<p class="buyer-subtitle">${escape(t("Оформлен"))}: ${escape(formatDate(order.placedAt))}</p>` +
        (statusDescription ? `<p class="buyer-order-status-description" data-order-status-description>${escape(statusDescription)}</p>` : "") +
        `<div class="buyer-detail-grid">${detailBoxes.join("")}</div>` +
        (isPickup ? "" : `<div class="buyer-detail-box buyer-order-wide-box"><h3>${escape(t("Дата и интервал"))}</h3><p>${escape(schedule)}</p></div>`) +
        (address ? `<div class="buyer-detail-box buyer-order-wide-box"><h3>${escape(addressLabel)}</h3><p>${escape(address)}</p></div>` : "") +
        (customer.comment ? `<div class="buyer-detail-box buyer-order-wide-box"><h3>${escape(t("Комментарий"))}</h3><p>${escape(customer.comment)}</p></div>` : "") +
        `<div class="buyer-detail-box buyer-order-wide-box"><h3>${escape(t("Товары"))}</h3>${itemHtml}</div>` +
        `<div class="buyer-summary"><div><span>${escape(t("Товары"))}</span><span>${escape(money(order.subtotalMinor))}</span></div>` +
        `<div><span>${escape(t("Доставка"))}</span><span>${escape(order.deliveryMinor === 0 ? t("Бесплатно") : money(order.deliveryMinor))}</span></div>` +
        (discount > 0 ? `<div><span>${escape(t("Скидка"))}</span><span>−${escape(money(discount))}</span></div>` : "") +
        `<div class="is-total"><span>${escape(t("Итого"))}</span><span>${escape(money(order.totalMinor))}</span></div></div>`;
      setupOrderItemImages(detail);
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
          showAccessError();
          return;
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
