import test from "node:test";
import assert from "node:assert/strict";
import {
  getNetworkConstraintReason, getNetworkProfile, isNetworkConstrained, reportSocketLatency, reportRequestTimeout,
  reportRequestSuccess, resetNetworkProfileForTests,
} from "../../web/src/shared/network-profile.ts";
import { BrowserConnection } from "../../web/src/shared/connection.ts";
import { TerminalConnection } from "../../web/src/features/machines/terminal-connection.ts";

function globalValue(t, name, value) {
  const original = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, name, original);
    else delete globalThis[name];
  });
}

function clock(t, random = 0.5) {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 100000 });
  t.mock.method(performance, "now", () => Date.now());
  t.mock.method(Math, "random", () => random);
  return ms => t.mock.timers.tick(ms);
}

class Socket extends EventTarget {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances = [];
  readyState = Socket.CONNECTING;
  bufferedAmount = 0;
  sent = [];
  constructor(url) { super(); this.url = url; Socket.instances.push(this); }
  send(frame) { this.sent.push(JSON.parse(frame)); }
  emit(type, event) { this.dispatchEvent(event); this[`on${type}`]?.(event); }
  open() { this.readyState = Socket.OPEN; this.emit("open", new Event("open")); }
  message(value) { this.emit("message", new MessageEvent("message", { data: JSON.stringify(value) })); }
  close(code = 1000, reason = "") {
    this.readyState = Socket.CLOSED;
    this.closeCode = code;
    this.closeReason = reason;
    this.emit("close", Object.assign(new Event("close"), { code, reason }));
  }
}

function sockets(t) {
  Socket.instances = [];
  globalValue(t, "WebSocket", Socket);
}

function browser(t, random = 0.5) {
  const tick = clock(t, random);
  sockets(t);
  const statuses = [];
  const connection = new BrowserConnection({
    origin: "https://bridge.example", onStatus: status => statuses.push(status), onExpired() {},
  });
  t.after(() => connection.stop());
  connection.start();
  return { connection, statuses, tick, socket: Socket.instances.at(-1) };
}

function terminal(t, random = 0.5) {
  const tick = clock(t, random);
  sockets(t);
  const online = new EventTarget();
  globalValue(t, "window", online);
  globalValue(t, "location", new URL("https://bridge.example"));
  const statuses = [], writes = [];
  const connection = new TerminalConnection({
    machineId: "machine", terminalId: "00000000-0000-4000-8000-000000000001",
    dimensions: () => ({ cols: 80, rows: 24 }), reset() {},
    write: async data => { writes.push(data); }, state: (state, message) => statuses.push({ state, message }),
  });
  t.after(() => connection.dispose());
  connection.setActive(true);
  return { connection, statuses, writes, tick, online, socket: Socket.instances.at(-1) };
}

function attach(socket, inputSequence = 0) {
  socket.open();
  socket.message({ type: "reset", cols: 80, rows: 24 });
  socket.message({ type: "ready", inputSequence });
}

test.beforeEach(() => resetNetworkProfileForTests());
test.afterEach(() => resetNetworkProfileForTests());

test("network profile works without navigator and smooths valid socket RTT samples", t => {
  globalValue(t, "navigator", undefined);
  assert.deepEqual(getNetworkProfile(), {
    constrained: false, saveData: false, rttMs: null, suggestedHistoryPage: 40, maxConcurrentImages: 2,
  });
  reportSocketLatency(1000);
  assert.equal(isNetworkConstrained(), true);
  reportSocketLatency(200);
  assert.equal(getNetworkProfile().rttMs, 800);
  assert.equal(getNetworkProfile().suggestedHistoryPage, 18);
  assert.equal(getNetworkProfile().maxConcurrentImages, 1);
  for (const invalid of [null, NaN, Infinity, -1]) reportSocketLatency(invalid);
  assert.equal(getNetworkProfile().rttMs, 800);
  reportSocketLatency(0);
  assert.equal(getNetworkProfile().rttMs, 600);
  assert.equal(isNetworkConstrained(), false);
});

