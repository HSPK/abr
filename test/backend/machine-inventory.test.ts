import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import type { Server } from "node:http";
import { hostname } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import WebSocket from "ws";
import { ErgaClient } from "../../dist/client.js";
import { startDaemon } from "../../dist/daemon.js";
import { sessionKey, wireSchema, type Machine, type Session } from "../../dist/protocol.js";
import { startServer } from "../../dist/server.js";
import type { RunningService } from "../../dist/shared/service.js";
import { BridgeStore, type StoreChange } from "../../dist/storage/store.js";
import { teamsStatusSchema } from "../../dist/protocol/teams-protocol.js";

const TOKEN = "machine-inventory-fixture-credential-".repeat(2);
const emptyMetadata = {
  annotations: {}, readMarkers: {}, favorites: { revision: 0, items: [] }, aliases: [], projectColors: [], teamsConnections: [],
};

interface Inventory {
  sessions: Session[];
  machines: Machine[];
  teams?: unknown;
  version?: string;
}

function origin(server: Server): string {
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return `http://127.0.0.1:${address.port}`;
}

function session(machineId: string): Session {
  return {
    id: sessionKey(machineId, "extension", "archived"), nativeSessionId: "archived", machineId,
    generation: "original-generation", adapter: "extension", title: "Archived fixture",
    cwd: process.cwd(), connected: false, activity: "unknown", updatedAt: "2020-01-01T00:00:00.000Z",
    capabilities: { read: true, prompt: false, interrupt: false, terminal: false },
  };
}

async function fixture(context: TestContext, beforeClose?: () => Promise<void>): Promise<{ service: RunningService; base: string; home: string }> {
  const home = await mkdtemp(join(process.cwd(), ".abr-machine-inventory-"));
  const service = await startServer({ host: "127.0.0.1", port: 0, token: TOKEN, home });
  context.after(async () => {
    await beforeClose?.();
    await service.close();
    await rm(home, { recursive: true, force: true });
  });
  return { service, base: origin(service.server), home };
}

async function inventory(base: string): Promise<Inventory> {
  const response = await fetch(`${base}/api/sessions`, { headers: { authorization: `Bearer ${TOKEN}` } });
  assert.equal(response.status, 200);
  return await response.json() as Inventory;
}

async function until<T>(read: () => Promise<T>, ready: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 5000;
  for (;;) {
    const result = await read();
    if (ready(result)) return result;
    if (Date.now() > deadline) throw new Error("Timed out waiting for machine inventory");
    await delay(10);
  }
}

async function contact(socket: WebSocket): Promise<void> {
  const reply = once(socket, "message", { signal: AbortSignal.timeout(5000) });
  socket.send(JSON.stringify({ type: "heartbeat" }));
  assert.deepEqual(JSON.parse(String((await reply)[0])), { type: "heartbeat" });
}

async function daemon(context: TestContext, base: string, machineId: string, sessions: Session[] = [], hostname?: string): Promise<WebSocket> {
  const socket = new WebSocket(`${base.replace("http:", "ws:")}/bridge/daemon`, {
    headers: { authorization: `Bearer ${TOKEN}` },
  });
  context.after(() => socket.terminate());
  await once(socket, "open");
  socket.send(JSON.stringify({ type: "snapshot", machineId, sessions, ...(hostname === undefined ? {} : { hostname }) }));
  await contact(socket);
  return socket;
}

test("authenticated inventory includes empty daemons and does not infer daemon liveness from sessions", async (context) => {
  const { base } = await fixture(context);
  const emptyId = randomUUID(), archivedId = randomUUID();
  await daemon(context, base, emptyId);
  await daemon(context, base, archivedId, [session(archivedId)]);
  const current = await inventory(base);
  assert.deepEqual(current.sessions, [session(archivedId)]);
  assert.ok(Array.isArray(current.machines), "authenticated /api/sessions must include a machine registry");
  assert.deepEqual(current.machines.map(({ id, connected }) => ({ id, connected })),
    [emptyId, archivedId].sort().map((id) => ({ id, connected: true })));
  for (const machine of current.machines) {
    assert.equal(machine.hostname, undefined, "old daemons do not invent hostnames");
    assert.ok(machine.lastSeenAt && Date.parse(machine.lastSeenAt) > Date.parse("2020-01-01T00:00:00.000Z"));
  }
});

