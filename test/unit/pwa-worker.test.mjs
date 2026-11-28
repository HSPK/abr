import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { MessageChannel } from "node:worker_threads";

async function fixture(fetchResponse = async () => { throw new TypeError("Offline"); }) {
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
    fetch: fetchResponse,
  });
  async function message(data) {
    const jobs = [];
    handlers.message({ data, source: client, ports: [{ postMessage: value => replies.push(value) }], waitUntil: promise => jobs.push(promise) });
    await Promise.all(jobs);
  }
  return { handlers, worker, notifications, replies, opened, received, message };
}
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
