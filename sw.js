/* Nissomarket service worker — public static shell only. */
"use strict";

const CACHE_PREFIX = "nissomarket-static-";
const CACHE_VERSION = "v40";
const CACHE_NAME = CACHE_PREFIX + CACHE_VERSION;
const OFFLINE_URL = "/offline.html";

/* Only public shell files. Private account/auth pages are not precached. */
const PRECACHE = [
  "/offline.html",
  "/favorites.html",
  "/css/styles.css",
  "/css/pwa.css",
  "/css/catalog.css",
  "/css/favorites.css",
  "/css/product.css",
  "/css/install.css",
  "/js/config.js",
  "/js/product-translations.js",
  "/js/i18n.js",
  "/js/products.js",
  "/js/favorites-store.js",
  "/js/favorites-ui.js",
  "/js/favorites-page.js",
  "/js/app.js",
  "/js/product-page.js",
  "/js/search.js",
  "/js/order-store.js",
  "/js/catalog.js",
  "/js/pwa.js",
  "/js/app-shell.js",
  "/js/server-cart.js",
  "/js/install.js",
  "/js/orders.js",
  "/manifest.webmanifest",
  "/assets/icons/apple-touch-icon-180.png",
  "/assets/icons/favicon-32.png",
  "/assets/icons/icon-192.png",
  "/assets/icons/icon-512.png",
  "/assets/icons/maskable-192.png",
  "/assets/icons/maskable-512.png",
  "/assets/img/logo.png",
  "/assets/img/hero.jpg",
  "/assets/fonts/inter-cyrillic-ext.woff2",
  "/assets/fonts/inter-cyrillic.woff2",
  "/assets/fonts/inter-latin-ext.woff2",
  "/assets/fonts/inter-latin.woff2"
];

const STATIC_PATHS = new Set([
  "/offline.html",
  "/favorites.html",
  "/css/styles.css",
  "/css/pwa.css",
  "/css/catalog.css",
  "/css/favorites.css",
  "/css/product.css",
  "/css/install.css",
  "/js/config.js",
  "/js/product-translations.js",
  "/js/i18n.js",
  "/js/products.js",
  "/js/favorites-store.js",
  "/js/favorites-ui.js",
  "/js/favorites-page.js",
  "/js/app.js",
  "/js/product-page.js",
  "/js/search.js",
  "/js/order-store.js",
  "/js/catalog.js",
  "/js/pwa.js",
  "/js/app-shell.js",
  "/js/install.js",
  "/js/server-cart.js",
  "/js/orders.js",
  "/manifest.webmanifest"
]);

function isPrivatePath(pathname) {
  return pathname.startsWith("/api/") ||
    pathname === "/api" ||
    pathname.startsWith("/admin") ||
    pathname.startsWith("/auth") ||
    pathname === "/login.html" ||
    pathname === "/register.html" ||
    pathname === "/recovery.html" ||
    pathname === "/account.html" ||
    pathname === "/addresses.html" ||
    pathname === "/order.html" ||
    pathname === "/profile.html" ||
    pathname === "/orders.html";
}

function isCacheableStatic(pathname) {
  return STATIC_PATHS.has(pathname) ||
    pathname.startsWith("/assets/icons/") ||
    pathname.startsWith("/assets/fonts/") ||
    pathname.startsWith("/assets/img/");
}

async function offlineResponse() {
  const offline = await caches.match(OFFLINE_URL);
  if (offline) return offline;
  return new Response(
    "<!doctype html><meta charset=\"utf-8\"><title>Нет подключения</title><h1>Нет подключения</h1><p>Проверьте интернет и обновите страницу.</p>",
    { status: 503, headers: { "Content-Type": "text/html; charset=utf-8" } }
  );
}

async function networkFirstNavigation(request) {
  try {
    const response = await fetch(request);
    if (response.ok) return response;
    if (response.status >= 500) {
      const cached = await caches.match(request, { ignoreSearch: true });
      return cached || offlineResponse();
    }
    return response;
  } catch {
    const cached = await caches.match(request, { ignoreSearch: true });
    return cached || offlineResponse();
  }
}

async function cacheFirstStatic(request) {
  const cached = await caches.match(request, { ignoreSearch: true });
  if (cached) return cached;
  try {
    const response = await fetch(request);
    if (response && response.ok) {
      const cache = await caches.open(CACHE_NAME);
      cache.put(request, response.clone());
    }
    return response;
  } catch {
    return new Response("Нет подключения", {
      status: 503,
      headers: { "Content-Type": "text/plain; charset=utf-8" }
    });
  }
}

self.addEventListener("install", function (event) {
  event.waitUntil(
    caches.open(CACHE_NAME).then(function (cache) {
      return cache.addAll(PRECACHE);
    }).then(function () {
      /* Activate immediately so an open v39 tab cannot keep using the old
         variantless cart frontend after the new worker has been installed. */
      return self.skipWaiting();
    })
  );
});

self.addEventListener("activate", function (event) {
  event.waitUntil((async function () {
    const oldKeys = (await caches.keys()).filter(function (key) {
      return key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME;
    });

    await Promise.all(oldKeys.map(function (key) {
      return caches.delete(key);
    }));
    await self.clients.claim();

    if (oldKeys.length === 0) return;

    /* This activation replaces an older frontend cache. Reload its open
       windows once so pages already running the old JS switch to the new
       variant-aware shell. Activation runs once per worker version, which
       makes this navigation bounded; unrelated caches are never touched. */
    const windows = await self.clients.matchAll({
      type: "window",
      includeUncontrolled: true
    });
    windows.forEach(function (client) {
      if (typeof client.navigate !== "function") return;
      /* Start the navigation without awaiting its completion. Awaiting it
         inside activate can deadlock until this worker becomes active. */
      Promise.resolve()
        .then(function () { return client.navigate(client.url); })
        .catch(function () { return null; });
    });
  })());
});

self.addEventListener("message", function (event) {
  if (event.data && event.data.type === "SKIP_WAITING") {
    self.skipWaiting();
  }
});

self.addEventListener("fetch", function (event) {
  const request = event.request;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (isPrivatePath(url.pathname)) return;

  if (request.mode === "navigate") {
    event.respondWith(networkFirstNavigation(request));
    return;
  }

  if (isCacheableStatic(url.pathname)) {
    event.respondWith(cacheFirstStatic(request));
  }
});
