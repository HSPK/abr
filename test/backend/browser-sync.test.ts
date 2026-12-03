import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import type { IncomingMessage, Server } from "node:http";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import WebSocket, { WebSocketServer } from "ws";
import { BrowserSync } from "../../dist/http/browser-sync.js";
import { commandResult } from "../../dist/sessions/commands.js";
import { startDaemon } from "../../dist/daemon.js";
import { sessionKey, type BridgeEvent, type Command, type Session } from "../../dist/protocol.js";
import type { RunningService } from "../../dist/shared/service.js";
import type { HistoryFixtureService } from "./history-fixture.js";
import { startHistoryFixtureServer as startServer } from "./history-fixture.js";
import { BridgeStore, type StoreChange, type SyncPage } from "../../dist/storage/store.js";
import { credentialFingerprint, hashWebSessionSecret, WebAuth, WEB_SESSION_COOKIE } from "../../dist/http/web-auth.js";

const TOKEN = "browser-sync-fixture-credential-".repeat(2);
const EVENTS = { type: "changed", sessions: false, events: true, commands: false };
const SESSIONS = { type: "changed", sessions: true, events: false, commands: false };
const COMMANDS = { type: "changed", sessions: false, events: false, commands: true };

function session(id = "session-a"): Session {
  return {
    id, nativeSessionId: id, machineId: "machine", generation: "generation", adapter: "extension",
    title: "Browser sync fixture", cwd: process.cwd(), activity: "idle", connected: true,
    updatedAt: new Date().toISOString(),
    capabilities: { read: true, prompt: true, interrupt: true, terminal: false },
  };
}

function event(sessionId = "session-a", type = "assistant.message"): BridgeEvent {
  return {
    id: randomUUID(), sessionId, generation: "generation", type, timestamp: new Date().toISOString(),
    data: { content: `Private payload stays in HTTP, never notifications: ${TOKEN}` },
  };
}

function origin(server: Server): string {
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return `http://127.0.0.1:${address.port}`;
}

class Inbox {
  readonly frames: Record<string, unknown>[] = [];
  private readonly arrival = new EventEmitter();

  constructor(readonly socket: WebSocket) {
    socket.on("message", (data) => {
      this.frames.push(JSON.parse(data.toString()) as Record<string, unknown>);
      this.arrival.emit("frame");
    });
  }

  async next(type: string): Promise<Record<string, unknown>> {
    const signal = AbortSignal.timeout(5000);
    for (;;) {
      const index = this.frames.findIndex((frame) => frame.type === type);
      if (index !== -1) return this.frames.splice(index, 1)[0]!;
      await once(this.arrival, "frame", { signal });
    }
  }

  async subscribe(sessionId: string | null): Promise<void> {
    this.socket.send(JSON.stringify({ type: "subscribe", sessionId }));
    assert.deepEqual(await this.next("subscribed"), { type: "subscribed", sessionId });
  }
}

async function quiet(...inboxes: Inbox[]): Promise<void> {
  await delay(125);
  for (const inbox of inboxes) assert.deepEqual(inbox.frames, [], "Idle or unrelated clients receive no notification");
}

async function fixture(context: TestContext, beforeClose?: () => Promise<void>): Promise<{ service: HistoryFixtureService; base: string; home: string; cookie: string }> {
  const home = await mkdtemp(join(process.cwd(), ".abr-browser-sync-"));
  const service = await startServer({ host: "127.0.0.1", port: 0, token: TOKEN, home });
  context.after(async () => {
    await beforeClose?.();
    await service.close();
    await rm(home, { recursive: true, force: true });
  });
  const base = origin(service.server);
  const response = await fetch(`${base}/api/auth/login`, {
    method: "POST", headers: { origin: base, authorization: `Bearer ${TOKEN}` },
  });
  assert.equal(response.status, 200);
  await response.arrayBuffer();
  const cookie = response.headers.get("set-cookie")?.split(";")[0];
  assert.ok(cookie);
  return { service, base, home, cookie };
}

