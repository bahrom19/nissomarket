/* Nissomarket — shared admin mobile navigation and logout. */
(function () {
  "use strict";

  const $ = (selector, root = document) => root.querySelector(selector);
  const header = $(".admin-header");
  if (!header) return;
  const actions = $(".admin-header-actions", header);
  if (!actions) return;
  const I18n = window.NissoI18n;
  const t = (value) => (I18n && typeof I18n.t === "function" ? I18n.t(value) : String(value || ""));

  let menuOpen = false;
  let panel = null;
  let toggle = null;

  function setMenu(next, focusFirst = false) {
    if (!panel || !toggle) return;
    menuOpen = Boolean(next);
    panel.hidden = !menuOpen;
    toggle.setAttribute("aria-expanded", String(menuOpen));
    toggle.setAttribute("aria-label", t(menuOpen ? "Закрыть меню" : "Открыть меню"));
    if (menuOpen && focusFirst) {
      const firstLink = $("a", panel);
      if (firstLink) firstLink.focus({ preventScroll: true });
    }
  }

  function ensureStocktakeLink() {
    if (header.querySelector(".admin-header-actions > .admin-link[href=\"admin-stocktakes.html\"]")) return;
    const link = document.createElement("a");
    link.className = "admin-link";
    link.href = "admin-stocktakes.html";
    link.textContent = t("Инвентаризация");
    const storeLink = header.querySelector(".admin-header-actions > .admin-link[href=\"index.html\"]");
    const logout = header.querySelector(".admin-header-actions > [data-logout]");
    actions.insertBefore(link, storeLink || logout || null);
  }

  function ensureAnalyticsLink() {
    if (header.querySelector(".admin-header-actions > .admin-link[href=\"admin-inventory-analytics.html\"]")) return;
    const link = document.createElement("a");
    link.className = "admin-link";
    link.href = "admin-inventory-analytics.html";
    link.textContent = t("Аналитика");
    const storeLink = header.querySelector(".admin-header-actions > .admin-link[href=\"index.html\"]");
    const logout = header.querySelector(".admin-header-actions > [data-logout]");
    actions.insertBefore(link, storeLink || logout || null);
  }

  function ensureSettingsLink() {
    if (header.querySelector(".admin-header-actions > .admin-link[href=\"admin-settings.html\"]")) return;
    const link = document.createElement("a");
    link.className = "admin-link";
    link.href = "admin-settings.html";
    link.textContent = t("Настройки");
    const storeLink = header.querySelector(".admin-header-actions > .admin-link[href=\"index.html\"]");
    const logout = header.querySelector(".admin-header-actions > [data-logout]");
    actions.insertBefore(link, storeLink || logout || null);
  }

  function setupMenu() {
    if (panel || toggle) return;
    ensureStocktakeLink();
    ensureAnalyticsLink();
    ensureSettingsLink();
    const desktopLinks = Array.from(header.querySelectorAll(".admin-header-actions > .admin-link"));
    if (!desktopLinks.length) return;

    toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "admin-menu-toggle";
    toggle.setAttribute("data-admin-menu-toggle", "");
    toggle.setAttribute("aria-controls", "adminMobileNav");
    toggle.setAttribute("aria-expanded", "false");
    toggle.setAttribute("aria-label", t("Открыть меню"));
    toggle.innerHTML = '<span class="admin-menu-bars" aria-hidden="true"><i></i><i></i><i></i></span>';
    actions.insertBefore(toggle, actions.firstChild);

    panel = document.createElement("nav");
    panel.className = "admin-mobile-nav";
    panel.id = "adminMobileNav";
    panel.setAttribute("data-admin-mobile-nav", "");
    panel.setAttribute("aria-label", t("Навигация"));
    panel.hidden = true;
    desktopLinks.forEach((link) => {
      const item = link.cloneNode(true);
      item.classList.remove("admin-link");
      item.classList.add("admin-mobile-link");
      item.addEventListener("click", () => setMenu(false));
      panel.appendChild(item);
    });
    header.appendChild(panel);

    toggle.addEventListener("click", () => setMenu(!menuOpen, !menuOpen));
    document.addEventListener("click", (event) => {
      if (menuOpen && !header.contains(event.target)) setMenu(false);
    });
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && menuOpen) {
        setMenu(false);
        toggle.focus({ preventScroll: true });
      }
    });
  }

  async function logout(button) {
    if (button.disabled) return;
    button.disabled = true;
    try {
      const meResponse = await fetch("/api/auth/me", {
        credentials: "same-origin",
        cache: "no-store",
        headers: { Accept: "application/json" }
      });
      if (meResponse.ok) {
        const session = await meResponse.json().catch(() => ({}));
        if (session && session.csrfToken) {
          await fetch("/api/auth/logout", {
            method: "POST",
            credentials: "same-origin",
            headers: {
              Accept: "application/json",
              "X-CSRF-Token": session.csrfToken,
              "X-Requested-With": "nissomarket-admin"
            }
          }).catch(() => null);
        }
      }
    } finally {
      window.location.href = "admin.html";
    }
  }

  document.addEventListener("click", (event) => {
    const button = event.target.closest("[data-logout]");
    if (!button) return;
    event.preventDefault();
    logout(button);
  });

  document.addEventListener("nisso:langchange", () => {
    if (!panel || !toggle) return;
    panel.setAttribute("aria-label", t("Навигация"));
    toggle.setAttribute("aria-label", t(menuOpen ? "Закрыть меню" : "Открыть меню"));
  });

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", setupMenu, { once: true });
  } else {
    setupMenu();
  }
})();
