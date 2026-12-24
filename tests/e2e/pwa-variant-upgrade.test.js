"use strict";

const { before, after, test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright-core");

const { startApp } = require("../support/app-server");
const { openAdminClient } = require("../support/test-db");
const fx = require("../support/fixtures");

const CHROME = process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const REPO_ROOT = path.resolve(__dirname, "../..");
const CART_KEY = "nissomarket_cart_v1";
const CART_REV_KEY = "nissomarket_cart_rev_v1";
const CART_TOKEN_KEY = "nissomarket_cart_token_v1";
const PENDING_KEY = "nissomarket_pending_confirmation_v1";

const V39_SERVICE_WORKER = `
"use strict";

self.addEventListener("install", function (event) {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener("activate", function (event) {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("fetch", function (event) {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || url.pathname.startsWith("/api/")) return;
  if (request.mode === "navigate") {
    event.respondWith(fetch(request));
    return;
  }
  if (url.pathname === "/js/app.js" || url.pathname === "/js/server-cart.js") {
    event.respondWith(caches.match(url.pathname, { ignoreSearch: true }).then(function (cached) {
      return cached || fetch(request);
    }));
  }
});
`;

const V40_SERVICE_WORKER = `
"use strict";

const CACHE_VERSION = "v40";

self.addEventListener("install", function (event) {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener("activate", function (event) {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("fetch", function () {});
`;

const V41_SERVICE_WORKER = `
"use strict";

const CACHE_VERSION = "v41";

self.addEventListener("install", function (event) {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener("activate", function (event) {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("fetch", function () {});
`;

let app;
let admin;
let browser;
let category;
let product;
let alt;
let staleApp;
let staleServerCart;
let currentServerCart;

function localCartLine() {
  return {
    id: product.legacyId,
    variantId: alt.id,
    size: alt.sizeLabel,
    qty: 1,
    unitPriceMinor: alt.priceMinor,
    sizeLabel: alt.sizeLabel,
    unitLabel: alt.unitLabel,
    packageLabel: alt.sizeLabel,
    sku: alt.sku
  };
}

async function waitForStore(page) {
  await page.waitForFunction(() => (
    document.documentElement.dataset.nissoStoreReady === "1" &&
    window.NissoStore && window.NissoStore.isSearchReady()
  ), null, { timeout: 30000 });
}

async function readServerCart(page) {
  return page.evaluate(async () => {
    const token = localStorage.getItem("nissomarket_cart_token_v1");
    if (!token) return [];
    const response = await fetch("/api/cart", { headers: { "X-Cart-Token": token, "X-Cart-Contract-Version": "2" } });
    const data = await response.json();
    return (data.cart && data.cart.items) || [];
  });
}

async function waitForServerVariant(page, variantId) {
  await page.waitForFunction(async (id) => {
    const token = localStorage.getItem("nissomarket_cart_token_v1");
    if (!token) return false;
    const response = await fetch("/api/cart", { headers: { "X-Cart-Token": token, "X-Cart-Contract-Version": "2" } });
    if (!response.ok) return false;
    const data = await response.json();
    return Boolean(data.cart && data.cart.items.some((item) => item.variantId === id));
  }, variantId, { timeout: 20000 });
}

before(async () => {
  admin = await openAdminClient();
  await fx.resetTestFixtures(admin);
  app = await startApp();
  category = await fx.createCategory(admin, "pwa-variant-upgrade");
  product = await fx.createProduct(admin, {
    categoryId: category.id,
    name: "PWA variant upgrade product " + fx.uid("name"),
    priceMinor: 100000
  });
  alt = {
    id: crypto.randomUUID(),
    sku: "PWA-ALT-" + crypto.randomUUID(),
    priceMinor: 150000,
    sizeLabel: "1 л",
    unitLabel: "бутылка"
  };
  await admin.query(
    `INSERT INTO public.product_variants(
       id, store_id, product_id, variant_key, size_label, sku, price_minor,
       compare_at_price_minor, unit_label, is_default, is_active
     ) VALUES ($1,$2,$3,'alt',$4,$5,$6,NULL,$7,false,true)`,
    [alt.id, fx.STORE_ID, product.id, alt.sizeLabel, alt.sku, alt.priceMinor, alt.unitLabel]
  );

  const appSource = fs.readFileSync(path.join(REPO_ROOT, "js/app.js"), "utf8");
  const serverCartSource = fs.readFileSync(path.join(REPO_ROOT, "js/server-cart.js"), "utf8");
  const variantlessServerCart = serverCartSource.replace(
    "body: { productId: line.id, variantId: line.variantId, quantity: Number(line.qty) }",
    "body: { productId: line.id, quantity: Number(line.qty) }"
  );
  assert.notEqual(variantlessServerCart, serverCartSource, "stale fixture must exercise the old cart contract");
  const contractlessServerCart = variantlessServerCart
    .replace('if (isCartPath(path)) headers[CART_CONTRACT_HEADER] = CART_CONTRACT_VERSION;', "")
    .replace('headers: { Accept: "application/json", [CART_CONTRACT_HEADER]: CART_CONTRACT_VERSION }', 'headers: { Accept: "application/json" }');
  assert.notEqual(contractlessServerCart, variantlessServerCart, "stale fixture must not send the new contract header");
  assert.equal(contractlessServerCart.includes("headers[CART_CONTRACT_HEADER]"), false);
  assert.equal(contractlessServerCart.includes("[CART_CONTRACT_HEADER]:"), false);
  staleApp = "window.__NISSO_V39_STALE_FRONTEND__ = true;\n" + appSource;
  staleServerCart = "/* e2e v39 stale server-cart */\n" + contractlessServerCart;
  currentServerCart = serverCartSource;

  browser = await chromium.launch({ headless: true, executablePath: CHROME });
});

after(async () => {
  try {
    if (browser) await browser.close();
    if (app) await app.stop();
  } finally {
    if (admin) await admin.end().catch(() => {});
  }
});

test("v39 stale cart frontend upgrades to v42, clears only its cache and preserves the variant cart", { timeout: 120000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));

  try {
    await context.route("**/sw.js", (route) => route.fulfill({
      status: 200,
      contentType: "application/javascript",
      headers: { "Cache-Control": "no-store" },
      body: V39_SERVICE_WORKER
    }));

    await page.goto(app.base + "/offline.html", { waitUntil: "domcontentloaded" });
    await page.evaluate(async ({ staleAppSource, staleServerCartSource }) => {
      const cache = await caches.open("nissomarket-static-v39");
      await cache.put("/js/app.js", new Response(staleAppSource, {
        headers: { "Content-Type": "application/javascript; charset=utf-8" }
      }));
      await cache.put("/js/server-cart.js", new Response(staleServerCartSource, {
        headers: { "Content-Type": "application/javascript; charset=utf-8" }
      }));
      const unrelated = await caches.open("pwa-upgrade-unrelated-cache");
      await unrelated.put("/pwa-upgrade-unrelated-marker", new Response("keep", {
        headers: { "Content-Type": "text/plain" }
      }));
    }, { staleAppSource: staleApp, staleServerCartSource: staleServerCart });

    await page.evaluate(async () => {
      await navigator.serviceWorker.register("/sw.js", { scope: "/" });
      await navigator.serviceWorker.ready;
    });
    await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller), null, { timeout: 15000 });

    await page.goto(app.base + "/", { waitUntil: "domcontentloaded" });
    await waitForStore(page);

    const before = await page.evaluate(async () => {
      const stale = await caches.open("nissomarket-static-v39");
      const appResponse = await stale.match("/js/app.js");
      const serverCartResponse = await stale.match("/js/server-cart.js");
      return {
        staleApp: window.__NISSO_V39_STALE_FRONTEND__ === true,
        appText: appResponse ? await appResponse.text() : "",
        serverCartText: serverCartResponse ? await serverCartResponse.text() : ""
      };
    });
    assert.equal(before.staleApp, true);
    assert.match(before.appText, /__NISSO_V39_STALE_FRONTEND__/);
    assert.match(before.serverCartText, /productId: line\.id, quantity/);
    assert.doesNotMatch(before.serverCartText, /variantId: line\.variantId/);
    assert.doesNotMatch(before.serverCartText, /headers\[CART_CONTRACT_HEADER\]/);
    assert.doesNotMatch(before.serverCartText, /\[CART_CONTRACT_HEADER\]:/);
    assert.equal(await page.evaluate(() => localStorage.getItem("nissomarket_cart_token_v1")), null);

    const cartLine = localCartLine();
    await page.evaluate(({ cart, cartKey, revisionKey, tokenKey, pendingKey }) => {
      localStorage.setItem(cartKey, JSON.stringify([cart]));
      localStorage.setItem(revisionKey, "0");
      localStorage.removeItem(tokenKey);
      localStorage.removeItem(pendingKey);
    }, {
      cart: cartLine,
      cartKey: CART_KEY,
      revisionKey: CART_REV_KEY,
      tokenKey: CART_TOKEN_KEY,
      pendingKey: PENDING_KEY
    });

    let navigations = 0;
    page.on("framenavigated", (frame) => {
      if (frame === page.mainFrame()) {
        navigations += 1;
      }
    });

    await context.unroute("**/sw.js");
    await page.evaluate(async () => {
      const registration = await navigator.serviceWorker.getRegistration();
      if (!registration) throw new Error("service worker registration is missing");
      await registration.update();
    }).catch(() => {
      /* The activation-driven reload can destroy the evaluate context. */
    });

    await page.waitForFunction(() => (
      window.__NISSO_V39_STALE_FRONTEND__ !== true &&
      document.documentElement.dataset.nissoStoreReady === "1" &&
      window.NissoStore && window.NissoStore.isSearchReady()
    ), null, { timeout: 60000 });

    const afterUpdate = await page.evaluate(async () => {
      const names = await caches.keys();
      const v42 = names.includes("nissomarket-static-v42")
        ? await caches.open("nissomarket-static-v42")
        : null;
      const serverCartResponse = v42 ? await v42.match("/js/server-cart.js") : null;
      const unrelated = names.includes("pwa-upgrade-unrelated-cache")
        ? await caches.open("pwa-upgrade-unrelated-cache")
        : null;
      const unrelatedResponse = unrelated
        ? await unrelated.match("/pwa-upgrade-unrelated-marker")
        : null;
      return {
        names,
        staleMarkerVisible: window.__NISSO_V39_STALE_FRONTEND__ === true,
        newServerCart: serverCartResponse ? await serverCartResponse.text() : "",
        unrelatedMarker: unrelatedResponse ? await unrelatedResponse.text() : "",
        localCart: window.NissoOrderStore.readCart()
      };
    });

    assert.equal(afterUpdate.names.includes("nissomarket-static-v39"), false);
    assert.equal(afterUpdate.names.includes("nissomarket-static-v42"), true);
    assert.equal(afterUpdate.staleMarkerVisible, false);
    assert.match(afterUpdate.newServerCart, /variantId: line\.variantId/);
    assert.match(afterUpdate.newServerCart, /headers\[CART_CONTRACT_HEADER\] = CART_CONTRACT_VERSION/);
    assert.match(afterUpdate.newServerCart, /\[CART_CONTRACT_HEADER\]: CART_CONTRACT_VERSION/);
    assert.equal(afterUpdate.newServerCart, currentServerCart, "v42 must cache the current server-cart.js");
    assert.equal(afterUpdate.names.includes("pwa-upgrade-unrelated-cache"), true);
    assert.equal(afterUpdate.unrelatedMarker, "keep");
    assert.equal(afterUpdate.localCart.some((line) => line.variantId === alt.id), true);
    assert.equal(afterUpdate.localCart.some((line) => line.variantId === product.defaultVariantId), false);

    await page.waitForFunction((variantId) => (
      window.NissoOrderStore.readCart().some((line) => line.variantId === variantId)
    ), alt.id, { timeout: 15000 });
    assert.equal(await page.evaluate(() => localStorage.getItem("nissomarket_cart_token_v1")), null,
      "a reload with a local-only cart must not create a server cart");

    const addRequest = page.waitForRequest((request) => {
      if (request.method() !== "POST" || new URL(request.url()).pathname !== "/api/cart/items") return false;
      let body;
      try { body = request.postDataJSON(); } catch { return false; }
      return Boolean(body && body.variantId === product.defaultVariantId && body.productId === product.legacyId);
    }, { timeout: 20000 });
    await page.evaluate(async ({ id, variantId }) => {
      await window.NissoStore.addToCart(id, null, 1, variantId);
    }, { id: product.legacyId, variantId: product.defaultVariantId });
    const add = await addRequest;
    assert.equal(add.postDataJSON().variantId, product.defaultVariantId);
    assert.equal(add.headers()["x-cart-contract-version"], "2");

    await page.waitForFunction((variantId) => (
      window.NissoOrderStore.readCart().some((line) => line.variantId === variantId)
    ), product.defaultVariantId, { timeout: 15000 });
    await waitForServerVariant(page, product.defaultVariantId);
    await waitForServerVariant(page, alt.id);
    const serverAfterAdd = await readServerCart(page);
    assert.equal(serverAfterAdd.some((item) => item.variantId === alt.id), true,
      "the first add must seed the preserved local variant into the new server cart");
    assert.equal(serverAfterAdd.some((item) => item.variantId === product.defaultVariantId), true);

    const afterAdd = await page.evaluate(() => ({
      localCart: window.NissoOrderStore.readCart(),
      storage: JSON.parse(localStorage.getItem("nissomarket_cart_v1") || "[]")
    }));
    assert.equal(afterAdd.localCart.some((line) => line.variantId === alt.id), true);
    assert.equal(afterAdd.storage.some((line) => line.variantId === alt.id), true);
    assert.equal(afterAdd.localCart.some((line) => line.variantId === product.defaultVariantId), true);

    await page.waitForTimeout(1500);
    assert.ok(navigations >= 1 && navigations <= 2, "upgrade reload must be bounded, not a refresh loop");
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("existing v40 cache upgrades to v42, removes only the old shell cache and precaches current checkout frontend", { timeout: 120000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));

  try {
    assert.match(fs.readFileSync(path.join(REPO_ROOT, "sw.js"), "utf8"), /const CACHE_VERSION = "v42";/);

    await context.route("**/sw.js", (route) => route.fulfill({
      status: 200,
      contentType: "application/javascript",
      headers: { "Cache-Control": "no-store" },
      body: V40_SERVICE_WORKER
    }));

    await page.goto(app.base + "/offline.html", { waitUntil: "domcontentloaded" });
    await page.evaluate(async () => {
      await navigator.serviceWorker.register("/sw.js", { scope: "/" });
      await navigator.serviceWorker.ready;
    });
    await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller), null, { timeout: 15000 });

    await page.evaluate(async () => {
      const old = await caches.open("nissomarket-static-v40");
      await old.put("/js/app.js", new Response("/* e2e v40 stale app */", {
        headers: { "Content-Type": "application/javascript; charset=utf-8" }
      }));
      await old.put("/js/i18n.js", new Response("/* e2e v40 stale i18n */", {
        headers: { "Content-Type": "application/javascript; charset=utf-8" }
      }));
      await old.put("/css/styles.css", new Response("/* e2e v40 stale styles */", {
        headers: { "Content-Type": "text/css; charset=utf-8" }
      }));
      const unrelated = await caches.open("pwa-v42-upgrade-unrelated-cache");
      await unrelated.put("/pwa-v42-upgrade-unrelated-marker", new Response("keep", {
        headers: { "Content-Type": "text/plain" }
      }));
    });

    const before = await page.evaluate(async () => {
      const names = await caches.keys();
      const old = await caches.open("nissomarket-static-v40");
      const appResponse = await old.match("/js/app.js");
      const i18nResponse = await old.match("/js/i18n.js");
      const cssResponse = await old.match("/css/styles.css");
      return {
        names,
        appText: appResponse ? await appResponse.text() : "",
        i18nText: i18nResponse ? await i18nResponse.text() : "",
        cssText: cssResponse ? await cssResponse.text() : ""
      };
    });
    assert.equal(before.names.includes("nissomarket-static-v40"), true);
    assert.equal(before.names.includes("nissomarket-static-v42"), false);
    assert.match(before.appText, /e2e v40 stale app/);
    assert.match(before.i18nText, /e2e v40 stale i18n/);
    assert.match(before.cssText, /e2e v40 stale styles/);

    await context.unroute("**/sw.js");
    await page.evaluate(async () => {
      const registration = await navigator.serviceWorker.getRegistration();
      if (!registration) throw new Error("service worker registration is missing");
      await registration.update();
    }).catch(() => {
      /* The activation-driven reload can destroy the evaluate context. */
    });

    let after = null;
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline) {
      try {
        await page.waitForLoadState("domcontentloaded", { timeout: 1500 });
      } catch (error) {
        /* The activation-driven navigation may still be in progress. */
      }
      try {
        after = await page.evaluate(async () => {
          const names = await caches.keys();
          if (!names.includes("nissomarket-static-v42") || names.includes("nissomarket-static-v40") || names.includes("nissomarket-static-v41")) {
            return { ready: false, names };
          }
          const cache = await caches.open("nissomarket-static-v42");
          const [appResponse, i18nResponse, cssResponse, offlineResponse, serverCartResponse] = await Promise.all([
            cache.match("/js/app.js"),
            cache.match("/js/i18n.js"),
            cache.match("/css/styles.css"),
            cache.match("/offline.html"),
            cache.match("/js/server-cart.js")
          ]);
          const unrelated = names.includes("pwa-v42-upgrade-unrelated-cache")
            ? await caches.open("pwa-v42-upgrade-unrelated-cache")
            : null;
          const unrelatedResponse = unrelated
            ? await unrelated.match("/pwa-v42-upgrade-unrelated-marker")
            : null;
          const registration = await navigator.serviceWorker.getRegistration();
          return {
            ready: Boolean(appResponse && i18nResponse && cssResponse && offlineResponse && serverCartResponse &&
              registration && registration.active && registration.active.state === "activated" &&
              navigator.serviceWorker.controller),
            names,
            appText: appResponse ? await appResponse.text() : "",
            i18nText: i18nResponse ? await i18nResponse.text() : "",
            cssText: cssResponse ? await cssResponse.text() : "",
            serverCartText: serverCartResponse ? await serverCartResponse.text() : "",
            offlineCached: Boolean(offlineResponse),
            unrelatedMarker: unrelatedResponse ? await unrelatedResponse.text() : "",
            controller: Boolean(navigator.serviceWorker.controller),
            activeState: registration && registration.active ? registration.active.state : null
          };
        });
        if (after.ready) break;
      } catch (error) {
        after = null;
      }
      await new Promise((resolve) => setTimeout(resolve, 300));
    }

    assert.ok(after && after.ready, "v42 service worker did not become active with the current shell cache");
    assert.equal(after.names.includes("nissomarket-static-v40"), false);
    assert.equal(after.names.includes("nissomarket-static-v42"), true);
    assert.equal(after.names.includes("pwa-v42-upgrade-unrelated-cache"), true);
    assert.equal(after.unrelatedMarker, "keep");
    assert.equal(after.offlineCached, true);
    assert.equal(after.controller, true);
    assert.equal(after.activeState, "activated");
    assert.match(after.appText, /\/api\/checkout-state/);
    assert.match(after.appText, /checkoutEnabled/);
    assert.match(after.i18nText, /Приём заказов временно приостановлен\. Оформление заказа недоступно — попробуйте позже\./);
    assert.match(after.cssText, /\.checkout-paused-message/);
    assert.equal(after.serverCartText, currentServerCart, "v42 must cache the current lazy server-cart.js");
    assert.doesNotMatch(after.appText, /e2e v40 stale app/);
    assert.doesNotMatch(after.i18nText, /e2e v40 stale i18n/);
    assert.doesNotMatch(after.cssText, /e2e v40 stale styles/);
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});