async function browser(context: TestContext, base: string, cookie: string): Promise<Inbox> {
  const socket = new WebSocket(`${base.replace("http:", "ws:")}/bridge/browser`, { headers: { origin: base, cookie } });
  const inbox = new Inbox(socket);
  context.after(() => socket.terminate());
  await once(socket, "open");
  assert.deepEqual(await inbox.next("ready"), { type: "ready" });
  return inbox;
}

test("store observers only see committed events, deduplicate batches, and emit nothing on rollback", () => {
  const store = new BridgeStore(":memory:");
  const changes: StoreChange[] = [];
  const counts: number[] = [];
  const unsubscribe = store.onChange((change) => {
    changes.push(change);
    if (change.type === "events") counts.push(store.events(change.sessionId).length);
  });
  try {
    const first = event();
    assert.equal(store.addEvent(first), true);
    assert.deepEqual(changes.splice(0), [{ type: "events", sessionId: first.sessionId }]);
    assert.deepEqual(counts.splice(0), [1]);
    assert.equal(store.addEvent(first), false);
    assert.equal(store.addEvents([first, first]), 0);
    assert.throws(() => store.addEvent({ ...first, data: { content: "conflicting duplicate" } }), /different content/);
    assert.throws(() => store.addEvents([event(), { ...first, data: { content: "rollback earlier insertion" } }]), /different content/);
    assert.throws(() => store.addEvent({ ...event(), timestamp: "invalid" }));
    assert.equal(store.events(first.sessionId).length, 1);
    assert.deepEqual(changes, []);
    assert.deepEqual(counts, []);

    const second = event(), third = event(), other = event("session-b");
    assert.equal(store.addEvents([second, third, first, other, second]), 3);
    assert.deepEqual(changes.splice(0), [
      { type: "events", sessionId: first.sessionId }, { type: "events", sessionId: other.sessionId },
    ]);
    assert.deepEqual(counts.splice(0), [3, 1]);
    store.acknowledge(first.id);
    assert.deepEqual(changes, []);
    unsubscribe();
    unsubscribe();
    store.addEvent(event());
    assert.deepEqual(changes, []);
  } finally { store.close(); }
});

test("store observes effective inventory, command receipts and useful detail changes, not heartbeats or cache replays", () => {
  const store = new BridgeStore(":memory:");
  const changes: StoreChange[] = [];
  store.onChange((change) => changes.push(change));
  try {
    const target = session();
    store.putSession(target);
    assert.deepEqual(changes.splice(0), [{ type: "sessions" }]);
    store.putSession({ ...target, updatedAt: "2030-01-01T00:00:00.000Z" });
    assert.equal(store.getSession(target.id)?.updatedAt, "2030-01-01T00:00:00.000Z");
    assert.deepEqual(changes, []);
    store.putSession({ ...target, generation: "new-generation" });
    store.putSession({ ...target, capabilities: { ...target.capabilities, prompt: false } });
    store.offline(target.machineId);
    assert.deepEqual(changes.splice(0), [{ type: "sessions" }, { type: "sessions" }, { type: "sessions" }]);
    store.offline();
    assert.deepEqual(changes, []);

    const command: Command = { id: randomUUID(), sessionId: target.id, generation: target.generation, kind: "interrupt" };
    const queued = commandResult(command, "queued"), accepted = commandResult(command, "accepted");
    store.addCommand(command, queued);
    assert.deepEqual(changes.splice(0), [{ type: "commands" }]);
    assert.throws(() => store.addCommand(command, queued));
    assert.equal(store.setResult(queued), true);
    assert.equal(store.setResult({ ...queued, commandId: randomUUID() }), false);
    assert.deepEqual(changes, []);
    store.setResult(accepted);
    assert.deepEqual(changes.splice(0), [{ type: "commands" }]);
    store.setResult(accepted);
    assert.equal(store.setResult(queued), false);
    assert.equal(store.setResult(commandResult(command, "delivery_unknown")), false);
    assert.deepEqual(changes, []);
    store.setResult(commandResult(command, "completed"));
    assert.deepEqual(changes.splice(0), [{ type: "commands" }]);
    assert.equal(store.setResult(accepted), false);
    assert.deepEqual(changes, []);

    const details = { toolCallId: "tool-call", output: "Recovered detail" };
    store.cacheToolDetails(target.id, target.generation, { toolCallId: details.toolCallId });
    assert.deepEqual(changes, []);
    store.cacheToolDetails(target.id, target.generation, details);
    assert.deepEqual(changes.splice(0), [{ type: "events", sessionId: target.id }]);
    store.cacheToolDetails(target.id, target.generation, details);
    assert.deepEqual(changes, []);
    store.cacheToolDetails(target.id, target.generation, { ...details, output: "Additional detail" });
    assert.deepEqual(changes.splice(0), [{ type: "events", sessionId: target.id }]);
  } finally { store.close(); }
});

