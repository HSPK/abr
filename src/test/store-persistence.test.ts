import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { DatabaseSync } from "node:sqlite";
import WebSocket from "ws";
import { BridgeStore } from "../store.js";
import { RuntimeStore } from "../runtime-store.js";
import { PersistenceError } from "../store-persistence.js";
import { commandResult } from "../commands.js";
import { startServer } from "../server.js";
import { startDaemon } from "../daemon.js";
import { TeamsConnector } from "../teams-connector.js";
import { sessionKey, type Session, type Command, type WireMessage } from "../protocol.js";

const session = (machineId = randomUUID(), id = randomUUID()): Session => ({
  id: sessionKey(machineId, "extension", id), nativeSessionId: id, machineId, adapter: "extension",
  generation: "one", title: "Persistence fixture", cwd: "/tmp", connected: true, activity: "idle",
  updatedAt: new Date().toISOString(), capabilities: { read: true, prompt: true, interrupt: true, terminal: false },
});
async function until(predicate: () => boolean | Promise<boolean>) {
  for (let count = 0; count < 300; count++) { if (await predicate()) return; await delay(10); }
  assert.fail("Persistence fixture did not settle");
}
function release(gate: Int32Array) { Atomics.store(gate, 0, 0); Atomics.notify(gate, 0); }

test("blocked durable writes leave metadata reads and timers responsive, coalesce observations, and survive restart", async t => {
  const home = await mkdtemp(join(tmpdir(), "abr-persistence-")), path = join(home, "metadata.sqlite");
  const gate = new Int32Array(new SharedArrayBuffer(4));
  let store = await RuntimeStore.open(path, { writeGate: gate.buffer, timeoutMs: 120 });
  t.after(async () => { release(gate); await store.closeAsync(); await rm(home, { recursive: true, force: true }); });
  const original = session();
  store.putSession(original); await store.flush();
  const changes: string[] = [];
  store.onChange(change => changes.push(change.type));
  Atomics.store(gate, 0, 1);
  store.putSession({ ...original, title: "First pending title" });
  await delay(20);
  for (let index = 0; index < 1000; index++) store.putSession({ ...original, title: `Latest ${index}` });
  assert.equal(store.getSession(original.id)?.title, "Latest 999");
  assert.ok(store.persistenceStatus().pendingWrites <= 3);
  assert.deepEqual(changes, []);
  let ticks = 0;
  const timer = setInterval(() => ticks++, 10);
  try { await assert.rejects(store.flush(), PersistenceError); }
  finally { clearInterval(timer); }
  assert.ok(ticks >= 3, "The service event loop must remain active while the disk worker is blocked");
  const disk = new DatabaseSync(path, { readOnly: true });
  assert.equal(JSON.parse(String(disk.prepare("SELECT body FROM sessions WHERE id=?").get(original.id)!.body)).title, original.title);
  disk.close();
  release(gate); await store.flush();
  assert.ok(changes.length > 0 && changes.every(change => change === "sessions"), "Observers run only after writes commit");
  await store.closeAsync();
  store = await RuntimeStore.open(path);
  assert.equal(store.getSession(original.id)?.title, "Latest 999");
  assert.equal((await stat(path)).mode & 0o777, 0o600);
});

test("write backpressure rejects before mutation, preserves command fingerprints and excludes competing writers", async t => {
  const home = await mkdtemp(join(tmpdir(), "abr-persistence-limit-")), path = join(home, "metadata.sqlite");
  const gate = new Int32Array(new SharedArrayBuffer(4));
  const store = await RuntimeStore.open(path, { writeGate: gate.buffer, maxQueueWrites: 2 });
  t.after(async () => { release(gate); await store.closeAsync(); await rm(home, { recursive: true, force: true }); });
  const target = session();
  store.putSession(target); await store.flush();
  await assert.rejects(RuntimeStore.open(path), PersistenceError);
  const commands: Command[] = Array.from({ length: 3 }, () => ({
    id: randomUUID(), sessionId: target.id, generation: target.generation, kind: "prompt", text: "Synthetic only",
  }));
  Atomics.store(gate, 0, 1);
  const first = store.claimCommand(commands[0]!, commandResult(commands[0]!, "queued"));
  await delay(20);
  const second = store.claimCommand(commands[1]!, commandResult(commands[1]!, "queued"));
  await assert.rejects(store.claimCommand(commands[2]!, commandResult(commands[2]!, "queued")), /storage is busy/);
  release(gate); await Promise.all([first, second]);
  assert.equal(await store.command(commands[2]!.id), undefined);
  await store.setResult(commandResult(commands[0]!, "accepted"));
  const disk = new DatabaseSync(path, { readOnly: true });
  const saved = disk.prepare("SELECT body,fingerprint,result FROM commands WHERE id=?").get(commands[0]!.id)!;
  assert.doesNotMatch(String(saved.body), /Synthetic only/);
  assert.equal(saved.fingerprint, (await store.command(commands[0]!.id))?.fingerprint);
  assert.equal(JSON.parse(String(saved.result)).status, "accepted");
  disk.close();
});

