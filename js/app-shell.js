/* ============================================================
   PWA Phase 0 — search-first header synchronization.
   The existing catalog search remains the source of truth.
   No API, no Service Worker, no install prompt.
   ============================================================ */
(function () {
  "use strict";

  const globalSearch = document.querySelector("[data-global-search]");
  const catalogSearch = document.querySelector("[data-search]");
  const headerSearch = document.querySelector("[data-header-search]");
  const toggle = document.querySelector("[data-toggle-global-search]");
  const openers = Array.from(document.querySelectorAll("[data-open-global-search]"));
  const clear = document.querySelector("[data-global-search-clear]");
  const form = document.querySelector("[data-global-search-form]");
  const catalog = document.querySelector("#catalog");

  if (!globalSearch || !headerSearch) return;

  let syncing = false;

  function updateClear() {
    if (clear) clear.hidden = !globalSearch.value;
  }

  function setCatalogValue(value) {
    if (!catalogSearch) return;
    if (catalogSearch.value === value) return;
    catalogSearch.value = value;
    catalogSearch.dispatchEvent(new Event("input", { bubbles: true }));
  }

  function setGlobalValue(value) {
    if (globalSearch.value === value) return;
    globalSearch.value = value;
    updateClear();
  }

  globalSearch.addEventListener("input", () => {
    if (syncing) return;
    syncing = true;
    setCatalogValue(globalSearch.value);
    updateClear();
    syncing = false;
  });

  if (catalogSearch) {
    catalogSearch.addEventListener("input", () => {
      if (syncing) return;
      syncing = true;
      setGlobalValue(catalogSearch.value);
      syncing = false;
    });
  }

  const catalogClear = document.querySelector("[data-search-clear]");
  const resetFilters = document.querySelector("[data-reset-filters]");

  function clearAll() {
    syncing = true;
    globalSearch.value = "";
    if (catalogSearch) {
      catalogSearch.value = "";
      catalogSearch.dispatchEvent(new Event("input", { bubbles: true }));
    }
    syncing = false;
    updateClear();
  }

  if (catalogClear) catalogClear.addEventListener("click", clearAll);
  if (resetFilters) resetFilters.addEventListener("click", clearAll);

  if (clear) {
    clear.addEventListener("click", () => {
      clearAll();
      globalSearch.focus();
    });
  }

  function openSearch() {
    if (headerSearch.classList.contains("is-open")) {
      globalSearch.focus();
      return;
    }
    headerSearch.classList.add("is-open");
    if (toggle) toggle.setAttribute("aria-expanded", "true");
    window.setTimeout(() => globalSearch.focus(), 40);
  }

  function closeSearch(restoreFocus) {
    if (!headerSearch.classList.contains("is-open")) return;
    headerSearch.classList.remove("is-open");
    if (toggle) {
      toggle.setAttribute("aria-expanded", "false");
      if (restoreFocus) toggle.focus();
    }
  }

  if (toggle) {
    toggle.addEventListener("click", () => {
      if (headerSearch.classList.contains("is-open")) closeSearch(true);
      else openSearch();
    });
  }

  openers.forEach((opener) => opener.addEventListener("click", openSearch));

  if (form) {
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const value = globalSearch.value.trim();
      if (catalogSearch) {
        setCatalogValue(value);
        closeSearch(false);
        const target = document.querySelector(".catalog-toolbar") || document.querySelector("[data-products-grid]") || catalog;
        window.setTimeout(() => {
          catalogSearch.focus({ preventScroll: true });
          target?.scrollIntoView({ behavior: "smooth", block: "start" });
        }, 60);
      } else {
        window.location.href = "catalog.html" + (value ? "?q=" + encodeURIComponent(value) : "");
      }
    });
  }

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && headerSearch.classList.contains("is-open")) {
      closeSearch(true);
    }
  });

  updateClear();
})();
