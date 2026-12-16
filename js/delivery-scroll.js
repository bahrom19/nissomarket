/* Recovery for a stale body scroll lock on delivery/anchor navigation.
   This file is intentionally not part of the Service Worker precache. */
(function () {
  "use strict";

  const OVERLAY_SELECTOR = ".modal.is-open, [data-cart-drawer].is-open, [data-mobile-menu].is-open";

  function unlockWhenNoOverlay() {
    if (!document.querySelector(OVERLAY_SELECTOR)) {
      document.body.classList.remove("has-dialog");
    }
  }

  window.addEventListener("pageshow", unlockWhenNoOverlay);
  window.addEventListener("hashchange", unlockWhenNoOverlay);
  document.addEventListener("visibilitychange", function () {
    if (!document.hidden) unlockWhenNoOverlay();
  });
})();
