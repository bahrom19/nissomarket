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
  let canConfirmPayment = false;
  let canReturnInventory = false;
  let activeOrderId = null;
  let activeTrigger = null;
  let detailRequest = 0;
  let returnContext = null;
  let returnIdempotencyKey = "";
  let returnTrigger = null;

  function cookie(name) { const m = document.cookie.match(new RegExp("(?:^|; )" + name.replace(/[.$?*|{}()\[\]\\\/\+^]/g, "\\$&") + "=([^;]*)")); return m ? decodeURIComponent(m[1]) : ""; }

  async function load() {
    const response = await fetch("/api/admin/orders", { credentials: "same-origin", headers: { Accept: "application/json" } });
    if (response.status === 401 || response.status === 403) return showEmpty();
    if (!response.ok) return showEmpty(t("Не удалось загрузить заказы"));
    const data = await response.json();
    currentOrders = data.orders || [];
    canConfirmPayment = data.canConfirmPayment === true;
    canReturnInventory = data.canReturnInventory === true;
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

  function paymentStatusLabel(value) {
    const labels = {
      unpaid: t("Не оплачен"),
      pending: t("Ожидает оплаты"),
      partially_paid: t("Частично оплачен"),
      paid: t("Оплачен"),
      partially_refunded: t("Частично возвращён"),
      refunded: t("Возвращён"),
      failed: t("Ошибка оплаты")
    };
    return labels[value] || t("Не указан");
  }

  function canConfirmOrderPayment(order) {
    if (!canConfirmPayment || !order || !order.hasPayment) return false;
    if (order.status === "cancelled" || order.status === "expired") return false;
    return order.paymentStatus === "unpaid" || order.paymentStatus === "pending";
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
      const packageLabel = item.packageLabel || item.sizeLabel || "";
      const meta = [
        "× " + esc(Number(item.quantity) || 0),
        packageLabel ? esc(t("Фасовка")) + ": " + esc(packageLabel) : "",
        item.unitLabel && item.unitLabel !== packageLabel ? esc(t("Единица продажи")) + ": " + esc(item.unitLabel) : "",
        item.sku ? "SKU: " + esc(item.sku) : "",
        esc(money(item.unitPriceMinor))
      ].filter(Boolean).join(" · ");
      const consumed = Number(item.consumedQuantity || 0);
      const returned = Number(item.returnedQuantity || 0);
      const returnable = Number(item.returnableQuantity || 0);
      const returnMeta = order.status === "completed" && (consumed > 0 || returned > 0)
        ? '<span class="admin-order-detail__item-return">' +
            esc(t("Списано")) + ": " + esc(consumed) + " · " +
            esc(t("Возвращено")) + ": " + esc(returned) + " · " +
            esc(t("Можно вернуть")) + ": " + esc(returnable) +
          "</span>"
        : "";
      const returnButton = canReturnInventory && order.status === "completed"
        && item.id && item.reservationStatus === "consumed" && returnable > 0
        ? '<button class="btn btn-ghost btn-sm admin-order-return-button" type="button" data-order-return="' + esc(item.id) + '" data-return-product="' + esc(item.name || t("Товар")) + '" data-return-returnable="' + esc(returnable) + '">' + esc(t("Оформить возврат")) + "</button>"
        : "";
      return '<div class="admin-order-detail__item">' +
        image +
        '<div class="admin-order-detail__item-info"><span class="admin-order-detail__item-name">' + esc(item.name || t("Товар")) + '</span>' +
        '<span class="admin-order-detail__item-meta">' + meta + "</span>" + returnMeta + returnButton + "</div>" +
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
        field(t("Статус оплаты"), paymentStatusLabel(order.paymentStatus)) +
        field(t("Получение"), method) +
        (order.fulfillmentType === "delivery" ? field(t("Интервал доставки"), deliveryWindowLabel(order)) : "") +
      "</div>" +
      (originalAddress ? field(t("Адрес"), originalAddress) : "") +
      (comment ? field(t("Комментарий"), comment) : "") +
      (canConfirmOrderPayment(order)
        ? '<div class="admin-order-payment-action"><button class="btn btn-dark btn-sm" type="button" data-payment-confirm>' + esc(t("Оплата получена")) + "</button></div>"
        : "") +
      '<h3 class="admin-order-detail__section-title">' + esc(t("Состав заказа")) + "</h3>" +
      '<div class="admin-order-detail__items">' + itemsHtml + "</div>" +
      '<div class="admin-order-detail__totals">' +
        '<div class="admin-order-detail__total-row"><span>' + esc(t("Товары")) + "</span><b>" + esc(money(subtotal)) + "</b></div>" +
        '<div class="admin-order-detail__total-row"><span>' + esc(t("Доставка")) + "</span><b>" + esc(delivery === 0 ? t("Бесплатно") : money(delivery)) + "</b></div>" +
        '<div class="admin-order-detail__total-row is-total"><span>' + esc(t("Итого")) + "</span><b>" + esc(money(total)) + "</b></div>" +
      "</div>";
  }

  function showReturnError(message) {
    const box = $("[data-return-error]");
    if (!box) return;
    if (!message) { box.textContent = ""; box.hidden = true; return; }
    box.textContent = message;
    box.hidden = false;
  }

  function closeReturnModal() {
    const modal = $("[data-return-modal]");
    if (!modal) return;
    modal.classList.remove("is-open");
    modal.setAttribute("aria-hidden", "true");
    returnContext = null;
    returnIdempotencyKey = "";
    showReturnError("");
    if (returnTrigger && document.contains(returnTrigger)) returnTrigger.focus({ preventScroll: true });
    returnTrigger = null;
  }

  function openReturnModal(orderId, itemId, productName, returnable, trigger) {
    const modal = $("[data-return-modal]");
    const max = Number(returnable);
    if (!modal || !orderId || !itemId || !Number.isFinite(max) || max <= 0) return;
    returnContext = { orderId, itemId, max };
    returnTrigger = trigger || null;
    returnIdempotencyKey = window.crypto && typeof window.crypto.randomUUID === "function"
      ? window.crypto.randomUUID()
      : "return-" + Date.now() + "-" + Math.random().toString(16).slice(2);
    const product = $("[data-return-product]");
    const limit = $("[data-return-limit]");
    const quantity = $("[data-return-quantity]");
    if (product) product.textContent = productName || t("Товар");
    if (limit) limit.textContent = t("Доступно к возврату") + ": " + max;
    if (quantity) {
      quantity.max = String(max);
      quantity.value = String(max);
    }
    const disposition = $("[data-return-disposition]");
    const reason = $("[data-return-reason]");
    if (disposition) disposition.value = "receipt";
    if (reason) reason.value = "";
    const submit = $("[data-return-submit]");
    if (submit) submit.disabled = false;
    showReturnError("");
    modal.classList.add("is-open");
    modal.setAttribute("aria-hidden", "false");
    if (quantity) quantity.focus({ preventScroll: true });
  }

  function closeOrderDetails() {
    closeReturnModal();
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
        '<p style="margin:0 0 10px">' + esc(t("Способ оплаты")) + ": " + esc(paymentMethodLabel(order.paymentMethod)) + " · " + esc(t("Статус оплаты")) + ": " + esc(paymentStatusLabel(order.paymentStatus)) + "</p>" +
        '<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center"><select data-status-select aria-label="Статус">' + statuses.map((s) => '<option value="' + s + '"' + (s === order.status ? " selected" : "") + ">" + esc(I18n.statusLabel(s)) + "</option>").join("") + "</select>" +
        '<button class="btn btn-dark btn-sm" type="button" data-status-save>' + esc(t("Изменить статус")) + "</button>" +
        '<button class="btn btn-ghost btn-sm" type="button" data-order-open>' + esc(t("Показать")) + "</button></div></article>";
    }).join("");
  }

  document.addEventListener("click", async (event) => {
    const returnClose = event.target.closest("[data-close-return]");
    if (returnClose) {
      closeReturnModal();
      return;
    }
    const returnButton = event.target.closest("[data-order-return]");
    if (returnButton) {
      if (!activeOrderId) return;
      openReturnModal(activeOrderId, returnButton.dataset.orderReturn, returnButton.dataset.returnProduct, returnButton.dataset.returnReturnable, returnButton);
      return;
    }
    const retry = event.target.closest("[data-order-retry]");
    if (retry) {
      if (activeOrderId) openOrderDetails(activeOrderId, activeTrigger, { keepFocus: true });
      return;
    }
    if (event.target.closest("[data-close-order]")) {
      closeOrderDetails();
      return;
    }
    const paymentConfirm = event.target.closest("[data-payment-confirm]");
    if (paymentConfirm) {
      if (!activeOrderId) return;
      paymentConfirm.disabled = true;
      const response = await fetch("/api/admin/orders/" + encodeURIComponent(activeOrderId) + "/payment/confirm", {
        method: "POST",
        credentials: "same-origin",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "X-Requested-With": "nissomarket-admin",
          "X-CSRF-Token": cookie("nissomarket_csrf")
        },
        body: JSON.stringify({ reason: "admin UI" })
      });
      if (response.status === 401) { showEmpty(); return; }
      if (!response.ok) {
        paymentConfirm.disabled = false;
        alert(t((await response.json().catch(() => ({}))).error || "Не удалось подтвердить оплату"));
        return;
      }
      await load();
      if (activeOrderId) openOrderDetails(activeOrderId, activeTrigger, { keepFocus: true });
      return;
    }
    const save = event.target.closest("[data-status-save]");
    if (save) {
      const card = save.closest("[data-admin-order]");
      const select = card && card.querySelector("[data-status-select]");
      if (!card || !select) return;
      let reason = "admin UI";
      const current = currentOrders.find((order) => order.id === card.dataset.adminOrder);
      if (select.value === "cancelled" && current && ["preparing", "ready", "out_for_delivery"].includes(current.status)) {
        const entered = window.prompt(t("Укажите причину отмены и возврата товара"), "");
        if (entered === null) return;
        if (!entered.trim()) {
          alert(t("Укажите причину отмены и возврата товара"));
          return;
        }
        reason = entered.trim().slice(0, 500);
      }
      const response = await fetch("/api/admin/orders/" + encodeURIComponent(card.dataset.adminOrder) + "/status", {
        method: "PATCH",
        credentials: "same-origin",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "X-Requested-With": "nissomarket-admin",
          "X-CSRF-Token": cookie("nissomarket_csrf")
        },
        body: JSON.stringify({ status: select.value, reason })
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

  document.addEventListener("submit", async (event) => {
    const form = event.target.closest("[data-return-form]");
    if (!form) return;
    event.preventDefault();
    if (!returnContext || !returnIdempotencyKey) return;
    const quantityInput = $("[data-return-quantity]");
    const reasonInput = $("[data-return-reason]");
    const dispositionInput = $("[data-return-disposition]");
    const submit = $("[data-return-submit]");
    const quantity = Number(quantityInput && quantityInput.value);
    const reason = reasonInput ? reasonInput.value.trim() : "";
    if (!Number.isFinite(quantity) || quantity <= 0 || quantity > returnContext.max) {
      showReturnError(t("Количество возврата должно быть больше 0 и не больше списанного"));
      return;
    }
    if (!reason) {
      showReturnError(t("Укажите причину возврата"));
      return;
    }
    if (submit) submit.disabled = true;
    showReturnError("");
    try {
      const response = await fetch(
        "/api/admin/orders/" + encodeURIComponent(returnContext.orderId) + "/items/" + encodeURIComponent(returnContext.itemId) + "/returns",
        {
          method: "POST",
          credentials: "same-origin",
          headers: {
            Accept: "application/json",
            "Content-Type": "application/json",
            "X-Requested-With": "nissomarket-admin",
            "X-CSRF-Token": cookie("nissomarket_csrf"),
            "Idempotency-Key": returnIdempotencyKey
          },
          body: JSON.stringify({ quantity: quantityInput.value, disposition: dispositionInput ? dispositionInput.value : "receipt", reason })
        }
      );
      const data = await response.json().catch(() => ({}));
      if (response.status === 401) {
        closeReturnModal();
        showEmpty();
        return;
      }
      if (!response.ok) {
        showReturnError(t(data.error || "Не удалось оформить возврат"));
        if (submit) submit.disabled = false;
        return;
      }
      closeReturnModal();
      await load();
      if (activeOrderId) await openOrderDetails(activeOrderId, activeTrigger, { keepFocus: true });
    } catch (error) {
      showReturnError(t("Не удалось связаться с сервером. Запустите его командой npm start."));
      if (submit) submit.disabled = false;
    }
  });

  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    const returnModal = $("[data-return-modal]");
    if (returnModal && returnModal.classList.contains("is-open")) {
      closeReturnModal();
      return;
    }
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
