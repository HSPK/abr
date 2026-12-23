import test from "node:test";
import assert from "node:assert/strict";
import { InventoryRequest } from "../../web/src/app/inventory-request.ts";
import { RequestFailure } from "../../web/src/shared/request.ts";

function fixture() {
  const state = { epoch: 0, authenticated: false, authenticating: false, manualRefresh: "" }, requests = [], refresh = [], revalidations = [];
  const inventory = new InventoryRequest(state, (path, options) => new Promise((resolve, reject) => {
    requests.push({ path, options, resolve, reject });
    options.signal.addEventListener("abort", () => reject(new RequestFailure("cancelled")), { once: true });
  }), () => refresh.push(state.manualRefresh), () => revalidations.push(true));
  return { state, requests, refresh, revalidations, inventory, signal: new AbortController().signal };
}

test("scrolling coalesces inventory notifications until idle with a deadline for continuous scrolling", t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  t.mock.method(performance, "now", () => Date.now());
  const { inventory, state, revalidations } = fixture();
  state.online = state.authenticated = true;
  assert.equal(inventory.deferNotification(), false);
  for (let i = 0; i < 6; i++) {
    inventory.scrolled();
    assert.equal(inventory.deferNotification(), true);
    t.mock.timers.tick(50);
  }
  assert.equal(revalidations.length, 0);
  t.mock.timers.tick(50);
  assert.equal(revalidations.length, 1);
  inventory.scrolled();
  assert.equal(inventory.deferNotification(), true);
  for (let i = 0; i < 15; i++) {
    inventory.scrolled();
    t.mock.timers.tick(50);
  }
  assert.equal(revalidations.length, 2);
});

test("manual refresh and sign-out supersede queued scroll notifications", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { inventory, state, requests, signal, revalidations } = fixture();
  state.online = state.authenticated = true;
  inventory.scrolled();
  assert.equal(inventory.deferNotification(), true);
  state.manualRefresh = "queued";
  const pending = inventory.read(0, signal);
  assert.equal(requests.length, 1);
  requests[0].resolve({ sessions: [], machines: [] });
  await pending;
  t.mock.timers.tick(1000);
  inventory.scrolled();
  assert.equal(inventory.deferNotification(), true);
  inventory.clear();
  t.mock.timers.tick(1000);
  assert.deepEqual(revalidations, []);
});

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

test("prepared versions enable conditional reads and unchanged responses preserve the lightweight payload", async () => {
  const f = fixture();
  f.inventory.prepare();
  f.requests[0].resolve({ sessions: [], machines: [], version: "first /+?" });
  f.state.authenticated = true;
  await f.inventory.read(0, f.signal);
  const pending = f.inventory.read(0, f.signal);
  assert.equal(f.requests[1].path, "/api/sessions?version=first%20%2F%2B%3F");
  assert.equal(f.requests[1].options.retry, 1);
  const unchanged = { unchanged: true, version: "second" };
  f.requests[1].resolve(unchanged);
  assert.equal(await pending, unchanged);
  const next = f.inventory.read(0, f.signal);
  assert.equal(f.requests[2].path, "/api/sessions?version=second");
  f.requests[2].resolve({ sessions: [], machines: [], version: "third" });
  await next;
});

test("inventory deltas reuse validated rows by base position, including insertions and removals", async () => {
  const f = fixture(), checked = [];
  f.state.authenticated = true;
  async function receive(data) {
    const read = f.inventory.read(f.state.epoch, f.signal);
    f.requests.at(-1).resolve(data);
    return f.inventory.sessions(await read, row => { checked.push(row); return typeof row?.id === "string"; });
  }
  const [a, b] = await receive({ version: "v1", sessions: [{ id: "a" }, { id: "b" }] });
  const next = await receive({ baseVersion: "v1", version: "v2", sessions: [1, { id: "c" }, 0] });
  assert.equal(next[0], b);
  assert.equal(next[2], a);
  assert.deepEqual(await receive({ baseVersion: "v2", version: "v3", sessions: [1] }), [{ id: "c" }]);
  assert.deepEqual(checked.map(row => row.id), ["a", "b", "c"]);
  await assert.rejects(receive({ baseVersion: "v1", version: "v4", sessions: [0] }), { kind: "protocol" });
  await receive({ version: "v5", sessions: [a] });
  assert.equal(f.requests.at(-1).path, "/api/sessions");
  await assert.rejects(receive({ baseVersion: "v5", version: "v6", sessions: [2] }), { kind: "protocol" });
});

