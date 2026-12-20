import assert from "node:assert/strict";
import test from "node:test";
import { createRoot } from "solid-js";
import { setView } from "../../web/src/app/state.ts";
import { SessionToolsController, sessionToolsView } from "../../web/src/features/session-tools/controller.ts";
import { RequestFailure } from "../../web/src/shared/request.ts";

function fixture(context, panel = "todos") {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 0, dispose;
  context.mock.method(performance, "now", () => now);
  const globals = {
    document: { hidden: false, querySelector: () => null },
    ResizeObserver: class { observe() {} disconnect() {} },
  };
  const originals = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { value, configurable: true });
  setView({ signedIn: true, page: "sessions", sessionPanel: panel, composerPanel: "", usagePage: "summary" });
  const reads = [], notices = [];
  const controller = createRoot(stop => {
    dispose = stop;
    return new SessionToolsController((path, options) => new Promise((resolve, reject) => {
      reads.push({ path, signal: options.signal, resolve, reject, startedAt: now });
    }), { changeViewport: change => change(), resizeComposer() {} }, message => notices.push(message), message => notices.push(message));
  });
  const session = { id: "one", generation: "g1", machineId: "machine", cwd: "/project", connected: true,
    capabilities: { inspection: ["todos", "tasks", "schedules"] } };
  controller.setSession(session, true);
  context.after(() => {
    controller.clear();
    dispose();
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  });
  const tick = async (ms = 0) => {
    now += ms;
    context.mock.timers.tick(ms);
    for (let i = 0; i < 4; i++) await Promise.resolve();
  };
  const reply = (index, rows = []) => {
    const read = reads[index], url = new URL(read.path, "https://abr.invalid");
    read.resolve({ sessionId: decodeURIComponent(url.pathname.split("/")[3]), generation: url.searchParams.get("generation"),
      snapshot: { kind: url.searchParams.get("kind"), total: rows.length, truncated: false, rows } });
  };
  return { controller, session, reads, notices, tick, reply, document: globals.document };
}

test("live activity debounces bursts, respects the fetch-start cooldown and publishes fresh TODO state", async context => {
  const f = fixture(context);
  f.reply(0, [{ id: "todo", title: "Work", status: "pending" }]);
  await f.tick();
  await f.tick(500);
  f.controller.notifyLiveActivity();
  await f.tick(200);
  f.controller.notifyLiveActivity();
  await f.tick(599);
  assert.equal(f.reads.length, 1);
  await f.tick(1);
  assert.equal(f.reads.length, 2);
  assert.equal(f.reads[1].startedAt, 1300);
  f.reply(1, [{ id: "todo", title: "Work", status: "done" }]);
  await f.tick();
  assert.equal(sessionToolsView.slots.todos.data.rows[0].status, "done");
  f.controller.notifyLiveActivity();
  await f.tick(1199);
  assert.equal(f.reads.length, 2);
  await f.tick(1);
  assert.equal(f.reads.length, 3);
  assert.deepEqual(f.notices, []);
});

test("activity during an in-flight inspection coalesces into one delayed follow-up", async context => {
  const f = fixture(context);
  for (let i = 0; i < 20; i++) f.controller.notifyLiveActivity();
  await f.tick(1800);
  assert.equal(f.reads.length, 1);
  f.reply(0);
  await f.tick();
  await f.tick(599);
  assert.equal(f.reads.length, 1);
  await f.tick(1);
  assert.equal(f.reads.length, 2);
  assert.equal(f.reads[0].signal.aborted, false);
  f.reply(1);
  await f.tick(1200);
  assert.equal(f.reads.length, 2);
});

for (const panel of ["tasks", "agents"]) {
  test(`the ${panel} panel refreshes the tasks inspection on live activity`, async context => {
    const f = fixture(context, panel);
    f.reply(0);
    await f.tick();
    await f.tick(1500);
    f.controller.notifyLiveActivity();
    await f.tick(600);
    assert.equal(f.reads.length, 2);
    assert.equal(new URL(f.reads[1].path, "https://abr.invalid").searchParams.get("kind"), "tasks");
  });
}