test("a stalled durable Teams claim never becomes an outgoing message after recovery", async t => {
  const home = await mkdtemp(join(tmpdir(), "abr-teams-persistence-")), gate = new Int32Array(new SharedArrayBuffer(4));
  const store = await RuntimeStore.open(join(home, "metadata.sqlite"), { writeGate: gate.buffer, timeoutMs: 100 });
  const target = session(), sent: string[] = [];
  store.putSession(target); await store.flush();
  const connector = new TeamsConnector({ home, store, changed: () => {}, intervalMs: 10,
    submit: () => assert.fail("Manual Teams text must not become a prompt"),
    historyRead: () => assert.fail("Manual Teams text must not read history"),
    transport: () => ({
      health: async () => {},
      identity: async () => ({ oid: randomUUID(), tenant: randomUUID() }),
      register: async () => {},
      poll: async (_agent, _since, _ack, wait, signal) => { if (wait) await delay(10, undefined, { signal }); return []; },
      send: async (_agent, text) => { sent.push(text); },
    }),
  });
  t.after(async () => { release(gate); await connector.close(); await store.closeAsync(); await rm(home, { recursive: true, force: true }); });
  connector.control({ action: "connect", id: randomUUID(), expectedRevision: connector.status().revision,
    sessionId: target.id, generation: target.generation });
  await until(() => connector.status().status === "connected");
  sent.length = 0;
  Atomics.store(gate, 0, 1);
  const query = { id: randomUUID(), expectedRevision: connector.status().revision, sessionId: target.id, generation: target.generation, text: "Never send after timeout" };
  await assert.rejects(connector.send(query), PersistenceError);
  assert.deepEqual(sent, []);
  release(gate); await store.flush();
  assert.equal((await connector.send(query)).status, "delivery_unknown");
  assert.deepEqual(sent, []);
});

