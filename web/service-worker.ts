export {};
declare const self: ServiceWorkerGlobalScope;
const worker = self;
const STATIC_CACHE = "abr-static-v1";
interface Target { sessionId: string; generation: string }
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object";
function target(value: unknown): value is Target {
  return object(value) && typeof value.sessionId === "string" && value.sessionId.length > 0 && value.sessionId.length <= 512 &&
    typeof value.generation === "string" && value.generation.length > 0 && value.generation.length <= 128;
}
const seen = new Set<string>(), blocked = new Set<string>();
let queue = Promise.resolve(), pending = 0;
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
  if (event.request.method !== "GET" || event.request.mode !== "navigate" || url.origin !== worker.location.origin || url.pathname !== "/") return;
  event.respondWith((async () => {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const response = await fetch(event.request);
        if (![502, 503, 504].includes(response.status)) return response;
        console.warn(`[abr PWA] navigation unavailable: HTTP ${response.status}`);
        await response.body?.cancel();
      } catch (error) {
        if (event.request.signal.aborted) throw error;
        console.warn("[abr PWA] navigation unavailable", error instanceof Error ? error.name : "network error");
      }
      if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 500 * (attempt + 1)));
    }
    return new Response(
      '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="5"><title>abr — Connecting</title>' +
      '<style>body{font:16px system-ui;margin:12vh auto;max-width:32rem;padding:24px;color-scheme:light dark}a{color:inherit}</style>' +
      '<h1>Connecting to abr</h1><p role="status">Server unavailable. Retrying automatically.</p><p>Conversations are not cached offline.</p><a href="/">Retry now</a>',
      { status: 503, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store",
        "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
        "referrer-policy": "no-referrer", "x-content-type-options": "nosniff" } },
    );
  })());
});
worker.addEventListener("message", event => {
  const data: unknown = event.data, source = event.source;
  if (!object(data) || !source || !("url" in source)) return;
  const url = new URL(source.url);
  if (url.origin !== worker.location.origin || url.pathname !== "/" || typeof data.scope !== "string" || !/^[a-f0-9]{64}$/.test(data.scope)) return;
  const scope = data.scope, reply = (value: object) => event.ports[0]?.postMessage(value);
  if (data.type === "abr.activate") { blocked.delete(scope); reply({ ok: true }); return; }
  if (data.type === "abr.clear-notifications") {
    blocked.add(scope);
    while (blocked.size > 128) blocked.delete(blocked.values().next().value!);
    event.waitUntil(worker.registration.getNotifications().then(notifications => {
      for (const notification of notifications) if (object(notification.data) && notification.data.scope === scope) notification.close();
      reply({ ok: true });
    }).catch(error => { console.error("[abr PWA] notification cleanup failed", error); reply({ ok: false }); }));
    return;
  }
  if (data.type !== "abr.notify" || !target(data.target) || typeof data.key !== "string" || data.key.length > 1024 ||
      typeof data.title !== "string" || data.title.length > 160) { reply({ ok: false }); return; }
  if (pending >= 128) { reply({ ok: false }); return; }
  const input = { target: { sessionId: data.target.sessionId, generation: data.target.generation }, title: data.title, key: data.key, scope };
  pending++;
  const job = queue.then(async () => {
    const key = `${scope}:${input.key}`;
    if (blocked.has(scope) || seen.has(key)) { reply({ ok: true }); return; }
    const tag = `abr-finish:${JSON.stringify([input.target.sessionId, input.target.generation])}`;
    const previous = await worker.registration.getNotifications({ tag });
    if (blocked.has(scope) || previous.some(notification => object(notification.data) && notification.data.key === key)) {
      reply({ ok: true }); return;
    }
    const options: NotificationOptions & { renotify: boolean } = {
      body: input.title, icon: "/assets/abr-app-192.png", badge: "/assets/abr-app-192.png",
      tag, renotify: true, data: { ...input.target, key, scope },
    };
    await worker.registration.showNotification("abr · Finished working", options);
    seen.add(key);
    while (seen.size > 512) seen.delete(seen.values().next().value!);
    if (blocked.has(scope)) for (const notification of await worker.registration.getNotifications({ tag })) notification.close();
    reply({ ok: true });
  }).catch(error => { console.error("[abr PWA] notification failed", error); reply({ ok: false }); })
    .finally(() => { pending--; });
  queue = job; event.waitUntil(job);
});
worker.addEventListener("notificationclick", event => {
  const data: unknown = event.notification.data;
  event.notification.close();
  if (!target(data)) return;
  event.waitUntil((async () => {
    const url = new URL("/", worker.location.origin);
    url.hash = new URLSearchParams({ session: data.sessionId, generation: data.generation }).toString();
    const clients = (await worker.clients.matchAll({ type: "window", includeUncontrolled: true }))
      .filter(client => new URL(client.url).origin === url.origin && new URL(client.url).pathname === "/");
    const client = clients.find(client => client.focused) ?? clients[0];
    if (client) {
      try { await client.focus(); }
      catch (error) {
        console.warn("[abr PWA] could not focus existing window", error);
        await worker.clients.openWindow(url.href); return;
      }
      const acknowledged = await new Promise<boolean>(resolve => {
        const channel = new MessageChannel();
        const finish = (value: boolean) => { clearTimeout(timer); channel.port1.close(); resolve(value); };
        const timer = setTimeout(() => finish(false), 1500);
        channel.port1.onmessage = () => finish(true);
        client.postMessage({ type: "abr.open-session", target: data }, [channel.port2]);
      });
      // Do not reload an unresponsive client that may still hold unsaved image drafts.
      if (!acknowledged) await worker.clients.openWindow(url.href);
    } else await worker.clients.openWindow(url.href);
  })().catch(error => console.error("[abr PWA] notification navigation failed", error)));
});
