import test from "node:test";
import assert from "node:assert/strict";
import { PanelServices } from "../../web/src/features/timeline/panel-services.ts";
import { SessionInventory } from "../../web/src/domain/model.ts";

function fixture() {
  const session = id => ({ id, machineId: "machine", generation: "one", nativeSessionId: id, adapter: "extension",
    capabilities: { read: true }, activity: "idle", connected: true, lastResponse: { id: `reply-${id}`, completed: true } });
  const state = { authenticated: true, sessions: [session("a"), session("b")], machineRegistry: [{ id: "machine", connected: true }] };
  state.inventory = new SessionInventory(state.sessions, state.machineRegistry);
  const calls = [], subscriptions = [];
  const panels = new PanelServices({ state, request: () => { throw new Error("Unexpected request"); }, subscribe: ids => subscriptions.push(ids) });
  const stop = ["a", "b"].map(id => panels.watch(id, read => calls.push({ id, read })));
  return { state, panels, calls, subscriptions, stop };
}

test("panel inventory and receipt updates do not reread unrelated histories", () => {
  const f = fixture();
  f.panels.invalidate({ sessions: true });
  assert.deepEqual(f.calls.splice(0), [{ id: "a", read: false }, { id: "b", read: false }]);
  f.panels.invalidate({ commands: true, sessionIds: [] });
  assert.deepEqual(f.calls.splice(0), [{ id: "a", read: false }, { id: "b", read: false }]);
  f.panels.invalidate({ events: true, sessionIds: ["b"] });
  assert.deepEqual(f.calls.splice(0), [{ id: "b", read: true }]);
  f.state.selection = { id: "a" };
  assert.equal(f.panels.receive({ events: true, sessionIds: ["b"] }), false);
  assert.deepEqual(f.calls.splice(0), [{ id: "b", read: true }]);
  assert.equal(f.panels.receive({ events: true, sessionIds: ["a"] }), true);
  f.calls.length = 0;
  f.state.sessions = f.state.sessions.map(item => ({ ...item, title: "Renamed", updatedAt: "2030-01-01", starred: true }));
  f.panels.invalidate({ sessions: true });
  assert.deepEqual(f.calls.splice(0), [{ id: "a", read: false }, { id: "b", read: false }]);
  f.state.sessions = f.state.sessions.map(item => item.id === "b" ? { ...item, lastResponse: { id: "new", completed: true } } : item);
  f.panels.invalidate({ sessions: true });
  assert.deepEqual(f.calls.splice(0), [{ id: "a", read: false }, { id: "b", read: true }]);
});

test("binding, machine reconnect and source availability changes reread only affected visible panels", () => {
  const f = fixture();
  f.state.sessions = f.state.sessions.map(item => item.id === "a" ? { ...item, generation: "two" } : item);
  f.panels.invalidate({ sessions: true });
  assert.deepEqual(f.calls.splice(0), [{ id: "a", read: true }, { id: "b", read: false }]);
  f.state.machineRegistry = [{ id: "machine", connected: false }];
  f.state.inventory = new SessionInventory(f.state.sessions, f.state.machineRegistry);
  f.panels.invalidate({ sessions: true });
  assert.deepEqual(f.calls.splice(0), [{ id: "a", read: true }, { id: "b", read: true }]);
  f.stop[1]();
  f.state.machineRegistry = [{ id: "machine", connected: true }];
  f.state.inventory = new SessionInventory(f.state.sessions, f.state.machineRegistry);
  f.panels.invalidate({ sessions: true });
  assert.deepEqual(f.calls.splice(0), [{ id: "a", read: true }]);
  f.panels.invalidate({ events: true, sessionIds: ["b"] });
  assert.deepEqual(f.calls, []);
  f.panels.invalidate();
  assert.deepEqual(f.calls, [{ id: "a", read: true }], "Explicit refresh still reads visible histories");
});

test("panel readiness reuses machine snapshots and never treats a connected session as an online daemon", () => {
  const f = fixture();
  f.state.online = true;
  f.state.socketStatus = { state: "connected" };
  for (const [registered, connected, ready] of [[true, true, true], [true, false, false], [false, true, false]]) {
    let reads = 0;
    f.state.machineRegistry = registered ? [{ get id() { reads++; return "machine"; }, connected }] : [];
    f.state.inventory = new SessionInventory(f.state.sessions, f.state.machineRegistry);
    const captured = reads;
    assert.equal(f.panels.historyAvailability("a"), ready ? "ready" : "offline");
    assert.equal(f.panels.connected("a"), ready);
    assert.equal(f.panels.historyAvailability("missing"), "unavailable");
    assert.equal(f.panels.connected("missing"), false);
    assert.equal(reads, captured);
  }
});

test("panel receipts leave message status to the shared outbox, retaining only rejection errors and drafts", () => {
  const f = fixture(), target = { id: "a", generation: "one" };
  f.state.drafts = new Map();
  f.panels.context.draftChanged = () => {};
  const command = { id: "command", sessionId: target.id, generation: target.generation, kind: "prompt", text: "Keep my input" };
  for (const status of ["sending", "queued", "accepted", "completed", "delivery_unknown"]) {
    f.panels.command({ command, origin: "panel", status }, {});
    assert.equal(f.panels.error(target), "");
  }
  f.panels.command({ command, origin: "panel", status: "rejected" }, { error: "Generation changed" });
  assert.match(f.panels.error(target), /Not delivered: Generation changed/);
  assert.equal(f.panels.draft(target), command.text);
  f.panels.writeDraft(target, "An edited draft");
  f.panels.command({ command, origin: "panel", status: "rejected" }, { error: "Rejected again" });
  assert.equal(f.panels.draft(target), "An edited draft");
  f.panels.clearDraft(target, "An edited draft");
  assert.equal(f.panels.error(target), "");
  assert.equal(f.panels.draft(target), "");
});
