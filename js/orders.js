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

  const readOrders = () => {
    try {
      const value = JSON.parse(localStorage.getItem(cfg.storage.orders) || "[]");
      return Array.isArray(value) ? value.filter((order) => order && order.id && Array.isArray(order.items)) : [];
    } catch (error) {
      return [];
    }
  };

  let orders = readOrders();

  function orderDate(order) {
    if (order.dateLabel) return order.dateLabel;
    const date = order.createdAt ? new Date(order.createdAt) : new Date();
    return date.toLocaleString("ru-RU", {
      day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit"
    });
  }

  function buildMessage(order) {
    if (order.message) return order.message;
    const lines = [];
    lines.push("Новый заказ " + cfg.name);
    lines.push("№ " + order.id);
    lines.push(orderDate(order));
    lines.push("");
    lines.push("Состав заказа:");
    order.items.forEach((item, index) => {
      lines.push(
        (index + 1) + ". " + item.name +
        (item.size ? " — " + item.size : "") +
        (item.unit ? " — " + item.unit : "") +
        " × " + item.qty + " — " + money((item.price || 0) * item.qty)
      );
    });
    lines.push("");
    lines.push("Товары: " + money(order.subtotal || 0));
    lines.push("Доставка: " + ((order.delivery || 0) === 0 ? "бесплатно" : money(order.delivery)));
    lines.push("Итого: " + money(order.total || 0));
    lines.push("");
    lines.push("Повторный заказ с сайта " + cfg.name);
    return lines.join("\n");
  }

  function render() {
    const list = $("[data-orders-list]");
    const empty = $("[data-orders-empty]");
    const clearButton = $("[data-clear-orders]");

    if (!orders.length) {
      list.innerHTML = "";
      empty.hidden = false;
      clearButton.hidden = true;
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
      const lines = order.items.map((item) =>
        '<div class="order-line"><span>' + esc(itemName(item)) +
          (item.size ? " · " + esc(item.size) : "") +
          (itemUnit(item) ? " · " + esc(itemUnit(item)) : "") + " × " + item.qty +
        "</span><b>" + money((item.price || 0) * item.qty) + "</b></div>"
      ).join("");

      return (
        '<article class="order-card">' +
          '<header class="order-card-head">' +
            '<div><span class="order-id">№ ' + esc(order.id) + "</span><time>" + esc(orderDate(order)) + "</time></div>" +
            '<span class="order-status"><i></i> ' + esc(t("Оформлен")) + '</span>' +
          "</header>" +
          '<div class="order-card-body">' +
            '<div class="order-thumbs">' + thumbs + more + "</div>" +
            '<div class="order-lines">' + lines + "</div>" +
          "</div>" +
          '<footer class="order-card-foot">' +
            '<div class="order-total"><span>' + count + " " + itemWord(count) + " · " + esc(t("итого")) + "</span><b>" + money(order.total || 0) + "</b></div>" +
            '<div class="order-actions">' +
              '<a class="btn btn-dark" href="#" target="_blank" rel="noopener" data-order-wa="' + index + '">' +
                '<svg class="icon"><use href="#i-whatsapp"/></svg> ' + esc(t("Повторить в WhatsApp")) +
              "</a>" +
              '<button class="btn btn-ghost" type="button" data-order-copy="' + index + '">' +
                '<svg class="icon"><use href="#i-copy"/></svg> ' + esc(t("Скопировать")) +
              "</button>" +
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

  $("[data-orders-list]").addEventListener("click", (event) => {
    const copyButton = event.target.closest("[data-order-copy]");
    if (!copyButton) return;
    const order = orders[Number(copyButton.dataset.orderCopy)];
    if (order) copyText(buildMessage(order));
  });

  $("[data-clear-orders]").addEventListener("click", () => {
    if (!window.confirm(t("Удалить всю историю заказов на этом устройстве?"))) return;
    try {
      localStorage.removeItem(cfg.storage.orders);
    } catch (error) {
      /* ignore */
    }
    orders = [];
    render();
    showToast(t("История заказов очищена"));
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
  render();
})();
