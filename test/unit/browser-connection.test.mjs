import test from "node:test";
import assert from "node:assert/strict";
import { BrowserConnection } from "../../web/src/shared/connection.ts";

class Socket extends EventTarget {
  static OPEN = 1;
  static CLOSING = 2;
  static instances = [];
  readyState = 0;
  sent = [];
  constructor(url) {
    super();
    this.url = url;
    Socket.instances.push(this);
  }
  send(value) { this.sent.push(JSON.parse(value)); }
  open() { this.readyState = 1; this.dispatchEvent(new Event("open")); }
  message(value) { this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(value) })); }
  close(code = 1000) {
    this.readyState = 3;
    this.dispatchEvent(Object.assign(new Event("close"), { code }));
  }
}

function fixture(t) {
  t.mock.method(globalThis, "WebSocket", function (url) { return new Socket(url); });
  Socket.instances = [];
  const statuses = [], changes = [];
  let ready = 0, expired = 0;
  const connection = new BrowserConnection({
    origin: "https://bridge.example",
    onStatus: (value) => statuses.push(value),
    onChange: (value) => changes.push(value),
    onReady: () => ready++,
    onExpired: () => expired++,
  });
  t.after(() => connection.stop());
  return { connection, statuses, changes, counts: () => ({ ready, expired }) };
}

test("browser sockets resubscribe on each connection and separate changed frames from RTT", (t) => {
  const f = fixture(t);
  f.connection.subscribe("target");
  f.connection.start();
  const socket = Socket.instances.at(-1);
  assert.equal(socket.url.protocol, "wss:");
  socket.open();
  assert.deepEqual(socket.sent[0], { type: "subscribe", sessionId: "target" });
  socket.message({ type: "ready" });
  socket.message({ type: "subscribed", sessionId: "outdated-selection" });
  assert.equal(f.changes.length, 0);
  socket.message({ type: "subscribed", sessionId: "target" });
  socket.message({ type: "changed", sessions: false, events: true, commands: true });
  socket.message({ type: "pong", id: socket.sent[1].id });
  assert.equal(f.statuses.at(-1).state, "connected");
  assert.ok(f.statuses.at(-1).latencyMs >= 0);
  assert.equal(f.changes.length, 2);
  assert.equal(f.counts().ready, 1);
  f.connection.start();
  assert.equal(Socket.instances.length, 1);
  socket.close(1006);
  f.connection.start();
  const next = Socket.instances.at(-1);
  next.open();
  assert.deepEqual(next.sent[0], { type: "subscribe", sessionId: "target" });
  socket.message({ type: "changed", sessions: true, events: true, commands: true });
  assert.equal(f.changes.length, 2);
});

test("activation probes keep healthy sockets and ignore pongs from suspended measurements", (t) => {
  const f = fixture(t);
  f.connection.start();
  const socket = Socket.instances.at(-1);
  socket.open();
  const first = f.connection.pending.id;
  f.connection.pending.sentAt -= 20000;
  f.connection.setActive(false);
  f.connection.ping();
  assert.equal(socket.readyState, 1);
  f.connection.setActive(true);
  f.connection.probe();
  const fresh = f.connection.pending.id;
  assert.notEqual(fresh, first);
  assert.equal(f.statuses.at(-1).state, "checking");
  socket.message({ type: "pong", id: first });
  assert.equal(f.connection.pending.id, fresh);
  socket.message({ type: "pong", id: fresh });
  assert.equal(f.statuses.at(-1).state, "connected");
  f.connection.start();
  f.connection.probe();
  assert.equal(Socket.instances.length, 1);
  assert.equal(f.connection.pending, null);
  socket.message({ type: "pong", id: fresh });
  assert.equal(socket.readyState, 1);
  socket.message({ type: "pong", id: String(f.connection.sequence + 1) });
  assert.equal(socket.readyState, 3);
});

test("Space changes invalidate the canvas without waking session histories", t => {
  const f = fixture(t);
  f.connection.start();
  const socket = Socket.instances.at(-1);
  socket.open();
  socket.message({ type: "changed", spaces: true, sessions: false, events: false, commands: false });
  assert.deepEqual(f.changes, [{ spaces: true, sessions: false, events: false, commands: false }]);
});

