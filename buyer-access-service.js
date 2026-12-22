"use strict";

const BUYER_ACCESS_MODES = Object.freeze(["guest", "authenticated"]);
const BUYER_ACCESS_MODE_SET = new Set(BUYER_ACCESS_MODES);

function normalizeBuyerAccessMode(value) {
  const mode = String(value == null ? "" : value).trim().toLowerCase();
  return BUYER_ACCESS_MODE_SET.has(mode) ? mode : null;
}

function passwordAuthReady(customerAuthService) {
  return Boolean(
    customerAuthService &&
    customerAuthService.pool &&
    typeof customerAuthService.rateLimitSecret === "string" &&
    customerAuthService.rateLimitSecret.length >= 32
  );
}

function accessState({ configuredMode, customerAuthService } = {}) {
  const mode = normalizeBuyerAccessMode(configuredMode) || "guest";
  const ready = passwordAuthReady(customerAuthService);
  const effectiveMode = mode === "authenticated" && ready ? "authenticated" : "guest";
  return {
    mode,
    effectiveMode,
    passwordAuthReady: ready,
    loginEnabled: effectiveMode === "authenticated",
    otpEnabled: Boolean(customerAuthService && customerAuthService.provider && customerAuthService.provider.enabled),
    registrationEnabled: Boolean(customerAuthService && customerAuthService.registrationEnabled),
    recoveryEnabled: Boolean(customerAuthService && customerAuthService.recoveryEnabled)
  };
}

async function getBuyerAccessState({ auth, storeId, customerAuthService }) {
  const result = await auth.query(
    "SELECT buyer_access_mode FROM public.stores WHERE id=$1",
    [storeId]
  );
  return accessState({
    configuredMode: result.rows[0] ? result.rows[0].buyer_access_mode : "guest",
    customerAuthService
  });
}

async function setBuyerAccessMode({
  auth,
  storeId,
  actorId,
  mode,
  requestId = null,
  ip = null,
  userAgent = null
}) {
  const normalized = normalizeBuyerAccessMode(mode);
  if (!normalized) {
    throw Object.assign(new Error("INVALID_ACCESS_MODE"), { status: 400, code: "INVALID_ACCESS_MODE" });
  }
  const result = await auth.query(
    `SELECT public.app_set_buyer_access_mode(
       $1, $2, $3, $4, $5::inet, $6
     ) AS result`,
    [storeId, actorId, normalized, requestId, ip, userAgent]
  );
  return result.rows[0] ? result.rows[0].result : null;
}


async function getCheckoutState({ auth, storeId }) {
  const result = await auth.query(
    "SELECT settings FROM public.stores WHERE id=$1",
    [storeId]
  );
  const settings = result.rows[0] && result.rows[0].settings;
  return {
    checkoutEnabled: !(settings && settings.checkout_enabled === false)
  };
}

function checkoutMaintenanceError() {
  return Object.assign(
    new Error("Механизм приостановки заказов ещё не установлен"),
    { status: 503, code: "CHECKOUT_MAINTENANCE_MIGRATION_REQUIRED" }
  );
}

async function setCheckoutEnabled({
  auth,
  storeId,
  actorId,
  enabled,
  requestId = null
}) {
  if (typeof enabled !== "boolean") {
    throw Object.assign(new Error("Некорректное значение настройки"), {
      status: 400,
      code: "INVALID_CHECKOUT_ENABLED"
    });
  }
  try {
    const result = await auth.query(
      `SELECT public.app_set_store_checkout_enabled(
         $1, $2, $3, $4
       ) AS result`,
      [storeId, actorId, enabled, requestId]
    );
    return result.rows[0] ? result.rows[0].result : null;
  } catch (error) {
    if (
      error.code === "42883" ||
      (error.code === "42501" && /app_set_store_checkout_enabled/i.test(error.message || ""))
    ) {
      throw checkoutMaintenanceError();
    }
    throw error;
  }
}

module.exports = {
  BUYER_ACCESS_MODES,
  normalizeBuyerAccessMode,
  passwordAuthReady,
  accessState,
  getBuyerAccessState,
  setBuyerAccessMode,
  getCheckoutState,
  setCheckoutEnabled
};
