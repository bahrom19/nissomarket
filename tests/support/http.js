"use strict";

class CookieJar {
  constructor() {
    this.cookies = new Map();
    this.lastSetCookies = [];
  }

  store(setCookies) {
    if (setCookies && setCookies.length) this.lastSetCookies = setCookies;
    for (const raw of this.lastSetCookies) {
      const first = raw.split(";")[0];
      const index = first.indexOf("=");
      if (index > 0) this.cookies.set(first.slice(0, index), first.slice(index + 1));
    }
  }

  header() {
    return Array.from(this.cookies.entries()).map(([k, v]) => `${k}=${v}`).join("; ");
  }

  get(name) {
    return this.cookies.get(name) || "";
  }

  decoded(name) {
    const value = this.get(name);
    try { return decodeURIComponent(value); } catch { return value; }
  }

  clear() {
    this.cookies.clear();
    this.lastSetCookies = [];
  }
}

class TestHttpClient {
  constructor(baseUrl) {
    this.baseUrl = baseUrl.replace(/\/$/, "");
    this.jar = new CookieJar();
  }

  async request(pathname, { method = "GET", body, headers = {}, withCookies = true, includeOrigin = true, cartContract = true } = {}) {
    const finalHeaders = { Accept: "application/json" };
    if (cartContract && (pathname === "/api/cart" || pathname.startsWith("/api/cart/"))) {
      finalHeaders["X-Cart-Contract-Version"] = "2";
    }
    const hasExplicitOrigin = Object.keys(headers).some((name) => name.toLowerCase() === "origin");
    if (includeOrigin && method !== "GET" && method !== "HEAD" && !hasExplicitOrigin) {
      finalHeaders.Origin = this.baseUrl;
    }
    Object.assign(finalHeaders, headers);
    if (body !== undefined && typeof body !== "string") {
      finalHeaders["Content-Type"] = finalHeaders["Content-Type"] || "application/json";
    }
    if (withCookies) {
      const cookie = this.jar.header();
      if (cookie) finalHeaders.Cookie = cookie;
    }
    const response = await fetch(this.baseUrl + pathname, {
      method,
      headers: finalHeaders,
      body: body === undefined ? undefined : (typeof body === "string" ? body : JSON.stringify(body)),
      redirect: "manual"
    });
    this.jar.store(response.headers.getSetCookie ? response.headers.getSetCookie() : []);
    let parsed = null;
    const text = await response.text();
    try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
    return { response, status: response.status, body: parsed, text, headers: response.headers, setCookies: this.jar.lastSetCookies };
  }

  async login(login, password) {
    return this.request("/api/admin/login", { method: "POST", body: { login, password } });
  }

  csrfHeaders() {
    const token = this.jar.decoded("nissomarket_csrf");
    return token ? { "X-CSRF-Token": token } : {};
  }

  customerCsrfHeaders() {
    const token = this.jar.decoded("nissomarket_customer_csrf");
    return token ? { "X-Customer-CSRF-Token": token } : {};
  }
}

module.exports = { TestHttpClient, CookieJar };
