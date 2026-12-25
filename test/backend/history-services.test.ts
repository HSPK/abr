import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import type { Server } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import WebSocket, { WebSocketServer } from "ws";
import { BridgeStore, RETAINED_TABLES, commandFingerprint } from "../../dist/storage/store.js";
import { commandResult, existingCommand } from "../../dist/sessions/commands.js";
import { BoundedHistoryReader, HistoryProxy, validateHistoryReply } from "../../dist/history/history-rpc.js";
import { HistorySourceError, HISTORY_REPLY_BUDGET, type HistoryQuery, type HistoryReply } from "../../dist/history/history-source.js";
import { startDaemon } from "../../dist/daemon.js";
import { startServer } from "../../dist/server.js";
import { wireSchema, type Command, type HistoryReadRequest, type Session, type WireMessage } from "../../dist/protocol.js";
import { ErgaClient } from "../../dist/client.js";
import { MAX_HISTORY_IMAGE_BYTES, MAX_HISTORY_IMAGE_TOTAL_BYTES } from "../../extensions/copilot/message-images.mjs";

const token = "native-history-service-fixture-".repeat(3);
function target(machineId = "machine", nativeSessionId = "synthetic-native"): Session {
  return {
    id: `${machineId}:extension:${nativeSessionId}`, nativeSessionId, machineId, adapter: "extension",
    generation: "bridge-generation", title: "Native fixture", cwd: process.cwd(),
    connected: false, activity: "unknown", updatedAt: new Date().toISOString(),
    capabilities: { read: true, prompt: true, interrupt: true, terminal: false },
  };
}
function origin(server: Server): string {
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return `http://127.0.0.1:${address.port}`;
}
async function directory(): Promise<string> {
  return mkdtemp(join(process.cwd(), ".abr-history-services-"));
}
async function until(ready: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for fixture");
    await delay(10);
  }
}
function empty(): HistoryReply {
  return {
    historyEpoch: "native-epoch", data: { events: [], cursor: 0, oldestCursor: null, hasMore: false, hasEarlier: false, highWatermark: 0 },
  };
}
function get(base: string, session: Session, path = "events"): Promise<Response> {
  return fetch(`${base}/api/sessions/${encodeURIComponent(session.id)}/${path}`, { headers: { authorization: `Bearer ${token}` } });
}
async function peer(context: TestContext, base: string, sessions = [target()]) {
  const socket = new WebSocket(`${base.replace("http:", "ws:")}/bridge/daemon`, { headers: { authorization: `Bearer ${token}` } });
  const messages: WireMessage[] = [];
  socket.on("message", (data) => messages.push(wireSchema.parse(JSON.parse(String(data)))));
  context.after(() => socket.terminate());
  await once(socket, "open");
  socket.send(JSON.stringify({ type: "snapshot", machineId: sessions[0]!.machineId, sessions }));
  return { socket, messages };
}
function requests(messages: WireMessage[]): HistoryReadRequest[] {
  return messages.filter((message): message is HistoryReadRequest => message.type === "history-read-request");
}
function reply(socket: WebSocket, request: HistoryReadRequest, value = empty()): void {
  socket.send(JSON.stringify({
    type: "history-read-result", requestId: request.requestId, sessionId: request.sessionId,
    generation: request.generation, operation: request.query.operation, status: "ok", reply: value,
  }));
}

test("missing journal failures retain their classification through history RPC and HTTP", async context => {
  const home = await directory();
  const service = await startServer({ host: "127.0.0.1", port: 0, token, home });
  context.after(async () => { await service.close(); await rm(home, { recursive: true, force: true }); });
  const session = target(), owner = await peer(context, origin(service.server), [session]);
  await until(() => Boolean(service.store.getSession(session.id)));
  const pending = get(origin(service.server), session);
  await until(() => requests(owner.messages).length === 1);
  const request = requests(owner.messages)[0]!;
  owner.socket.send(JSON.stringify({ type: "history-read-result", requestId: request.requestId,
    sessionId: session.id, generation: session.generation, operation: request.query.operation,
    status: "error", httpStatus: 502, code: "history_missing", error: "Native history journal is missing" }));
  const response = await pending;
  assert.equal(response.status, 502);
  assert.equal((await response.json() as { code: string }).code, "history_missing");
  assert.equal(owner.socket.readyState, WebSocket.OPEN);
});

test("native image chunk offsets survive client, HTTP and RPC validation without exceeding the reply budget", async context => {
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aA1sAAAAASUVORK5CYII=", "base64");
  const bytes = Buffer.concat([png, Buffer.alloc(480078 - png.length)]);
  const home = await directory(), session = target(), queries: HistoryQuery[] = [];
  const chunk = (offset: number) => ({ status: "chunk" as const, offset, byteLength: bytes.length,
    mimeType: "image/png", width: 1, height: 1, data: bytes.subarray(offset, offset + MAX_HISTORY_IMAGE_BYTES).toString("base64") });
  const service = await startServer({ host: "127.0.0.1", port: 0, token, home, historyRead: async (_session, query) => {
    queries.push(query);
    assert.equal(query.operation, "image");
    if (query.operation !== "image") assert.fail("Only image reads are allowed");
    return { historyEpoch: "native-epoch", data: chunk(query.offset ?? 0) };
  } });
  context.after(async () => { await service.close(); await rm(home, { recursive: true, force: true }); });
  service.store.putSession(session);
  const client = new ErgaClient(origin(service.server), token);
  const query = { operation: "image" as const, eventId: "two-images", index: 1, sequence: 10, historyEpoch: "native-epoch" };
  for (const offset of [0, MAX_HISTORY_IMAGE_BYTES]) {
    const result = await client.readHistory(session, { ...query, offset });
    assert.deepEqual(result, { historyEpoch: "native-epoch", ...chunk(offset) });
    assert.ok(Buffer.byteLength(JSON.stringify(result)) < HISTORY_REPLY_BUDGET);
  }
  assert.deepEqual(queries, [0, MAX_HISTORY_IMAGE_BYTES].map(offset => ({ ...query, offset })));
  for (const offset of ["-1", "1.5", String(MAX_HISTORY_IMAGE_TOTAL_BYTES)]) {
    const response = await get(origin(service.server), session, `images/two-images/1?sequence=10&offset=${offset}`);
    assert.equal(response.status, 400);
  }
  assert.equal(queries.length, 2, "Invalid offsets must not reach the history reader");
  for (const patch of [{ offset: 0 }, { byteLength: MAX_HISTORY_IMAGE_TOTAL_BYTES + 1 }, { data: "AAAA" }]) {
    assert.throws(() => validateHistoryReply(session, { ...query, offset: MAX_HISTORY_IMAGE_BYTES },
      { historyEpoch: "native-epoch", data: { ...chunk(MAX_HISTORY_IMAGE_BYTES), ...patch } }), /Invalid native history response/);
  }
});

