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