test("browser notifications scope one selected session, coalesce flags, and stay silent when idle", async (context) => {
  const { service, base, cookie } = await fixture(context);
  const a = await browser(context, base, cookie), b = await browser(context, base, cookie);
  const inventory = await browser(context, base, cookie);
  await a.subscribe("session-a");
  await b.subscribe("session-b");
  service.store.putSession(session());
  service.store.putSession(session("session-b"));
  for (const inbox of [a, b, inventory]) assert.deepEqual(await inbox.next("changed"), SESSIONS);
  await quiet(a, b, inventory);

  const events = Array.from({ length: 30 }, () => event());
  service.store.addEvents(events);
  assert.deepEqual(await a.next("changed"), EVENTS);
  await quiet(a, b, inventory);
  service.store.addEvents(events);
  assert.throws(() => service.store.addEvents([event(), { ...events[0]!, data: { content: "conflict" } }]), /different content/);
  const target = service.store.getSession("session-a")!;
  service.store.putSession({ ...target, updatedAt: "2030-01-01T00:00:00.000Z" });
  await quiet(a, b, inventory);

  const command: Command = { id: randomUUID(), sessionId: "session-a", generation: "generation", kind: "interrupt" };
  await service.store.addCommand(command, commandResult(command, "queued"));
  service.store.addEvents([event(), event("session-b")]);
  service.store.putSession({ ...target, activity: "running" });
  for (const inbox of [a, b]) {
    assert.deepEqual(await inbox.next("changed"), { type: "changed", sessions: true, events: true, commands: true });
  }
  assert.deepEqual(await inventory.next("changed"), { ...COMMANDS, sessions: true });
  await service.store.setResult(commandResult(command, "accepted"));
  for (const inbox of [a, b, inventory]) assert.deepEqual(await inbox.next("changed"), COMMANDS);

  // Pending changes for an old selection must not refresh the newly selected session.
  service.store.addEvent(event());
  await a.subscribe("session-b");
  await quiet(a, b, inventory);
  service.store.addEvent(event("session-b"));
  for (const inbox of [a, b]) assert.deepEqual(await inbox.next("changed"), EVENTS);
  await a.subscribe(null);
  await b.subscribe(null);
  await inventory.subscribe(null);
  service.store.addEvents([event(), event("session-b")]);
  await quiet(a, b, inventory);
  await a.subscribe("session-a");
  service.store.cacheToolDetails("session-a", "generation", { toolCallId: "call", output: "Useful detail" });
  assert.deepEqual(await a.next("changed"), EVENTS);
  service.store.cacheToolDetails("session-a", "generation", { toolCallId: "call", output: "Useful detail" });
  await quiet(a, b, inventory);

  const started = performance.now();
  a.socket.send(JSON.stringify({ type: "ping", id: "rtt-with-subscription" }));
  assert.deepEqual(await a.next("pong"), { type: "pong", id: "rtt-with-subscription" });
  assert.ok(performance.now() - started < 1000, "Ping is not queued behind cursor catchup");
});