test("history JSON negotiates compression after redaction without changing epochs, bodies or read errors", async context => {
  const home = await directory(), session = target();
  const content = `Native public message. ${"Repeated recorded text. ".repeat(600)} ${token}`;
  const event = { sequence: 1, event: { id: "large-native-message", sessionId: session.id,
    generation: "native:native-epoch", timestamp: new Date().toISOString(), type: "assistant.message", data: { content } } };
  const service = await startServer({ host: "127.0.0.1", port: 0, token, home, historyRead: async () => ({
    historyEpoch: "native-epoch", data: { events: [event], cursor: 1, oldestCursor: 1,
      highWatermark: 1, hasMore: false, hasEarlier: false },
  }) });
  context.after(async () => { await service.close(); await rm(home, { recursive: true, force: true }); });
  service.store.putSession(session);
  const url = `${origin(service.server)}/api/sessions/${encodeURIComponent(session.id)}/events`;
  let expected: unknown;
  for (const encoding of ["gzip", "gzip;q=0, identity", "identity", "x-gzip-not-a-coding"]) {
    const response = await fetch(url, { headers: { authorization: `Bearer ${token}`, "accept-encoding": encoding } });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-encoding"), encoding === "gzip" ? "gzip" : null);
    assert.equal(response.headers.get("vary"), "Accept-Encoding");
    assert.equal(response.headers.get("cache-control"), "no-store");
    const text = await response.text(), data = JSON.parse(text);
    assert.ok(!text.includes(token), "Compression must not bypass browser credential redaction");
    assert.equal(data.historyEpoch, "native-epoch");
    assert.match(data.events[0].event.data.content, /Repeated recorded text/);
    if (expected) assert.deepEqual(data, expected);
    else expected = data;
    if (encoding === "gzip") assert.ok(Number(response.headers.get("content-length")) < Buffer.byteLength(text) / 4);
  }
  const stale = await fetch(`${url}?historyEpoch=old`, {
    headers: { authorization: `Bearer ${token}`, "accept-encoding": "gzip" },
  });
  assert.equal(stale.status, 409);
  assert.equal((await stale.json() as { code: string }).code, "history_changed");
});

