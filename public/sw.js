const CACHE_NAME = "suncheck-shell-v7";
const BASE_PATH = new URL(self.registration.scope).pathname;
const assetUrl = (path) => `${BASE_PATH}${path.replace(/^\/+/, "")}`;
const SW_PATH = assetUrl("sw.js");
const HASHED_ASSETS_PREFIX = assetUrl("assets/");
const SHELL_ASSETS = [
  BASE_PATH,
  assetUrl("manifest.webmanifest"),
  assetUrl("icons/suncheck-icon.svg"),
  assetUrl("icons/icon-192.png"),
  assetUrl("icons/icon-512.png")
];

function isCacheableResponse(response) {
  return Boolean(response && response.status === 200 && response.type === "basic");
}

function safeCachePut(cache, request, response) {
  return cache.put(request, response).catch(() => undefined);
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(SHELL_ASSETS))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;

  if (request.method !== "GET") {
    return;
  }

  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }

  // Weather and geocoding APIs live on other origins: let the browser fetch them directly
  // so the service worker can never serve or break live data.
  if (url.origin !== self.location.origin) {
    return;
  }

  // Never serve the service worker script itself from cache.
  if (url.pathname === SW_PATH) {
    return;
  }

  // Network-first for HTML navigations: keeps the offline shell aligned with the latest deployed bundles.
  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (isCacheableResponse(response)) {
            const copy = response.clone();
            event.waitUntil(caches.open(CACHE_NAME).then((cache) => safeCachePut(cache, BASE_PATH, copy)));
            return response;
          }
          if (response.status >= 500) {
            return caches.match(BASE_PATH).then((cached) => cached || response);
          }
          return response;
        })
        .catch(() =>
          caches.match(BASE_PATH).then(
            (cached) =>
              cached ||
              new Response("Offline", {
                status: 503,
                statusText: "Service Unavailable",
                headers: { "Content-Type": "text/plain; charset=utf-8" }
              })
          )
        )
    );
    return;
  }

  // Immutable content-hashed build assets: cache-first for fastest startup.
  if (url.pathname.startsWith(HASHED_ASSETS_PREFIX)) {
    event.respondWith(
      caches.match(request).then((cached) => {
        if (cached) return cached;
        return fetch(request).then((response) => {
          if (isCacheableResponse(response)) {
            const copy = response.clone();
            event.waitUntil(caches.open(CACHE_NAME).then((cache) => safeCachePut(cache, request, copy)));
          }
          return response;
        });
      })
    );
    return;
  }

  // Unhashed same-origin assets (manifest, icons): stale-while-revalidate.
  event.respondWith(
    caches.match(request).then((cached) => {
      const networkFetch = fetch(request).then((response) => {
        if (isCacheableResponse(response)) {
          const copy = response.clone();
          event.waitUntil(caches.open(CACHE_NAME).then((cache) => safeCachePut(cache, request, copy)));
        }
        return response;
      });
      if (cached) {
        event.waitUntil(networkFetch.catch(() => undefined));
        return cached;
      }
      return networkFetch;
    })
  );
});