for (const blocked of ["server", "daemon"] as const) test(`${blocked} disk stalls do not block API/heartbeats or dispatch timed-out commands later`, async t => {
  const home = await mkdtemp(join(tmpdir(), `abr-${blocked}-stall-`)), token = "a".repeat(64), daemonToken = "b".repeat(64);
  const gate = new Int32Array(new SharedArrayBuffer(4)), target = session();
  await mkdir(join(home, "server")); await mkdir(join(home, "daemon"));
  const options = { timeoutMs: 150, writeGate: gate.buffer };
  const server = await startServer({ home: join(home, "server"), host: "127.0.0.1", port: 0, token,
    ...(blocked === "server" ? { persistence: options } : {}) });
  const serverAddress = server.server.address(); assert.ok(serverAddress && typeof serverAddress !== "string");
  const base = `http://127.0.0.1:${serverAddress.port}`;
  const daemon = await startDaemon({ home: join(home, "daemon"), host: "127.0.0.1", port: 0, token: daemonToken,
    machineId: target.machineId, upstream: { url: base, token },
    ...(blocked === "daemon" ? { persistence: options } : {}) });
  const daemonAddress = daemon.server.address(); assert.ok(daemonAddress && typeof daemonAddress !== "string");
  const local = `http://127.0.0.1:${daemonAddress.port}`;
  const socket = new WebSocket(`${local.replace("http:", "ws:")}/bridge/extension`, ["abr", `abr-token.${daemonToken}`]);
  const frames: WireMessage[] = [];
  socket.on("message", data => frames.push(JSON.parse(String(data)) as WireMessage));
  t.after(async () => {
    release(gate); socket.terminate(); await daemon.close(); await server.close(); await rm(home, { recursive: true, force: true });
  });
  await once(socket, "open");
  socket.send(JSON.stringify({ type: "register", session: {
    nativeSessionId: target.nativeSessionId, generation: target.generation, title: target.title, cwd: target.cwd,
    activity: "idle", capabilities: target.capabilities,
  } }));
  await until(() => Boolean(server.store.getSession(target.id)?.connected));
  await daemon.store.flush(); await server.store.flush();
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const login = await fetch(`${base}/api/auth/login`, { method: "POST", headers: { ...headers, origin: base } });
  assert.equal(login.status, 200);
  const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
  Atomics.store(gate, 0, 1);
  const store = blocked === "server" ? server.store : daemon.store;
  store.putSession({ ...store.getSession(target.id)!, title: "Disk worker blocked" });
  await delay(20);
  const command: Command = { id: randomUUID(), sessionId: target.id, generation: target.generation, kind: "prompt", text: "Never dispatch this test" };
  const submitting = fetch(`${base}/api/commands`, { method: "POST", headers, body: JSON.stringify(command), signal: AbortSignal.timeout(2000) });
  for (const endpoint of [`${base}/health`, `${local}/health`, `${base}/api/sessions`]) {
    const response = await fetch(endpoint, { headers: { cookie }, signal: AbortSignal.timeout(1000) });
    assert.equal(response.status, 200); await response.arrayBuffer();
  }
  const heartbeat = frames.filter(frame => frame.type === "heartbeat").length;
  socket.send(JSON.stringify({ type: "heartbeat" }));
  await until(() => frames.filter(frame => frame.type === "heartbeat").length > heartbeat);
  const result = await submitting;
  assert.equal(result.status, blocked === "server" ? 503 : 202);
  await result.arrayBuffer();
  if (blocked === "daemon") await until(async () => (await server.store.command(command.id))?.result.status === "delivery_unknown");
  const health = await (await fetch(`${blocked === "server" ? base : local}/health`, { signal: AbortSignal.timeout(1000) })).json() as {
    status: string; persistence: { blocked: boolean; pendingWrites: number };
  };
  assert.equal(health.status, "ok");
  assert.equal(health.persistence.blocked, true);
  assert.ok(health.persistence.pendingWrites > 0);
  assert.equal(frames.filter(frame => frame.type === "command").length, 0);
  assert.equal(server.store.machines().find(machine => machine.id === target.machineId)?.connected, true);
  if (blocked === "server") {
    const failedLogin = await fetch(`${base}/api/auth/login`, { method: "POST", headers: { ...headers, origin: base }, signal: AbortSignal.timeout(1000) });
    assert.equal(failedLogin.status, 503);
    assert.equal(failedLogin.headers.get("set-cookie"), null);
    await failedLogin.arrayBuffer();
    const annotations = await fetch(`${base}/api/sessions/${encodeURIComponent(target.id)}/annotations`, {
      method: "PUT", headers, body: JSON.stringify({ name: "Unconfirmed name", tags: [], revision: 0 }), signal: AbortSignal.timeout(1000),
    });
    assert.equal(annotations.status, 503); await annotations.arrayBuffer();
  }
  release(gate); await daemon.store.flush(); await server.store.flush(); await delay(80);
  if (blocked === "server") {
    assert.equal(await server.store.command(command.id), undefined);
    assert.equal(server.store.annotations()[target.id], undefined);
  }
  assert.equal(frames.filter(frame => frame.type === "command").length, 0, "Disk recovery must never release an expired dispatch");
  Atomics.store(gate, 0, 1);
  const changed: Command = { ...command, id: randomUUID(), text: "Never dispatch to a changed binding" };
  const changing = fetch(`${base}/api/commands`, { method: "POST", headers, body: JSON.stringify(changed), signal: AbortSignal.timeout(2000) });
  await until(() => store.persistenceStatus().pendingWrites > 0);
  store.putSession({ ...store.getSession(target.id)!, generation: "replaced-while-persisting" });
  release(gate);
  await (await changing).arrayBuffer();
  await until(async () => (await server.store.command(changed.id))?.result.status === "rejected");
  assert.equal(frames.filter(frame => frame.type === "command").length, 0, "Targets must be revalidated after waiting for durability");
  assert.equal(socket.readyState, WebSocket.OPEN);
});

