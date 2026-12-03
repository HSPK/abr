import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { MessageChannel } from "node:worker_threads";

async function fixture(fetchResponse = async () => { throw new TypeError("Offline"); }, cacheStorage) {
  const handlers = {}, notifications = [], replies = [], opened = [], received = [];
  const client = { url: "https://abr.example/", focused: true, focus: async () => {},
    postMessage: (data, ports) => { received.push(data); ports[0].postMessage({ ok: true }); ports[0].close(); },
    navigate: async () => assert.fail("A ready client must not reload") };
  const worker = {
    location: { origin: "https://abr.example" }, addEventListener: (type, handler) => { handlers[type] = handler; },
    skipWaiting: async () => {},
    clients: { claim: async () => {}, matchAll: async () => [client], openWindow: async url => opened.push(url) },
    registration: {
      getNotifications: async ({ tag } = {}) => notifications.filter(notification => !notification.closed && (!tag || notification.tag === tag)),
      showNotification: async (title, options) => {
        notifications.push({ title, ...options, close() { this.closed = true; } });
      },
    },
  };
  vm.runInNewContext(await readFile(new URL("../../dist/web/sw.js", import.meta.url), "utf8"), {
    self: worker, URL, URLSearchParams, Response, MessageChannel, setTimeout, clearTimeout, console,
    fetch: fetchResponse, ...(cacheStorage ? { caches: cacheStorage } : {}),
  });
  async function message(data) {
    const jobs = [];
    handlers.message({ data, source: client, ports: [{ postMessage: value => replies.push(value) }], waitUntil: promise => jobs.push(promise) });
    await Promise.all(jobs);
  }
  return { handlers, worker, notifications, replies, opened, received, message };
}

function memoryCaches() {
  const stores = new Map();
  const key = request => typeof request === "string" ? request : request.url;
  return {
    keys: async () => [...stores.keys()],
    delete: async name => stores.delete(name),
    open: async name => {
      if (!stores.has(name)) stores.set(name, new Map());
      const entries = stores.get(name);
      return {
        match: async request => entries.get(key(request))?.clone(),
        put: async (request, response) => { entries.set(key(request), response.clone()); },
        keys: async () => [...entries.keys()].map(url => ({ url })),
        delete: async request => entries.delete(key(request)),
      };
    },
  };
}

function assetResponse(text, headers = {}, status = 200, type = "basic") {
  return Object.defineProperty(new Response(text, { status, headers }), "type", { value: type });
}

function staticFetch(f, path, options) {
  const jobs = [];
  let response;
  f.handlers.fetch({
    request: new Request(new URL(path, "https://abr.example"), options),
    respondWith: promise => { response = promise; }, waitUntil: promise => jobs.push(promise),
  });
  return { response, jobs };
}

test("PWA public assets return cached bytes immediately and revalidate in the background", { timeout: 5000 }, async () => {
  const caches = memoryCaches();
  let network = async request => assetResponse(`initial ${request.url}`);
  const f = await fixture(request => network(request), caches);
  for (const path of ["/assets/app.js?build=123", "/fonts/plex-sans-400.woff2"]) {
    const url = new URL(path, "https://abr.example").href;
    network = async request => assetResponse(`initial ${request.url}`);
    const initial = staticFetch(f, path);
    assert.equal(await (await initial.response).text(), `initial ${url}`);
    const cache = await caches.open("abr-static-v1");
    assert.equal(await (await cache.match(url)).text(), `initial ${url}`);

    let release;
    network = () => new Promise(resolve => { release = resolve; });
    const stale = staticFetch(f, path);
    assert.equal(await (await stale.response).text(), `initial ${url}`);
    assert.equal(stale.jobs.length, 1);
    release(assetResponse(`updated ${url}`));
    await Promise.all(stale.jobs);

    network = async () => { throw new TypeError("Offline"); };
    const refreshed = staticFetch(f, path);
    assert.equal(await (await refreshed.response).text(), `updated ${url}`);
    assert.equal(refreshed.jobs.length, 1);
    await Promise.all(refreshed.jobs);
  }
});

