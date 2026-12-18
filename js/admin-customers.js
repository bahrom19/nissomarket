(function () {
  "use strict";
  const $ = (s) => document.querySelector(s);
  const I18n = window.NissoI18n || { t: (v) => v, statusLabel: (v) => v, dateLocale: () => "ru-RU" };
  const t = (value) => I18n.t(value);
  const esc = (v) => String(v == null ? "" : v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#039;" }[c]));
  const money = (minor) => (Number(minor) / 100).toLocaleString(I18n.dateLocale ? I18n.dateLocale() : "ru-RU") + " ₸";
  const limit = 50;
  const ordersLimit = 20;
  let customers = [];
  let total = 0;
  let offset = 0;
  let query = "";
  let listSequence = 0;
  let activeCustomerId = null;
  let activeCustomerData = null;
  let activeOrdersOffset = 0;
  let detailSequence = 0;
  let searchTimer = null;

  function dateValue(value, withTime = false) {
    if (!value) return "—";
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return "—";
    return new Intl.DateTimeFormat(I18n.dateLocale ? I18n.dateLocale() : "ru-RU", {
      timeZone: "Asia/Almaty",
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
      ...(withTime ? { hour: "2-digit", minute: "2-digit", hourCycle: "h23" } : {})
    }).format(date);
  }

  function typeLabel(customer) {
    return customer.type === "registered" ? t("Зарегистрирован") : t("Гость");
  }

  function statusText(customer) {
    const parts = [typeLabel(customer)];
    if (customer.accountStatus === "suspended") parts.push(t("Аккаунт приостановлен"));
    return parts;
  }

  function accountStatusLabel(value) {
    if (value === "active") return t("Активен");
    if (value === "suspended") return t("Приостановлен");
    return value || "—";
  }

  function errorBox(message) {
    const box = $("[data-customers-error]");
    if (!box) return;
    box.textContent = message || "";
    box.hidden = !message;
  }

  function setEmpty(message) {
    const loading = $("[data-customers-loading]");
    const app = $("[data-customers-app]");
    const box = $("[data-customers-empty]");
    if (loading) loading.hidden = true;
    if (app) app.hidden = true;
    if (box) {
      if (message) box.textContent = t(message);
      box.hidden = false;
    }
  }

  function customerCard(customer) {
    const badges = statusText(customer).map((label, index) =>
      '<span class="admin-customer-badge' + (index === 0 ? (customer.type === "registered" ? " is-registered" : " is-guest") : " is-warning") + '">' +
        esc(label) + "</span>"
    ).join("");
    return '<article class="admin-customer-card" data-customer-row="' + esc(customer.id) + '">' +
      '<div class="admin-customer-card__top">' +
        '<button class="admin-customer-name" type="button" data-customer-open="' + esc(customer.id) + '">' + esc(customer.name || "—") + "</button>" +
        '<div class="admin-customer-badges">' + badges + "</div>" +
      "</div>" +
      '<div class="admin-customer-card__contact"><span>' + esc(customer.phone || "—") + "</span>" +
        (customer.email ? "<span>" + esc(customer.email) + "</span>" : "") + "</div>" +
      '<div class="admin-customer-card__metrics">' +
        '<span>' + esc(t("Заказов")) + ": <b>" + esc(Number(customer.ordersCount) || 0) + "</b></span>" +
        '<span>' + esc(t("Завершённых")) + ": <b>" + esc(Number(customer.completedOrdersCount) || 0) + "</b></span>" +
        '<span>' + esc(t("Сумма покупок")) + ": <b>" + esc(money(customer.totalSpentMinor)) + "</b></span>" +
        '<span>' + esc(t("Последний заказ")) + ": <b>" + esc(dateValue(customer.lastOrderAt, true)) + "</b></span>" +
      "</div>" +
      '<div class="admin-customer-card__footer">' +
        '<span>' + esc(customer.registeredAt ? t("Дата регистрации") : t("Дата создания")) + ": " + esc(dateValue(customer.registeredAt || customer.createdAt)) + "</span>" +
        '<button class="btn btn-ghost btn-sm" type="button" data-customer-open="' + esc(customer.id) + '">' + esc(t("Открыть")) + "</button>" +
      "</div>" +
      "</article>";
  }

  function renderCustomers() {
    const list = $("[data-customers-list]");
    const noResults = $("[data-customers-no-results]");
    const totalBox = $("[data-customers-total]");
    const prev = $("[data-customers-prev]");
    const next = $("[data-customers-next]");
    const page = $("[data-customers-page]");
    if (!list) return;
    list.innerHTML = customers.map(customerCard).join("");
    if (noResults) noResults.hidden = customers.length > 0;
    if (totalBox) totalBox.textContent = t("Всего") + ": " + total;
    if (prev) prev.disabled = offset <= 0;
    if (next) next.disabled = offset + customers.length >= total;
    if (page) page.textContent = total ? (offset + 1) + "–" + Math.min(offset + customers.length, total) + " " + t("из") + " " + total : "";
  }

  async function loadCustomers() {
    const sequence = ++listSequence;
    errorBox("");
    const params = new URLSearchParams({ limit: String(limit), offset: String(offset) });
    if (query) params.set("query", query);
    try {
      const response = await fetch("/api/admin/customers?" + params.toString(), {
        credentials: "same-origin",
        headers: { Accept: "application/json" }
      });
      if (response.status === 401 || response.status === 403) {
        if (sequence !== listSequence) return;
        setEmpty();
        return;
      }
      if (!response.ok) {
        if (sequence !== listSequence) return;
        const data = await response.json().catch(() => ({}));
        errorBox(data.error || t("Не удалось загрузить покупателей"));
        return;
      }
      const data = await response.json();
      if (sequence !== listSequence) return;
      customers = Array.isArray(data.customers) ? data.customers : [];
      total = Number(data.total) || 0;
      const loading = $("[data-customers-loading]");
      const app = $("[data-customers-app]");
      if (loading) loading.hidden = true;
      if (app) app.hidden = false;
      renderCustomers();
    } catch (error) {
      if (sequence !== listSequence) return;
      errorBox(t("Не удалось загрузить покупателей"));
    }
  }

  function customerRow(order) {
    return '<button class="admin-customer-order" type="button" data-customer-order-open="' + esc(order.id) + '">' +
      '<span class="admin-customer-order__number">' + esc(order.number) + "</span>" +
      '<span class="admin-customer-order__date">' + esc(dateValue(order.placedAt, true)) + "</span>" +
      '<span class="admin-customer-order__status">' + esc(I18n.statusLabel(order.status)) + "</span>" +
      '<span class="admin-customer-order__total">' + esc(money(order.totalMinor)) + "</span>" +
      "</button>";
  }

  function renderCustomerDetail(data) {
    const detail = $("[data-customer-detail]");
    const title = $("[data-customer-title]");
    if (!detail) return;
    const customer = data && data.customer ? data.customer : null;
    if (!customer) return;
    const orders = Array.isArray(data.orders) ? data.orders : [];
    const pagination = data.orderPagination || {};
    if (title) title.textContent = customer.name || t("Покупатель");
    detail.innerHTML =
      '<div class="admin-customer-detail__header">' +
        '<div><p class="eyebrow">' + esc(statusText(customer).join(" · ")) + "</p>" +
        '<h3>' + esc(customer.name || "—") + "</h3></div>" +
      "</div>" +
      '<div class="admin-customer-detail__grid">' +
        '<div class="admin-customer-detail__field"><span>' + esc(t("Телефон")) + "</span><b>" + esc(customer.phone || "—") + "</b></div>" +
        '<div class="admin-customer-detail__field"><span>Email</span><b>' + esc(customer.email || "—") + "</b></div>" +
        '<div class="admin-customer-detail__field"><span>' + esc(t("Тип клиента")) + "</span><b>" + esc(typeLabel(customer)) + "</b></div>" +
        '<div class="admin-customer-detail__field"><span>' + esc(t("Статус аккаунта")) + "</span><b>" + esc(accountStatusLabel(customer.accountStatus)) + "</b></div>" +
        '<div class="admin-customer-detail__field"><span>' + esc(t("Дата создания")) + "</span><b>" + esc(dateValue(customer.createdAt)) + "</b></div>" +
        '<div class="admin-customer-detail__field"><span>' + esc(t("Дата регистрации")) + "</span><b>" + esc(dateValue(customer.registeredAt)) + "</b></div>" +
      "</div>" +
      '<div class="admin-customer-detail__metrics">' +
        '<div><span>' + esc(t("Заказов")) + "</span><b>" + esc(Number(customer.ordersCount) || 0) + "</b></div>" +
        '<div><span>' + esc(t("Завершённых")) + "</span><b>" + esc(Number(customer.completedOrdersCount) || 0) + "</b></div>" +
        '<div><span>' + esc(t("Сумма покупок")) + "</span><b>" + esc(money(customer.totalSpentMinor)) + "</b></div>" +
        '<div><span>' + esc(t("Последний заказ")) + "</span><b>" + esc(dateValue(customer.lastOrderAt, true)) + "</b></div>" +
      "</div>" +
      '<div class="admin-customer-detail__section-head"><h3>' + esc(t("История заказов")) + "</h3><span>" + esc(Number(pagination.total) || 0) + "</span></div>" +
      '<div class="admin-customer-orders" data-customer-orders-list>' +
        (orders.length ? orders.map(customerRow).join("") : '<div class="admin-customer-detail__empty">' + esc(t("Заказов пока нет.")) + "</div>") +
      "</div>" +
      '<div class="admin-customer-orders__pagination">' +
        '<button class="btn btn-ghost btn-sm" type="button" data-customer-orders-prev' + (activeOrdersOffset <= 0 ? " disabled" : "") + ">" + esc(t("Назад")) + "</button>" +
        '<span>' + (orders.length ? (activeOrdersOffset + 1) + "–" + (activeOrdersOffset + orders.length) + " " + esc(t("из")) + " " + esc(Number(pagination.total) || 0) : "") + "</span>" +
        '<button class="btn btn-ghost btn-sm" type="button" data-customer-orders-next' + (pagination.hasMore ? "" : " disabled") + ">" + esc(t("Далее")) + "</button>" +
      "</div>";
  }

  async function loadCustomerDetail() {
    if (!activeCustomerId) return;
    const sequence = ++detailSequence;
    const detail = $("[data-customer-detail]");
    if (detail) detail.innerHTML = '<p class="admin-customer-detail__loading" role="status">…</p>';
    try {
      const response = await fetch("/api/admin/customers/" + encodeURIComponent(activeCustomerId) +
        "?ordersLimit=" + ordersLimit + "&ordersOffset=" + activeOrdersOffset, {
        credentials: "same-origin",
        headers: { Accept: "application/json" }
      });
      if (response.status === 401 || response.status === 403) {
        if (sequence !== detailSequence) return;
        closeCustomerModal();
        setEmpty();
        return;
      }
      if (!response.ok) {
        if (sequence !== detailSequence) return;
        if (detail) detail.innerHTML = '<p class="admin-customer-detail__loading">' + esc(t("Покупатель не найден")) + "</p>";
        return;
      }
      const data = await response.json();
      if (sequence !== detailSequence) return;
      activeCustomerData = data;
      renderCustomerDetail(data);
    } catch (error) {
      if (sequence !== detailSequence) return;
      if (detail) detail.innerHTML = '<p class="admin-customer-detail__loading">' + esc(t("Не удалось загрузить покупателей")) + "</p>";
    }
  }

  function openCustomerModal(id) {
    activeCustomerId = id;
    activeCustomerData = null;
    activeOrdersOffset = 0;
    const modal = $("[data-customer-modal]");
    if (!modal) return;
    modal.classList.add("is-open");
    modal.setAttribute("aria-hidden", "false");
    document.body.classList.add("has-dialog");
    const close = modal.querySelector(".admin-close");
    if (close) close.focus({ preventScroll: true });
    loadCustomerDetail();
  }

  function closeCustomerModal() {
    detailSequence += 1;
    const modal = $("[data-customer-modal]");
    if (!modal) return;
    modal.classList.remove("is-open");
    modal.setAttribute("aria-hidden", "true");
    const orderModal = $("[data-order-modal]");
    if (!orderModal || !orderModal.classList.contains("is-open")) document.body.classList.remove("has-dialog");
    activeCustomerId = null;
    activeCustomerData = null;
    activeOrdersOffset = 0;
  }

  function openCustomerOrder(orderId) {
    if (!orderId) return;
    closeCustomerModal();
    if (window.NissoAdminOrders && typeof window.NissoAdminOrders.openOrderDetails === "function") {
      window.NissoAdminOrders.openOrderDetails(orderId);
    }
  }

  document.addEventListener("input", (event) => {
    if (!event.target.matches("[data-customers-search]")) return;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      query = event.target.value.trim();
      offset = 0;
      loadCustomers();
    }, 250);
  });

  document.addEventListener("click", (event) => {
    const reset = event.target.closest("[data-customers-reset]");
    if (reset) {
      const input = $("[data-customers-search]");
      if (input) input.value = "";
      query = "";
      offset = 0;
      loadCustomers();
      return;
    }
    const prev = event.target.closest("[data-customers-prev]");
    if (prev) {
      offset = Math.max(0, offset - limit);
      loadCustomers();
      return;
    }
    const next = event.target.closest("[data-customers-next]");
    if (next) {
      offset += limit;
      loadCustomers();
      return;
    }
    const open = event.target.closest("[data-customer-open]");
    if (open) {
      openCustomerModal(open.dataset.customerOpen);
      return;
    }
    if (event.target.closest("[data-close-customer]")) {
      closeCustomerModal();
      return;
    }
    const orderOpen = event.target.closest("[data-customer-order-open]");
    if (orderOpen) {
      openCustomerOrder(orderOpen.dataset.customerOrderOpen);
      return;
    }
    const ordersPrev = event.target.closest("[data-customer-orders-prev]");
    if (ordersPrev) {
      activeOrdersOffset = Math.max(0, activeOrdersOffset - ordersLimit);
      loadCustomerDetail();
      return;
    }
    const ordersNext = event.target.closest("[data-customer-orders-next]");
    if (ordersNext) {
      activeOrdersOffset += ordersLimit;
      loadCustomerDetail();
    }
  });

  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    const modal = $("[data-customer-modal]");
    if (modal && modal.classList.contains("is-open")) closeCustomerModal();
  });

  document.addEventListener("nisso:langchange", () => {
    renderCustomers();
    if (activeCustomerData) renderCustomerDetail(activeCustomerData);
  });

  loadCustomers();
})();
