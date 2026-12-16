/* ============================================================
   Nissomarket PWA
   Display mode, service worker registration, install UI.
   ============================================================ */
(function () {
  "use strict";

  const standaloneQuery = window.matchMedia("(display-mode: standalone)");
  const INSTALL_DISMISS_KEY = "nissomarket:pwa-install-dismissed";
  let deferredInstallPrompt = null;
  let installPanel = null;
  let updateRegistration = null;
  let updatePanel = null;
  let reloadRequested = false;

  function isStandalone() {
    return standaloneQuery.matches || window.navigator.standalone === true;
  }

  function isIos() {
    const ua = window.navigator.userAgent || "";
    return /iPad|iPhone|iPod/.test(ua) ||
      (window.navigator.platform === "MacIntel" && window.navigator.maxTouchPoints > 1);
  }

  function isSafariOnIos() {
    const ua = window.navigator.userAgent || "";
    return isIos() && /Safari/.test(ua) && !/CriOS|FxiOS|EdgiOS|OPiOS/.test(ua);
  }

  function applyDisplayMode() {
    const standalone = isStandalone();
    document.documentElement.dataset.displayMode = standalone ? "standalone" : "browser";
    document.documentElement.classList.toggle("is-standalone", standalone);
    if (standalone && installPanel) hideInstallPanel();
  }

  function installDismissed() {
    try {
      return window.localStorage.getItem(INSTALL_DISMISS_KEY) === "1";
    } catch {
      return false;
    }
  }

  function dismissInstall() {
    try {
      window.localStorage.setItem(INSTALL_DISMISS_KEY, "1");
    } catch {
      /* storage can be unavailable in private modes */
    }
    hideInstallPanel();
  }

  function buildInstallPanel() {
    if (installPanel || isStandalone() || installDismissed()) return;

    const panel = document.createElement("aside");
    panel.className = "pwa-install";
    panel.hidden = true;
    panel.setAttribute("data-pwa-install", "");
    panel.setAttribute("role", "region");
    panel.setAttribute("aria-label", "Установка Nissomarket");

    const heading = document.createElement("p");
    heading.className = "pwa-install__title";
    heading.textContent = "Nissomarket на главном экране";

    const copy = document.createElement("p");
    copy.className = "pwa-install__copy";
    copy.textContent = "Открывайте магазин в одно касание.";

    const action = document.createElement("button");
    action.type = "button";
    action.className = "pwa-install__action";
    action.setAttribute("data-pwa-install-action", "");

    const close = document.createElement("button");
    close.type = "button";
    close.className = "pwa-install__close";
    close.setAttribute("aria-label", "Скрыть предложение установки");
    close.textContent = "×";

    const instructions = document.createElement("div");
    instructions.className = "pwa-install__instructions";
    instructions.hidden = true;
    instructions.setAttribute("data-pwa-ios-instructions", "");
    instructions.innerHTML =
      '<p>В Safari нажмите <strong>«Поделиться»</strong>, затем <strong>«На экран „Домой“»</strong>.</p>' +
      '<p>После этого Nissomarket откроется как приложение.</p>';

    const row = document.createElement("div");
    row.className = "pwa-install__row";
    row.append(heading, close);
    panel.append(row, copy, action, instructions);
    document.body.appendChild(panel);

    action.addEventListener("click", async () => {
      if (isSafariOnIos()) {
        instructions.hidden = !instructions.hidden;
        action.textContent = instructions.hidden ? "Как установить" : "Скрыть инструкцию";
        return;
      }
      if (!deferredInstallPrompt) return;
      const promptEvent = deferredInstallPrompt;
      deferredInstallPrompt = null;
      hideInstallPanel();
      try {
        await promptEvent.prompt();
        await promptEvent.userChoice;
      } catch {
        /* browser may reject if the prompt was already used */
      }
    });

    close.addEventListener("click", dismissInstall);
    installPanel = panel;

    if (isSafariOnIos()) {
      action.textContent = "Как установить";
      showInstallPanel();
    } else if (deferredInstallPrompt) {
      action.textContent = "Установить";
      showInstallPanel();
    }
  }

  function showInstallPanel() {
    if (!installPanel || isStandalone()) return;
    installPanel.hidden = false;
  }

  function hideInstallPanel() {
    if (!installPanel) return;
    installPanel.hidden = true;
  }

  function checkoutActive() {
    const cart = document.querySelector("[data-cart-drawer]");
    const checkout = document.querySelector("[data-checkout-modal]");
    return Boolean(
      (cart && cart.getAttribute("aria-hidden") === "false") ||
      (checkout && checkout.getAttribute("aria-hidden") === "false")
    );
  }

  function buildUpdatePanel(registration) {
    updateRegistration = registration;
    if (updatePanel) {
      updatePanel.hidden = false;
      return;
    }

    const panel = document.createElement("aside");
    panel.className = "pwa-update";
    panel.hidden = false;
    panel.setAttribute("data-pwa-update", "");
    panel.setAttribute("role", "status");
    panel.setAttribute("aria-live", "polite");

    const title = document.createElement("p");
    title.className = "pwa-update__title";
    title.textContent = "Доступно обновление Nissomarket";

    const copy = document.createElement("p");
    copy.className = "pwa-update__copy";
    copy.textContent = "Обновите страницу, когда закончите оформление заказа.";

    const action = document.createElement("button");
    action.type = "button";
    action.className = "pwa-update__action";
    action.textContent = "Обновить";

    const status = document.createElement("p");
    status.className = "pwa-update__status";
    status.hidden = true;

    const close = document.createElement("button");
    close.type = "button";
    close.className = "pwa-update__close";
    close.setAttribute("aria-label", "Напомнить об обновлении позже");
    close.textContent = "Позже";
    close.addEventListener("click", function () {
      if (updatePanel) updatePanel.hidden = true;
    });

    action.addEventListener("click", function () {
      if (checkoutActive()) {
        status.textContent = "Сначала завершите оформление заказа.";
        status.hidden = false;
        return;
      }
      reloadRequested = true;
      if (updateRegistration && updateRegistration.waiting) {
        updateRegistration.waiting.postMessage({ type: "SKIP_WAITING" });
      } else {
        window.location.reload();
      }
    });

    const row = document.createElement("div");
    row.className = "pwa-update__row";
    row.append(title, close);
    panel.append(row, copy, action, status);
    document.body.appendChild(panel);
    updatePanel = panel;
  }

  function showUpdate(registration) {
    if (!("serviceWorker" in navigator) || !navigator.serviceWorker.controller) return;
    buildUpdatePanel(registration);
  }

  function registerServiceWorker() {
    if (!("serviceWorker" in navigator)) return;
    const isLocal = location.hostname === "localhost" ||
      location.hostname === "127.0.0.1" ||
      location.hostname === "::1" ||
      location.hostname.endsWith(".localhost");
    if (location.protocol !== "https:" && !isLocal) return;

    navigator.serviceWorker.register("/sw.js", { scope: "/" }).then(function (registration) {
      updateRegistration = registration;
      if (registration.waiting && navigator.serviceWorker.controller) {
        showUpdate(registration);
      }
      registration.addEventListener("updatefound", function () {
        const worker = registration.installing;
        if (!worker) return;
        worker.addEventListener("statechange", function () {
          if (worker.state === "installed" && navigator.serviceWorker.controller) {
            showUpdate(registration);
          }
        });
      });
    }).catch(function () {
      /* PWA must not break the storefront if registration is unavailable. */
    });

    navigator.serviceWorker.addEventListener("controllerchange", function () {
      if (reloadRequested) window.location.reload();
    });
  }

  applyDisplayMode();
  if (typeof standaloneQuery.addEventListener === "function") {
    standaloneQuery.addEventListener("change", applyDisplayMode);
  } else if (typeof standaloneQuery.addListener === "function") {
    standaloneQuery.addListener(applyDisplayMode);
  }

  window.addEventListener("beforeinstallprompt", function (event) {
    event.preventDefault();
    deferredInstallPrompt = event;
    buildInstallPanel();
    showInstallPanel();
    if (installPanel) {
      const action = installPanel.querySelector("[data-pwa-install-action]");
      if (action) action.textContent = "Установить";
    }
  });

  window.addEventListener("appinstalled", function () {
    deferredInstallPrompt = null;
    try { window.localStorage.setItem(INSTALL_DISMISS_KEY, "1"); } catch { /* ignore */ }
    if (installPanel) installPanel.remove();
    installPanel = null;
    applyDisplayMode();
  });

  window.addEventListener("pageshow", buildInstallPanel);
  window.addEventListener("load", function () {
    buildInstallPanel();
    registerServiceWorker();
  });
})();