test("unversioned scripts and styles return the current deployment on the first online read", async () => {
  const caches = memoryCaches(), cache = await caches.open("abr-static-v1");
  let online = true;
  const f = await fixture(async () => {
    if (!online) throw new TypeError("Offline");
    return assetResponse("New deployment");
  }, caches);
  for (const path of ["/assets/source-view.js", "/assets/terminal-surface.css"]) {
    await cache.put(`https://abr.example${path}`, assetResponse("Previous deployment"));
    online = true;
    assert.equal(await (await staticFetch(f, path).response).text(), "New deployment");
    online = false;
    assert.equal(await (await staticFetch(f, path).response).text(), "New deployment");
  }
});

test("PWA static caching excludes private routes, mutations and non-public responses", async () => {
  const caches = memoryCaches();
  let network = async () => assert.fail("Only public static GET requests may be fetched");
  const f = await fixture(request => network(request), caches);
  for (const path of ["/api/sessions", "/bridge/browser", "/local-report/example", "/sw.js",
    "/terminal-surface", "/file-preview-surface", "https://other.example/assets/app.js"]) {
    assert.equal(staticFetch(f, path).response, undefined, path);
  }
  assert.equal(staticFetch(f, "/assets/app.js", { method: "POST" }).response, undefined);
  assert.equal(staticFetch(f, "/fonts/plex-sans-400.woff2", { method: "HEAD" }).response, undefined);
  assert.equal(staticFetch(await fixture(), "/assets/app.js").response, undefined);

  for (const [headers, status, type] of [
    [{ "cache-control": "no-store" }, 200, "basic"],
    [{ "cache-control": "public, No-Store" }, 200, "basic"],
    [{ "cache-control": "Private, max-age=600" }, 200, "basic"],
    [{}, 503, "basic"], [{}, 206, "basic"], [{}, 200, "opaque"],
  ]) {
    let attempts = 0;
    network = async () => { attempts++; return assetResponse("Network only", headers, status, type); };
    for (let index = 0; index < 2; index++) {
      const request = staticFetch(f, "/assets/app.js");
      assert.equal((await request.response).status, status);
      assert.equal(request.jobs.length, 0);
    }
    assert.equal(attempts, 2);
    assert.equal((await (await caches.open("abr-static-v1")).keys()).length, 0);
  }
  network = async () => assetResponse("Manifest", { "cache-control": "no-store" });
  await staticFetch(f, "/manifest.webmanifest").response;
  assert.equal((await (await caches.open("abr-static-v1")).keys()).length, 0);
});

test("PWA static cache prunes oldest entries and tolerates unavailable storage", async () => {
  const caches = memoryCaches(), cache = await caches.open("abr-static-v1");
  for (let index = 0; index < 128; index++) {
    await cache.put(`https://abr.example/assets/${index}.js`, assetResponse("Old asset"));
  }
  const f = await fixture(async () => assetResponse("New icon"), caches);
  assert.equal(await (await staticFetch(f, "/favicon.ico").response).text(), "New icon");
  assert.equal((await cache.keys()).length, 128);
  assert.equal(await cache.match("https://abr.example/assets/0.js"), undefined);
  const unavailable = await fixture(async () => assetResponse("Network asset"), {
    open: async () => { throw new Error("Storage unavailable"); },
  });
  assert.equal(await (await staticFetch(unavailable, "/assets/app.js").response).text(), "Network asset");
});

test("PWA activation removes only older abr static caches while claiming clients", async () => {
  const caches = memoryCaches();
  for (const name of ["abr-static-v0", "abr-static-old", "abr-static-v1", "other-cache"]) await caches.open(name);
  const f = await fixture(undefined, caches), jobs = [];
  let claimed = false;
  f.worker.clients.claim = async () => { claimed = true; };
  f.handlers.activate({ waitUntil: promise => jobs.push(promise) });
  await Promise.all(jobs);
  assert.equal(claimed, true);
  assert.deepEqual(await caches.keys(), ["abr-static-v1", "other-cache"]);
});

