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
import { BridgeStore } from "../../dist/storage/store.js";
import { RuntimeStore } from "../../dist/storage/runtime-store.js";
import { StorePersistence, PersistenceError } from "../../dist/storage/store-persistence.js";
import { commandResult, existingCommandAsync } from "../../dist/sessions/commands.js";
import { startServer } from "../../dist/server.js";
import { startDaemon } from "../../dist/daemon.js";
import { TeamsConnector } from "../../dist/teams/teams-connector.js";
import { sessionKey, type Session, type Command, type WireMessage } from "../../dist/protocol.js";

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

test("receipt coalescing never crosses a durable claim barrier", async t => {
  const store = await RuntimeStore.open(":memory:");
  t.after(() => store.closeAsync());
  const target = session(), command: Command = { id: randomUUID(), sessionId: target.id, generation: target.generation, kind: "interrupt" };
  const completed = commandResult(command, "completed");
  const early = store.setResult(completed);
  const claim = store.claimCommand(command, commandResult(command, "queued"));
  const late = store.setResult(completed);
  assert.equal(await early, false);
  assert.equal((await claim).created, true);
  assert.equal(await late, true);
  assert.equal((await store.commandReceipt(command.id))?.result.status, "completed");
});

test("legacy pending indexes upgrade to payload-free byte accounting and committed notifications remain exact", async t => {
  const home = await mkdtemp(join(tmpdir(), "abr-pending-index-")), path = join(home, "metadata.sqlite");
  const target = session(), old: Command = { id: randomUUID(), sessionId: target.id, generation: target.generation,
    kind: "prompt", text: "Legacy queued input" };
  const legacy = new BridgeStore(path, { history: false });
  try { legacy.addCommand(old, commandResult(old, "queued")); } finally { legacy.close(); }
  const migration = new DatabaseSync(path);
  try {
    migration.exec(`DROP INDEX IF EXISTS commands_pending_payload;
      CREATE INDEX IF NOT EXISTS commands_pending ON commands(id) WHERE json_extract(result,'$.status')='queued'`);
  } finally { migration.close(); }
  const store = await RuntimeStore.open(path);
  t.after(async () => { await store.closeAsync(); await rm(home, { recursive: true, force: true }); });
  assert.equal((await store.command(old.id))?.result.status, "delivery_unknown");
  assert.equal(store.pendingPayloadBytes(), 0);
  const command: Command = { ...old, id: randomUUID(), text: "Fixture \u4f60\u597d" };
  await store.claimCommand(command, commandResult(command, "queued"));
  const bytes = Buffer.byteLength(JSON.stringify(command));
  assert.equal(store.pendingPayloadBytes(), bytes);
  const reader = new BridgeStore(path, { history: false, readOnly: true }), disk = new DatabaseSync(path, { readOnly: true });
  try {
    const prepare = t.mock.method(DatabaseSync.prototype, "prepare");
    assert.equal(reader.pendingPayloadBytes(), bytes);
    const sql = prepare.mock.calls[0]?.arguments[0];
    prepare.mock.restore();
    assert.ok(typeof sql === "string");
    const rootpage = disk.prepare("SELECT rootpage FROM sqlite_master WHERE name='commands'").get()!.rootpage;
    const operations = disk.prepare(`EXPLAIN ${sql}`).all();
    const tableCursors = new Set(operations.filter(row => row.opcode === "OpenRead" && row.p2 === rootpage).map(row => row.p1));
    assert.equal(operations.some(row => row.opcode === "Column" && tableCursors.has(row.p1)), false,
      "Pending byte accounting must not fetch command payloads from the table");
  } finally { reader.close(); disk.close(); }
  await store.setResult(commandResult(command, "accepted"));
  assert.equal(store.pendingPayloadBytes(), 0);
  assert.equal((await store.command(command.id))?.pendingCommand, undefined);
  assert.equal(store.persistenceStatus().failed, false);
});

