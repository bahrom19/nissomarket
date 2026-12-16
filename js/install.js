/* ============================================================
   Nissomarket — install landing
   iOS/Android install states, safe prompt, UTM preservation.
   ============================================================ */
(function () {
  "use strict";

  const $ = (selector, root) => (root || document).querySelector(selector);
  const $$ = (selector, root) => Array.from((root || document).querySelectorAll(selector));
  const TRACKING_KEYS = ["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term"];
  const STORAGE_KEY = "nissomarket_utm_v1";
  const standaloneQuery = window.matchMedia("(display-mode: standalone)");

  let deferredPrompt = null;
  let installedFlag = false;
  let utm = {};

  function readStoredUtm() {
    try {
      const raw = window.sessionStorage.getItem(STORAGE_KEY);
      const parsed = raw ? JSON.parse(raw) : null;
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  }

  function captureUtm() {
    const params = new URLSearchParams(window.location.search);
    const current = {};
    TRACKING_KEYS.forEach((key) => {
      const value = params.get(key);
      if (value) current[key] = value;
    });
    utm = Object.keys(current).length ? current : readStoredUtm();
    if (!Object.keys(utm).length) return;
    try {
      window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(utm));
    } catch {
      /* storage may be unavailable */
    }
  }

  function catalogHref() {
    const url = new URL("catalog.html", window.location.href);
    TRACKING_KEYS.forEach((key) => {
      if (utm[key]) url.searchParams.set(key, utm[key]);
    });
    return url.pathname + url.search;
  }

  function applyUtm() {
    $$("[data-catalog-link]").forEach((link) => {
      link.setAttribute("href", catalogHref());
    });
  }

  function isIos() {
    const ua = navigator.userAgent || "";
    return /iPad|iPhone|iPod/.test(ua) ||
      (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  }

  function isAndroid() {
    return /Android/i.test(navigator.userAgent || "");
  }

  function isInAppBrowser() {
    return /FBAN|FBAV|Instagram|Line|WhatsApp|Twitter|Snapchat|Pinterest|MicroMessenger/i.test(navigator.userAgent || "");
  }

  function isSafari() {
    const ua = navigator.userAgent || "";
    return /Safari/.test(ua) && !/CriOS|FxiOS|EdgiOS|OPiOS|GSA|DuckDuckGo|FBAN|FBAV|Instagram|Line|WhatsApp/i.test(ua);
  }

  function isStandalone() {
    return installedFlag || standaloneQuery.matches || window.navigator.standalone === true;
  }

  function setText(selector, text) {
    const element = $(selector);
    if (element) element.textContent = text;
  }

  function showOnly(blockSelector) {
    $$("[data-install-installed], [data-install-ios], [data-install-android], [data-install-unknown]").forEach((block) => {
      block.hidden = block !== $(blockSelector);
    });
  }

  function setAndroidButtons(visible) {
    $$("[data-install-android-button]").forEach((button) => {
      button.hidden = !visible;
    });
  }

  function showIosGuideLink(visible) {
    const link = $("[data-ios-guide-link]");
    if (link) link.hidden = !visible;
  }

  function setStatus(state) {
    const labels = {
      installed: "Приложение уже установлено",
      "ios-safari": "iPhone · Safari",
      "ios-other": "iPhone · другой браузер",
      "android-installable": "Android · установка доступна",
      "android-manual": "Android · добавление на главный экран",
      unknown: "Открыто в браузере"
    };
    setText("[data-install-status]", labels[state] || labels.unknown);
  }

  function render() {
    const installed = isStandalone();
    const ios = isIos();
    const android = isAndroid();
    const inApp = isInAppBrowser();
    const safari = isSafari();

    setAndroidButtons(false);
    showIosGuideLink(false);

    if (installed) {
      setStatus("installed");
      setText("[data-install-eyebrow]", "Установлено");
      setText("[data-install-title]", "Nissomarket уже на телефоне");
      setText("[data-install-copy]", "Откройте каталог и продолжайте покупки — устанавливать ничего не нужно.");
      showOnly("[data-install-installed]");
      return;
    }

    if (ios) {
      showOnly("[data-install-ios]");
      const safariBlock = $("[data-ios-safari]");
      const otherBlock = $("[data-ios-other]");
      if (safari && !inApp) {
        setStatus("ios-safari");
        setText("[data-install-eyebrow]", "Установка для iPhone");
        setText("[data-install-title]", "Добавьте Nissomarket на экран «Домой»");
        setText("[data-install-copy]", "В Safari это займёт несколько секунд — магазин будет открываться как приложение.");
        if (safariBlock) safariBlock.hidden = false;
        if (otherBlock) otherBlock.hidden = true;
        showIosGuideLink(true);
      } else {
        setStatus("ios-other");
        setText("[data-install-eyebrow]", "Установка для iPhone");
        setText("[data-install-title]", "Откройте страницу в Safari");
        setText("[data-install-copy]", "На iPhone установка выполняется через Safari. Откройте адрес страницы в Safari и добавьте её на экран «Домой».");
        if (safariBlock) safariBlock.hidden = true;
        if (otherBlock) otherBlock.hidden = false;
      }
      return;
    }

    if (android) {
      showOnly("[data-install-android]");
      if (deferredPrompt) {
        setStatus("android-installable");
        setText("[data-install-eyebrow]", "Установка для Android");
        setText("[data-install-title]", "Установите Nissomarket");
        setText("[data-install-copy]", "Нажмите кнопку — браузер покажет системное окно установки.");
        const prompt = $("[data-android-prompt]");
        const manual = $("[data-android-manual]");
        if (prompt) prompt.hidden = false;
        if (manual) manual.hidden = true;
        setAndroidButtons(true);
      } else {
        setStatus("android-manual");
        setText("[data-install-eyebrow]", "Установка для Android");
        setText("[data-install-title]", "Добавьте сайт на главный экран");
        setText("[data-install-copy]", "Системная установка в этом браузере недоступна. Добавьте Nissomarket вручную через меню.");
        const prompt = $("[data-android-prompt]");
        const manual = $("[data-android-manual]");
        if (prompt) prompt.hidden = true;
        if (manual) manual.hidden = false;
      }
      return;
    }

    setStatus("unknown");
    setText("[data-install-eyebrow]", "Nissomarket");
    setText("[data-install-title]", "Откройте Nissomarket в браузере телефона");
    setText("[data-install-copy]", "Установка доступна на iPhone в Safari и на Android в Chrome. Каталог работает в любом современном браузере.");
    showOnly("[data-install-unknown]");
  }

  async function promptInstall() {
    if (!deferredPrompt) return;
    const event = deferredPrompt;
    deferredPrompt = null;
    try {
      await event.prompt();
      const choice = await event.userChoice;
      if (choice && choice.outcome === "accepted") {
        installedFlag = true;
        setStatus("installed");
        render();
      } else {
        setText("[data-install-status]", "Установка отменена — можно повторить позже");
        render();
      }
    } catch {
      setText("[data-install-status]", "Не удалось открыть установку. Добавьте сайт через меню браузера");
      render();
    }
  }

  window.addEventListener("beforeinstallprompt", (event) => {
    event.preventDefault();
    deferredPrompt = event;
    render();
  });

  window.addEventListener("appinstalled", () => {
    deferredPrompt = null;
    installedFlag = true;
    setStatus("installed");
    render();
  });

  if (typeof standaloneQuery.addEventListener === "function") {
    standaloneQuery.addEventListener("change", render);
  } else if (typeof standaloneQuery.addListener === "function") {
    standaloneQuery.addListener(render);
  }

  window.addEventListener("pageshow", render);

  $$("[data-install-android-button]").forEach((button) => {
    button.addEventListener("click", promptInstall);
  });

  const guideLink = $("[data-ios-guide-link]");
  if (guideLink) {
    guideLink.addEventListener("click", (event) => {
      const guide = $("#install-guide");
      if (!guide) return;
      event.preventDefault();
      guide.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  }

  captureUtm();
  applyUtm();
  render();

  if ("serviceWorker" in navigator &&
      (window.location.protocol === "https:" ||
       ["localhost", "127.0.0.1", "::1"].includes(window.location.hostname))) {
    navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch(() => {
      /* installation page must remain usable without SW */
    });
  }
})();
