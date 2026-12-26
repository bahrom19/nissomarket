"use strict";

/*
 * Wait for the product-detail page to finish hydrating the expected product.
 * The [data-pdp] shell itself is visible during loading, so visibility alone is
 * not a readiness signal.
 */
async function waitForPdp(page, expectedId) {
  await page.waitForFunction((id) => {
    const root = document.querySelector("[data-pdp]");
    return Boolean(
      root &&
      root.dataset.state === "product" &&
      new URL(location.href).searchParams.get("id") === id
    );
  }, expectedId, { timeout: 30000 });
}

module.exports = { waitForPdp };