test("PWA worker deduplicates one completion, permits later completions and clears signed-out notifications", async () => {
  const f = await fixture(), scope = "a".repeat(64), target = { sessionId: "session", generation: "one" };
  const data = { type: "abr.notify", scope, target, key: "completion-one", title: "Session title" };
  await Promise.all([f.message(data), f.message(data)]);
  assert.equal(f.notifications.length, 1);
  await f.message({ ...data, key: "completion-two" });
  assert.equal(f.notifications.length, 2);
  const jobs = [];
  f.handlers.notificationclick({ notification: f.notifications[1], waitUntil: promise => jobs.push(promise) });
  await Promise.all(jobs);
  assert.equal(f.received[0].type, "abr.open-session");
  assert.equal(f.received[0].target.sessionId, "session");
  await f.message({ type: "abr.clear-notifications", scope });
  assert.ok(f.notifications.every(notification => notification.closed));
  await f.message({ ...data, key: "after-signout" });
  assert.equal(f.notifications.length, 2);
});
test("PWA only supplies a public offline document and never intercepts authenticated API reads", async () => {
  const f = await fixture();
  let response;
  f.handlers.fetch({ request: { url: "https://abr.example/api/sessions", mode: "cors" }, respondWith: () => assert.fail("API must remain network-only") });
  f.handlers.fetch({ request: { url: "https://abr.example/", method: "POST", mode: "navigate" }, respondWith: () => assert.fail("Mutations must not be retried") });
  f.handlers.fetch({ request: { url: "https://abr.example/", method: "GET", mode: "navigate", signal: new AbortController().signal }, respondWith: promise => { response = promise; } });
  const offline = await response;
  assert.equal(offline.status, 503);
  assert.equal(offline.headers.get("cache-control"), "no-store");
  const html = await offline.text();
  assert.match(html, /Conversations are not cached offline/);
  assert.match(html, /http-equiv="refresh" content="5"/);
  assert.match(html, /Retrying automatically/);
});
for (const first of ["network", "proxy"]) test(`PWA automatically recovers a transient ${first} navigation failure without a Retry click`, async () => {
  let attempts = 0;
  const f = await fixture(async () => {
    if (++attempts === 1) {
      if (first === "network") throw new TypeError("Transient mobile network failure");
      return new Response("Proxy unavailable", { status: 503 });
    }
    return new Response("Ready public application shell");
  });
  let response;
  f.handlers.fetch({ request: { url: "https://abr.example/", method: "GET", mode: "navigate", signal: new AbortController().signal },
    respondWith: promise => { response = promise; } });
  const ready = await response;
  assert.equal(ready.status, 200);
  assert.equal(await ready.text(), "Ready public application shell");
  assert.equal(attempts, 2);
});
test("PWA does not retry a cancelled navigation or hide an authorization response", async () => {
  const controller = new AbortController();
  controller.abort();
  let attempts = 0, response;
  const f = await fixture(async () => { attempts++; throw new DOMException("Cancelled", "AbortError"); });
  f.handlers.fetch({ request: { url: "https://abr.example/", method: "GET", mode: "navigate", signal: controller.signal },
    respondWith: promise => { response = promise; } });
  await assert.rejects(response, { name: "AbortError" });
  assert.equal(attempts, 1);
  const denied = await fixture(async () => new Response("Denied", { status: 403 }));
  denied.handlers.fetch({ request: { url: "https://abr.example/", method: "GET", mode: "navigate", signal: new AbortController().signal },
    respondWith: promise => { response = promise; } });
  assert.equal((await response).status, 403);
});
test("PWA fixes activate immediately without navigating existing clients", async () => {
  const f = await fixture(), steps = [], jobs = [];
  f.worker.skipWaiting = async () => { steps.push("install"); };
  f.worker.clients.claim = async () => { steps.push("activate"); };
  f.handlers.install({ waitUntil: promise => jobs.push(promise) });
  await Promise.all(jobs);
  f.handlers.activate({ waitUntil: promise => jobs.push(promise) });
  await Promise.all(jobs);
  assert.deepEqual(steps, ["install", "activate"]);
  assert.deepEqual(f.opened, []);
});