test("existing v41 cache upgrades to v42, removes only v41 and caches current lazy server-cart.js", { timeout: 120000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));

  try {
    assert.match(fs.readFileSync(path.join(REPO_ROOT, "sw.js"), "utf8"), /const CACHE_VERSION = "v42";/);

    await context.route("**/sw.js", (route) => route.fulfill({
      status: 200,
      contentType: "application/javascript",
      headers: { "Cache-Control": "no-store" },
      body: V41_SERVICE_WORKER
    }));

    await page.goto(app.base + "/offline.html", { waitUntil: "domcontentloaded" });
    await page.evaluate(async () => {
      await navigator.serviceWorker.register("/sw.js", { scope: "/" });
      await navigator.serviceWorker.ready;
    });
    await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller), null, { timeout: 15000 });

    await page.evaluate(async () => {
      const old = await caches.open("nissomarket-static-v41");
      await old.put("/js/app.js", new Response("/* e2e v41 stale app */", {
        headers: { "Content-Type": "application/javascript; charset=utf-8" }
      }));
      await old.put("/js/server-cart.js", new Response("/* e2e v41 stale eager server-cart */", {
        headers: { "Content-Type": "application/javascript; charset=utf-8" }
      }));
      const unrelated = await caches.open("pwa-v42-v41-upgrade-unrelated-cache");
      await unrelated.put("/pwa-v42-v41-upgrade-unrelated-marker", new Response("keep", {
        headers: { "Content-Type": "text/plain" }
      }));
    });

    const before = await page.evaluate(async () => {
      const names = await caches.keys();
      const old = await caches.open("nissomarket-static-v41");
      const appResponse = await old.match("/js/app.js");
      const serverCartResponse = await old.match("/js/server-cart.js");
      return {
        names,
        appText: appResponse ? await appResponse.text() : "",
        serverCartText: serverCartResponse ? await serverCartResponse.text() : ""
      };
    });
    assert.equal(before.names.includes("nissomarket-static-v41"), true);
    assert.equal(before.names.includes("nissomarket-static-v42"), false);
    assert.match(before.appText, /e2e v41 stale app/);
    assert.match(before.serverCartText, /e2e v41 stale eager server-cart/);

    await context.unroute("**/sw.js");
    await page.evaluate(async () => {
      const registration = await navigator.serviceWorker.getRegistration();
      if (!registration) throw new Error("service worker registration is missing");
      await registration.update();
    }).catch(() => {
      /* The activation-driven navigation can destroy the evaluate context. */
    });

    let after = null;
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline) {
      try {
        await page.waitForLoadState("domcontentloaded", { timeout: 1500 });
      } catch (error) {
        /* The activation-driven navigation may still be in progress. */
      }
      try {
        after = await page.evaluate(async () => {
          const names = await caches.keys();
          if (!names.includes("nissomarket-static-v42") || names.includes("nissomarket-static-v41")) {
            return { ready: false, names };
          }
          const cache = await caches.open("nissomarket-static-v42");
          const serverCartResponse = await cache.match("/js/server-cart.js");
          const unrelated = names.includes("pwa-v42-v41-upgrade-unrelated-cache")
            ? await caches.open("pwa-v42-v41-upgrade-unrelated-cache")
            : null;
          const unrelatedResponse = unrelated
            ? await unrelated.match("/pwa-v42-v41-upgrade-unrelated-marker")
            : null;
          const registration = await navigator.serviceWorker.getRegistration();
          return {
            ready: Boolean(serverCartResponse && unrelatedResponse &&
              registration && registration.active && registration.active.state === "activated" &&
              navigator.serviceWorker.controller),
            names,
            serverCartText: serverCartResponse ? await serverCartResponse.text() : "",
            unrelatedMarker: unrelatedResponse ? await unrelatedResponse.text() : "",
            controller: Boolean(navigator.serviceWorker.controller),
            activeState: registration && registration.active ? registration.active.state : null
          };
        });
        if (after.ready) break;
      } catch (error) {
        after = null;
      }
      await new Promise((resolve) => setTimeout(resolve, 300));
    }

    assert.ok(after && after.ready, "v42 service worker did not remove v41 and activate with current assets");
    assert.equal(after.names.includes("nissomarket-static-v41"), false);
    assert.equal(after.names.includes("nissomarket-static-v42"), true);
    assert.equal(after.names.includes("pwa-v42-v41-upgrade-unrelated-cache"), true);
    assert.equal(after.unrelatedMarker, "keep");
    assert.equal(after.controller, true);
    assert.equal(after.activeState, "activated");
    assert.equal(after.serverCartText, currentServerCart, "v42 must cache the current lazy server-cart.js");
    assert.equal(errors.length, 0, errors.join("; "));
  } finally {
    await context.close();
  }
});
