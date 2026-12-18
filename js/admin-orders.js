(function () {
  "use strict";
  const $ = (s) => document.querySelector(s);
  const I18n = window.NissoI18n || { t: (v) => v, statusLabel: (v) => v, productWord: () => "товаров", dateLocale: () => "ru-RU" };
  const t = (value) => I18n.t(value);
  const esc = (v) => String(v == null ? "" : v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#039;" }[c]));
  const money = (minor) => (Number(minor) / 100).toLocaleString(I18n.dateLocale ? I18n.dateLocale() : "ru-RU") + " ₸";
  const dates = (v) => new Date(v).toLocaleString(I18n.dateLocale ? I18n.dateLocale() : "ru-RU", { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" });
  const ORDER_STATUSES = ["pending", "confirmed", "preparing", "ready", "out_for_delivery", "completed", "cancelled", "expired"];
  let currentOrders = [];
  let activeOrderId = null;
  let activeTrigger = null;
  let detailRequest = 0;

  function cookie(name) { const m = document.cookie.match(new RegExp("(?:^|; )" + name.replace(/[.$?*|{}()\[\]\\\/\+^]/g, "\\$&") + "=([^;]*)")); return m ? decodeURIComponent(m[1]) : ""; }

  async function load() {
    const response = await fetch("/api/admin/orders", { credentials: "same-origin", headers: { Accept: "application/json" } });
    if (response.status === 401 || response.status === 403) return showEmpty();
    if (!response.ok) return showEmpty(t("Не удалось загрузить заказы"));
    const data = await response.json();
    currentOrders = data.orders || [];
    render(currentOrders);
  }

  function showEmpty(message) {
    const box = $("[data-orders-empty]");
    if (box) { if (message) box.textContent = t(message); box.hidden = false; }
  }

  function addressText(address) {
    if (!address) return "";
    if (typeof address === "string") return address.trim();
    if (Array.isArray(address)) return address.filter(Boolean).join(", ");
    const preferred = ["address", "full", "line1", "street", "city", "region", "postal_code"];
    const parts = [];
    preferred.forEach((key) => {
      if (typeof address[key] === "string" && address[key].trim()) parts.push(address[key].trim());
    });
    if (!parts.length) {
      Object.values(address).forEach((value) => {
        if (typeof value === "string" && value.trim()) parts.push(value.trim());
      });
    }
    return [...new Set(parts)].join(", ");
  }

  function field(label, value) {
    return '<div class="admin-order-detail__field">' +
      '<span class="admin-order-detail__label">' + esc(label) + "</span>" +
      '<span class="admin-order-detail__value">' + esc(value || "—") + "</span>" +
      "</div>";
  }

  function deliveryWindowLabel(order) {
    if (!order || !order.deliveryWindowStart) return t("Не указано");
    const start = new Date(order.deliveryWindowStart);
    const end = new Date(order.deliveryWindowEnd || order.deliveryWindowStart);
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return t("Не указано");
    const date = new Intl.DateTimeFormat(I18n.dateLocale ? I18n.dateLocale() : "ru-RU", {
      timeZone: "Asia/Almaty", day: "2-digit", month: "2-digit", year: "numeric"
    }).format(start);
    const time = new Intl.DateTimeFormat(I18n.dateLocale ? I18n.dateLocale() : "ru-RU", {
      timeZone: "Asia/Almaty", hour: "2-digit", minute: "2-digit", hourCycle: "h23"
    });
    return date + ", " + time.format(start) + "–" + time.format(end);
  }

  function paymentMethodLabel(value) {
    const labels = {
      cash: t("Наличные"),
      remote: t("Удалённая оплата"),
      qr: "QR"
    };
    return labels[value] || t("Не указан");
  }

  function detailMarkup(order) {
    const customer = order.customer || {};
    const items = Array.isArray(order.items) ? order.items : [];
    const originalAddress = addressText(customer.address);
    const method = order.fulfillmentType === "pickup" ? t("Самовывоз") : (order.fulfillmentType === "delivery" ? t("Доставка") : "—");
    const status = I18n.statusLabel(order.status);
    const subtotal = Number(order.subtotalMinor || 0);
    const delivery = Number(order.deliveryMinor || 0);
    const total = Number(order.totalMinor || 0);
    const comment = customer.comment && String(customer.comment).trim();
    const itemsHtml = items.length ? items.map((item) => {
      const image = item.image
        ? '<img class="admin-order-detail__item-image" src="' + esc(item.image) + '" alt="" loading="lazy">'
        : '<span class="admin-order-detail__item-placeholder" aria-hidden="true">·</span>';
      const meta = [
        "× " + esc(Number(item.quantity) || 0),
        esc(money(item.unitPriceMinor)),
        item.unitLabel ? esc(item.unitLabel) : ""
      ].filter(Boolean).join(" · ");
      return '<div class="admin-order-detail__item">' +
        image +
        '<div class="admin-order-detail__item-info"><span class="admin-order-detail__item-name">' + esc(item.name || t("Товар")) + '</span>' +
        '<span class="admin-order-detail__item-meta">' + meta + "</span></div>" +
        '<span class="admin-order-detail__item-total">' + esc(money(item.lineTotalMinor)) + "</span>" +
        "</div>";
    }).join("") : '<p class="admin-order-detail__state">' + esc(t("Нет товаров")) + "</p>";
    return '<div class="admin-order-detail__summary">' +
        '<span class="admin-order-detail__status">' + esc(status) + "</span>" +
        "<span>" + esc(dates(order.placedAt)) + "</span>" +
      "</div>" +
      '<div class="admin-order-detail__grid">' +
        field(t("Клиент"), customer.name) +
        field(t("Телефон"), customer.phone) +
        field(t("Способ оплаты"), paymentMethodLabel(order.paymentMethod)) +
        field(t("Получение"), method) +
        (order.fulfillmentType === "delivery" ? field(t("Интервал доставки"), deliveryWindowLabel(order)) : "") +
      "</div>" +
      (originalAddress ? field(t("Адрес"), originalAddress) : "") +
      (comment ? field(t("Комментарий"), comment) : "") +
      '<h3 class="admin-order-detail__section-title">' + esc(t("Состав заказа")) + "</h3>" +
      '<div class="admin-order-detail__items">' + itemsHtml + "</div>" +
      '<div class="admin-order-detail__totals">' +
        '<div class="admin-order-detail__total-row"><span>' + esc(t("Товары")) + "</span><b>" + esc(money(subtotal)) + "</b></div>" +
        '<div class="admin-order-detail__total-row"><span>' + esc(t("Доставка")) + "</span><b>" + esc(delivery === 0 ? t("Бесплатно") : money(delivery)) + "</b></div>" +
        '<div class="admin-order-detail__total-row is-total"><span>' + esc(t("Итого")) + "</span><b>" + esc(money(total)) + "</b></div>" +
      "</div>";
  }

  function closeOrderDetails() {
    detailRequest += 1;
    const modal = $("[data-order-modal]");
    if (!modal) return;
    modal.classList.remove("is-open");
    modal.setAttribute("aria-hidden", "true");
    document.body.classList.remove("has-dialog");
    if (activeTrigger && document.contains(activeTrigger)) activeTrigger.focus({ preventScroll: true });
    activeOrderId = null;
  }

  function showDetailError(orderId, trigger, status) {
    const detail = $("[data-order-detail]");
    if (!detail) return;
    const message = status === 404 ? t("Заказ не найден") : t("Ошибка запроса");
    detail.innerHTML = '<div class="admin-order-detail__error"><p class="admin-order-detail__state">' + esc(message) + "</p>" +
      '<button class="btn btn-dark btn-sm" type="button" data-order-retry>' + esc(t("Повторить")) + "</button></div>";
    activeOrderId = orderId;
    activeTrigger = trigger || activeTrigger;
  }

  async function openOrderDetails(orderId, trigger, options = {}) {
    const modal = $("[data-order-modal]");
    const detail = $("[data-order-detail]");
    if (!modal || !detail) return;
    activeOrderId = orderId;
    activeTrigger = trigger || activeTrigger;
    const sequence = ++detailRequest;
    modal.classList.add("is-open");
    modal.setAttribute("aria-hidden", "false");
    document.body.classList.add("has-dialog");
    const kicker = $("[data-order-kicker]");
    const title = $("[data-order-title]");
    if (kicker) kicker.textContent = t("Заказ");
    if (title) title.textContent = t("Заказ");
    detail.innerHTML = '<p class="admin-order-detail__state" role="status" aria-busy="true">…</p>';
    if (!options.keepFocus) {
      const close = modal.querySelector("[data-close-order].admin-close");
      if (close) close.focus({ preventScroll: true });
    }
    try {
      const response = await fetch("/api/admin/orders/" + encodeURIComponent(orderId), {
        credentials: "same-origin",
        headers: { Accept: "application/json" }
      });
      if (response.status === 401 || response.status === 403) {
        if (sequence !== detailRequest) return;
        closeOrderDetails();
        showEmpty();
        return;
      }
      if (!response.ok) {
        if (sequence !== detailRequest) return;
        showDetailError(orderId, trigger, response.status);
        return;
      }
      const data = await response.json();
      if (sequence !== detailRequest) return;
      if (!data.order) {
        showDetailError(orderId, trigger, 404);
        return;
      }
      if (title) title.textContent = data.order.number || t("Заказ");
      detail.innerHTML = detailMarkup(data.order);
    } catch (error) {
      if (sequence !== detailRequest) return;
      showDetailError(orderId, trigger, responseStatus(error));
    }
  }

  function responseStatus(error) {
    return error && Number.isInteger(error.status) ? error.status : 0;
  }

  function render(orders) {
    const list = $("[data-admin-orders]");
    if (!list) return;
    if (!orders.length) { list.innerHTML = '<div class="admin-empty">' + esc(t("Заказов пока нет.")) + "</div>"; return; }
    list.innerHTML = orders.map((order) => {
      const statuses = ORDER_STATUSES;
      return '<article class="admin-order" data-admin-order="' + esc(order.id) + '" style="padding:16px;border:1px solid var(--line);border-radius:16px;background:var(--surface);margin-bottom:10px">' +
        '<div style="display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap"><strong>' + esc(order.number) + "</strong><span>" + esc(I18n.statusLabel(order.status)) + "</span></div>" +
        '<p style="margin:8px 0">' + esc(order.customerName) + " · " + esc(order.customerPhone) + "</p>" +
        '<p style="margin:0 0 10px">' + esc(order.itemCount) + " " + esc(I18n.productWord(order.itemCount)) + " · <b>" + money(order.totalMinor) + "</b> · " + dates(order.placedAt) + "</p>" +
        '<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center"><select data-status-select aria-label="Статус">' + statuses.map((s) => '<option value="' + s + '"' + (s === order.status ? " selected" : "") + ">" + esc(I18n.statusLabel(s)) + "</option>").join("") + "</select>" +
        '<button class="btn btn-dark btn-sm" type="button" data-status-save>' + esc(t("Изменить статус")) + "</button>" +
        '<button class="btn btn-ghost btn-sm" type="button" data-order-open>' + esc(t("Показать")) + "</button></div></article>";
    }).join("");
  }

  document.addEventListener("click", async (event) => {
    const retry = event.target.closest("[data-order-retry]");
    if (retry) {
      if (activeOrderId) openOrderDetails(activeOrderId, activeTrigger, { keepFocus: true });
      return;
    }
    if (event.target.closest("[data-close-order]")) {
      closeOrderDetails();
      return;
    }
    const save = event.target.closest("[data-status-save]");
    if (save) {
      const card = save.closest("[data-admin-order]");
      const select = card && card.querySelector("[data-status-select]");
      if (!card || !select) return;
      const response = await fetch("/api/admin/orders/" + encodeURIComponent(card.dataset.adminOrder) + "/status", {
        method: "PATCH",
        credentials: "same-origin",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "X-Requested-With": "nissomarket-admin",
          "X-CSRF-Token": cookie("nissomarket_csrf")
        },
        body: JSON.stringify({ status: select.value, reason: "admin UI" })
      });
      if (response.status === 401) return showEmpty();
      if (!response.ok) { alert(t((await response.json().catch(() => ({}))).error || "Не удалось изменить статус")); return; }
      load();
      return;
    }
    const openButton = event.target.closest("[data-order-open]");
    if (openButton) {
      const card = openButton.closest("[data-admin-order]");
      if (card) openOrderDetails(card.dataset.adminOrder, openButton);
      return;
    }
    const card = event.target.closest("[data-admin-order]");
    if (card && !event.target.closest("select, button, input, textarea, a, label")) {
      openOrderDetails(card.dataset.adminOrder, card);
    }
  });

  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    const modal = $("[data-order-modal]");
    if (modal && modal.classList.contains("is-open")) closeOrderDetails();
  });

  document.addEventListener("nisso:langchange", () => {
    if (currentOrders.length) render(currentOrders);
    const modal = $("[data-order-modal]");
    if (modal && modal.classList.contains("is-open") && activeOrderId) {
      openOrderDetails(activeOrderId, activeTrigger, { keepFocus: true });
    }
  });

  window.NissoAdminOrders = { addressText, deliveryWindowLabel, openOrderDetails, statuses: ORDER_STATUSES };
  if ($("[data-admin-orders]")) load();
})();
