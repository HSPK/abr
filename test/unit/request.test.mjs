import test from "node:test";
import assert from "node:assert/strict";
import { createRequest, failureMessage, RequestFailure } from "../../web/src/shared/request.ts";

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