test("atomic claims, late-claim cancellation and paged replay keep command history out of the realtime snapshot", async t => {
  const home = await mkdtemp(join(tmpdir(), "abr-claim-")), path = join(home, "metadata.sqlite");
  const gate = new Int32Array(new SharedArrayBuffer(4)), target = session();
  const store = await RuntimeStore.open(path, { timeoutMs: 100, writeGate: gate.buffer });
  t.after(async () => { release(gate); await store.closeAsync(); await rm(home, { recursive: true, force: true }); });
  store.putSession(target); await store.flush();
  const command: Command = { id: randomUUID(), sessionId: target.id, generation: target.generation, kind: "prompt", text: "Not cached" };
  const queued = commandResult(command, "queued");
  const claims = await Promise.all([store.claimCommand(command, queued), store.claimCommand(command, queued)]);
  assert.equal(claims.filter(claim => claim.created).length, 1);
  await assert.rejects(store.claimCommand({ ...command, text: "Different" }, queued), error => error instanceof PersistenceError && error.status === 409);
  await store.setResult(commandResult(command, "accepted"));
  const late = { ...command, id: randomUUID() };
  Atomics.store(gate, 0, 1);
  await assert.rejects(store.claimCommand(late, commandResult(late, "queued")), PersistenceError);
  release(gate); await store.flush();
  assert.equal((await store.command(late.id))?.result.status, "delivery_unknown");
  for (let index = 0; index < 130; index++) {
    const item = { ...command, id: randomUUID() };
    await store.addCommand(item, commandResult(item, "accepted"));
  }
  const first = await store.resultPage();
  assert.equal(first.results.length, 128); assert.ok(first.next);
  const second = await store.resultPage(first.next);
  assert.equal(second.results.length, 4); assert.equal(second.next, undefined);
  assert.equal(new Set([...first.results, ...second.results].map(result => result.commandId)).size, 132);
  await store.closeAsync();
  const disk = new BridgeStore(path, { history: false });
  try {
    const snapshot = disk.realtimeSnapshot();
    assert.deepEqual(Object.keys(snapshot).sort(), ["aliases", "annotations", "browserSessions", "favorites", "machines", "pendingBytes", "sessions"]);
    assert.doesNotMatch(JSON.stringify(snapshot), /Not cached|commandId|fingerprint/);
  } finally { disk.close(); }
});

test("reconnecting replays multiple receipt pages without overwhelming asynchronous persistence", async t => {
  const home = await mkdtemp(join(tmpdir(), "abr-receipt-pages-")), token = "c".repeat(64), target = session();
  await mkdir(join(home, "server")); await mkdir(join(home, "daemon"));
  const serverDisk = new BridgeStore(join(home, "server", "server.sqlite"), { history: false });
  const daemonDisk = new BridgeStore(join(home, "daemon", "daemon.sqlite"), { history: false });
  const ids: string[] = [];
  try {
    serverDisk.putSession(target); daemonDisk.putSession(target);
    for (let index = 0; index < 300; index++) {
      const command: Command = { id: randomUUID(), sessionId: target.id, generation: target.generation, kind: "interrupt" };
      ids.push(command.id);
      serverDisk.addCommand(command, commandResult(command, "delivery_unknown"));
      daemonDisk.addCommand(command, commandResult(command, "accepted"));
    }
  } finally { serverDisk.close(); daemonDisk.close(); }
  const server = await startServer({ home: join(home, "server"), host: "127.0.0.1", port: 0, token });
  const address = server.server.address(); assert.ok(address && typeof address !== "string");
  const daemon = await startDaemon({ home: join(home, "daemon"), host: "127.0.0.1", port: 0, token,
    machineId: target.machineId, upstream: { url: `http://127.0.0.1:${address.port}`, token } });
  t.after(async () => { await daemon.close(); await server.close(); await rm(home, { recursive: true, force: true }); });
  await until(async () => {
    let after = "", count = 0;
    do {
      const page = await server.store.resultPage(after);
      count += page.results.filter(result => result.status === "accepted").length;
      after = page.next ?? "";
    } while (after);
    return count === ids.length;
  });
  const daemonAddress = daemon.server.address(); assert.ok(daemonAddress && typeof daemonAddress !== "string");
  const extension = new WebSocket(`ws://127.0.0.1:${daemonAddress.port}/bridge/extension`, ["abr", `abr-token.${token}`]);
  t.after(() => extension.terminate());
  await once(extension, "open");
  extension.send(JSON.stringify({ type: "register", session: {
    nativeSessionId: target.nativeSessionId, generation: target.generation, title: target.title, cwd: target.cwd,
    activity: "idle", capabilities: target.capabilities,
  } }));
  await until(() => Boolean(server.store.getSession(target.id)?.connected));
  for (const commandId of ids) extension.send(JSON.stringify({ type: "result", result: {
    commandId, sessionId: target.id, generation: target.generation, status: "completed",
  } }));
  await until(async () => {
    let after = "", count = 0;
    do {
      const page = await server.store.resultPage(after);
      count += page.results.filter(result => result.status === "completed").length;
      after = page.next ?? "";
    } while (after);
    return count === ids.length;
  });
});