test("zero-session daemon registration, hostname and disconnect changes refresh browser inventory without heartbeat storms", async (context) => {
  const { service, base, cookie } = await fixture(context);
  const inbox = await browser(context, base, cookie);
  await inbox.subscribe(null);
  const socket = new WebSocket(`${base.replace("http:", "ws:")}/bridge/daemon`, {
    headers: { authorization: `Bearer ${TOKEN}` },
  });

  context.after(() => socket.terminate());
  await once(socket, "open");
  const machineId = randomUUID();
  const snapshot = { type: "snapshot", machineId, hostname: "empty-host", sessions: [] };
  socket.send(JSON.stringify(snapshot));
  assert.deepEqual(await inbox.next("changed"), SESSIONS);
  assert.equal(service.store.machines()[0]?.connected, true);
  assert.deepEqual(service.store.sessions(), []);
  await quiet(inbox);

  for (let i = 0; i < 30; i++) {
    socket.send(JSON.stringify(snapshot));
    socket.send(JSON.stringify({ type: "heartbeat" }));
    socket.pong();
  }
  await quiet(inbox);
  socket.send(JSON.stringify({ ...snapshot, hostname: "renamed-empty-host" }));
  assert.deepEqual(await inbox.next("changed"), SESSIONS);
  assert.equal(service.store.machines()[0]?.hostname, "renamed-empty-host");
  socket.send(JSON.stringify({ type: "snapshot", machineId, sessions: [] }));
  await quiet(inbox);
  socket.close();
  assert.deepEqual(await inbox.next("changed"), SESSIONS);
  assert.equal(service.store.machines()[0]?.connected, false);
  assert.equal(service.store.machines()[0]?.hostname, "renamed-empty-host");
  await quiet(inbox);
});

test("panel subscriptions coalesce only watched session IDs and revert to selected-session notifications", async context => {
  const { service, base, cookie } = await fixture(context);
  const inbox = await browser(context, base, cookie);
  const subscribe = async (sessionIds: string[]) => {
    inbox.socket.send(JSON.stringify({ type: "subscribe-many", sessionIds }));
    assert.deepEqual(await inbox.next("subscribed-many"), { type: "subscribed-many", sessionIds });
  };
  await subscribe(["session-a", "session-b"]);
  service.store.addEvents([event(), event(), event("session-b"), event("unwatched")]);
  assert.deepEqual(await inbox.next("changed"), { ...EVENTS, sessionIds: ["session-a", "session-b"] });
  await quiet(inbox);
  service.store.addEvent(event());
  await subscribe(["session-b"]);
  await quiet(inbox);
  service.store.addEvents([event(), event("session-b")]);
  assert.deepEqual(await inbox.next("changed"), { ...EVENTS, sessionIds: ["session-b"] });
  await inbox.subscribe("session-a");
  service.store.addEvents([event(), event("session-b")]);
  assert.deepEqual(await inbox.next("changed"), EVENTS);
  await subscribe([]);
  service.store.addEvents([event(), event("session-b")]);
  await quiet(inbox);
});

test("multipart subscriptions keep the previous set live until commit and notify only exact targets", async context => {
  const { service, base, cookie } = await fixture(context);
  const inbox = await browser(context, base, cookie);
  await inbox.subscribe("previous");
  const ids = Array.from({ length: 90 }, (_, i) => `panel-${i}`);
  for (let i = 0; i < ids.length; i += 8)
    inbox.socket.send(JSON.stringify({ type: "subscribe-part", sessionIds: ids.slice(i, i + 8) }));
  service.store.addEvents([event(ids[89]), event("previous")]);
  assert.deepEqual(await inbox.next("changed"), EVENTS);
  inbox.socket.send(JSON.stringify({ type: "subscribe-commit", id: "1" }));
  assert.deepEqual(await inbox.next("subscribed-commit"), { type: "subscribed-commit", id: "1" });
  service.store.addEvents([event(ids[89]), event("previous"), event(ids[0])]);
  assert.deepEqual(await inbox.next("changed"), { ...EVENTS, sessionIds: [ids[89], ids[0]] });
});

test("oversized or duplicate panel subscription frames fail explicitly", async context => {
  const { base, cookie } = await fixture(context);
  for (const sessionIds of [Array.from({ length: 65 }, (_, i) => String(i)), ["a", "a"]]) {
    const inbox = await browser(context, base, cookie);
    const closed = once(inbox.socket, "close");
    inbox.socket.send(JSON.stringify({ type: "subscribe-many", sessionIds }));
    const [code] = await closed;
    assert.equal(code, 1008);
  }
});

