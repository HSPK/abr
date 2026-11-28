import test from "node:test";
import assert from "node:assert/strict";
import { InventoryRequest } from "../../web/src/app/inventory-request.ts";
import { RequestFailure } from "../../web/src/shared/request.ts";

function fixture() {
  const state = { epoch: 0, authenticated: false, manualRefresh: "" }, requests = [], refresh = [], revalidations = [];
  const inventory = new InventoryRequest(state, (path, options) => new Promise((resolve, reject) => {
    requests.push({ path, options, resolve, reject });
    options.signal.addEventListener("abort", () => reject(new RequestFailure("cancelled")), { once: true });
  }), () => refresh.push(state.manualRefresh), () => revalidations.push(true));
  return { state, requests, refresh, revalidations, inventory, signal: new AbortController().signal };
}

test("cookie-authenticated inventory preparation is consumed once after authentication", async () => {
  const f = fixture();
  f.inventory.prepare();
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0].path, "/api/sessions");
  assert.equal(f.requests[0].options.authorized, false);
  const data = { sessions: [{ id: "one" }], machines: [] };
  f.requests[0].resolve(data);
  f.state.authenticated = true;
  assert.equal(await f.inventory.read(0, f.signal), data);
  assert.equal(f.requests.length, 1);
  f.state.manualRefresh = "queued";
  const refreshed = f.inventory.read(0, f.signal);
  assert.equal(f.requests.length, 2);
  assert.equal(f.requests[1].options.authorized, undefined);
  assert.equal(f.state.manualRefresh, "active");
  f.requests[1].resolve({ sessions: [], machines: [] });
  await refreshed;
  assert.deepEqual(f.refresh, ["active", ""]);
});

test("failed preparation remains an explicit failure, not empty success or an automatic request", async () => {
  const f = fixture(), error = new RequestFailure("http", 503);
  f.inventory.prepare();
  f.requests[0].reject(error);
  await Promise.resolve();
  f.state.authenticated = true;
  await assert.rejects(f.inventory.read(0, f.signal), value => value === error);
  assert.equal(f.requests.length, 1);
});

test("unverified, cancelled and obsolete reads cannot publish a prepared response", async () => {
  for (const reason of ["unverified", "cancelled", "epoch"]) {
    const f = fixture(), controller = new AbortController();
    f.inventory.prepare();
    if (reason !== "unverified") f.state.authenticated = true;
    const pending = f.inventory.read(0, controller.signal);
    if (reason === "cancelled") controller.abort();
    if (reason === "epoch") f.state.epoch++;
    f.requests[0].resolve({ sessions: [{ id: "stale" }] });
    await assert.rejects(pending, error => error.kind === "cancelled");
    assert.equal(f.requests.length, 1);
  }
});

test("discarding an older authentication attempt does not cancel the new attempt", async () => {
  const f = fixture();
  const discard = f.inventory.prepare();
  f.state.epoch++;
  f.inventory.prepare();
  discard();
  assert.equal(f.requests[0].options.signal.aborted, true);
  assert.equal(f.requests[1].options.signal.aborted, false);
  f.state.authenticated = true;
  const data = { sessions: [], machines: [] };
  f.requests[1].resolve(data);
  assert.equal(await f.inventory.read(1, f.signal), data);
  f.inventory.prepare();
  f.inventory.clear();
  assert.equal(f.requests[2].options.signal.aborted, true);
});

test("a new authenticated epoch fetches fresh inventory instead of consuming the old response", async () => {
  const f = fixture();
  f.inventory.prepare();
  f.requests[0].resolve({ sessions: [{ id: "stale" }] });
  f.state.epoch++;
  f.state.authenticated = true;
  const pending = f.inventory.read(1, f.signal);
  assert.equal(f.requests.length, 2);
  assert.equal(f.requests[0].options.signal.aborted, true);
  const data = { sessions: [], machines: [] };
  f.requests[1].resolve(data);
  assert.equal(await pending, data);
});

test("socket readiness preserves prepared data for first paint but queues one post-connect inventory validation", async () => {
  const f = fixture();
  f.inventory.prepare();
  f.requests[0].resolve({ sessions: [{ id: "prepared" }] });
  f.inventory.connected();
  f.inventory.connected();
  assert.deepEqual(f.revalidations, []);
  f.state.authenticated = true;
  assert.deepEqual(await f.inventory.read(0, f.signal), { sessions: [{ id: "prepared" }] });
  assert.equal(f.requests.length, 1);
  assert.deepEqual(f.revalidations, [true]);
  f.inventory.connected();
  const updated = f.inventory.read(0, f.signal);
  f.requests[1].resolve({ sessions: [{ id: "updated" }] });
  await updated;
  assert.deepEqual(f.revalidations, [true]);
});
