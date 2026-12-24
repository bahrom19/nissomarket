"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");

const {
  normalizeBuyerAccessMode,
  passwordAuthReady,
  accessState,
  getCheckoutState
} = require("../../buyer-access-service");

test("buyer access mode accepts only guest and authenticated", () => {
  assert.equal(normalizeBuyerAccessMode("guest"), "guest");
  assert.equal(normalizeBuyerAccessMode("authenticated"), "authenticated");
  assert.equal(normalizeBuyerAccessMode(" Authenticated "), "authenticated");
  assert.equal(normalizeBuyerAccessMode("admin"), null);
  assert.equal(normalizeBuyerAccessMode(""), null);
  assert.equal(normalizeBuyerAccessMode(null), null);
});

test("password auth readiness requires a customer auth pool and a 32+ character rate-limit secret", () => {
  assert.equal(passwordAuthReady(null), false);
  assert.equal(passwordAuthReady({ pool: {}, rateLimitSecret: "x".repeat(31) }), false);
  assert.equal(passwordAuthReady({ pool: {}, rateLimitSecret: "x".repeat(32) }), true);
  assert.equal(passwordAuthReady({ rateLimitSecret: "x".repeat(64) }), false);
});

test("effective buyer mode falls back to guest when password auth is not ready", () => {
  const ready = { pool: {}, rateLimitSecret: "x".repeat(64), provider: { enabled: false }, registrationEnabled: false, recoveryEnabled: false };
  const guest = accessState({ configuredMode: "guest", customerAuthService: ready });
  assert.equal(guest.mode, "guest");
  assert.equal(guest.effectiveMode, "guest");
  assert.equal(guest.loginEnabled, false);

  const authenticated = accessState({ configuredMode: "authenticated", customerAuthService: ready });
  assert.equal(authenticated.mode, "authenticated");
  assert.equal(authenticated.effectiveMode, "authenticated");
  assert.equal(authenticated.loginEnabled, true);
  assert.equal(authenticated.otpEnabled, false);

  const fallback = accessState({
    configuredMode: "authenticated",
    customerAuthService: { pool: {}, rateLimitSecret: "short", provider: { enabled: false }, registrationEnabled: false, recoveryEnabled: false }
  });
  assert.equal(fallback.mode, "authenticated");
  assert.equal(fallback.effectiveMode, "guest");
  assert.equal(fallback.loginEnabled, false);

  const noService = accessState({ configuredMode: "authenticated", customerAuthService: null });
  assert.equal(noService.mode, "authenticated");
  assert.equal(noService.effectiveMode, "guest");
});

test("checkout state is enabled only when the store setting is the boolean true", async () => {
  async function stateFor(settings) {
    const auth = {
      query: async () => ({ rows: [{ settings }] })
    };
    return getCheckoutState({ auth, storeId: "00000000-0000-0000-0000-000000000001" });
  }

  assert.deepEqual(await stateFor({ checkout_enabled: true }), { checkoutEnabled: true });
  assert.deepEqual(await stateFor({ checkout_enabled: false }), { checkoutEnabled: false });
  assert.deepEqual(await stateFor({}), { checkoutEnabled: false });
  assert.deepEqual(await stateFor({ checkout_enabled: "true" }), { checkoutEnabled: false });
  assert.deepEqual(await stateFor(null), { checkoutEnabled: false });
});
