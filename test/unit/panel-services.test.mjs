import test from "node:test";
import assert from "node:assert/strict";
import { PanelServices } from "../../web/src/features/timeline/panel-services.ts";

function fixture() {
  const session = id => ({ id, machineId: "machine", generation: "one", nativeSessionId: id, adapter: "extension",
    capabilities: { read: true }, activity: "idle", connected: true, lastResponse: { id: `reply-${id}`, completed: true } });
  const state = { authenticated: true, sessions: [session("a"), session("b")], machineRegistry: [{ id: "machine", connected: true }] };
  const calls = [], subscriptions = [];
  const panels = new PanelServices({ state, request: () => { throw new Error("Unexpected request"); }, subscribe: ids => subscriptions.push(ids) });
  const stop = ["a", "b"].map(id => panels.watch(id, read => calls.push({ id, read })));
  return { state, panels, calls, subscriptions, stop };
}

test("panel inventory and receipt updates do not reread unrelated histories", () => {
  const f = fixture();
  f.panels.invalidate({ sessions: true });
  assert.deepEqual(f.calls.splice(0), [{ id: "a", read: false }, { id: "b", read: false }]);
  f.panels.invalidate({ commands: true });
  assert.deepEqual(f.calls, []);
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
  f.panels.invalidate({ sessions: true });
  assert.deepEqual(f.calls.splice(0), [{ id: "a", read: true }, { id: "b", read: true }]);
  f.stop[1]();
  f.state.machineRegistry = [{ id: "machine", connected: true }];
  f.panels.invalidate({ sessions: true });
  assert.deepEqual(f.calls.splice(0), [{ id: "a", read: true }]);
  f.panels.invalidate({ events: true, sessionIds: ["b"] });
  assert.deepEqual(f.calls, []);
  f.panels.invalidate();
  assert.deepEqual(f.calls, [{ id: "a", read: true }], "Explicit refresh still reads visible histories");
});