test("network hints constrain reads and images for slow-2g/2g/saveData without false-positive 3g", t => {
  const connection = { effectiveType: "4g", rtt: 900 };
  globalValue(t, "navigator", { connection });
  assert.equal(getNetworkProfile().rttMs, 900);
  assert.equal(isNetworkConstrained(), true);
  reportSocketLatency(100);
  assert.equal(isNetworkConstrained(), false);
  connection.effectiveType = "3g";
  assert.equal(isNetworkConstrained(), false);
  assert.equal(getNetworkProfile().suggestedHistoryPage, 40);
  assert.equal(getNetworkProfile().maxConcurrentImages, 2);
  for (const effectiveType of ["slow-2g", "2g"]) {
    connection.effectiveType = effectiveType;
    assert.equal(getNetworkProfile().suggestedHistoryPage, 18);
    assert.equal(getNetworkProfile().maxConcurrentImages, 1);
  }
  connection.effectiveType = "4g";
  connection.saveData = true;
  assert.equal(getNetworkProfile().saveData, true);
  assert.equal(isNetworkConstrained(), true);
  connection.saveData = false;
  assert.equal(getNetworkProfile().suggestedHistoryPage, 40);
});

test("timeout degradation expires or recovers after two consecutive successes", t => {
  const tick = clock(t);
  globalValue(t, "navigator", undefined);
  reportRequestTimeout();
  reportRequestSuccess();
  assert.equal(isNetworkConstrained(), true);
  assert.equal(getNetworkConstraintReason(), "timeout");
  reportRequestTimeout();
  reportRequestSuccess();
  assert.equal(isNetworkConstrained(), true);
  reportRequestSuccess();
  assert.equal(isNetworkConstrained(), false);
  assert.equal(getNetworkConstraintReason(), null);
  reportRequestTimeout();
  tick(29999);
  assert.equal(isNetworkConstrained(), true);
  tick(1);
  assert.equal(isNetworkConstrained(), false);
});

test("network constraint reason returns a single word in priority order", t => {
  const connection = { effectiveType: "4g", rtt: 100, saveData: false };
  globalValue(t, "navigator", { connection });
  assert.equal(getNetworkConstraintReason(), null);
  connection.effectiveType = "3g";
  assert.equal(getNetworkConstraintReason(), null);
  connection.effectiveType = "2g";
  assert.equal(getNetworkConstraintReason(), "2g");
  connection.effectiveType = "slow-2g";
  assert.equal(getNetworkConstraintReason(), "slow-2g");
  connection.saveData = true;
  assert.equal(getNetworkConstraintReason(), "savedata");
  reportSocketLatency(900);
  assert.equal(getNetworkConstraintReason(), "latency");
  reportRequestTimeout();
  assert.equal(getNetworkConstraintReason(), "timeout");
});

test("browser aborts a blackholed handshake after 12 seconds and reconnects", t => {
  const f = browser(t);
  f.tick(11999);
  assert.equal(Socket.instances.length, 1);
  assert.equal(f.socket.readyState, Socket.CONNECTING);
  f.tick(1);
  assert.equal(f.socket.readyState, Socket.CLOSED);
  assert.equal(f.statuses.at(-1).quality, "offline");
  f.tick(499);
  assert.equal(Socket.instances.length, 1);
  f.tick(1);
  assert.equal(Socket.instances.length, 2);
  assert.equal(f.statuses.at(-1).quality, "degraded");
});

test("browser handshake deadlines are cleared on open and stop", t => {
  const f = browser(t);
  f.socket.open();
  f.tick(12000);
  assert.equal(f.socket.readyState, Socket.OPEN);
  f.connection.stop();
  f.tick(60000);
  assert.equal(Socket.instances.length, 1);
});

test("browser handshake recovery does not wait for a blackholed close event", t => {
  const f = browser(t);
  f.socket.close = () => { f.socket.readyState = Socket.CLOSING; };
  f.tick(12000);
  f.tick(500);
  assert.equal(Socket.instances.length, 2);
  f.socket.open();
  f.socket.message({ type: "ready" });
  assert.equal(f.connection.socket, Socket.instances.at(-1), "Late events cannot replace the new connection");
});

