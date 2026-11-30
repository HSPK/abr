import test from "node:test";
import assert from "node:assert/strict";
import { createRequest, failureMessage, RequestFailure } from "../../web/src/shared/request.ts";
import { getNetworkProfile, resetNetworkProfileForTests } from "../../web/src/shared/network-profile.ts";

test.beforeEach(() => resetNetworkProfileForTests());
test.afterEach(() => resetNetworkProfileForTests());

const settle = () => new Promise(resolve => setImmediate(resolve));

function fixture() {
  const state = { epoch: 0, authenticated: true, controllers: new Set() };
  return { state, request: createRequest(state) };
}

test("receipt negotiation headers preserve authenticated request defaults and remain request-local", async t => {
  const f = fixture();
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response("{}"));
  await f.request("/api/commands/id", { headers: { "x-abr-receipt-only": "1" } });
  const options = fetch.mock.calls[0].arguments[1];
  assert.equal(options.headers["x-abr-receipt-only"], "1");
  assert.equal(options.credentials, "same-origin");
  assert.equal(options.mode, "same-origin");
  await f.request("/api/sessions");
  assert.equal(fetch.mock.calls[1].arguments[1].headers["x-abr-receipt-only"], undefined);
  assert.equal(f.state.controllers.size, 0);
});

test("HTTP storage failures retain their code instead of becoming network failures", async t => {
  const f = fixture();
  t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({
    error: "Metadata persistence timed out.", code: "storage_unavailable",
  }), { status: 503, headers: { "content-type": "application/json" } }));
  await assert.rejects(f.request("/api/commands", { method: "POST", body: {} }), error => {
    assert.ok(error instanceof RequestFailure);
    assert.equal(error.kind, "http");
    assert.equal(error.status, 503);
    assert.equal(error.code, "storage_unavailable");
    assert.equal(failureMessage(error), "Server storage is busy or unavailable.");
    return true;
  });
  assert.equal(f.state.controllers.size, 0);
});

test("response deadlines remain retryable read failures without claiming the server is unreachable", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture();
  t.mock.method(globalThis, "fetch", (_path, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
  }));
  const pending = f.request("/api/commands", { method: "POST", body: {}, timeoutMs: 100 });
  t.mock.timers.tick(100);
  await assert.rejects(pending, error => {
    assert.equal(error.kind, "network");
    assert.equal(error.code, "request_timeout");
    assert.equal(failureMessage(error), "The request timed out before its response was received.");
    return true;
  });
  assert.equal(f.state.controllers.size, 0);
});

test("an explicit cancellation is not a timeout or a transport failure", async t => {
  const f = fixture(), controller = new AbortController();
  t.mock.method(globalThis, "fetch", (_path, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
  }));
  const pending = f.request("/api/commands/id", { signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, error => error.kind === "cancelled" && error.code === undefined);
  assert.equal(f.state.controllers.size, 0);
});

for (const failure of ["network", 503]) {
  test(`idempotent GET retries a transient ${failure} failure`, async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    t.mock.method(Math, "random", () => 0.5);
    const f = fixture();
    let attempts = 0;
    t.mock.method(globalThis, "fetch", async () => {
      if (++attempts === 1) {
        if (failure === "network") throw new TypeError("Network interrupted");
        return new Response("Unavailable", { status: failure });
      }
      return new Response('{"ok":true}');
    });
    const pending = f.request("/api/sessions", { retry: 1 });
    await settle();
    assert.equal(attempts, 1);
    t.mock.timers.tick(249);
    await settle();
    assert.equal(attempts, 1);
    t.mock.timers.tick(1);
    assert.deepEqual(await pending, { ok: true });
    assert.equal(attempts, 2);
    assert.equal(f.state.controllers.size, 0);
  });
}

for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
  test(`${method} never retries an uncertain mutation`, async t => {
    const f = fixture();
    const fetch = t.mock.method(globalThis, "fetch", async () => { throw new TypeError("Network interrupted"); });
    await assert.rejects(f.request("/api/commands", { method, body: {}, retry: 2 }), error => error.kind === "network");
    assert.equal(fetch.mock.callCount(), 1);
    assert.equal(f.state.controllers.size, 0);
  });
}

test("GET never retries storage_unavailable even with a 503 status", async t => {
  const f = fixture();
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response('{"code":"storage_unavailable"}', {
    status: 503, headers: { "content-type": "application/json" },
  }));
  await assert.rejects(f.request("/api/commands/id", { retry: 3 }), error => error.code === "storage_unavailable");
  assert.equal(fetch.mock.callCount(), 1);
});

test("GET retries are capped at three and use exponential jittered delays", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(Math, "random", () => 0);
  const f = fixture();
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw new TypeError("Offline"); });
  const result = assert.rejects(f.request("/api/sessions", { method: "get", retry: 100 }), error => error.kind === "network");
  for (const delay of [188, 375, 750]) {
    await settle();
    t.mock.timers.tick(delay);
  }
  await result;
  assert.equal(fetch.mock.callCount(), 4);
  assert.equal(f.state.controllers.size, 0);
});

test("cancellation interrupts retry backoff immediately", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture(), controller = new AbortController();
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw new TypeError("Offline"); });
  const result = assert.rejects(f.request("/api/sessions", { retry: 2, signal: controller.signal }), error => error.kind === "cancelled");
  await settle();
  controller.abort();
  await result;
  t.mock.timers.tick(5000);
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(f.state.controllers.size, 0);
});

test("an epoch change during backoff never dispatches another GET", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture();
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw new TypeError("Offline"); });
  const result = assert.rejects(f.request("/api/sessions", { retry: 2 }), error => error.kind === "cancelled");
  await settle();
  f.state.epoch++;
  t.mock.timers.tick(500);
  await result;
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(f.state.controllers.size, 0);
});

for (const [status, kind] of [[401, "auth"], [403, "http"], [500, "http"], [200, "protocol"]]) {
  test(`GET does not retry ${kind} responses with status ${status}`, async t => {
    const f = fixture();
    const fetch = t.mock.method(globalThis, "fetch", async () => new Response("Not JSON", { status }));
    await assert.rejects(f.request("/api/sessions", { retry: 2 }), error => error.kind === kind);
    assert.equal(fetch.mock.callCount(), 1);
  });
}

test("default deadlines adapt after timeouts while explicit deadlines remain exact", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture();
  t.mock.method(globalThis, "fetch", (_path, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
  }));
  for (const timeout of [15000, 25000, 125]) {
    const pending = f.request("/api/sessions", timeout === 125 ? { timeoutMs: timeout } : {});
    const result = assert.rejects(pending, error => error.code === "request_timeout");
    const controller = [...f.state.controllers][0];
    t.mock.timers.tick(timeout - 1);
    await settle();
    assert.equal(controller.signal.aborted, false);
    assert.equal(f.state.controllers.size, 1);
    t.mock.timers.tick(1);
    await result;
    assert.equal(getNetworkProfile().constrained, true);
  }
  t.mock.method(globalThis, "fetch", async () => new Response("{}"));
  await f.request("/api/sessions");
  assert.equal(getNetworkProfile().constrained, true);
  await f.request("/api/sessions");
  assert.equal(getNetworkProfile().constrained, false);
});