test("ready and subscription acknowledgements recover writes missed before subscribing or reconnecting through HTTP cursors", async (context) => {
  const { service, base, cookie } = await fixture(context);
  service.store.putSession(session());
  const first = { ...event("session-a", "user.message"), data: { content: "needle first question" } };
  service.store.addEvent(first);
  const inbox = await browser(context, base, cookie);
  service.store.addEvent({ ...event(), data: { content: "needle before subscription" } });
  await inbox.subscribe("session-a");
  const read = async (cursor: number): Promise<SyncPage> => {
    const response = await fetch(`${base}/api/sessions/session-a/sync?after=${cursor}&usersAfter=${cursor}&searchAfter=${cursor}&q=needle`, { headers: { cookie } });
    assert.equal(response.status, 200);
    return await response.json() as SyncPage;
  };
  const before = await read(0);
  assert.equal(before.events.events.length, 2);
  assert.equal(before.users.messages.length, 1);
  assert.equal(before.search?.events.length, 2);
  const closed = once(inbox.socket, "close");
  inbox.socket.close();
  await closed;
  const offlineEvent = { ...event("session-a", "user.message"), generation: "later-generation", data: { content: "needle while disconnected" } };
  service.store.addEvent(offlineEvent);
  const reconnected = await browser(context, base, cookie);
  await reconnected.subscribe("session-a");
  const caughtUp = await read(before.highWatermark);
  assert.deepEqual(caughtUp.events.events.map((entry) => entry.event.id), [offlineEvent.id]);
  assert.deepEqual(caughtUp.users.messages.map((entry) => entry.id), [offlineEvent.id]);
  assert.deepEqual(caughtUp.search?.events.map((entry) => entry.event.id), [offlineEvent.id]);
  assert.equal(caughtUp.events.events[0]?.event.generation, "later-generation");
  assert.deepEqual(await reconnected.next("changed"), { type: "changed", sessions: true, events: false, commands: false });
  await quiet(reconnected);
});

test("revocation and expiration prevent already queued pushes without waiting for a browser ping", async (context) => {
  for (const expire of [false, true]) {
    const { service, base, cookie } = await fixture(context);
    const inbox = await browser(context, base, cookie);
    await inbox.subscribe("session-a");
    const closed = once(inbox.socket, "close");
    service.store.addEvent(event());
    const hash = hashWebSessionSecret(cookie.slice(cookie.indexOf("=") + 1));
    if (expire) await service.store.saveBrowserSession(hash, credentialFingerprint(TOKEN), "2000-01-01T00:00:00.000Z");
    else await service.store.revokeBrowserSession(hash);
    const [code] = await closed as [number];
    assert.equal(code, 4401);
    assert.deepEqual(inbox.frames, []);
    service.store.addEvent(event());
    await quiet(inbox);
  }
});

test("malformed, binary and command browser frames close instead of executing work", async (context) => {
  const { service, base, cookie } = await fixture(context);
  const command: Command = { id: randomUUID(), sessionId: "session-a", generation: "generation", kind: "interrupt" };
  const frames = [
    "{", "[]", "null", JSON.stringify({ type: "command", command }),
    JSON.stringify({ type: "subscribe" }), JSON.stringify({ type: "subscribe", sessionId: 4 }),
    JSON.stringify({ type: "subscribe", sessionId: "" }), JSON.stringify({ type: "subscribe", sessionId: "s".repeat(513) }),
    JSON.stringify({ type: "subscribe", sessionId: "session-a", command }),
    JSON.stringify({ type: "ping", id: "" }), JSON.stringify({ type: "ping", id: "p".repeat(129) }),
    Buffer.from(JSON.stringify({ type: "ping", id: "binary" })),
  ];
  for (const frame of frames) {
    const inbox = await browser(context, base, cookie);
    const closed = once(inbox.socket, "close");
    inbox.socket.send(frame);
    assert.equal((await closed as [number])[0], 1008);
    assert.deepEqual(inbox.frames, []);
  }
  assert.equal(await service.store.command(command.id), undefined);
});

