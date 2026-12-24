import { isWorkspacePath } from "../src/shared/workspace-path.js";
declare const self: ServiceWorkerGlobalScope;
const worker = self;
const STATIC_CACHE = "abr-static-v1";
worker.addEventListener("notificationclick", event => {
  event.notification.close();
  const token = event.notification.data?.token;
  if (typeof token !== "string" || !/^[\w-]{8}$/.test(token)) return;
  const path = `/s/${token}`;
  event.waitUntil(worker.clients.matchAll({ type: "window" }).then(clients => {
    const client = clients.find(item => new URL(item.url).pathname === path);
    return client ? client.focus() : worker.clients.openWindow(path);
  }));
});
worker.addEventListener("install", event => event.waitUntil(worker.skipWaiting()));
worker.addEventListener("activate", event => event.waitUntil(Promise.all([
  worker.clients.claim(),
  typeof caches === "undefined" ? Promise.resolve() : caches.keys().then(names => Promise.all(
    names.filter(name => name.startsWith("abr-static-") && name !== STATIC_CACHE).map(name => caches.delete(name)),
  )).catch(() => {}),
])));
worker.addEventListener("fetch", event => {
  const url = new URL(event.request.url);
  if (event.request.method === "GET" && url.origin === worker.location.origin && typeof caches !== "undefined" &&
      (url.pathname.startsWith("/assets/") || url.pathname.startsWith("/fonts/") || url.pathname === "/favicon.ico" || url.pathname === "/manifest.webmanifest")) {
    event.respondWith((async () => {
      const cache = await caches.open(STATIC_CACHE).catch(() => undefined);
      if (!cache) return fetch(event.request);
      const cached = await cache.match(event.request).catch(() => undefined);
      const network = fetch(event.request).then(async response => {
        if (response.ok && response.status === 200 && response.type === "basic" &&
            !/no-store|private/i.test(response.headers.get("cache-control") ?? "")) {
          try {
            await cache.put(event.request, response.clone());
            const keys = await cache.keys();
            await Promise.all(keys.slice(0, Math.max(0, keys.length - 128)).map(key => cache.delete(key)));
          } catch { /* Cache Storage failures must not hide a successful network response. */ }
        }
        return response;
      });
      if (cached) {
        if (/\.(js|css)$/.test(url.pathname) && !url.searchParams.has("build")) return network.catch(() => cached);
        event.waitUntil(network.then(() => {}).catch(() => {}));
        return cached;
      }
      return network;
    })());
    return;
  }
  if (event.request.method !== "GET" || event.request.mode !== "navigate" || url.origin !== worker.location.origin || !isWorkspacePath(url.pathname)) return;
  event.respondWith((async () => {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const response = await fetch(event.request);
        if (![502, 503, 504].includes(response.status)) return response;
        console.warn(`[erga PWA] navigation unavailable: HTTP ${response.status}`);
        await response.body?.cancel();
      } catch (error) {
        if (event.request.signal.aborted) throw error;
        console.warn("[erga PWA] navigation unavailable", error instanceof Error ? error.name : "network error");
      }
      if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 500 * (attempt + 1)));
    }
    return new Response(
      '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="5"><title>erga — Connecting</title>' +
      '<style>body{font:16px system-ui;margin:12vh auto;max-width:32rem;padding:24px;color-scheme:light dark}a{color:inherit}</style>' +
      '<h1>Connecting to erga</h1><p role="status">Server unavailable. Retrying automatically.</p><p>Conversations are not cached offline.</p><a href="">Retry now</a>',
      { status: 503, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store",
        "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
        "referrer-policy": "no-referrer", "x-content-type-options": "nosniff" } },
    );
  })());
});
