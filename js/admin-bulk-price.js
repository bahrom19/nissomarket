/* Nissomarket — pure bulk price calculations for the admin product list. */
(function () {
  "use strict";

  const MODES = new Set(["fixed", "percent"]);
  const DIRECTIONS = new Set(["increase", "decrease"]);

  function validateSettings(settings) {
    const value = settings || {};
    const amount = Number(value.amount);
    return MODES.has(value.mode) &&
      DIRECTIONS.has(value.direction) &&
      Number.isFinite(amount) &&
      amount > 0;
  }

  function calculateNewPrice(currentPrice, settings) {
    if (!validateSettings(settings)) return null;
    const current = Number(currentPrice);
    if (!Number.isFinite(current) || current <= 0) return null;
    const amount = Number(settings.amount);
    const sign = settings.direction === "increase" ? 1 : -1;
    const raw = settings.mode === "percent"
      ? current * (1 + sign * amount / 100)
      : current + sign * amount;
    const next = Math.round(raw);
    return Number.isFinite(next) && next > 0 ? next : null;
  }

  function evaluateProducts(products, settings) {
    const list = Array.isArray(products) ? products : [];
    const valid = [];
    const skipped = [];
    const settingsError = !validateSettings(settings);

    list.forEach((product) => {
      if (!product) return;
      const currentPrice = Number(product.price);
      const newPrice = calculateNewPrice(currentPrice, settings);
      if (settingsError || newPrice === null) {
        skipped.push({
          product,
          currentPrice,
          newPrice,
          reason: settingsError ? "invalid_settings" : "invalid_price"
        });
        return;
      }
      const rawOldPrice = product.oldPrice;
      const oldPrice = rawOldPrice === null || rawOldPrice === undefined || rawOldPrice === ""
        ? null
        : Number(rawOldPrice);
      if (oldPrice !== null && Number.isFinite(oldPrice) && oldPrice < newPrice) {
        skipped.push({
          product,
          currentPrice,
          newPrice,
          oldPrice,
          reason: "old_price_conflict"
        });
        return;
      }
      valid.push({
        product,
        currentPrice,
        newPrice,
        delta: newPrice - (Number.isFinite(currentPrice) ? currentPrice : 0)
      });
    });

    return {
      total: list.length,
      valid,
      skipped,
      settingsError
    };
  }

  window.NissoBulkPrice = {
    validateSettings,
    calculateNewPrice,
    evaluateProducts
  };
})();