class ControlledSocket extends EventEmitter {
  readyState: number = WebSocket.OPEN;
  bufferedAmount = 0;
  readonly frames: Record<string, unknown>[] = [];
  closeCode: number | undefined;
  terminated = false;
  send(frame: string, callback: (error?: Error) => void): void {
    this.frames.push(JSON.parse(frame) as Record<string, unknown>);
    callback();
  }
  close(code: number): void {
    this.closeCode = code;
    this.readyState = WebSocket.CLOSING;
  }
  terminate(): void {
    this.terminated = true;
    this.readyState = WebSocket.CLOSED;
    this.emit("close");
  }
}

test("multi-panel event bursts visit only indexed subscribers and preserve retained pending changes", context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const store = new BridgeStore(":memory:");
  const wss = new WebSocketServer({ noServer: true });
  const sync = new BrowserSync(wss, store, new WebAuth(TOKEN, store));
  const secret = "a".repeat(64);
  store.saveBrowserSession(hashWebSessionSecret(secret), credentialFingerprint(TOKEN), "2099-01-01T00:00:00.000Z");
  const request = { headers: { host: "localhost", origin: "https://localhost", cookie: `${WEB_SESSION_COOKIE}=${secret}` } } as IncomingMessage;
  const sockets = Array.from({ length: 64 }, () => new ControlledSocket());
  const subscribe = (socket: ControlledSocket, sessionIds: string[]) =>
    socket.emit("message", Buffer.from(JSON.stringify({ type: "subscribe-many", sessionIds })), false);
  try {
    sockets.forEach((socket, i) => { wss.emit("connection", socket, request); subscribe(socket, [`session-${i}`]); socket.frames.length = 0; });
    const clients: unknown = Reflect.get(sync, "clients");
    assert.ok(clients instanceof Map);
    const scans = [context.mock.method(clients, "values"), context.mock.method(clients, "keys"), context.mock.method(clients, Symbol.iterator)];
    for (let i = 0; i < 100; i++) store.addEvent(event("session-0"));
    store.addEvent(event("unwatched"));
    context.mock.timers.tick(50);
    assert.deepEqual(sockets[0]!.frames.splice(0), [{ ...EVENTS, sessionIds: ["session-0"] }]);
    assert.ok(sockets.slice(1).every(socket => socket.frames.length === 0));
    assert.ok(scans.every(scan => scan.mock.callCount() === 0), "Event delivery must not scan the full connection map");
    store.addEvent(event("session-0"));
    subscribe(sockets[0]!, ["session-0", "new-panel"]);
    sockets[0]!.frames.length = 0;
    context.mock.timers.tick(50);
    assert.deepEqual(sockets[0]!.frames.splice(0), [{ ...EVENTS, sessionIds: ["session-0"] }],
      "Retained changes must survive adding a panel: only newly added panels perform acknowledgement catchup");
    subscribe(sockets[0]!, []);
    sockets[0]!.frames.length = 0;
    store.addEvent(event("session-0"));
    context.mock.timers.tick(50);
    assert.deepEqual(sockets[0]!.frames, []);
    sockets[1]!.terminate();
    store.addEvent(event("session-1"));
    context.mock.timers.tick(50);
    assert.deepEqual(sockets[1]!.frames, []);

    const socket = sockets[0]!;
    socket.emit("message", Buffer.from(JSON.stringify({ type: "subscribe", sessionId: "session-0" })), false);
    socket.frames.length = 0;
    store.addEvent(event("session-0"));
    store.putSession(session("inventory-only"));
    const command = { id: randomUUID(), sessionId: "session-0", generation: "generation", kind: "interrupt" as const };
    store.addCommand(command, commandResult(command, "queued"));
    subscribe(socket, ["session-0", "session-1"]);
    socket.frames.length = 0;
    context.mock.timers.tick(50);
    assert.deepEqual(socket.frames.splice(0), [{
      type: "changed", sessions: true, events: true, commands: true, sessionIds: ["session-0"],
    }], "Changing subscription shape retains coalesced flags and still-watched events");

    store.addEvent(event("session-1"));
    store.putSession(session("another-inventory"));
    socket.emit("message", Buffer.from(JSON.stringify({ type: "subscribe", sessionId: "session-0" })), false);
    socket.frames.length = 0;
    context.mock.timers.tick(50);
    assert.deepEqual(socket.frames.splice(0), [SESSIONS], "Single-session acknowledgement replaces stale event flags, not inventory flags");
  } finally { sync.close(); wss.close(); store.close(); }
});

