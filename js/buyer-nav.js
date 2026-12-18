/* Nissomarket auth-aware buyer navigation.
   Uses the existing buyer-auth-client API; it never creates a second auth mechanism.
   Default markup is the safe guest state until /me confirms an authenticated buyer. */
(function () {
  "use strict";

  const LOGOUT_CHANNEL_NAME = "nissomarket-buyer-auth";
  const LOGOUT_STORAGE_KEY = "nissomarket_buyer_logout_v1";
  const nodes = Array.from(document.querySelectorAll("[data-buyer-nav]"));
  if (!nodes.length) return;

  const I18n = window.NissoI18n;
  const t = (text) => (I18n && typeof I18n.t === "function" ? I18n.t(text) : String(text));
  let requestId = 0;
  let lastAuth = null;

  function labelNode(node) {
    return node.querySelector("[data-buyer-nav-label]") || node;
  }

  function setBusy(busy) {
    nodes.forEach((node) => node.setAttribute("aria-busy", busy ? "true" : "false"));
  }

  function apply(auth) {
    lastAuth = Boolean(auth);
    const label = t(lastAuth ? "Кабинет" : "Войти");
    const href = lastAuth ? "account.html" : "login.html";
    nodes.forEach((node) => {
      node.setAttribute("href", href);
      labelNode(node).textContent = label;
      node.setAttribute("aria-busy", "false");
    });
  }

  async function refresh(options = {}) {
    const request = ++requestId;
    if (options.resetToGuest) apply(false);
    setBusy(true);
    const api = window.NissoBuyer && window.NissoBuyer.api;
    if (!api || typeof api.me !== "function") {
      apply(false);
      return;
    }
    try {
      const me = await api.me();
      if (request !== requestId) return;
      apply(Boolean(me && me.authenticated));
    } catch {
      if (request !== requestId) return;
      apply(false);
    }
  }

  function handleLogout() {
    requestId += 1;
    apply(false);
  }

  function installLogoutListener() {
    let channel = null;
    if (typeof window.BroadcastChannel === "function") {
      try {
        channel = new window.BroadcastChannel(LOGOUT_CHANNEL_NAME);
        channel.addEventListener("message", (event) => {
          if (event && event.data && event.data.type === "logout") handleLogout();
        });
      } catch {
        channel = null;
      }
    }
    if (!channel) {
      window.addEventListener("storage", (event) => {
        if (event.key === LOGOUT_STORAGE_KEY) handleLogout();
      });
    }
  }

  document.addEventListener("nisso:langchange", () => {
    if (lastAuth !== null) apply(lastAuth);
  });
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) refresh({ resetToGuest: true });
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") refresh({ resetToGuest: true });
  });

  installLogoutListener();
  refresh();
})();