test("changed traffic keeps a delayed pong alive and refreshes status without event spam", t => {
  const f = browser(t);
  f.socket.open();
  f.socket.message({ type: "pong", id: f.connection.pending.id });
  const measured = f.statuses.at(-1).measuredAt;
  const changed = { type: "changed", sessions: false, events: true, commands: false };
  f.tick(5000);
  const pending = f.connection.pending.id;
  const initialStatuses = f.statuses.length;
  f.socket.message(changed);
  assert.equal(f.statuses.length, initialStatuses);
  f.tick(1);
  f.socket.message(changed);
  assert.equal(f.statuses.length, initialStatuses + 1);
  assert.ok(f.statuses.at(-1).measuredAt > measured);
  for (let i = 0; i < 4; i++) {
    f.tick(5000);
    f.socket.message(changed);
  }
  f.connection.ping();
  assert.equal(f.socket.readyState, Socket.OPEN);
  assert.equal(f.connection.pending.id, pending);
  f.socket.message({ type: "pong", id: pending });
  assert.equal(f.statuses.at(-1).quality, "degraded");
  assert.equal(getNetworkProfile().constrained, true);
  f.tick(31000);
  f.connection.ping();
  f.tick(31000);
  f.connection.ping();
  assert.equal(f.socket.readyState, Socket.CLOSED);
});

test("browser adaptive ping deadlines tolerate high RTT but still close silent sockets", t => {
  const f = browser(t);
  f.socket.open();
  f.tick(8000);
  f.socket.message({ type: "pong", id: f.connection.pending.id });
  assert.equal(f.statuses.at(-1).quality, "degraded");
  f.connection.ping();
  f.tick(29999);
  f.connection.ping();
  assert.equal(f.socket.readyState, Socket.OPEN);
  f.tick(2);
  f.connection.ping();
  assert.equal(f.socket.closeReason, "Ping timeout");
});

test("network recovery detects a half-open socket in four seconds and reconnects", t => {
  const f = browser(t);
  f.socket.open();
  f.socket.message({ type: "pong", id: f.connection.pending.id });
  f.connection.recoverFromNetworkChange();
  assert.equal(f.statuses.at(-1).state, "checking");
  f.tick(3999);
  assert.equal(f.socket.readyState, Socket.OPEN);
  f.tick(1);
  assert.equal(f.socket.closeReason, "Network recovery timeout");
  f.tick(500);
  assert.equal(Socket.instances.length, 2);
});

test("valid traffic clears recovery deadlines and stopped sockets do not recover", t => {
  const f = browser(t);
  f.socket.open();
  f.connection.recoverFromNetworkChange();
  f.tick(3000);
  f.socket.message({ type: "changed", sessions: true, events: false, commands: false });
  f.tick(1000);
  assert.equal(f.socket.readyState, Socket.OPEN);
  assert.equal(f.statuses.at(-1).state, "connected");
  f.connection.recoverFromNetworkChange();
  f.connection.stop();
  f.tick(10000);
  f.connection.recoverFromNetworkChange();
  assert.equal(Socket.instances.length, 1);
});

test("explicit network recovery replaces stale handshakes and scheduled reconnects", t => {
  const f = browser(t);
  f.tick(2001);
  f.connection.recoverFromNetworkChange();
  assert.equal(f.socket.readyState, Socket.CLOSED);
  assert.equal(Socket.instances.length, 2);
  const replacement = Socket.instances.at(-1);
  replacement.close(1006);
  f.connection.recoverFromNetworkChange();
  assert.equal(Socket.instances.length, 3);
  f.tick(1000);
  assert.equal(Socket.instances.length, 3);
});

test("browser reconnect backoff is jittered, exponential and capped", t => {
  const f = browser(t, 0);
  for (const delay of [375, 750, 1500, 3000, 6000, 11250, 11250]) {
    const count = Socket.instances.length;
    Socket.instances.at(-1).close(1006);
    f.tick(delay - 1);
    assert.equal(Socket.instances.length, count);
    f.tick(1);
    assert.equal(Socket.instances.length, count + 1);
  }
});

test("terminal attach timeout reconnects transiently and restores the screen", t => {
  const f = terminal(t);
  f.socket.open();
  f.tick(19999);
  assert.equal(f.socket.readyState, Socket.OPEN);
  f.tick(1);
  assert.match(f.statuses.at(-1).message, /restoration timed out.*Reconnecting/);
  assert.equal(f.socket.readyState, Socket.CLOSED);
  f.tick(500);
  assert.equal(Socket.instances.length, 2);
  attach(Socket.instances.at(-1));
  assert.equal(f.statuses.at(-1).state, "connected");
});