test("bounded coalescing sends at most every 50ms, disconnects slow sockets, and detaches on shutdown", (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const store = new BridgeStore(":memory:");
  const wss = new WebSocketServer({ noServer: true });
  const sync = new BrowserSync(wss, store, new WebAuth(TOKEN, store));
  const secret = "a".repeat(64);
  store.saveBrowserSession(hashWebSessionSecret(secret), credentialFingerprint(TOKEN), "2099-01-01T00:00:00.000Z");
  const request = { headers: { host: "localhost", origin: "https://localhost", cookie: `${WEB_SESSION_COOKIE}=${secret}` } } as IncomingMessage;
  const socket = new ControlledSocket();
  try {
    wss.emit("connection", socket, request);
    assert.deepEqual(socket.frames.splice(0), [{ type: "ready" }]);
    socket.emit("message", Buffer.from(JSON.stringify({ type: "subscribe", sessionId: "session-a" })), false);
    assert.deepEqual(socket.frames.splice(0), [{ type: "subscribed", sessionId: "session-a" }]);
    for (let i = 0; i < 100; i++) store.addEvent(event());
    context.mock.timers.tick(49);
    assert.deepEqual(socket.frames, []);
    context.mock.timers.tick(1);
    assert.deepEqual(socket.frames.splice(0), [EVENTS]);
    store.addEvents(Array.from({ length: 100 }, () => event()));
    context.mock.timers.tick(49);
    assert.deepEqual(socket.frames, []);
    context.mock.timers.tick(1);
    assert.deepEqual(socket.frames.splice(0), [EVENTS]);

    socket.bufferedAmount = 64 * 1024;
    store.addEvent(event());
    context.mock.timers.tick(50);
    assert.deepEqual(socket.frames, []);
    assert.equal(socket.closeCode, 1013);
    assert.equal(socket.terminated, false);
    context.mock.timers.tick(1000);
    assert.equal(socket.terminated, true);
    const healthy = new ControlledSocket();
    wss.emit("connection", healthy, request);
    healthy.frames.splice(0);
    store.putSession(session());
    sync.close();
    context.mock.timers.tick(500);
    store.putSession(session("session-b"));
    context.mock.timers.tick(500);
    assert.deepEqual(healthy.frames, []);
  } finally {
    sync.close();
    wss.close();
    store.close();
  }
});

test("push authentication rechecks Origin and errors never disclose frame contents or credentials", (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const store = new BridgeStore(":memory:");
  const wss = new WebSocketServer({ noServer: true });
  const sync = new BrowserSync(wss, store, new WebAuth(TOKEN, store));
  const secret = "a".repeat(64);
  store.saveBrowserSession(hashWebSessionSecret(secret), credentialFingerprint(TOKEN), "2099-01-01T00:00:00.000Z");
  const request = { headers: { host: "localhost", origin: "https://localhost", cookie: `${WEB_SESSION_COOKIE}=${secret}` } } as IncomingMessage;
  const socket = new ControlledSocket();
  const logs: unknown[][] = [];
  context.mock.method(console, "error", (...args: unknown[]) => { logs.push(args); });
  try {
    wss.emit("connection", socket, request);
    socket.frames.splice(0);
    store.putSession(session());
    request.headers.origin = "http://evil.example";
    context.mock.timers.tick(50);
    assert.equal(socket.closeCode, 1008);
    assert.deepEqual(socket.frames, []);
    socket.emit("error", new Error(`Must not expose ${TOKEN} or ${secret}`));
    assert.doesNotMatch(JSON.stringify(logs), new RegExp(`${TOKEN}|${secret}`));
  } finally {
    sync.close();
    wss.close();
    store.close();
  }
});