test("live command writes reuse validated inputs without JSON or image-validation round trips", context => {
  const store = new BridgeStore(":memory:", { history: false });
  const inputs = new Set<unknown>();
  const image = { mimeType: "image/png" as const, name: "fixture.png",
    data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aA1sAAAAASUVORK5CYII=" };
  const decode = context.mock.method(globalThis, "atob");
  let serializations = 0;
  context.mock.method(JSON, "stringify", new Proxy(JSON.stringify, {
    apply(target, receiver, args) {
      if (inputs.has(args[0])) serializations++;
      return Reflect.apply(target, receiver, args);
    },
  }));
  try {
    for (const method of ["addCommand", "claimCommand"] as const) {
      const command: Command = Object.freeze({ id: randomUUID(), sessionId: "fixture", generation: "one",
        kind: "prompt", mode: "immediate", text: "Keep the exact pending input", attachments: [image] });
      const result = Object.freeze(commandResult(command, "queued"));
      inputs.add(command); inputs.add(result);
      const decodes = decode.mock.callCount();
      store[method](command, result);
      assert.equal(decode.mock.callCount() - decodes, 1, "Validate each image once before computing its fingerprint");
      const saved = store.command(command.id)!;
      assert.deepEqual(saved.pendingCommand, command);
      assert.deepEqual(saved.result, result);
      assert.equal(saved.fingerprint, commandFingerprint(command));
      assert.throws(() => commandFingerprint({ ...command, attachments: [{ ...image, data: "invalid" }] }), /Invalid image/);
      const beforeSettlement = decode.mock.callCount();
      store.setResult(commandResult(command, "accepted"));
      assert.equal(decode.mock.callCount(), beforeSettlement, "Settling a receipt must not decode its already-validated images");
      assert.equal(store.command(command.id)?.pendingCommand, undefined);
      assert.equal(store.command(command.id)?.fingerprint, saved.fingerprint);
    }
    assert.equal(serializations, 0, "Structured inputs must not make an encode/decode round trip before validation");
  } finally { store.close(); }
});

test("duplicate claims and queued receipt updates preserve payloads without repeating durable image validation", context => {
  const store = new BridgeStore(":memory:", { history: false });
  const command: Command = { id: randomUUID(), sessionId: "fixture", generation: "one", kind: "prompt", text: "",
    attachments: [{ mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aA1sAAAAASUVORK5CYII=" }] };
  const queued = commandResult(command, "queued");
  try {
    store.addCommand(command, queued);
    const decode = context.mock.method(globalThis, "atob");
    assert.deepEqual(store.claimCommand(command, queued), { created: false, result: queued });
    assert.equal(decode.mock.callCount(), 1, "Validate the incoming claim, not its stored duplicate");
    assert.equal(store.setResult({ ...queued, output: "Waiting for native confirmation" }), true);
    assert.equal(decode.mock.callCount(), 1);
    assert.deepEqual(store.command(command.id)?.pendingCommand, command);
    assert.equal(decode.mock.callCount(), 2, "Explicit payload reads retain full validation");
    assert.throws(() => store.setResult({ ...queued, generation: "other" }), /target mismatch/);
    assert.equal(decode.mock.callCount(), 2);
    assert.equal(store.setResult(commandResult(command, "accepted")), true);
    assert.equal(store.setResult(queued), false);
    assert.equal(store.setResult(commandResult(command, "delivery_unknown")), false);
    assert.equal(decode.mock.callCount(), 2);
    assert.equal(store.command(command.id)?.pendingCommand, undefined);
    assert.equal(store.command(command.id)?.result.status, "accepted");
    assert.throws(() => store.claimCommand({ ...command, text: "different" }, queued), /different content/);
    assert.equal(store.setResult({ ...queued, commandId: randomUUID() }), false);
  } finally { store.close(); }
});

test("duplicate receipt checks validate incoming images without revalidating stored pending input", context => {
  const store = new BridgeStore(":memory:", { history: false });
  const command: Command = { id: randomUUID(), sessionId: "fixture", generation: "one", kind: "prompt", mode: "auto", text: "",
    attachments: [{ mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aA1sAAAAASUVORK5CYII=" }] };
  const queued = { ...commandResult(command, "queued"), mode: "immediate" as const };
  try {
    store.addCommand(command, queued);
    const decode = context.mock.method(globalThis, "atob");
    const receipt = store.commandReceipt(command.id)!;
    assert.deepEqual(receipt.command, { id: command.id, sessionId: command.sessionId, generation: command.generation, kind: command.kind, mode: "auto" });
    assert.deepEqual(receipt.result, queued);
    assert.equal("pendingCommand" in receipt, false);
    assert.equal(decode.mock.callCount(), 0);
    assert.deepEqual(existingCommand(store, command), queued);
    assert.equal(decode.mock.callCount(), 1, "Validate incoming input, not an already-durable receipt");
    assert.throws(() => existingCommand(store, { ...command, text: "different" }), /different content/);
    assert.throws(() => existingCommand(store, { ...command, attachments: [{ ...command.attachments![0]!, data: "invalid" }] }), /Invalid image/);
    const beforeRead = decode.mock.callCount();
    assert.deepEqual(store.command(command.id)?.pendingCommand, command);
    assert.equal(decode.mock.callCount(), beforeRead + 1, "Explicit queued payload reads still validate images");
    assert.equal(store.command(command.id)?.result.status, "queued", "Receipt checks must not settle or resend input");
  } finally { store.close(); }
});

test("HTTP receipt-only reads omit queued inputs without changing explicit command reads", async context => {
  const home = await directory();
  const service = await startServer({ home, host: "127.0.0.1", port: 0, token });
  context.after(async () => { await service.close(); await rm(home, { recursive: true, force: true }); });
  const command: Command = { id: randomUUID(), sessionId: "fixture", generation: "one", kind: "prompt", text: "Private queued input",
    attachments: [{ mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aA1sAAAAASUVORK5CYII=" }] };
  await service.store.addCommand(command, commandResult(command, "queued"));
  const saved = (await service.store.command(command.id))!;
  const { pendingCommand, ...expected } = saved;
  assert.deepEqual(pendingCommand, command);
  const url = `${origin(service.server)}/api/commands/${command.id}`, headers = { authorization: `Bearer ${token}` };
  const full = await fetch(url, { headers });
  assert.equal(full.status, 200);
  assert.deepEqual(await full.json(), saved);
  const receipt = await fetch(url, { headers: { ...headers, "x-abr-receipt-only": "1" } });
  assert.equal(receipt.status, 200);
  assert.deepEqual(await receipt.json(), expected);
  assert.equal((await fetch(url, { headers: { "x-abr-receipt-only": "1" } })).status, 401);
});

test("lightweight stores create only retained tables and compact command bodies without losing UUID fingerprints", async (context) => {
  const home = await directory();
  context.after(() => rm(home, { recursive: true, force: true }));
  const path = join(home, "metadata.sqlite");
  let store = new BridgeStore(path, { history: false });
  const command: Command = {
    id: randomUUID(), sessionId: target().id, generation: target().generation, kind: "prompt", mode: "immediate",
    text: `necessary-in-flight-only-${"prompt".repeat(6000)}`,
  };
  store.addCommand(command, commandResult(command, "queued"));
  assert.deepEqual(store.command(command.id)?.pendingCommand, command);
  assert.ok(!("text" in store.command(command.id)!.command));
  store.setResult(commandResult(command, "accepted"));
  assert.equal(store.command(command.id)?.pendingCommand, undefined);
  assert.equal(existingCommand(store, command)?.status, "accepted");
  assert.equal(existingCommand(store, { ...command, id: command.id })?.status, "accepted");
  assert.throws(() => existingCommand(store, { ...command, text: "different" }), /different content/);
  assert.throws(() => existingCommand(store, { ...command, generation: "rebound" }), /different content/);
  assert.throws(() => store.setResult({ ...commandResult(command, "completed"), sessionId: "other" }), /target mismatch/);
  assert.throws(() => store.addEvent({
    id: "private", sessionId: command.sessionId, generation: command.generation, type: "assistant.message",
    timestamp: new Date().toISOString(), data: { content: "never stored" },
  }), /Persistent history is disabled/);
  const notifications: string[] = [];
  store.onChange((change) => { if (change.type === "events") notifications.push(change.sessionId); });
  store.notifyHistoryChanged(command.sessionId);
  assert.deepEqual(notifications, [command.sessionId]);
  store.close();
  store = new BridgeStore(path, { history: false });
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    assert.deepEqual(db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map((row) => row.name),
      [...RETAINED_TABLES].sort());
    const row = db.prepare("SELECT body,fingerprint FROM commands").get()!;
    assert.doesNotMatch(String(row.body), /necessary-in-flight-only|text/);
    assert.equal(row.fingerprint, commandFingerprint(command));
    assert.equal(existingCommand(store, command)?.status, "accepted");
    assert.equal(existingCommand(store, {
      text: command.text, kind: "prompt", generation: command.generation, sessionId: command.sessionId,
      mode: "immediate", id: command.id,
    })?.status, "accepted", "fingerprints use canonical fields rather than JSON property ordering");
    for (const status of ["rejected", "completed", "delivery_unknown"] as const) {
      const settled: Command = { ...command, id: randomUUID(), text: `discard-${status}` };
      store.addCommand(settled, commandResult(settled, "queued"));
      store.setResult(commandResult(settled, status));
      assert.equal(store.command(settled.id)?.pendingCommand, undefined);
      assert.equal(existingCommand(store, settled)?.status, status);
      assert.doesNotMatch(String(db.prepare("SELECT body FROM commands WHERE id=?").get(settled.id)?.body), /discard-/);
    }
    const pending = { ...command, id: randomUUID(), text: "ambiguous across restart" };
    store.addCommand(pending, commandResult(pending, "queued"));
    store.recoverPending();
    assert.equal(existingCommand(store, pending)?.status, "delivery_unknown");
    assert.equal(store.command(pending.id)?.pendingCommand, undefined);
    assert.equal(store.setResult(commandResult(pending, "queued")), false);
  } finally { db.close(); store.close(); }
});

test("opening legacy metadata fingerprints before compaction and never creates history projections", async (context) => {
  const home = await directory();
  context.after(() => rm(home, { recursive: true, force: true }));
  const path = join(home, "legacy.sqlite");
  const command: Command = { id: randomUUID(), sessionId: "s", generation: "g", kind: "slash", text: "/help" };
  const legacy = new DatabaseSync(path);
  legacy.exec("CREATE TABLE commands(id TEXT PRIMARY KEY,body TEXT NOT NULL,result TEXT NOT NULL)");
  legacy.prepare("INSERT INTO commands VALUES(?,?,?)").run(command.id, JSON.stringify(command), JSON.stringify(commandResult(command, "completed")));
  legacy.exec("CREATE TABLE events(id TEXT PRIMARY KEY,body TEXT); INSERT INTO events VALUES('old','do not inspect or project me')");
  legacy.close();
  const store = new BridgeStore(path, { history: false });
  try {
    assert.equal(existingCommand(store, command)?.status, "completed");
    assert.equal(store.command(command.id)?.pendingCommand, undefined);
    assert.deepEqual(store.pendingEvents(), []);
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      assert.equal(db.prepare("SELECT body FROM events").get()?.body, "do not inspect or project me");
      assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name='event_projection'").get(), undefined);
    } finally { db.close(); }
  } finally { store.close(); }
});

test("daemon restart never transmits old durable SDK event bodies upstream", async (context) => {
  const home = await directory();
  const legacy = new BridgeStore(join(home, "daemon.sqlite"));
  const session = target();
  legacy.putSession(session);
  legacy.addEvent({
    id: "obsolete", sessionId: session.id, generation: session.generation, type: "assistant.message",
    timestamp: new Date().toISOString(), data: { content: "approved-to-discard abr-only history" },
  });
  legacy.close();
  const upstream = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(upstream, "listening");
  const address = upstream.address();
  assert.ok(address && typeof address !== "string");
  const frames: WireMessage[] = [];
  upstream.on("connection", (socket) => {
    socket.on("message", (data) => frames.push(wireSchema.parse(JSON.parse(String(data)))));
  });
  const daemon = await startDaemon({
    host: "127.0.0.1", port: 0, token, home, machineId: session.machineId,
    upstream: { url: `http://127.0.0.1:${address.port}`, token },
  });
  context.after(async () => {
    await daemon.close();
    for (const socket of upstream.clients) socket.terminate();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    await rm(home, { recursive: true, force: true });
  });
  await until(() => frames.some((frame) => frame.type === "snapshot"));
  await delay(150);
  assert.equal(frames.some((frame) => frame.type === "event"), false);
  assert.equal("pendingEvents" in daemon.store, false);
});

test("history RPC reads every endpoint for disconnected SDK sessions on online daemons with epochs and no stored fallback", async (context) => {
  const home = await directory();
  const service = await startServer({ host: "127.0.0.1", port: 0, token, home });
  context.after(async () => { await service.close(); await rm(home, { recursive: true, force: true }); });
  const session = target();
  const base = origin(service.server);
  const owner = await peer(context, base);
  await until(() => Boolean(service.store.getSession(session.id)));
  assert.equal(service.store.getSession(session.id)?.connected, false);
  const event = {
    sequence: 1, event: { id: "native-event", sessionId: session.id, generation: "native:native-epoch",
      type: "assistant.message", timestamp: new Date().toISOString(), data: { content: "dynamic native text" } },
  };
  owner.socket.on("message", (data) => {
    const message = wireSchema.parse(JSON.parse(String(data)));
    if (message.type !== "history-read-request") return;
    const query = message.query;
    if (query.historyEpoch === "stale") {
      owner.socket.send(JSON.stringify({
        type: "history-read-result", requestId: message.requestId, sessionId: session.id, generation: session.generation,
        operation: query.operation, status: "error", httpStatus: 409, code: "history_changed", error: "Native source rotated",
      }));
      return;
    }
    const page = { events: [event], cursor: 1, oldestCursor: 1, hasMore: false, hasEarlier: false, highWatermark: 1 };
    const users = { messages: [], cursor: 0, oldestCursor: null, hasMore: false, hasEarlier: false, highWatermark: 1 };
    reply(owner.socket, message, { historyEpoch: "native-epoch", data:
      query.operation === "event" ? event : query.operation === "tool-details" ? { status: "missing", tool: null } :
      query.operation === "user-messages" ? users : query.operation === "sync" ? { events: page, users, highWatermark: 1 } : page });
  });
  for (const path of ["events", "user-messages", "search?q=dynamic", "sync", "events/native-event", "tool-calls/unknown"]) {
    const response = await get(base, session, path);
    assert.equal(response.status, 200, path);
    assert.equal((await response.json() as { historyEpoch: string }).historyEpoch, "native-epoch");
  }
  assert.deepEqual(requests(owner.messages).map((request) => request.query.operation),
    ["history", "user-messages", "search", "sync", "event", "tool-details"]);
  assert.ok(requests(owner.messages).every((request) => request.generation === session.generation));
  for (const path of ["events?generation=old", "events/native-event?generation=old", "search?q=dynamic&generation=old", "sync?generation=old"]) {
    const filtered = await get(base, session, path);
    assert.equal(filtered.status, 409);
    assert.equal((await filtered.json() as { code: string }).code, "history_changed");
  }
  assert.equal((await get(base, session, "events?generation=native%3Anative-epoch")).status, 200);
  const staleGeneration = await get(base, session, "events?generation=native%3Astale-epoch");
  assert.equal(staleGeneration.status, 409);
  assert.equal((await staleGeneration.json() as { code: string }).code, "history_changed");
  const changed = await get(base, session, "events?historyEpoch=stale");
  assert.equal(changed.status, 409);
  assert.equal((await changed.json() as { code: string }).code, "history_changed");
  for (const path of ["events?limit=501", "events?historyEpoch=", "events?historyEpoch=" + "x".repeat(257), "search?q="]) {
    assert.equal((await get(base, session, path)).status, 400);
  }
  owner.socket.close();
  await once(owner.socket, "close");
  const unavailable = await get(base, session);
  assert.equal(unavailable.status, 409);
  assert.equal((await unavailable.json() as { code: string }).code, "history_unavailable");
});

test("history proxy binds socket, operation, generation and replacement; coalesced reads fail promptly on disconnect", async (context) => {
  const home = await directory();
  const service = await startServer({ host: "127.0.0.1", port: 0, token, home, historyTimeoutMs: 300 });
  context.after(async () => { await service.close(); await rm(home, { recursive: true, force: true }); });
  const session = target(), base = origin(service.server);
  const owner = await peer(context, base);
  const other = await peer(context, base, [target("other")]);
  await until(() => Boolean(service.store.getSession(target("other").id)));
  const first = get(base, session), second = get(base, session);
  await until(() => requests(owner.messages).length === 1);
  await delay(30);
  assert.equal(requests(owner.messages).length, 1);
  reply(other.socket, requests(owner.messages)[0]!);
  assert.equal((await once(other.socket, "close"))[0], 1008);
  reply(owner.socket, requests(owner.messages)[0]!);
  assert.equal((await first).status, 200);
  assert.equal((await second).status, 200);
  const stale = get(base, session);
  await until(() => requests(owner.messages).length === 2);
  owner.socket.send(JSON.stringify({ type: "session", session: { ...session, generation: "next" } }));
  const staleResponse = await stale;
  assert.equal(staleResponse.status, 409);
  assert.equal((await staleResponse.json() as { code: string }).code, "history_changed");
  const replaced = get(base, session);
  await until(() => requests(owner.messages).length === 3);
  const next = await peer(context, base, [{ ...session, generation: "next" }]);
  assert.equal((await replaced).status, 409);
  await until(() => owner.socket.readyState === WebSocket.CLOSED);
  const mismatch = get(base, session);
  await until(() => requests(next.messages).length === 1);
  const request = requests(next.messages)[0]!;
  next.socket.send(JSON.stringify({
    type: "history-read-result", requestId: request.requestId, sessionId: session.id,
    generation: "next", operation: "event", status: "ok", reply: empty(),
  }));
  assert.equal((await mismatch).status, 409);
  assert.equal(next.socket.readyState, WebSocket.CLOSED);
});

test("history timeouts and concurrency limits release waiters without caching replies or retaining unbounded work", async () => {
  const session = target();
  const frames: HistoryReadRequest[] = [];
  const socket = {
    readyState: WebSocket.OPEN, bufferedAmount: 0,
    send(body: string) { frames.push(JSON.parse(body) as HistoryReadRequest); },
  } as unknown as WebSocket;
  const proxy = new HistoryProxy(() => session, () => socket, 35);
  const first = proxy.read(session, { operation: "history", options: {} });
  const duplicate = proxy.read(session, { operation: "history", options: {} });
  assert.equal(frames.length, 1);
  await Promise.all([assert.rejects(first, /Timed out/), assert.rejects(duplicate, /Timed out/)]);
  const fresh = proxy.read(session, { operation: "history", options: {} });
  assert.equal(frames.length, 2);
  const request = frames[1]!;
  proxy.receive(socket, {
    type: "history-read-result", requestId: request.requestId, sessionId: session.id,
    generation: session.generation, operation: "history", status: "ok", reply: empty(),
  });
  assert.deepEqual(await fresh, empty());
  const pending = Array.from({ length: 32 }, (_, after) => proxy.read(session, { operation: "history", options: { after } }));
  const failures = pending.map((promise) => assert.rejects(promise, /shutting down/));
  await assert.rejects(proxy.read(session, { operation: "history", options: { after: 100 } }),
    (error: unknown) => error instanceof HistorySourceError && error.httpStatus === 429);
  proxy.close();
  await Promise.all(failures);
  const releases: (() => void)[] = [];
  const reader = new BoundedHistoryReader(async () => {
    await new Promise<void>((resolve) => releases.push(resolve));
    return empty();
  }, 30);
  const work = Array.from({ length: 8 }, (_, after) => reader.read(session, { operation: "history", options: { after } }));
  await Promise.all(work.map((promise) => assert.rejects(promise, /Timed out/)));
  await assert.rejects(reader.read(session, { operation: "history", options: { after: 20 } }),
    (error: unknown) => error instanceof HistorySourceError && error.httpStatus === 429);
  reader.close();
  releases.forEach((release) => release());
});

test("one panel generation change preserves in-flight coalescing for other native histories", async context => {
  const home = await directory();
  const service = await startServer({ host: "127.0.0.1", port: 0, token, home, historyTimeoutMs: 2000 });
  context.after(async () => { await service.close(); await rm(home, { recursive: true, force: true }); });
  const a = target("machine", "a"), b = target("machine", "b"), base = origin(service.server);
  const owner = await peer(context, base, [a, b]);
  await until(() => Boolean(service.store.getSession(b.id)));
  const first = get(base, a), other = get(base, b);
  await until(() => requests(owner.messages).length === 2);
  owner.socket.send(JSON.stringify({ type: "session", session: { ...a, generation: "next" } }));
  const stale = await first;
  assert.equal(stale.status, 409);
  assert.equal((await stale.json() as { code: string }).code, "history_changed");
  const duplicate = get(base, b);
  await delay(50);
  assert.equal(requests(owner.messages).filter(request => request.sessionId === b.id).length, 1);
  const request = requests(owner.messages).find(request => request.sessionId === b.id)!;
  reply(owner.socket, request);
  for (const response of await Promise.all([other, duplicate])) {
    assert.equal(response.status, 200);
    assert.equal((await response.json() as { historyEpoch: string }).historyEpoch, "native-epoch");
  }
});

test("history trust boundary rejects oversized, malformed, wrong-target and mismatched-epoch replies", () => {
  const session = target(), query: HistoryQuery = { operation: "history", options: {} };
  const event = { sequence: 1, event: {
    id: "id", sessionId: session.id, generation: "native", type: "assistant.message",
    timestamp: new Date().toISOString(), data: { content: "x".repeat(HISTORY_REPLY_BUDGET) },
  } };
  const page = { events: [event], cursor: 1, oldestCursor: 1, highWatermark: 1, hasEarlier: false, hasMore: false };
  assert.throws(() => validateHistoryReply(session, query, { historyEpoch: "epoch", data: page }), /Invalid native history response/);
  event.event.data.content = "small";
  event.event.sessionId = "other";
  assert.throws(() => validateHistoryReply(session, query, { historyEpoch: "epoch", data: page }), /Invalid native history response/);
  assert.throws(() => validateHistoryReply(session, query, { historyEpoch: "epoch", data: { events: [] } }), /Invalid native history response/);
  assert.throws(() => validateHistoryReply(session, { ...query, historyEpoch: "stale" }, empty()),
    (error: unknown) => error instanceof HistorySourceError && error.code === "history_changed");

  const childEvent = { sequence: 1, event: {
    id: "child-1", sessionId: session.id, generation: "native", type: "assistant.message",
    timestamp: new Date().toISOString(), data: { agentId: "worker-1", content: "child body" },
  } };
  const childPage = { events: [childEvent], cursor: 1, oldestCursor: 1, highWatermark: 1, hasEarlier: false, hasMore: false };
  assert.throws(() => validateHistoryReply(session, { operation: "history", options: { excludeSubagents: true } },
    { historyEpoch: "epoch", data: childPage }), /Invalid native history response/);
  assert.throws(() => validateHistoryReply(session, { operation: "history", options: { agentId: "worker-2" } },
    { historyEpoch: "epoch", data: childPage }), /Invalid native history response/);
  assert.doesNotThrow(() => validateHistoryReply(session, { operation: "history", options: { agentId: "worker-1" } },
    { historyEpoch: "epoch", data: childPage }));

  const toolEvent = { sequence: 1, event: {
    id: "tool-1", sessionId: session.id, generation: "native", type: "tool.execution_start",
    timestamp: new Date().toISOString(), data: { toolCallId: "tc-1", toolName: "bash" },
  } };
  const toolPage = { events: [toolEvent], cursor: 1, oldestCursor: 1, highWatermark: 1, hasEarlier: false, hasMore: false };
  assert.throws(() => validateHistoryReply(session, { operation: "history", options: { excludeTools: true } },
    { historyEpoch: "epoch", data: toolPage }), /Invalid native history response/);
  assert.throws(() => validateHistoryReply(session, { operation: "sync", options: { after: 0, usersAfter: 0, excludeTools: true } },
    { historyEpoch: "epoch", data: {
      events: toolPage,
      users: { messages: [], cursor: 0, oldestCursor: null, highWatermark: 1, hasEarlier: false, hasMore: false },
      highWatermark: 1,
    } }), /Invalid native history response/);
});

test("HTTP history endpoints validate and forward subagent filters, and BridgeStore enforces subagent filtering", async (context) => {
  const store = new BridgeStore(":memory:");
  context.after(() => store.close());
  const local: Session = {
    ...target("machine", "local-subagent"),
    adapter: "process",
    id: "machine:process:local-subagent",
  };
  store.putSession(local);
  store.addEvent({ id: "u1", sessionId: local.id, generation: local.generation, type: "user.message", timestamp: new Date().toISOString(), data: { content: "Root" } });
  store.addEvent({ id: "t1", sessionId: local.id, generation: local.generation, type: "tool.execution_start", timestamp: new Date().toISOString(), data: { toolCallId: "root-tc", toolName: "bash" } });
  store.addEvent({ id: "t2", sessionId: local.id, generation: local.generation, type: "tool.execution_complete", timestamp: new Date().toISOString(), data: { toolCallId: "root-tc", toolName: "bash", success: true } });
  store.addEvent({ id: "s1", sessionId: local.id, generation: local.generation, type: "subagent.started", timestamp: new Date().toISOString(), data: { agentId: "a1", toolCallId: "tc1" } });
  store.addEvent({ id: "c1", sessionId: local.id, generation: local.generation, type: "assistant.message", timestamp: new Date().toISOString(), data: { agentId: "a1", content: "Child reply" } });
  store.addEvent({ id: "c2", sessionId: local.id, generation: local.generation, type: "user.message", timestamp: new Date().toISOString(), data: { parentToolCallId: "tc1", content: "Child prompt" } });
  store.addEvent({ id: "n1", sessionId: local.id, generation: local.generation, type: "subagent.started", timestamp: new Date().toISOString(), data: { agentId: "a2", parentId: "a1" } });
  store.addEvent({ id: "n2", sessionId: local.id, generation: local.generation, type: "assistant.message", timestamp: new Date().toISOString(), data: { agentId: "a2", content: "Nested reply" } });

  const excluded = store.history(local.id, { tail: true, excludeSubagents: true });
  assert.deepEqual(excluded.events.map(item => item.event.id), ["u1", "t1", "t2", "s1", "n1"]);
  assert.equal(excluded.highWatermark, 8);

  const withoutTools = store.history(local.id, { tail: true, excludeSubagents: true, excludeTools: true });
  assert.deepEqual(withoutTools.events.map(item => item.event.id), ["u1", "tg:t1", "s1", "n1"]);
  assert.equal(withoutTools.events[1]?.event.data.toolCount, 1);
  assert.equal(withoutTools.highWatermark, 8);

  const syncedNoTools = store.sync(local.id, { after: 0, usersAfter: 0, tail: true, excludeSubagents: true, excludeTools: true });
  assert.deepEqual(syncedNoTools.events.events, withoutTools.events);
  assert.equal(syncedNoTools.highWatermark, 8);

  const synced = store.sync(local.id, { after: 7, usersAfter: 7, excludeSubagents: true });
  assert.equal(synced.events.events.length, 0);
  assert.equal(synced.highWatermark, 8);

  const detail = store.history(local.id, { tail: true, agentId: "a1", parentToolCallId: "tc1" });
  assert.deepEqual(detail.events.map(item => item.event.id), ["c1", "c2", "n1"]);
  assert.equal(detail.highWatermark, 8);

  const home = await directory();
  const service = await startServer({ host: "127.0.0.1", port: 0, token, home, historyTimeoutMs: 2000 });
  context.after(async () => { await service.close(); await rm(home, { recursive: true, force: true }); });
  const session = target("machine", "http-subagent");
  const base = origin(service.server);
  const owner = await peer(context, base, [session]);
  await until(() => Boolean(service.store.getSession(session.id)));
  const headers = { authorization: `Bearer ${token}` };
  const id = encodeURIComponent(session.id);

  for (const invalid of [
    `/api/sessions/${id}/events?excludeSubagents=true&agentId=a1`,
    `/api/sessions/${id}/events?excludeSubagents=true&parentToolCallId=tc1`,
    `/api/sessions/${id}/events?agentId=%20%20`,
    `/api/sessions/${id}/events?excludeSubagents=maybe`,
    `/api/sessions/${id}/events?excludeTools=maybe`,
    `/api/sessions/${id}/user-messages?excludeSubagents=true`,
    `/api/sessions/${id}/user-messages?excludeTools=true`,
    `/api/sessions/${id}/user-messages?agentId=a1`,
    `/api/sessions/${id}/sync?excludeSubagents=maybe`,
    `/api/sessions/${id}/sync?excludeTools=maybe`,
  ]) {
    const response = await fetch(`${base}${invalid}`, { headers });
    assert.equal(response.status, 400, `expected 400 for ${invalid}`);
  }
  assert.equal(requests(owner.messages).length, 0, "invalid queries fail before RPC dispatch");

  const forwardDetail = fetch(`${base}/api/sessions/${id}/events?tail=true&agentId=a1&parentToolCallId=tc1`, { headers });
  await until(() => requests(owner.messages).length === 1);
  const detailReq = requests(owner.messages)[0]!;
  assert.equal(detailReq.query.operation, "history");
  assert.equal(detailReq.query.options.agentId, "a1");
  assert.equal(detailReq.query.options.parentToolCallId, "tc1");
  reply(owner.socket, detailReq);
  assert.equal((await forwardDetail).status, 200);

  const forwardSync = fetch(`${base}/api/sessions/${id}/bootstrap?limit=40&excludeSubagents=true&excludeTools=true`, { headers });
  await until(() => requests(owner.messages).length === 2);
  const syncReq = requests(owner.messages)[1]!;
  assert.equal(syncReq.query.operation, "sync");
  assert.equal(syncReq.query.options.excludeSubagents, true);
  assert.equal(syncReq.query.options.excludeTools, true);
  reply(owner.socket, syncReq, {
    historyEpoch: "native-epoch",
    data: {
      events: { events: [], cursor: 0, oldestCursor: null, highWatermark: 0, hasEarlier: false, hasMore: false },
      users: { messages: [], cursor: 0, oldestCursor: null, highWatermark: 0, hasEarlier: false, hasMore: false },
      highWatermark: 0,
    },
  });
  assert.equal((await forwardSync).status, 200);
});

test("daemon accepts large legacy SDK frames but only sends coalesced hints and persists no conversation bodies", async (context) => {
  const home = await directory();
  const upstream = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(upstream, "listening");
  const address = upstream.address();
  assert.ok(address && typeof address !== "string");
  const frames: WireMessage[] = [];
  upstream.on("connection", (socket) => {
    socket.on("message", (data) => frames.push(wireSchema.parse(JSON.parse(String(data)))));
  });
  const daemon = await startDaemon({
    host: "127.0.0.1", port: 0, token, home, machineId: "machine",
    upstream: { url: `http://127.0.0.1:${address.port}`, token },
    historyRead: async () => { throw new HistorySourceError("Native source file is missing", 404); },
  });
  const extension = new WebSocket(`${origin(daemon.server).replace("http:", "ws:")}/bridge/extension`, ["abr", `abr-token.${token}`]);
  const responses: WireMessage[] = [];
  extension.on("message", (data) => responses.push(wireSchema.parse(JSON.parse(String(data)))));
  context.after(async () => {
    extension.terminate(); await daemon.close();
    for (const socket of upstream.clients) socket.terminate();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    await rm(home, { recursive: true, force: true });
  });
  await once(extension, "open");
  const session = target();
  extension.send(JSON.stringify({ type: "register", session: {
    nativeSessionId: session.nativeSessionId, generation: session.generation, title: session.title,
    cwd: session.cwd, activity: "idle", capabilities: session.capabilities,
  } }));
  await until(() => responses.some((message) => message.type === "registered"));
  const before = (await stat(join(home, "daemon.sqlite-wal"))).size;
  const marker = "private-event-must-never-reach-disk";
  for (let i = 0; i < 25; i++) extension.send(JSON.stringify({ type: "event", event: {
    id: String(i), sessionId: session.id, generation: session.generation, type: "assistant.message",
    timestamp: new Date().toISOString(), data: { content: marker + "x".repeat(250000) },
  } }));
  await until(() => responses.filter((message) => message.type === "ack").length === 25);
  await delay(120);
  const hints = frames.filter((message) => message.type === "history-changed");
  assert.ok(hints.length >= 1 && hints.length < 10);
  assert.equal(frames.filter((message) => message.type === "event").length, 0);
  assert.ok((await stat(join(home, "daemon.sqlite-wal"))).size - before < 25 * 16384,
    "Only bounded last-response metadata may be persisted, not message bodies");
  const db = new DatabaseSync(join(home, "daemon.sqlite"), { readOnly: true });
  try {
    assert.deepEqual(db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map((row) => row.name),
      [...RETAINED_TABLES].sort());
  } finally { db.close(); }
  assert.ok(!(await readFile(join(home, "daemon.sqlite-wal"))).includes(Buffer.from(marker)));
  extension.send(JSON.stringify({
    type: "session-metadata", sessionId: session.id, generation: session.generation,
    metadata: { user: { login: "octocat" }, model: "recorded-model", title: "Lightweight title", activity: "running" },
  }));
  extension.send(JSON.stringify({ type: "history-changed", sessionId: session.id, generation: session.generation }));
  await until(() => daemon.store.getSession(session.id)?.title === "Lightweight title");
  assert.equal(daemon.store.getSession(session.id)?.activity, "running");
  assert.equal(daemon.store.getSession(session.id)?.model, "recorded-model");
  assert.equal(daemon.store.getSession(session.id)?.user?.login, "octocat");
  extension.send(JSON.stringify({ type: "event", event: {
    id: "activity-hint", sessionId: session.id, generation: session.generation, type: "bridge.activity",
    timestamp: new Date().toISOString(), data: { activity: "waiting_input" },
  } }));
  await until(() => daemon.store.getSession(session.id)?.activity === "waiting_input");
  const root = daemon.store.getSession(session.id);
  const rootReads = context.mock.method(daemon.store, "getSession");
  const historyChanges = context.mock.method(daemon.store, "notifyHistoryChanged");
  for (const [index, binding] of [{ agentId: "child" }, { parentToolCallId: "child-tool" }].entries()) {
    extension.send(JSON.stringify({ type: "event", event: {
      id: `child-activity-hint-${index}`, sessionId: session.id, generation: session.generation, type: "bridge.activity",
      timestamp: new Date().toISOString(), data: { activity: "running", ...binding },
    } }));
  }
  await until(() => responses.filter(message => message.type === "ack" && message.eventId.startsWith("child-activity-hint-")).length === 2);
  assert.equal(rootReads.mock.calls.length, historyChanges.mock.calls.length, "Child events only read the session when flushing history hints");
  rootReads.mock.restore(); historyChanges.mock.restore();
  assert.deepEqual(daemon.store.getSession(session.id), root);
  extension.close();
  await once(extension, "close");
  const missing = await get(origin(daemon.server), session);
  assert.equal(missing.status, 404);
  assert.equal((await missing.json() as { code: string }).code, "history_unavailable");
});