test("metadata coalescing respects durable call barriers and queue accounting settles exactly", async t => {
  const home = await mkdtemp(join(tmpdir(), "abr-queue-barriers-"));
  const gate = new Int32Array(new SharedArrayBuffer(4));
  const writer = new StorePersistence(join(home, "metadata.sqlite"), { writeGate: gate.buffer });
  await writer.snapshot();
  t.after(async () => { release(gate); await writer.close(); await rm(home, { recursive: true, force: true }); });
  const target = session(), committed: string[] = [];
  const command: Command = { id: randomUUID(), sessionId: target.id, generation: target.generation, kind: "prompt", text: "Fixture only" };
  const result = commandResult(command, "queued");
  Atomics.store(gate, 0, 1);
  const first = writer.call("claimCommand", [command, result]);
  const claimedBytes = Buffer.byteLength(JSON.stringify({ method: "claimCommand", args: [command, result] }));
  writer.observe(target.id, { kind: "session", value: { ...target, title: "Before" } }, () => committed.push("before"));
  const barrier = writer.call("flush", []);
  for (const title of ["Superseded", "After"]) {
    writer.observe(target.id, { kind: "session", value: { ...target, title } }, () => committed.push(title));
  }
  assert.equal(writer.status().pendingWrites, 3);
  assert.equal(writer.pendingCommandBytes(), claimedBytes);
  release(gate);
  await Promise.all([first, barrier]);
  await writer.call("flush", []);
  assert.deepEqual(committed, ["before", "After"]);
  assert.equal(writer.status().pendingWrites, 0);
  assert.equal(writer.pendingCommandBytes(), 0);
  assert.equal(writer.status().pendingBytes, 0);
});

test("committed receipts stay readable while the writer is blocked and uncommitted claims stay invisible", async t => {
  const home = await mkdtemp(join(tmpdir(), "abr-independent-reads-"));
  const gate = new Int32Array(new SharedArrayBuffer(4));
  const store = await RuntimeStore.open(join(home, "metadata.sqlite"), { writeGate: gate.buffer, timeoutMs: 150 });
  t.after(async () => { release(gate); await store.closeAsync(); await rm(home, { recursive: true, force: true }); });
  const target = session(), command: Command = { id: randomUUID(), sessionId: target.id, generation: target.generation, kind: "interrupt" };
  store.putSession(target); await store.flush();
  await store.addCommand(command, commandResult(command, "accepted"));
  Atomics.store(gate, 0, 1);
  const uncommitted = { ...command, id: randomUUID() };
  const claim = assert.rejects(store.claimCommand(uncommitted, commandResult(uncommitted, "queued")), PersistenceError);
  await delay(20);
  const [saved, missing, page] = await Promise.all([
    store.command(command.id), store.command(uncommitted.id), store.resultPage(),
  ]);
  assert.equal(saved?.result.status, "accepted");
  assert.equal(missing, undefined);
  assert.deepEqual(page.results.map(result => result.commandId), [command.id]);
  await claim;
  release(gate); await store.flush();
  assert.equal((await store.command(uncommitted.id))?.result.status, "delivery_unknown");
  assert.equal(store.persistenceStatus().failed, false);
});