test("disconnect retains empty machines and session history with the last actual daemon contact", async (context) => {
  const { service, base } = await fixture(context);
  const machineId = randomUUID(), emptyId = randomUUID();
  const target = { ...session(machineId), connected: true };
  const active = await daemon(context, base, machineId, [target], "workstation.example");
  const empty = await daemon(context, base, emptyId);
  const event = {
    id: randomUUID(), sessionId: target.id, generation: target.generation,
    type: "assistant.message", timestamp: target.updatedAt, data: { content: "Retained journal entry" },
  };
  const acknowledged = once(active, "message");
  active.send(JSON.stringify({ type: "event", event }));
  assert.deepEqual(JSON.parse(String((await acknowledged)[0])), { type: "ack", eventId: event.id });
  await contact(active);
  const before = await inventory(base);
  await delay(15);
  active.close();
  empty.close();
  const offline = await until(() => inventory(base), (current) => current.machines.every((machine) => !machine.connected));
  assert.deepEqual(offline.machines, before.machines.map((machine) => ({ ...machine, connected: false })));
  assert.equal(offline.sessions[0]?.connected, false);
  assert.equal(offline.sessions[0]?.id, target.id);
  assert.equal(offline.sessions[0]?.generation, target.generation);
  assert.equal("events" in service.store, false);
});

test("a queued Claude prompt outlives the ordinary deadline but not its daemon connection", async context => {
  const { base, service } = await fixture(context);
  const machineId = randomUUID();
  const target: Session = { ...session(machineId), adapter: "claude", id: sessionKey(machineId, "claude", "archived"),
    connected: true, capabilities: { read: true, prompt: true, interrupt: true, terminal: false,
      input: { modes: ["immediate", "enqueue"], defaultMode: "immediate", slashCommands: [] } } };
  const socket = await daemon(context, base, machineId, [target]);
  const client = new ErgaClient(base, TOKEN);
  const status = async (id: string) => (await service.store.commandReceipt(id))?.result.status;
  await assert.rejects(client.interrupt(target), /confirm Claude Stop timing/);
  socket.send(JSON.stringify({ type: "snapshot", machineId, sessions: [target], stopCheck: true }));
  await contact(socket);
  const frames: ReturnType<typeof wireSchema.parse>[] = [];
  socket.on("message", data => frames.push(wireSchema.parse(JSON.parse(String(data)))));
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const prompt = await client.send(target, "wait for the current turn", "enqueue");
  const interrupt = await client.interrupt(target);
  context.mock.timers.tick(30_001);
  context.mock.timers.reset();
  await until(async () => frames.length, n => n === 2);
  const [queued, stop] = frames;
  assert.ok(queued?.type === "command" && queued.stopDeadline === undefined);
  assert.ok(stop?.type === "command" && stop.stopCheck && stop.stopDeadline);
  await until(() => status(interrupt.commandId), value => value === "delivery_unknown");
  assert.equal(await status(prompt.commandId), "queued");
  socket.send(JSON.stringify({ type: "result", result: { ...prompt, status: "accepted" } }));
  await until(() => status(prompt.commandId), value => value === "accepted");

  const replaced = await client.send(target, "do not retry on replacement");
  const replacement = await daemon(context, base, machineId, [target]);
  await until(() => status(replaced.commandId), value => value === "delivery_unknown");
  const disconnected = await client.send(target, "do not retry on disconnect");
  replacement.close();
  await until(() => status(disconnected.commandId), value => value === "delivery_unknown");
  assert.equal(await status(prompt.commandId), "accepted");
});

