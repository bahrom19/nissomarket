(function () {
  "use strict";
  const $ = (s) => document.querySelector(s);
  const I18n = window.NissoI18n || { t: (v) => v, statusLabel: (v) => v, dateLocale: () => "ru-RU" };
  const t = (value) => I18n.t(value);
  const esc = (v) => String(v == null ? "" : v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#039;" }[c]));
  const money = (minor) => (Number(minor) / 100).toLocaleString(I18n.dateLocale ? I18n.dateLocale() : "ru-RU") + " ₸";
  const shared = window.NissoAdminOrders || {};
  const statuses = Array.isArray(shared.statuses)
    ? shared.statuses
    : ["pending", "confirmed", "preparing", "ready", "out_for_delivery", "completed", "cancelled", "expired"];
  let orders = [];
  let today = "";

  function addressText(value) {
    return shared.addressText ? shared.addressText(value) : "";
  }

  function windowLabel(order) {
    return shared.deliveryWindowLabel ? shared.deliveryWindowLabel(order) : t("Не указано");
  }

  function dateLabel(value) {
    if (!value) return "";
    const parts = String(value).split("-");
    return parts.length === 3 ? parts[2] + "." + parts[1] + "." + parts[0] : value;
  }

  function itemsText(order) {
    const items = Array.isArray(order.items) ? order.items : [];
    return items.map((item) => (item.name || t("Товар")) + " × " + (Number(item.quantity) || 0)).join(", ");
  }

  function card(order, kind) {
    const pickupAddress = window.STORE_CONFIG && window.STORE_CONFIG.pickupAddress ? window.STORE_CONFIG.pickupAddress : "";
    const address = kind === "pickup" ? pickupAddress : addressText(order.deliveryAddress);
    const interval = kind === "scheduled" ? windowLabel(order) : (kind === "legacy" ? t("Без интервала") : t("Самовывоз"));
    const composition = itemsText(order);
    return '<article class="admin-delivery-card" data-admin-order="' + esc(order.id) + '" data-delivery-card="' + esc(order.id) + '">' +
      '<div class="admin-delivery-card__top">' +
        '<div><span class="admin-delivery-card__window">' + esc(interval) + "</span>" +
        '<strong class="admin-delivery-card__number">' + esc(order.number) + "</strong></div>" +
        '<span class="admin-delivery-card__status">' + esc(I18n.statusLabel(order.status)) + "</span>" +
      "</div>" +
      '<div class="admin-delivery-card__line"><span>' + esc(t("Клиент")) + ":</span> " +
        esc(order.customerName || "—") + " · " + esc(order.customerPhone || "—") + "</div>" +
      (address ? '<div class="admin-delivery-card__line"><span>' + esc(t("Адрес")) + ":</span> " + esc(address) + "</div>" : "") +
      '<div class="admin-delivery-card__line"><span>' + esc(t("Состав заказа")) + ":</span> " +
        esc(composition || t("Нет товаров")) + "</div>" +
      '<div class="admin-delivery-card__footer">' +
        '<span class="admin-delivery-card__total">' + esc(t("Итого")) + ": " + esc(money(order.totalMinor)) + "</span>" +
        '<button class="btn btn-ghost btn-sm" type="button" data-order-open>' + esc(t("Открыть")) + "</button>" +
      "</div></article>";
  }

  function filtered(items, status) {
    return status ? items.filter((order) => order.status === status) : items;
  }

  function renderGroup(listSelector, emptySelector, items, kind, countSelector) {
    const list = $(listSelector);
    const empty = $(emptySelector);
    if (list) list.innerHTML = items.map((order) => card(order, kind)).join("");
    if (empty) empty.hidden = items.length > 0;
    const count = countSelector ? $(countSelector) : null;
    if (count) count.textContent = String(items.length);
  }

  function render() {
    const dateInput = $("[data-deliveries-date]");
    const statusInput = $("[data-deliveries-status]");
    const selectedDate = dateInput ? dateInput.value : "";
    const status = statusInput ? statusInput.value : "";
    const deliveries = orders.filter((order) => order.fulfillmentType === "delivery");
    const scheduledAll = deliveries.filter((order) => order.deliveryDate === selectedDate && order.deliveryWindowStart);
    const legacyAll = deliveries.filter((order) => !order.deliveryWindowStart);
    const pickupAll = orders.filter((order) => order.fulfillmentType === "pickup");
    const scheduled = filtered(scheduledAll, status).sort((a, b) => {
      const byStart = String(a.deliveryWindowStart).localeCompare(String(b.deliveryWindowStart));
      return byStart || String(a.number).localeCompare(String(b.number));
    });
    const legacy = filtered(legacyAll, status).sort((a, b) => new Date(b.placedAt) - new Date(a.placedAt));
    const pickup = filtered(pickupAll, status).sort((a, b) => new Date(b.placedAt) - new Date(a.placedAt));
    renderGroup("[data-delivery-list]", "[data-delivery-empty]", scheduled, "scheduled", "[data-delivery-count]");
    renderGroup("[data-legacy-delivery-list]", "[data-legacy-empty]", legacy, "legacy", "[data-legacy-count]");
    renderGroup("[data-pickup-list]", "[data-pickup-empty]", pickup, "pickup", "[data-pickup-count]");
    const legacySection = $("[data-legacy-section]");
    if (legacySection) legacySection.hidden = legacyAll.length === 0;
    const dateLabelEl = $("[data-deliveries-date-label]");
    if (dateLabelEl) dateLabelEl.textContent = dateLabel(selectedDate);
  }

  function populateStatuses(selected) {
    const select = $("[data-deliveries-status]");
    if (!select) return;
    select.innerHTML = '<option value="">' + esc(t("Все статусы")) + "</option>" +
      statuses.map((status) => '<option value="' + status + '">' + esc(I18n.statusLabel(status)) + "</option>").join("");
    select.value = selected || "";
  }

  function showEmpty(message) {
    const loading = $("[data-deliveries-loading]");
    const app = $("[data-deliveries-app]");
    const box = $("[data-deliveries-empty]");
    if (loading) loading.hidden = true;
    if (app) app.hidden = true;
    if (box) {
      if (message) box.textContent = t(message);
      box.hidden = false;
    }
  }

  function todayInAlmaty() {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Almaty", year: "numeric", month: "2-digit", day: "2-digit"
    }).format(new Date());
  }

  async function load() {
    try {
      const pageSize = 200;
      let offset = 0;
      const allOrders = [];
      let firstToday = "";
      while (true) {
        const response = await fetch("/api/admin/orders?limit=" + pageSize + "&offset=" + offset, {
          credentials: "same-origin",
          headers: { Accept: "application/json" }
        });
        if (response.status === 401 || response.status === 403) return showEmpty();
        if (!response.ok) return showEmpty(t("Не удалось загрузить заказы"));
        const data = await response.json();
        const page = Array.isArray(data.orders) ? data.orders : [];
        if (!firstToday) firstToday = data.today || "";
        allOrders.push(...page);
        offset += page.length;
        if (!page.length || page.length < pageSize || data.hasMore === false) break;
        if (Number.isFinite(Number(data.total)) && offset >= Number(data.total)) break;
        if (data.hasMore !== true && !Number.isFinite(Number(data.total))) break;
      }
      orders = allOrders;
      today = firstToday || todayInAlmaty();
      const dateInput = $("[data-deliveries-date]");
      const requestedDate = new URLSearchParams(window.location.search).get("date");
      if (dateInput) dateInput.value = requestedDate || today;
      populateStatuses("");
      const loading = $("[data-deliveries-loading]");
      const app = $("[data-deliveries-app]");
      if (loading) loading.hidden = true;
      if (app) app.hidden = false;
      render();
    } catch (error) {
      showEmpty(t("Не удалось загрузить заказы"));
    }
  }

  document.addEventListener("change", (event) => {
    if (event.target.matches("[data-deliveries-date], [data-deliveries-status]")) render();
  });

  document.addEventListener("click", (event) => {
    if (event.target.closest("[data-deliveries-today]")) {
      const dateInput = $("[data-deliveries-date]");
      if (dateInput) dateInput.value = today || todayInAlmaty();
      render();
    }
  });

  document.addEventListener("nisso:langchange", () => {
    const select = $("[data-deliveries-status]");
    populateStatuses(select ? select.value : "");
    render();
  });

  load();
})();