test("panel subscriptions preserve the selection, deduplicate targets and resume after reconnect", async t => {
  const f = fixture(t);
  f.connection.subscribe("selected");
  f.connection.watch(["a", "b", "a", "selected"]);
  f.connection.start();
  const socket = Socket.instances.at(-1);
  socket.open();
  const subscription = { type: "subscribe-many", sessionIds: ["a", "b", "selected"] };
  assert.deepEqual(socket.sent[0], subscription);
  socket.message({ type: "subscribed-many", sessionIds: subscription.sessionIds });
  assert.deepEqual(f.changes.pop(), { events: true, sessionIds: subscription.sessionIds });
  socket.message({ type: "changed", sessions: false, events: true, commands: false, sessionIds: ["b"] });
  assert.deepEqual(f.changes.pop(), { sessions: false, events: true, commands: false, sessionIds: ["b"] });
  socket.close(1006);
  f.connection.start();
  const next = Socket.instances.at(-1);
  next.open();
  assert.deepEqual(next.sent[0], subscription);
  f.connection.watch([]);
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.deepEqual(next.sent.at(-1), { type: "subscribe", sessionId: "selected" });
});

test("large visible sets resubscribe atomically in bounded frames, without rereading retained targets", async t => {
  const f = fixture(t), ids = Array.from({ length: 96 }, (_, i) => `${i}:${"\u0001".repeat(490)}`);
  f.connection.watch(ids);
  f.connection.start();
  const socket = Socket.instances.at(-1);
  socket.open();
  const parts = socket.sent.filter(frame => frame.type === "subscribe-part");
  assert.deepEqual(parts.flatMap(p => p.sessionIds), ids);
  assert.ok(parts.every(frame => Buffer.byteLength(JSON.stringify(frame)) < 36 * 1024));
  const commit = socket.sent.find(frame => frame.type === "subscribe-commit");
  socket.message({ type: "subscribed-commit", id: commit.id });
  assert.deepEqual(f.changes.splice(0), [{ events: true, sessionIds: ids }]);
  f.connection.watch([...ids.slice(1), "replacement"]);
  await new Promise(resolve => setTimeout(resolve, 25));
  socket.message({ type: "subscribed-commit", id: commit.id });
  assert.deepEqual(f.changes, []);
  socket.message({ type: "subscribed-commit", id: socket.sent.at(-1).id });
  assert.deepEqual(f.changes, [{ events: true, sessionIds: ["replacement"] }]);
});

test("mounting many panels batches subscriptions and only newly acknowledged targets catch up", async t => {
  const f = fixture(t);
  f.connection.start();
  const socket = Socket.instances.at(-1);
  socket.open();
  socket.sent.length = 0;
  for (let count = 1; count <= 63; count++) f.connection.watch(Array.from({ length: count }, (_, i) => `panel-${i}`));
  assert.equal(socket.sent.length, 0);
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(socket.sent.length, 1);
  const ids = socket.sent[0].sessionIds;
  socket.message({ type: "subscribed-many", sessionIds: [...ids.slice(1), ids[1]] });
  assert.deepEqual(f.changes, [], "Duplicate acknowledgements cannot hide a missing subscription");
  socket.message({ type: "subscribed-many", sessionIds: ids });
  assert.deepEqual(f.changes.splice(0), [{ events: true, sessionIds: ids }]);
  f.connection.watch(ids.slice(1));
  await new Promise(resolve => setTimeout(resolve, 25));
  socket.message({ type: "subscribed-many", sessionIds: ids.slice(1) });
  assert.deepEqual(f.changes, [], "Removing a panel does not reread retained histories");
  f.connection.watch([...ids.slice(1), "new-panel"]);
  await new Promise(resolve => setTimeout(resolve, 25));
  socket.message({ type: "subscribed-many", sessionIds: ids });
  assert.deepEqual(f.changes, [], "A stale acknowledgement cannot retarget reads");
  socket.message({ type: "subscribed-many", sessionIds: [...ids.slice(1), "new-panel"] });
  assert.deepEqual(f.changes.splice(0), [{ events: true, sessionIds: ["new-panel"] }]);
  const count = socket.sent.length;
  f.connection.watch([...ids.slice(1), "new-panel"].reverse());
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(socket.sent.length, count, "Reordering unchanged targets sends no subscription");
});

test("active liveness timeouts still disconnect an unresponsive transport", (t) => {
  const f = fixture(t);
  f.connection.start();
  const socket = Socket.instances.at(-1);
  socket.open();
  f.connection.pending.sentAt -= 20000;
  f.connection.lastActivityAt -= 20000;
  f.connection.ping();
  assert.equal(socket.readyState, 3);
  assert.equal(f.statuses.at(-1).state, "disconnected");
});

test("browser rejects malformed push frames and does not reconnect revoked cookies", (t) => {
  const f = fixture(t);
  f.connection.start();
  const socket = Socket.instances.at(-1);
  socket.open();
  socket.message({ type: "changed", sessions: false, events: "yes", commands: false });
  assert.equal(socket.readyState, 3);
  assert.equal(f.changes.length, 0);
  f.connection.start();
  Socket.instances.at(-1).close(4401);
  assert.equal(f.counts().expired, 1);
});
