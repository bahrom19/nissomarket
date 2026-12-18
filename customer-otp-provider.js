"use strict";

const crypto = require("node:crypto");

class CustomerOtpProviderError extends Error {
  constructor(message = "SMS-провайдер недоступен", code = "CUSTOMER_OTP_PROVIDER_UNAVAILABLE") {
    super(message);
    this.name = "CustomerOtpProviderError";
    this.code = code;
    this.status = 503;
  }
}

class DisabledOtpProvider {
  constructor() {
    this.name = "disabled";
    this.enabled = false;
  }

  async send() {
    throw new CustomerOtpProviderError();
  }
}

/*
 * Local/test-only SMS adapter.
 *
 * It records the generated code only in process memory so tests can observe the
 * delivery. It must never be exposed by an HTTP route and must never log the code.
 * The constructor and factory fail closed outside test mode.
 */
class TestOtpProvider {
  constructor() {
    const allowed = process.env.NODE_ENV === "test" &&
      process.env.CUSTOMER_AUTH_MODE === "test";
    if (!allowed) {
      throw new CustomerOtpProviderError(
        "Test OTP provider is allowed only in local/test mode",
        "CUSTOMER_OTP_TEST_MODE_FORBIDDEN"
      );
    }
    this.name = "test";
    this.enabled = true;
    this.deliveries = new Map();
  }

  async send({ phone, code, purpose, challengeId }) {
    if (!challengeId) throw new CustomerOtpProviderError("OTP challenge id is required");
    this.deliveries.set(challengeId, {
      phone,
      code,
      purpose,
      deliveredAt: new Date().toISOString()
    });
    return {
      provider: this.name,
      messageId: "test-" + crypto.randomUUID()
    };
  }

  // Test-only observation helper. It is intentionally not used by the service.
  peekCode(challengeId) {
    const delivery = this.deliveries.get(challengeId);
    return delivery ? delivery.code : null;
  }

  clear() {
    this.deliveries.clear();
  }
}

function createOtpProviderFromEnv() {
  const mode = String(process.env.CUSTOMER_AUTH_OTP_MODE || "disabled").trim().toLowerCase();
  if (mode === "test" &&
      process.env.NODE_ENV === "test" &&
      process.env.CUSTOMER_AUTH_MODE === "test") {
    return new TestOtpProvider();
  }
  return new DisabledOtpProvider();
}

module.exports = {
  CustomerOtpProviderError,
  DisabledOtpProvider,
  TestOtpProvider,
  createOtpProviderFromEnv
};
