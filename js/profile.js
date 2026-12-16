(function () {
  "use strict";

  const cfg = window.STORE_CONFIG || {};
  const I18n = window.NissoI18n;
  const t = (value) => (I18n ? I18n.t(value) : value);
  const read = (key, fallback) => {
    try {
      const value = JSON.parse(localStorage.getItem(key) || "null");
      return value == null ? fallback : value;
    } catch {
      return fallback;
    }
  };

  const orders = read(cfg.storage && cfg.storage.orders, []);
  const cart = read(cfg.storage && cfg.storage.cart, []);
  const orderCount = Array.isArray(orders) ? orders.length : 0;
  const cartCount = Array.isArray(cart)
    ? cart.reduce((sum, line) => sum + (Number(line && line.qty) || 0), 0)
    : 0;

  document.querySelectorAll("[data-profile-orders]").forEach((el) => { el.textContent = String(orderCount); });
  document.querySelectorAll("[data-profile-cart]").forEach((el) => { el.textContent = String(cartCount); });
  document.querySelectorAll("[data-year]").forEach((el) => { el.textContent = String(new Date().getFullYear()); });

  function setupWhatsApp() {
    if (!cfg.whatsapp) return;
    const number = String(cfg.whatsapp).replace(/\D/g, "");
    document.querySelectorAll("[data-wa-link]").forEach((link) => {
      link.href = "https://wa.me/" + number + "?text=" + encodeURIComponent(t("Здравствуйте! Пишу с сайта Nissomarket."));
      link.target = "_blank";
      link.rel = "noopener";
    });
  }
  setupWhatsApp();
  document.addEventListener("nisso:langchange", setupWhatsApp);
  if (cfg.instagram) {
    const handle = String(cfg.instagram).replace(/^@/, "");
    document.querySelectorAll("[data-ig-link]").forEach((link) => {
      link.href = "https://instagram.com/" + handle;
      link.target = "_blank";
      link.rel = "noopener";
    });
    document.querySelectorAll("[data-ig-handle]").forEach((el) => { el.textContent = "@" + handle; });
  }
})();