test("a replacement connection retains the hostname and cannot be offlined by the stale socket close", async (context) => {
  const { base } = await fixture(context);
  const machineId = randomUUID();
  const first = await daemon(context, base, machineId, [], "original-host");
  const closed = once(first, "close");
  const target = { ...session(machineId), generation: "replacement-generation", connected: true };
  const replacement = await daemon(context, base, machineId, [target]);
  assert.equal((await closed)[0], 1000);
  await delay(25);
  await contact(replacement);
  const current = await inventory(base);
  assert.equal(current.machines.length, 1);
  assert.equal(current.machines[0]?.connected, true);
  assert.equal(current.machines[0]?.hostname, "original-host");
  assert.deepEqual(current.sessions, [target]);

  replacement.send(JSON.stringify({ type: "snapshot", machineId, hostname: "renamed-host", sessions: [] }));
  await contact(replacement);
  const renamed = await inventory(base);
  assert.equal(renamed.machines[0]?.hostname, "renamed-host");
  assert.equal(renamed.machines[0]?.connected, true);
  assert.equal(renamed.sessions[0]?.connected, false, "empty snapshots offline sessions, not their daemon");
  assert.equal(renamed.sessions[0]?.generation, target.generation);

  replacement.send(JSON.stringify({ type: "snapshot", machineId, sessions: [] }));
  await contact(replacement);
  assert.equal((await inventory(base)).machines[0]?.hostname, "renamed-host");
  replacement.close();
  await until(() => inventory(base), (value) => value.machines[0]?.connected === false);
  await daemon(context, base, machineId);
  assert.equal((await inventory(base)).machines[0]?.hostname, "renamed-host", "legacy reconnects preserve reported hostnames");
});

test("server restart retains zero-session machines offline without inventing a new contact", async (context) => {
  const home = await mkdtemp(join(process.cwd(), ".abr-machine-restart-"));
  let service: RunningService | undefined = await startServer({ host: "127.0.0.1", port: 0, token: TOKEN, home });
  context.after(async () => {
    await service?.close();
    await rm(home, { recursive: true, force: true });
  });
  const machineId = randomUUID();
  await daemon(context, origin(service.server), machineId, [], "empty-host");
  const connected = await inventory(origin(service.server));
  await service.close();
  service = undefined;
  await delay(15);
  service = await startServer({ host: "127.0.0.1", port: 0, token: TOKEN, home });
  const { teams, version, ...restored } = await inventory(origin(service.server));
  assert.equal(teamsStatusSchema.parse(teams).status, "disconnected");
  assert.match(String(version), /^[a-f0-9]{24}$/);
  assert.deepEqual(restored, {
    sessions: [], machines: connected.machines.map((machine) => ({ ...machine, connected: false })), ...emptyMetadata,
  });
});

test("legacy session-only journals list machine IDs without inferred hostnames or contact timestamps", async (context) => {
  const home = await mkdtemp(join(process.cwd(), ".abr-machine-legacy-"));
  let service: RunningService | undefined;
  context.after(async () => {
    await service?.close();
    await rm(home, { recursive: true, force: true });
  });
  const machineId = randomUUID(), otherId = randomUUID();
  const legacy = new DatabaseSync(join(home, "server.sqlite"));
  legacy.exec("CREATE TABLE sessions (id TEXT PRIMARY KEY, body TEXT NOT NULL)");
  for (const target of [session(machineId), { ...session(otherId), connected: true }]) {
    legacy.prepare("INSERT INTO sessions VALUES (?,?)").run(target.id, JSON.stringify(target));
  }
  legacy.close();
  service = await startServer({ host: "127.0.0.1", port: 0, token: TOKEN, home });
  const base = origin(service.server);
  const current = await inventory(base);
  assert.equal(current.sessions.length, 2);
  assert.ok(current.sessions.every((target) => !target.connected));
  assert.deepEqual(current.machines, [machineId, otherId].sort().map((id) => ({ id, connected: false })));
  await daemon(context, base, machineId, [], "reported-host");
  const registered = (await inventory(base)).machines.find((machine) => machine.id === machineId)!;
  assert.equal(registered.hostname, "reported-host");
  assert.equal(registered.connected, true);
  assert.ok(registered.lastSeenAt);
});