for (const reason of ["closed", "other-panel", "other-page", "hidden", "signed-out", "not-ready", "unavailable"]) {
  test(`pending live refreshes are discarded when ${reason}`, async context => {
    const f = fixture(context);
    f.reply(0);
    await f.tick();
    await f.tick(1500);
    f.controller.notifyLiveActivity();
    if (reason === "closed") setView("sessionPanel", "");
    if (reason === "other-panel") setView("sessionPanel", "schedules");
    if (reason === "other-page") setView("page", "machines");
    if (reason === "hidden") f.document.hidden = true;
    if (reason === "signed-out") setView("signedIn", false);
    if (reason === "not-ready") f.controller.setSession(f.session, false);
    if (reason === "unavailable") f.controller.setSession({ ...f.session, capabilities: { inspection: [] } }, true);
    await f.tick(600);
    for (let i = 0; i < 20; i++) f.controller.notifyLiveActivity();
    await f.tick(2000);
    assert.equal(f.reads.length, 1);
  });
}

test("live activity preserves error retry backoff and polling does not duplicate a scheduled refresh", async context => {
  const f = fixture(context);
  f.reads[0].reject(new RequestFailure("http", 503));
  await f.tick();
  f.controller.notifyLiveActivity();
  await f.tick(1200);
  assert.equal(f.reads.length, 1);
  await f.tick(3799);
  assert.equal(f.reads.length, 1);
  await f.tick(1);
  assert.equal(f.reads.length, 2);
  f.controller.notifyLiveActivity();
  f.reads[1].reject(new RequestFailure("http", 503));
  await f.tick();
  await f.tick(5000);
  assert.equal(f.reads.length, 2);
  await f.tick(5000);
  assert.equal(f.reads.length, 3);
  assert.deepEqual(f.notices, []);
});

test("clearing and rebinding discard old debounces and late inspection results", async context => {
  const f = fixture(context);
  f.reply(0);
  await f.tick();
  f.controller.notifyLiveActivity();
  f.controller.clear();
  await f.tick(1500);
  assert.equal(f.reads.length, 1);
  f.controller.setSession(f.session, true);
  f.controller.notifyLiveActivity();
  f.controller.setSession({ ...f.session, id: "two", generation: "g2" }, true);
  assert.equal(f.reads[1].signal.aborted, true);
  f.reply(1, [{ id: "stale", title: "Old session" }]);
  f.reply(2, [{ id: "fresh", title: "New session" }]);
  await f.tick();
  await f.tick(1500);
  assert.equal(f.reads.length, 3);
  assert.equal(sessionToolsView.slots.todos.data.rows[0].id, "fresh");
});

test("account switches invalidate cached models and reread visible quota only for the exact generation", async context => {
  const f = fixture(context, "");
  const session = { ...f.session, capabilities: { inspection: ["models", "quota", "accounts"] } };
  setView("composerPanel", "model");
  f.controller.setSession(session, true);
  f.reply(0, [{ id: "old-model", name: "Old model" }]);
  await f.tick();
  setView("composerPanel", "usage");
  f.controller.setSession(session, true);
  f.controller.invalidateAccount({ ...session, generation: "other" });
  assert.equal(f.reads.length, 2);
  assert.equal(sessionToolsView.slots.models.data.rows[0].id, "old-model");
  f.controller.invalidateAccount(session);
  assert.equal(sessionToolsView.slots.models.data, null);
  assert.equal(f.reads[1].signal.aborted, true);
  f.reply(1, [{ id: "stale" }]);
  f.reply(2, [{ id: "current" }]);
  await f.tick();
  assert.equal(sessionToolsView.slots.quota.data.rows[0].id, "current");
});
