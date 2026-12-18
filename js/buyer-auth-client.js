/* Nissomarket buyer account HTTP client.
   Session cookies are HttpOnly and read only by the browser/server.
   The readable CSRF cookie is forwarded as the existing buyer header.
   No token, OTP, password or CSRF value is stored in Web Storage. */
(function () {
  "use strict";

  const BUYER_CSRF_COOKIE = "nissomarket_customer_csrf";
  const BUYER_CSRF_HEADER = "X-Customer-CSRF-Token";

  function readCookie(name) {
    try {
      const prefix = name + "=";
      const part = document.cookie.split(";").map((item) => item.trim()).find((item) => item.startsWith(prefix));
      return part ? decodeURIComponent(part.slice(prefix.length)) : "";
    } catch {
      return "";
    }
  }

  function csrfHeaders() {
    const token = readCookie(BUYER_CSRF_COOKIE);
    return token ? { [BUYER_CSRF_HEADER]: token } : {};
  }

  async function request(path, { method = "GET", body, csrf = false } = {}) {
    const headers = { Accept: "application/json" };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (csrf) Object.assign(headers, csrfHeaders());
    let response;
    try {
      response = await fetch(path, {
        method,
        credentials: "same-origin",
        headers,
        cache: "no-store",
        body: body === undefined ? undefined : JSON.stringify(body)
      });
    } catch {
      const error = new Error("NETWORK_UNAVAILABLE");
      error.status = 0;
      throw error;
    }
    let payload = null;
    const text = await response.text();
    if (text) {
      try { payload = JSON.parse(text); } catch { payload = null; }
    }
    if (!response.ok) {
      const error = new Error(payload && typeof payload.error === "string" ? payload.error : "REQUEST_FAILED");
      error.status = response.status;
      error.code = payload && payload.code;
      throw error;
    }
    return payload || {};
  }

  const api = {
    me: () => request("/api/customer-auth/me"),
    login: (phone, password) => request("/api/customer-auth/login", {
      method: "POST",
      body: { phone, password }
    }),
    registerStart: (phone) => request("/api/customer-auth/register/start", {
      method: "POST",
      body: { phone }
    }),
    registerVerify: (challengeId, code) => request("/api/customer-auth/register/verify", {
      method: "POST",
      body: { challengeId, code }
    }),
    registerComplete: ({ ticket, password, name, consents }) => request("/api/customer-auth/register/complete", {
      method: "POST",
      body: { ticket, password, name, consents }
    }),
    recoveryStart: (phone) => request("/api/customer-auth/recovery/start", {
      method: "POST",
      body: { phone }
    }),
    recoveryVerify: (challengeId, code) => request("/api/customer-auth/recovery/verify", {
      method: "POST",
      body: { challengeId, code }
    }),
    recoveryComplete: ({ ticket, password }) => request("/api/customer-auth/recovery/complete", {
      method: "POST",
      body: { ticket, password }
    }),
    logout: () => request("/api/customer-auth/logout", { method: "POST", csrf: true }),
    getProfile: () => request("/api/customer-account/profile"),
    updateProfile: (displayName) => request("/api/customer-account/profile", {
      method: "PATCH",
      csrf: true,
      body: { displayName }
    }),
    listOrders: (limit = 20, offset = 0) => request(
      "/api/customer-account/orders?limit=" + encodeURIComponent(limit) + "&offset=" + encodeURIComponent(offset)
    ),
    getOrder: (id) => request("/api/customer-account/orders/" + encodeURIComponent(id)),
    listAddresses: () => request("/api/customer-account/addresses"),
    createAddress: (address) => request("/api/customer-account/addresses", {
      method: "POST",
      csrf: true,
      body: address
    }),
    updateAddress: (id, address) => request("/api/customer-account/addresses/" + encodeURIComponent(id), {
      method: "PATCH",
      csrf: true,
      body: address
    }),
    deleteAddress: (id) => request("/api/customer-account/addresses/" + encodeURIComponent(id), {
      method: "DELETE",
      csrf: true
    }),
    setDefaultAddress: (id) => request("/api/customer-account/addresses/" + encodeURIComponent(id) + "/default", {
      method: "POST",
      csrf: true
    })
  };

  window.NissoBuyer = { api, readCookie, csrfHeaders };
})();