test("clear, epoch changes and manual refresh discard conditional versions", async () => {
  for (const reason of ["clear", "epoch", "manual"]) {
    const f = fixture();
    f.state.authenticated = true;
    const initial = f.inventory.read(0, f.signal);
    assert.equal(f.requests[0].options.retry, 1);
    f.requests[0].resolve({ sessions: [], machines: [], version: "old" });
    await initial;
    if (reason === "clear") f.inventory.clear();
    if (reason === "epoch") f.state.epoch++;
    if (reason === "manual") f.state.manualRefresh = "queued";
    const fresh = f.inventory.read(f.state.epoch, f.signal);
    assert.equal(f.requests[1].path, "/api/sessions", reason);
    f.requests[1].resolve({ sessions: [], machines: [] });
    await fresh;
    const next = f.inventory.read(f.state.epoch, f.signal);
    assert.equal(f.requests[2].path, "/api/sessions", reason);
    f.requests[2].resolve({ sessions: [], machines: [] });
    await next;
    if (reason === "manual") assert.deepEqual(f.refresh, ["active", ""]);
  }
});

test("authentication requests always receive full inventory despite an earlier version", async () => {
  const f = fixture();
  f.state.authenticated = true;
  const initial = f.inventory.read(0, f.signal);
  f.requests[0].resolve({ sessions: [], machines: [], version: "old" });
  await initial;
  f.state.authenticating = true;
  const pending = f.inventory.read(0, f.signal);
  assert.equal(f.requests[1].path, "/api/sessions");
  f.requests[1].resolve({ sessions: [], machines: [], version: "new" });
  await pending;
  f.state.authenticating = false;
  const validated = f.inventory.read(0, f.signal);
  assert.equal(f.requests[2].path, "/api/sessions?version=new");
  f.requests[2].resolve({ unchanged: true, version: "new" });
  await validated;
});

test("manual refresh bypasses prepared inventory and failed refreshes cannot reuse its version", async () => {
  const f = fixture();
  f.inventory.prepare();
  f.requests[0].resolve({ sessions: [], machines: [], version: "prepared" });
  f.state.authenticated = true;
  f.state.manualRefresh = "queued";
  const pending = f.inventory.read(0, f.signal);
  assert.equal(f.requests.length, 2);
  assert.equal(f.requests[0].options.signal.aborted, true);
  assert.equal(f.requests[1].path, "/api/sessions");
  f.requests[1].reject(new RequestFailure("http", 503));
  await assert.rejects(pending);
  assert.deepEqual(f.refresh, ["active", ""]);
  const next = f.inventory.read(0, f.signal);
  assert.equal(f.requests[2].path, "/api/sessions");
  f.requests[2].resolve({ sessions: [], machines: [] });
  await next;
});

test("cancelled, cleared and obsolete direct responses cannot restore a stale version", async () => {
  for (const reason of ["cancelled", "clear", "epoch"]) {
    const f = fixture(), controller = new AbortController();
    f.state.authenticated = true;
    const pending = f.inventory.read(0, controller.signal);
    if (reason === "cancelled") controller.abort();
    if (reason === "clear") f.inventory.clear();
    if (reason === "epoch") f.state.epoch++;
    f.requests[0].resolve({ sessions: [], machines: [], version: "stale" });
    await assert.rejects(pending, error => error.kind === "cancelled");
    const next = f.inventory.read(f.state.epoch, f.signal);
    assert.equal(f.requests[1].path, "/api/sessions", reason);
    f.requests[1].resolve({ sessions: [], machines: [] });
    await next;
  }
});
