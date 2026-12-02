// Bump CACHE whenever this file changes so phones drop their old copies.
const CACHE = "kage-v10";
const ASSETS = ["/", "/index.html", "/style.css", "/app.js", "/logo.png", "/manifest.json"];

self.addEventListener("install", event => {
  event.waitUntil(
    caches.open(CACHE).then(cache => cache.addAll(ASSETS)).catch(() => {}).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", event => {
  event.waitUntil(
    caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim())
  );
});

// Network first for everything, so customers always get the latest shop
// code, prices and stock. The cache is only used when the phone is offline.
// API calls are never cached.
self.addEventListener("fetch", event => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || url.pathname.startsWith("/api/")) return;
  event.respondWith(
    fetch(request)
      .then(response => {
        if (response.ok && ASSETS.includes(url.pathname)) {
          const copy = response.clone();
          caches.open(CACHE).then(cache => cache.put(url.pathname, copy)).catch(() => {});
        }
        return response;
      })
      .catch(() => caches.match(url.pathname).then(cached => cached || caches.match(request)))
  );
});