test("extension history hints and durable command receipts flow into bounded browser notifications", async (context) => {
  let daemon: RunningService | undefined;
  const { service, base, home, cookie } = await fixture(context, async () => { await daemon?.close(); });
  const machineId = randomUUID();
  const daemonToken = "daemon-browser-sync-fixture-".repeat(2);
  daemon = await startDaemon({
    host: "127.0.0.1", port: 0, token: daemonToken, home, machineId, upstream: { url: base, token: TOKEN },
  });
  const registeredBy = Date.now() + 5000;
  while (!service.store.machines().some(machine => machine.id === machineId && machine.connected)) {
    if (Date.now() > registeredBy) throw new Error("Daemon did not register its inventory");
    await delay(10);
  }
  const target = sessionKey(machineId, "extension", "browser-pipeline-fixture");
  const inbox = await browser(context, base, cookie);
  await inbox.subscribe(target);
  const extension = new WebSocket(`${origin(daemon.server).replace("http:", "ws:")}/bridge/extension`, ["abr", `abr-token.${daemonToken}`]);
  const extensionInbox = new Inbox(extension);
  context.after(() => extension.terminate());
  await once(extension, "open");
  extension.send(JSON.stringify({
    type: "register",
    session: {
      nativeSessionId: "browser-pipeline-fixture", generation: "generation", title: "Browser pipeline",
      cwd: home, capabilities: { read: true, prompt: true, interrupt: true, terminal: false }, activity: "idle",
    },
  }));
  assert.deepEqual(await extensionInbox.next("registered"), { type: "registered", sessionId: target });
  assert.deepEqual(await inbox.next("changed"), SESSIONS);
  const emitted = event(target);
  extension.send(JSON.stringify({ type: "event", event: emitted }));
  assert.deepEqual(await extensionInbox.next("ack"), { type: "ack", eventId: emitted.id });
  assert.deepEqual(await inbox.next("changed"), { ...EVENTS, sessions: true });
  const response = await fetch(`${base}/api/sessions/${encodeURIComponent(target)}/sync?after=0&usersAfter=0`, { headers: { cookie } });
  assert.equal(response.status, 200);
  const page = await response.json() as SyncPage;
  assert.equal(page.events.events.length, 0, "SDK activity hints never populate the synthetic native provider");
  assert.doesNotMatch(JSON.stringify(page), new RegExp(TOKEN));
  extension.send(JSON.stringify({ type: "event", event: emitted }));
  await extensionInbox.next("ack");
  assert.deepEqual(await inbox.next("changed"), EVENTS);
  await quiet(inbox);

  const command: Command = { id: randomUUID(), sessionId: target, generation: "generation", kind: "prompt", text: "Read target must remain explicit" };
  const headers = { cookie, origin: base, "content-type": "application/json" };
  const rejected = await fetch(`${base}/api/commands`, { method: "POST", headers, body: JSON.stringify({ ...command, generation: "stale" }) });
  assert.equal(rejected.status, 409);
  await rejected.arrayBuffer();
  assert.equal(await service.store.command(command.id), undefined);
  const submitted = await fetch(`${base}/api/commands`, { method: "POST", headers, body: JSON.stringify(command) });
  assert.equal(submitted.status, 202);
  await submitted.arrayBuffer();
  assert.deepEqual(await extensionInbox.next("command"), { type: "command", command });
  assert.deepEqual(await inbox.next("changed"), COMMANDS);
  extension.send(JSON.stringify({ type: "result", result: commandResult(command, "accepted") }));
  assert.deepEqual(await inbox.next("changed"), COMMANDS);
  const receipt = await fetch(`${base}/api/commands/${command.id}`, { headers: { cookie } });
  assert.equal(receipt.status, 200);
  assert.equal((await receipt.json() as { result: { status: string } }).result.status, "accepted");
  const disconnected = once(extension, "close");
  extension.close();
  await disconnected;
  assert.deepEqual(await inbox.next("changed"), SESSIONS);
});
