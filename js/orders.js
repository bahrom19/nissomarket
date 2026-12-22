/* ============================================================
   NISSOMARKET — история заказов (localStorage)
   ============================================================ */

(function () {
  "use strict";

  const cfg = window.STORE_CONFIG;
  if (!cfg) return;

  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

  const esc = (value) =>
    String(value).replace(/[&<>"']/g, (char) => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#039;"
    }[char]));

  const money = (value) =>
    new Intl.NumberFormat(cfg.locale || "ru-RU", { maximumFractionDigits: 0 }).format(Number(value) || 0) +
    " " + cfg.currency;

  const waLink = (text) =>
    "https://wa.me/" + String(cfg.whatsapp || "").replace(/\D/g, "") + "?text=" + encodeURIComponent(text);

  const I18n = window.NissoI18n;
  const t = (text) => (I18n ? I18n.t(text) : text);
  const itemWord = (count) => (I18n ? I18n.productWord(count) : (count === 1 ? "товар" : "товаров"));
  const translations = () => window.PRODUCT_TRANSLATIONS || {};
  const itemName = (item) => {
    if (!I18n || I18n.lang !== "kz") return item.name || "";
    return item.nameKz || (translations()[item.id] && translations()[item.id].nameKz) || item.name || "";
  };
  const itemUnit = (item) => {
    if (!I18n || I18n.lang !== "kz") return item.unit || "";
    return item.unitKz || (translations()[item.id] && translations()[item.id].unitKz) || item.unit || "";
  };
  const itemAttributes = (item) => {
    const unit = itemUnit(item);
    const size = item.size == null ? "" : String(item.size).trim();
    return [size && size !== unit ? size : "", unit].filter(Boolean);
  };

  const readOrders = () => {
    try {
      const value = JSON.parse(localStorage.getItem(cfg.storage.orders) || "[]");
      return Array.isArray(value) ? value.filter((order) => order && order.id && Array.isArray(order.items)) : [];
    } catch (error) {
      return [];
    }
  };

  let orders = readOrders();
  let stateRecoveryError = null;
  const repeatFeedback = $("[data-orders-feedback]");

  function orderStatusLabel(order) {
    const serverStatus = order.serverStatus || order.status;
    const labels = {
      pending: "Ожидает подтверждения",
      confirmed: "Подтверждён",
      preparing: "Собирается",
      ready: "Готов",
      out_for_delivery: "В доставке",
      completed: "Выполнен",
      cancelled: "Отменён",
      expired: "Истёк",
      prepared: "Подготовлен",
      customer_confirmed: "Вы отметили отправку"
    };
    return t(labels[serverStatus] || "Оформлен");
  }

  async function hydrateServerOrders() {
    const tokenOrders = orders.filter((order) => order && order.serverId && order.accessToken);
    for (const order of tokenOrders) {
      try {
        const response = await fetch("/api/orders/" + encodeURIComponent(order.serverId), {
          headers: { Accept: "application/json", "X-Order-Token": order.accessToken }
        });
        if (!response.ok) continue;
        const data = await response.json();
        if (data && data.order) {
          order.serverStatus = data.order.status;
          if (data.order.paymentStatus) order.paymentStatus = data.order.paymentStatus;
          if (data.order.paymentMethod) order.paymentMethod = data.order.paymentMethod;
          if (data.order.number) order.number = data.order.number;
          if (data.order.placedAt) order.placedAt = data.order.placedAt;
          if (data.order.fulfillmentType) {
            order.customer = { ...(order.customer || {}), method: data.order.fulfillmentType };
          }
          order.total = Number(data.order.totalMinor) / 100;
          order.subtotal = Number(data.order.subtotalMinor) / 100;
          order.delivery = Number(data.order.deliveryMinor) / 100;
        }
      } catch (error) { /* keep local order on network failure */ }
    }
    render();
  }

  function orderDisplayNumber(order) {
    return order && (order.number || order.id) || "—";
  }

  function orderDate(order) {
    const raw = order.placedAt || order.createdAt;
    if (raw) {
      const date = new Date(raw);
      if (!Number.isNaN(date.getTime())) {
        return date.toLocaleString(I18n ? I18n.dateLocale() : "ru-RU", {
          day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit"
        });
      }
    }
    if (order.dateLabel) return order.dateLabel;
    return new Date().toLocaleString(I18n ? I18n.dateLocale() : "ru-RU", {
      day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit"
    });
  }

  function buildMessage(order) {
    if (order.message) {
      if (order.number) {
        const lines = String(order.message).split("\n");
        const index = lines.findIndex((line) => line.startsWith("№ "));
        if (index >= 0) {
          lines[index] = "№ " + order.number;
          return lines.join("\n");
        }
      }
      return order.message;
    }
    const lines = [];
    lines.push(t("Новый заказ") + " " + cfg.name);
    lines.push("№ " + orderDisplayNumber(order));
    lines.push(orderDate(order));
    lines.push("");
    lines.push(t("Состав заказа") + ":");
    order.items.forEach((item, index) => {
      const attrs = itemAttributes(item);
      lines.push(
        (index + 1) + ". " + itemName(item) +
        (attrs.length ? " — " + attrs.join(" — ") : "") +
        " × " + item.qty + " — " + money((item.price || 0) * item.qty)
      );
    });
    lines.push("");
    lines.push(t("Товары") + ": " + money(order.subtotal || 0));
    lines.push(t("Доставка") + ": " + ((order.delivery || 0) === 0 ? t("бесплатно") : money(order.delivery)));
    lines.push(t("Итого") + ": " + money(order.total || 0));
    lines.push("");
    lines.push(t("Повторный заказ с сайта") + " " + cfg.name);
    return lines.join("\n");
  }

  function applyReadOnlyState() {
    const store = window.NissoOrderStore;
    const blocked = Boolean(store && (!store.isAvailable() || store.readPending()));
    document.body.classList.toggle("state-lock-unavailable", blocked);
    if (!blocked) {
      document.querySelectorAll("[data-order-confirm], [data-clear-orders]").forEach((el) => {
        el.disabled = false;
        el.removeAttribute("aria-disabled");
      });
      return;
    }
    document.querySelectorAll("[data-order-confirm], [data-clear-orders]").forEach((el) => {
      el.disabled = true;
      el.setAttribute("aria-disabled", "true");
    });
  }

  function ensureNotice() {
    let notice = document.querySelector("[data-state-lock-notice]");
    if (!notice) {
      notice = document.createElement("div");
      notice.className = "state-lock-notice";
      notice.setAttribute("data-state-lock-notice", "");
      notice.setAttribute("role", "alert");
      const header = document.querySelector(".site-header");
      if (header) header.insertAdjacentElement("afterend", notice);
      else {
        const main = document.querySelector("main");
        if (main && main.parentNode) main.parentNode.insertBefore(notice, main);
      }
    }
    return notice;
  }

  function setupStateAvailability() {
    const store = window.NissoOrderStore;
    if (!store) return;
    const pending = store.readPending();
    const unavailable = !store.isAvailable();
    if (!pending && !unavailable) {
      const old = document.querySelector("[data-state-lock-notice]");
      if (old) old.remove();
      applyReadOnlyState();
      return;
    }
    const notice = ensureNotice();
    if (pending) {
      const conflict = stateRecoveryError && String(stateRecoveryError.code || "").startsWith("PENDING_") && stateRecoveryError.code !== "PENDING_CONFIRMATION";
      const cleanup = !conflict && pending.orderId && (store.findOrder(pending.orderId) || {}).status === "customer_confirmed";
      notice.innerHTML =
        "<strong>" + t(conflict ? "Нужно разрешить конфликт состояния" : cleanup ? "Заказ отмечен, очистка не завершена" : "Подтверждение заказа не завершено") + "</strong>" +
        "<p>" + t("Заказ") + " " + (pending.orderId || "—") + ". " + t("Просмотр и повторное открытие WhatsApp доступны; подтверждение и очистка заблокированы.") + " " +
        (conflict ? t("Данные сохранены; автоматическая перезапись не выполняется.") : cleanup ? t("Заказ отмечен как отправленный вами, но завершающая очистка не удалась. Восстановление будет повторено.") : t("Данные сохранены; можно повторить восстановление.")) +
        " <button type=\"button\" class=\"state-lock-retry\" data-retry-recovery>" + t("Повторить восстановление") + "</button></p>";
    } else {
      notice.innerHTML = "<strong>" + t("Подтверждение временно недоступно") + "</strong><p>" + t("Этот браузер не поддерживает безопасную синхронизацию. Просмотр заказов и повторное открытие WhatsApp доступны, но подтверждение и очистка отключены.") + "</p>";
    }
    const retry = notice.querySelector("[data-retry-recovery]");
    if (retry) retry.addEventListener("click", () => refreshStateGuard().catch((error) => {
      console.error(error);
      showToast(t("Не удалось восстановить состояние. Данные сохранены."));
    }));
    applyReadOnlyState();
  }

  async function refreshStateGuard() {
    const store = window.NissoOrderStore;
    if (!store) return;
    const pending = store.readPending();
    stateRecoveryError = null;
    if (pending) {
      try {
        await store.recoverPending();
        orders = store.readOrders();
        render();
      } catch (error) {
        stateRecoveryError = error;
      }
    }
    setupStateAvailability();
  }

  function render() {
    const list = $("[data-orders-list]");
    const empty = $("[data-orders-empty]");
    const clearButton = $("[data-clear-orders]");

    if (!orders.length) {
      list.innerHTML = "";
      empty.hidden = false;
      clearButton.hidden = true;
      if (repeatFeedback && window.NissoReorder) window.NissoReorder.clearFeedback(repeatFeedback);
      return;
    }

    empty.hidden = true;
    clearButton.hidden = false;

    list.innerHTML = orders.map((order, index) => {
      const count = order.items.reduce((sum, item) => sum + (Number(item.qty) || 0), 0);
      const thumbs = order.items.slice(0, 3).map((item) =>
        item.image
          ? '<img src="' + esc(item.image) + '" alt="' + esc(itemName(item)) + '" loading="lazy">'
          : '<span>' + esc((itemName(item) || "?").charAt(0)) + "</span>"
      ).join("");
      const more = order.items.length > 3 ? '<span>+' + (order.items.length - 3) + "</span>" : "";
      const lines = order.items.map((item) => {
        const attrs = itemAttributes(item).map(esc).join(" · ");
        return '<div class="order-line"><span>' + esc(itemName(item)) +
          (attrs ? " · " + attrs : "") + " × " + item.qty +
        "</span><b>" + money((item.price || 0) * item.qty) + "</b></div>";
      }).join("");
      const number = orderDisplayNumber(order);
      const hasDetails = Boolean(order.serverId && order.accessToken);
      const detailsHref = hasDetails ? "order.html?id=" + encodeURIComponent(order.serverId) : "";
      const numberHtml = hasDetails
        ? '<a class="order-id" href="' + esc(detailsHref) + '" data-order-details="' + esc(order.serverId) + '">№ ' + esc(number) + "</a>"
        : '<span class="order-id">№ ' + esc(number) + "</span>";
      const method = order.customer && order.customer.method === "pickup" ? "pickup" : "delivery";
      const methodLabel = method === "pickup" ? t("Самовывоз") : t("Доставка");

      return (
        '<article class="order-card" data-order-card="' + esc(order.id) + '" data-order-number="' + esc(number) + '" data-order-method="' + esc(method) + '" data-order-status="' + esc(order.serverStatus || order.status) + '">' +
          '<header class="order-card-head">' +
            '<div class="order-heading">' +
              '<span class="order-eyebrow">' + esc(t("Заказ")) + "</span>" +
              numberHtml +
              '<div class="order-card-meta">' +
                '<span class="order-date" data-order-date>' + esc(t("Дата создания")) + ": " + esc(orderDate(order)) + "</span>" +
                '<span class="order-method" data-order-method="' + esc(method) + '">' + esc(methodLabel) + "</span>" +
                (hasDetails ? '<a class="order-details-link" href="' + esc(detailsHref) + '">' + esc(t("Подробнее")) + "</a>" : "") +
              "</div>" +
            "</div>" +
            '<span class="order-status" data-order-status="' + esc(order.serverStatus || order.status) + '"><i></i> ' + esc(orderStatusLabel(order)) + '</span>' +
          "</header>" +
          '<div class="order-card-body">' +
            '<div class="order-thumbs">' + thumbs + more + "</div>" +
            '<div class="order-lines">' + lines + "</div>" +
          "</div>" +
          '<footer class="order-card-foot">' +
            '<div class="order-total" data-order-total="' + esc(order.total || 0) + '"><span>' + count + " " + itemWord(count) + " · " + esc(t("итого")) + "</span><b>" + money(order.total || 0) + "</b></div>" +
            '<div class="order-actions">' +
              '<button class="btn btn-ghost" type="button" data-repeat-order="' + index + '">' +
                '<svg class="icon"><use href="#i-bag"/></svg> ' + esc(t("Повторить заказ")) +
              "</button>" +
              '<a class="btn btn-dark" href="#" target="_blank" rel="noopener" data-order-wa="' + index + '">' +
                '<svg class="icon"><use href="#i-whatsapp"/></svg> ' + esc(t("Повторить в WhatsApp")) +
              "</a>" +
              '<button class="btn btn-ghost" type="button" data-order-copy="' + index + '">' +
                '<svg class="icon"><use href="#i-copy"/></svg> ' + esc(t("Скопировать")) +
              "</button>" +
              (order.status === "prepared"
                ? '<button class="btn btn-dark" type="button" data-order-confirm="' + esc(order.id) + '">' +
                    '<svg class="icon"><use href="#i-check"/></svg> ' + esc(t("Я отправил заказ")) +
                  "</button>"
                : "") +
            "</div>" +
          "</footer>" +
        "</article>"
      );
    }).join("");

    $$("[data-order-wa]").forEach((link) => {
      const order = orders[Number(link.dataset.orderWa)];
      if (order) link.href = waLink(buildMessage(order));
    });
  }

  function showToast(message) {
    const toast = $("[data-toast]");
    $("[data-toast-text]").textContent = message;
    toast.classList.add("is-visible");
    clearTimeout(showToast.timer);
    showToast.timer = setTimeout(() => toast.classList.remove("is-visible"), 2600);
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
    } catch (error) {
      const area = document.createElement("textarea");
      area.value = text;
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.appendChild(area);
      area.select();
      document.execCommand("copy");
      area.remove();
    }
    showToast(t("Текст заказа скопирован"));
  }

  $("[data-orders-list]").addEventListener("click", async (event) => {
    const repeatButton = event.target.closest("[data-repeat-order]");
    if (repeatButton) {
      const order = orders[Number(repeatButton.dataset.repeatOrder)];
      if (!order || !window.NissoReorder) return;
      await window.NissoReorder.run({
        button: repeatButton,
        feedback: repeatFeedback,
        getItems: () => order.items
      });
      return;
    }
    const confirmButton = event.target.closest("[data-order-confirm]");
    if (confirmButton) {
      const store = window.NissoOrderStore;
      if (!store) return;
      try {
        const result = await store.confirmPreparedOrder(confirmButton.dataset.orderConfirm);
        if (!result || !result.order) return;
        orders = store.readOrders();
        render();
        setupStateAvailability();
        if (result.cleanupPending) {
          showToast(t("Заказ отмечен как отправленный, но завершающая очистка не удалась. Восстановление будет повторено."));
        } else {
          showToast(t("Отметили, что вы отправили заказ в WhatsApp"));
        }
      } catch (error) {
        console.error(error);
        showToast(t("Не удалось безопасно подтвердить заказ. Обновите браузер или повторите."));
      }
      return;
    }
    const copyButton = event.target.closest("[data-order-copy]");
    if (!copyButton) return;
    const order = orders[Number(copyButton.dataset.orderCopy)];
    if (order) copyText(buildMessage(order));
  });

  $("[data-clear-orders]").addEventListener("click", async () => {
    if (!window.confirm(t("Удалить завершённые заказы? Подготовленные заказы останутся."))) return;
    const store = window.NissoOrderStore;
    if (!store) return;
    try {
      await store.clearCompletedOrders();
      orders = store.readOrders();
      render();
      if (repeatFeedback && window.NissoReorder) window.NissoReorder.clearFeedback(repeatFeedback);
      showToast(t("Завершённые заказы удалены"));
    } catch (error) {
      console.error(error);
      showToast(t("Не удалось безопасно очистить историю. Попробуйте позже."));
    }
  });

  // Контакты из конфига
  $$("[data-ig-link]").forEach((link) => {
    link.href = "https://instagram.com/" + String(cfg.instagram || "").replace(/^@/, "");
  });
  $$("[data-wa-link]").forEach((link) => {
    link.href = waLink(cfg.whatsappGreeting);
  });
  $$("[data-year]").forEach((el) => { el.textContent = new Date().getFullYear(); });
  if (window.NissoI18n) window.NissoI18n.apply();

  document.addEventListener("nisso:langchange", render);
  window.addEventListener("storage", (event) => {
    if (event.key === cfg.storage.orders || event.key === "nissomarket_pending_confirmation_v1") {
      const store = window.NissoOrderStore;
      if (store) {
        orders = store.readOrders();
        render();
        refreshStateGuard().catch((error) => {
          console.error(error);
          showToast(t("Не удалось обновить состояние заказов."));
        });
      }
    }
  });
  setupStateAvailability();
  (async () => {
    const store = window.NissoOrderStore;
    if (store) {
      try {
        await store.migrateLegacyState();
        await store.recoverPending();
        orders = store.readOrders();
      } catch (error) {
        console.error(error);
        stateRecoveryError = error;
        showToast(t("Не удалось восстановить незавершённое подтверждение. Проверьте заказы."));
      }
      orders = store.readOrders();
    }
    render();
    setupStateAvailability();
    hydrateServerOrders();
  })();
})();