test("machine contacts have bounded journal writes and notify only liveness or hostname changes", async (context) => {
  const home = await mkdtemp(join(process.cwd(), ".abr-machine-contact-"));
  const path = join(home, "server.sqlite");
  let store = new BridgeStore(path);
  const db = new DatabaseSync(path, { readOnly: true });
  context.after(async () => {
    db.close();
    store.close();
    await rm(home, { recursive: true, force: true });
  });
  const changes: StoreChange[] = [];
  const observations: Machine[][] = [];
  store.onChange((change) => { changes.push(change); observations.push(store.machines()); });
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-01-01T00:00:00.000Z") });
  const id = randomUUID();
  store.registerMachine(id, "observed-host");
  const registered = store.machines()[0]!;
  assert.deepEqual(changes.splice(0), [{ type: "sessions" }]);
  assert.deepEqual(observations.splice(0), [[registered]], "observers read committed registry metadata");
  const version = () => db.prepare("PRAGMA data_version").get()?.data_version;
  const savedAt = () => db.prepare("SELECT last_seen_at FROM machines WHERE id=?").get(id)?.last_seen_at;
  const firstVersion = version();
  context.mock.timers.tick(59999);
  for (let i = 0; i < 100; i++) {
    store.touchMachine(id);
    store.registerMachine(id);
    store.registerMachine(id, "observed-host");
  }
  assert.equal(version(), firstVersion, "frequent contacts and unchanged snapshots do not write the journal");
  assert.equal(savedAt(), registered.lastSeenAt);
  assert.equal(store.machines()[0]?.lastSeenAt, new Date().toISOString(), "HTTP inventory can read the latest contact");
  assert.deepEqual(changes, []);
  context.mock.timers.tick(1);
  store.touchMachine(id);
  assert.notEqual(version(), firstVersion);
  assert.equal(savedAt(), new Date().toISOString());
  assert.deepEqual(changes, [], "persisted heartbeats do not send browser refreshes");

  context.mock.timers.tick(1000);
  store.touchMachine(id);
  const lastContact = store.machines()[0]?.lastSeenAt;
  context.mock.timers.tick(1000);
  store.disconnectMachine(id);
  assert.equal(savedAt(), lastContact, "disconnect flushes the latest actual contact, not the disconnect time");
  assert.deepEqual(changes.splice(0), [{ type: "sessions" }]);
  store.disconnectMachine(id);
  store.touchMachine(id);
  assert.deepEqual(changes, []);
  assert.equal(store.machines()[0]?.connected, false);
  store.registerMachine(id);
  assert.equal(store.machines()[0]?.hostname, "observed-host");
  store.registerMachine(id, "new-host");
  assert.deepEqual(changes.splice(0), [{ type: "sessions" }, { type: "sessions" }]);
  const persisted = store.machines()[0]!;
  store.close();
  store = new BridgeStore(path);
  assert.deepEqual(store.machines(), [{ ...persisted, connected: false }], "connected state is never restored from a journal");
});

test("snapshot hostname is optional, bounded and nonblank while machine IDs stay exact", () => {
  const snapshot = { type: "snapshot", machineId: randomUUID(), sessions: [] };
  assert.deepEqual(wireSchema.parse(snapshot), snapshot);
  assert.deepEqual(wireSchema.parse({ ...snapshot, hostname: "  build-host.example  " }), { ...snapshot, hostname: "build-host.example" });
  assert.equal(wireSchema.safeParse({ ...snapshot, hostname: "h".repeat(255) }).success, true);
  for (const value of ["", " ", "\t\n", "h".repeat(256), null, 5]) {
    assert.equal(wireSchema.safeParse({ ...snapshot, hostname: value }).success, false);
  }
  assert.equal(wireSchema.safeParse({ ...snapshot, machineId: "" }).success, false);
});

