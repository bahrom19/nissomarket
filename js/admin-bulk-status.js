/* Nissomarket — pure bulk product status transition rules. */
(function () {
  "use strict";

  const ACTIONS = {
    activate: { target: "active", allowed: ["draft"] },
    draft: { target: "draft", allowed: ["active"] },
    archive: { target: "archived", allowed: ["active", "draft"] },
    "restore-active": { target: "active", allowed: ["archived"] },
    "restore-draft": { target: "draft", allowed: ["archived"] }
  };

  function skipReason(action, currentStatus, targetStatus) {
    if (action === "restore-active" || action === "restore-draft") {
      if (currentStatus === "archived") return null;
      return currentStatus === targetStatus ? "already_target" : "not_archived";
    }
    if (currentStatus === targetStatus) return "already_target";
    if ((action === "activate" || action === "draft") && currentStatus === "archived") {
      return "requires_restore";
    }
    return "invalid_transition";
  }

  function evaluateProducts(products, action) {
    const list = Array.isArray(products) ? products : [];
    const definition = ACTIONS[action];
    if (!definition) {
      return {
        total: list.length,
        action: action || null,
        target: null,
        valid: [],
        skipped: [],
        settingsError: true
      };
    }
    const valid = [];
    const skipped = [];
    list.forEach((product) => {
      if (!product) return;
      const currentStatus = product.status;
      if (definition.allowed.includes(currentStatus)) {
        valid.push({ product, currentStatus, newStatus: definition.target });
        return;
      }
      skipped.push({
        product,
        currentStatus,
        newStatus: definition.target,
        reason: skipReason(action, currentStatus, definition.target)
      });
    });
    return {
      total: list.length,
      action,
      target: definition.target,
      valid,
      skipped,
      settingsError: false
    };
  }

  window.NissoBulkStatus = {
    actions: ACTIONS,
    evaluateProducts
  };
})();