test("terminal input acknowledgement timeout never replays sent or queued input", t => {
  const f = terminal(t);
  attach(f.socket);
  f.connection.input("already sent");
  f.tick(8);
  f.connection.input("queued but unsent");
  f.tick(19999);
  assert.equal(f.socket.readyState, Socket.OPEN);
  f.tick(1);
  assert.match(f.statuses.at(-1).message, /acknowledgement timed out.*Unconfirmed input was not replayed/);
  f.tick(500);
  const next = Socket.instances.at(-1);
  attach(next);
  f.tick(100);
  assert.equal(f.statuses.at(-1).state, "connected");
  assert.match(f.statuses.at(-1).message, /Unconfirmed input was not replayed/);
  assert.equal(next.sent.filter(message => message.type === "input").length, 0);
  f.connection.input("new input");
  f.tick(8);
  assert.deepEqual(next.sent.filter(message => message.type === "input"), [
    { type: "input", sequence: 1, data: "new input", binary: false },
  ]);
  next.message({ type: "input-ack", sequence: 1 });
  f.tick(20000);
  assert.equal(next.readyState, Socket.OPEN);
});

test("terminal backpressure reconnects without replaying discarded input", t => {
  const f = terminal(t);
  attach(f.socket);
  f.socket.bufferedAmount = 65537;
  f.connection.input("never replay");
  f.tick(8);
  assert.match(f.statuses.at(-1).message, /connection stalled.*Unconfirmed input was not replayed/);
  f.tick(500);
  const next = Socket.instances.at(-1);
  attach(next);
  f.tick(100);
  assert.equal(next.sent.filter(message => message.type === "input").length, 0);
  assert.equal(f.statuses.at(-1).state, "connected");
});

test("terminal reconnect backoff is jittered, exponential and capped", t => {
  const f = terminal(t, 0);
  for (const delay of [375, 750, 1500, 3000, 6000, 11250, 11250]) {
    const count = Socket.instances.length;
    Socket.instances.at(-1).close(1006);
    f.tick(delay - 1);
    assert.equal(Socket.instances.length, count);
    f.tick(1);
    assert.equal(Socket.instances.length, count + 1);
  }
  f.online.dispatchEvent(new Event("online"));
  assert.equal(Socket.instances.length, 8, "Online does not replace an existing socket");
});

test("terminal online recovery bypasses backoff and its listener is disposed", t => {
  const f = terminal(t);
  f.socket.close(1006);
  f.online.dispatchEvent(new Event("online"));
  assert.equal(Socket.instances.length, 2);
  f.tick(1000);
  assert.equal(Socket.instances.length, 2);
  f.connection.dispose();
  f.online.dispatchEvent(new Event("online"));
  f.tick(60000);
  assert.equal(Socket.instances.length, 2);
});

test("pausing a terminal cancels a transient reconnect without replaying input on resume", t => {
  const f = terminal(t);
  attach(f.socket);
  f.connection.input("unconfirmed");
  f.tick(8);
  f.tick(20000);
  f.connection.setActive(false);
  f.tick(60000);
  f.online.dispatchEvent(new Event("online"));
  assert.equal(Socket.instances.length, 1);
  f.connection.setActive(true);
  const next = Socket.instances.at(-1);
  attach(next, 1);
  f.tick(100);
  assert.equal(next.sent.filter(message => message.type === "input").length, 0);
});

test("terminal can be constructed and disposed without a browser window", t => {
  globalValue(t, "window", undefined);
  const connection = new TerminalConnection({
    machineId: "machine", terminalId: "terminal", dimensions: () => ({ cols: 80, rows: 24 }),
    reset() {}, write: async () => {}, state() {},
  });
  connection.dispose();
});

for (const code of [4401, 1008, 4000]) {
  test(`terminal fatal close ${code} is not retried by timers or online events`, t => {
    const f = terminal(t);
    f.socket.close(code);
    f.tick(60000);
    f.online.dispatchEvent(new Event("online"));
    assert.equal(Socket.instances.length, 1);
    assert.equal(f.statuses.at(-1).state, "error");
  });
}