test("receipt-only worker reads omit queued payloads without waiting for the writer", async t => {
  const home = await mkdtemp(join(tmpdir(), "abr-receipt-only-"));
  const gate = new Int32Array(new SharedArrayBuffer(4));
  const store = await RuntimeStore.open(join(home, "metadata.sqlite"), { writeGate: gate.buffer, timeoutMs: 150 });
  t.after(async () => { release(gate); await store.closeAsync(); await rm(home, { recursive: true, force: true }); });
  const command: Command = { id: randomUUID(), sessionId: session().id, generation: "one", kind: "prompt", text: "Private queued input",
    attachments: [{ mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aA1sAAAAASUVORK5CYII=" }] };
  const queued = commandResult(command, "queued");
  await store.addCommand(command, queued);
  const { pendingCommand: payload, ...expected } = (await store.command(command.id))!;
  assert.deepEqual(payload, command);
  Atomics.store(gate, 0, 1);
  const uncommitted = { ...command, id: randomUUID() };
  const claim = assert.rejects(store.claimCommand(uncommitted, commandResult(uncommitted, "queued")), PersistenceError);
  await delay(20);
  const receipt = await store.commandReceipt(command.id);
  assert.deepEqual(receipt, expected);
  assert.equal(JSON.stringify(receipt).includes(command.text), false);
  assert.deepEqual(await existingCommandAsync(store, command), queued);
  assert.equal(await store.commandReceipt(uncommitted.id), undefined);
  await claim;
  release(gate); await store.flush();
  assert.equal((await store.commandReceipt(uncommitted.id))?.result.status, "delivery_unknown");
  assert.equal(store.persistenceStatus().failed, false);
  const disk = new DatabaseSync(join(home, "metadata.sqlite"));
  try {
    disk.prepare("UPDATE commands SET body=json_set(body,'$.mode',NULL) WHERE id=?").run(command.id);
  } finally { disk.close(); }
  await assert.rejects(store.commandReceipt(command.id), PersistenceError);
  await assert.rejects(store.command(command.id), PersistenceError);
  assert.equal((await store.commandReceipt(uncommitted.id))?.result.status, "delivery_unknown");
});

test("receipt read backpressure and deadlines never block durable writes or release expired reads later", async t => {
  const home = await mkdtemp(join(tmpdir(), "abr-read-pressure-"));
  const gate = new Int32Array(new SharedArrayBuffer(4));
  const store = await RuntimeStore.open(join(home, "metadata.sqlite"), { readGate: gate.buffer, timeoutMs: 500, maxQueueWrites: 2 });
  t.after(async () => { release(gate); await store.closeAsync(); await rm(home, { recursive: true, force: true }); });
  const target = session(), command: Command = { id: randomUUID(), sessionId: target.id, generation: target.generation, kind: "interrupt" };
  Atomics.store(gate, 0, 1);
  const reads = Promise.allSettled([store.command(command.id), store.resultPage()]);
  await delay(20);
  await assert.rejects(store.command(randomUUID()), /read queue is full/);
  await store.addCommand(command, commandResult(command, "accepted"));
  const results = await reads;
  assert.ok(results.every(result => result.status === "rejected" && result.reason instanceof PersistenceError));
  assert.equal(store.persistenceStatus().failed, false);
  release(gate);
  await until(() => store.persistenceStatus().pendingReads === 0);
  assert.equal((await store.command(command.id))?.result.status, "accepted");
});

test("timestamp-only observations update the realtime cache without repeated disk writes", async t => {
  const home = await mkdtemp(join(tmpdir(), "abr-observation-throttle-"));
  const path = join(home, "metadata.sqlite"), store = await RuntimeStore.open(path);
  t.after(async () => { await store.closeAsync(); await rm(home, { recursive: true, force: true }); });
  const original = session();
  store.putSession(original); await store.flush();
  const changes: string[] = [];
  store.onChange(change => changes.push(change.type));
  const latest = new Date(Date.now() + 1000).toISOString();
  for (let index = 0; index < 50; index++) {
    store.putSession({ ...original, updatedAt: latest });
    assert.equal(store.persistenceStatus().pendingWrites, 0);
  }
  assert.equal(store.getSession(original.id)?.updatedAt, latest);
  await store.flush();
  const disk = new DatabaseSync(path, { readOnly: true });
  try {
    assert.equal(JSON.parse(String(disk.prepare("SELECT body FROM sessions WHERE id=?").get(original.id)!.body)).updatedAt, original.updatedAt);
  } finally { disk.close(); }
  assert.deepEqual(changes, []);
  store.putSession({ ...original, updatedAt: latest, activity: "running" });
  await store.flush();
  assert.deepEqual(changes, ["sessions"]);
});

test("inventory reads preserve ordering and detach nested metadata between sessions and callers", async t => {
  const home = await mkdtemp(join(tmpdir(), "abr-inventory-copy-"));
  const store = await RuntimeStore.open(join(home, "metadata.sqlite"));
  t.after(async () => { await store.closeAsync(); await rm(home, { recursive: true, force: true }); });
  const first = session(randomUUID(), "ffffffff-ffff-4fff-8fff-ffffffffffff");
  first.capabilities.input = { modes: ["immediate"], defaultMode: "immediate",
    slashCommands: [{ name: "help", description: "Help" }] };
  const nativeSessionId = "00000000-0000-4000-8000-000000000000";
  const second = { ...first, nativeSessionId, id: sessionKey(first.machineId, "extension", nativeSessionId) };
  store.putSession(first); store.putSession(second);
  const [earlier, later] = store.sessions();
  assert.ok(earlier && later && earlier.capabilities.input);
  assert.deepEqual([earlier.id, later.id], [second.id, first.id]);
  earlier.capabilities.input.slashCommands[0]!.description = "Caller edit";
  earlier.capabilities.input.modes.push("enqueue");
  earlier.title = "Caller title";
  assert.equal(later.capabilities.input?.slashCommands[0]?.description, "Help");
  assert.deepEqual(store.sessions(), [second, first]);
  await store.flush();
  const disk = new DatabaseSync(join(home, "metadata.sqlite"), { readOnly: true });
  try {
    assert.deepEqual(JSON.parse(String(disk.prepare("SELECT body FROM sessions WHERE id=?").get(first.id)!.body)), first);
  } finally { disk.close(); }
});

test("metadata bursts across microtasks commit once while explicit calls drain the pending batch", async t => {
  const home = await mkdtemp(join(tmpdir(), "abr-persistence-batch-"));
  const store = await RuntimeStore.open(join(home, "metadata.sqlite"));
  t.after(async () => { await store.closeAsync(); await rm(home, { recursive: true, force: true }); });
  const original = session(), changes: string[] = [];
  store.onChange(change => changes.push(change.type));
  for (let index = 0; index < 20; index++) {
    store.putSession({ ...original, title: `Latest ${index}` });
    await Promise.resolve();
  }
  await store.flush();
  assert.deepEqual(changes, ["sessions"]);
  const disk = new DatabaseSync(join(home, "metadata.sqlite"), { readOnly: true });
  try {
    assert.equal(JSON.parse(String(disk.prepare("SELECT body FROM sessions WHERE id=?").get(original.id)!.body)).title, "Latest 19");
    assert.equal(disk.prepare("PRAGMA journal_mode").get()!.journal_mode, "wal");
  } finally { disk.close(); }
});

test("blocked durable writes leave metadata reads and timers responsive, coalesce observations, and survive restart", async t => {
  const home = await mkdtemp(join(tmpdir(), "abr-persistence-")), path = join(home, "metadata.sqlite");
  const gate = new Int32Array(new SharedArrayBuffer(4));
  let store = await RuntimeStore.open(path, { writeGate: gate.buffer, timeoutMs: 500 });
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
  const store = await RuntimeStore.open(join(home, "metadata.sqlite"), { writeGate: gate.buffer, timeoutMs: 500 });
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
  await mkdir(join(home, "server"), { mode: 0o700 });
  await mkdir(join(home, "daemon"), { mode: 0o700 });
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
  const resultBody = await result.json() as { code?: string };
  if (blocked === "server") assert.equal(resultBody.code, "storage_unavailable");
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
  const command: Command = { id: randomUUID(), sessionId: target.id, generation: target.generation, kind: "prompt", text: "Not cached" };
  const setup = new BridgeStore(path, { history: false });
  try {
    for (let index = 0; index < 130; index++) {
      const item = { ...command, id: randomUUID() };
      setup.addCommand(item, commandResult(item, "accepted"));
    }
  } finally { setup.close(); }
  const store = await RuntimeStore.open(path, { writeGate: gate.buffer });
  t.after(async () => { release(gate); await store.closeAsync(); await rm(home, { recursive: true, force: true }); });
  store.putSession(target); await store.flush();
  const pending = { id: randomUUID(), routeId: "team", messageId: "activity-1", binding: "a".repeat(64), expires: Date.now() + 60000,
    event: { routeId: "team", messageId: "activity-1", senderOid: randomUUID(), text: "Inbound Teams payload", occurredAt: new Date().toISOString() } };
  assert.deepEqual(await store.enqueueTeams(pending), pending);
  assert.deepEqual(await store.enqueueTeams({ ...pending, expires: pending.expires + 5000 }), pending);
  const queued = commandResult(command, "queued");
  const claims = await Promise.all([store.claimCommand(command, queued), store.claimCommand(command, queued)]);
  assert.equal(claims.filter(claim => claim.created).length, 1);
  await assert.rejects(store.claimCommand({ ...command, text: "Different" }, queued), error => error instanceof PersistenceError && error.status === 409);
  await store.setResult(commandResult(command, "accepted"));
  const late = { ...command, id: randomUUID() };
  Atomics.store(gate, 0, 1);
  await assert.rejects(store.claimCommand(late, commandResult(late, "queued")),
    error => error instanceof PersistenceError && error.status === 503 && /timed out/.test(error.message));
  release(gate); await store.flush();
  assert.equal((await store.command(late.id))?.result.status, "delivery_unknown");
  const first = await store.resultPage();
  assert.equal(first.results.length, 128); assert.ok(first.next);
  const second = await store.resultPage(first.next);
  assert.equal(second.results.length, 4); assert.equal(second.next, undefined);
  assert.equal(new Set([...first.results, ...second.results].map(result => result.commandId)).size, 132);
  await store.closeAsync();
  const disk = new BridgeStore(path, { history: false });
  try {
    assert.deepEqual(disk.pendingTeams(), [pending]);
    const snapshot = disk.realtimeSnapshot();
    assert.deepEqual(Object.keys(snapshot).sort(), [
      "aliases", "annotations", "browserSessions", "favorites", "machines", "messagePins", "pendingBytes", "projectColors", "readMarkers", "sessions",
    ]);
    assert.doesNotMatch(JSON.stringify(snapshot), /Not cached|Inbound Teams payload|commandId|fingerprint/);
  } finally { disk.close(); }
});

test("reconnecting replays multiple receipt pages without overwhelming asynchronous persistence", async t => {
  const home = await mkdtemp(join(tmpdir(), "abr-receipt-pages-")), token = "c".repeat(64), target = session();
  await mkdir(join(home, "server"), { mode: 0o700 });
  await mkdir(join(home, "daemon"), { mode: 0o700 });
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