test("invalid or cross-machine snapshots never register machine metadata or change session ownership", async (context) => {
  const { base } = await fixture(context);
  const machineId = randomUUID(), unrelatedId = randomUUID();
  const owner = await daemon(context, base, machineId, [session(machineId)], "owner-host");
  for (const snapshot of [
    { type: "snapshot", machineId: unrelatedId, hostname: " ", sessions: [] },
    { type: "snapshot", machineId: unrelatedId, hostname: "impostor-host", sessions: [session(machineId)] },
  ]) {
    const socket = new WebSocket(`${base.replace("http:", "ws:")}/bridge/daemon`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    context.after(() => socket.terminate());
    await once(socket, "open");
    const closed = once(socket, "close");
    socket.send(JSON.stringify(snapshot));
    assert.equal((await closed)[0], 1008);
  }
  await contact(owner);
  const current = await inventory(base);
  assert.equal(current.machines.length, 1);
  assert.equal(current.machines[0]?.id, machineId);
  assert.equal(current.machines[0]?.hostname, "owner-host");
  assert.equal(current.machines[0]?.connected, true);
  assert.deepEqual(current.sessions, [session(machineId)]);

  const closed = once(owner, "close");
  owner.send(JSON.stringify({ type: "snapshot", machineId: unrelatedId, hostname: "changed-host", sessions: [] }));
  assert.equal((await closed)[0], 1008);
  const offline = await until(() => inventory(base), (value) => value.machines[0]?.connected === false);
  assert.equal(offline.machines.length, 1);
  assert.equal(offline.machines[0]?.id, machineId);
  assert.equal(offline.machines[0]?.hostname, "owner-host");
});

test("machine inventory retains API authentication and redacts credentials in reported hostnames", async (context) => {
  const { base } = await fixture(context);
  const machineId = randomUUID();
  for (const headers of [{}, { authorization: "Bearer wrong-fixture-token" }]) {
    const response = await fetch(`${base}/api/sessions`, { headers });
    assert.equal(response.status, 401);
    assert.equal((await response.json() as Record<string, unknown>).machines, undefined);
  }
  const unauthorized = new WebSocket(`${base.replace("http:", "ws:")}/bridge/daemon`);
  const error = await new Promise<Error>((resolve) => unauthorized.once("error", resolve));
  assert.match(error.message, /401/);
  unauthorized.terminate();
  const { teams, version, ...empty } = await inventory(base);
  assert.equal(teamsStatusSchema.parse(teams).status, "disconnected");
  assert.match(String(version), /^[a-f0-9]{24}$/);
  assert.deepEqual(empty, { sessions: [], machines: [], ...emptyMetadata });

  await daemon(context, base, machineId, [], `host-${TOKEN}`);
  const login = await fetch(`${base}/api/auth/login`, {
    method: "POST", headers: { origin: base, authorization: `Bearer ${TOKEN}` },
  });
  assert.equal(login.status, 200);
  await login.arrayBuffer();
  const cookie = login.headers.get("set-cookie")?.split(";")[0];
  assert.ok(cookie);
  for (const headers of [{ cookie }, { authorization: `Bearer ${TOKEN}` }]) {
    const response = await fetch(`${base}/api/sessions`, { headers });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const text = await response.text();
    assert.ok(!text.includes(TOKEN));
    const result = JSON.parse(text) as Inventory;
    assert.deepEqual(result.sessions, []);
    assert.equal(result.machines[0]?.id, machineId);
    assert.equal(result.machines[0]?.hostname, "host-[redacted]");
    assert.deepEqual(Object.keys(result.machines[0]!).sort(), ["connected", "hostname", "id", "lastSeenAt"]);
  }
});

test("the actual daemon reports the OS hostname even before any session registers", async (context) => {
  let service: RunningService | undefined;
  const { base, home } = await fixture(context, async () => { await service?.close(); });
  const machineId = randomUUID();
  service = await startDaemon({
    host: "127.0.0.1", port: 0, token: "isolated-daemon-fixture-token-".repeat(2), home, machineId,
    upstream: { url: base, token: TOKEN },
  });
  const current = await until(() => inventory(base), (value) => value.machines.some((machine) => machine.id === machineId));
  assert.deepEqual(current.sessions, []);
  assert.equal(current.machines[0]?.hostname, hostname());
  assert.equal(current.machines[0]?.connected, true);
});
