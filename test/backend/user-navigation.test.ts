import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, writeFile, appendFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { once } from "node:events";
import WebSocket from "ws";
import { UserNavigationCollector } from "../../dist/history/user-navigation.js";
import { NativeHistoryReader } from "../../dist/history/native-history.js";
import { validateHistoryReply } from "../../dist/history/history-rpc.js";
import { HistorySourceError } from "../../dist/history/history-source.js";
import type { UserOverview, UserWindow } from "../../dist/protocol/navigation-protocol.js";
import { sessionKey, type Session, type BridgeEvent } from "../../dist/protocol.js";
import { startServer } from "../../dist/server.js";

const event = (id: string, type = "user.message", content = id): BridgeEvent => ({
  id, sessionId: "session", generation: "generation", type, timestamp: "2026-01-01T00:00:00.000Z", data: { content },
});

test("a hundred thousand messages retain at most 48 overview samples and exact search ordinals", () => {
  const overview = new UserNavigationCollector();
  const window = new UserNavigationCollector({ offset: 50000, limit: 48 });
  const search = new UserNavigationCollector({ offset: 2, limit: 3, q: "needle" });
  for (let ordinal = 1; ordinal <= 100000; ordinal++) {
    const text = ordinal % 10000 === 0 ? `Needle ${ordinal}` : `Question ${ordinal}`;
    const record = { sequence: ordinal * 1000, event: event(String(ordinal)) };
    overview.add(record, text); window.add(record, text); search.add(record, text);
  }
  const summary = overview.overview(100000000);
  assert.equal(summary.total, 100000);
  assert.ok(summary.samples.length <= 48);
  assert.equal(summary.samples[0]?.ordinal, 1);
  assert.equal(summary.samples.at(-1)?.ordinal, 100000);
  assert.ok(Buffer.byteLength(JSON.stringify(summary)) < 32 * 1024);
  const page = window.window(100000000);
  assert.equal(page.entries.length, 48);
  assert.equal(page.entries[0]?.ordinal, 50001);
  assert.equal(page.entries.at(-1)?.ordinal, 50048);
  assert.equal(page.hasMore, true);
  const matches = search.window(100000000);
  assert.equal(matches.matched, 10);
  assert.deepEqual(matches.entries.map(item => item.ordinal), [30000, 40000, 50000]);
});

test("native navigation preserves epochs, redaction, exact targets and bounded source-validated caches", async context => {
  const home = await mkdtemp(join(process.cwd(), ".abr-navigation-"));
  const nativeSessionId = randomUUID(), machineId = randomUUID();
  const directory = join(home, "session-state", nativeSessionId), path = join(directory, "events.jsonl");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const session: Session = { id: sessionKey(machineId, "extension", nativeSessionId), nativeSessionId, machineId,
    adapter: "extension", generation: "binding", title: "Fixture", cwd: home, connected: true, activity: "idle",
    capabilities: { read: true, prompt: true, interrupt: true, terminal: false }, updatedAt: new Date().toISOString() };
  const secret = "private-fixture-token-value";
  const records = Array.from({ length: 2000 }, (_, index) =>
    event(randomUUID(), index % 2 ? "assistant.message" : "user.message", index === 0 ? secret : `Question ${index}`));
  await writeFile(path, records.map(record => JSON.stringify(record) + "\n").join(""), { mode: 0o600 });
  const reader = new NativeHistoryReader({ copilotHome: home, secrets: [secret] });
  context.after(async () => { reader.close(); await rm(home, { recursive: true, force: true }); });
  const query = { operation: "user-overview" as const };
  const first = await reader.read(session, query);
  const overview = first.data as UserOverview;
  assert.equal(overview.total, 1000);
  assert.equal(overview.samples[0]?.id, records[0]!.id);
  assert.equal(overview.samples.at(-1)?.id, records[1998]!.id);
  assert.doesNotMatch(JSON.stringify(overview), new RegExp(secret));
  validateHistoryReply(session, query, first);
  const scans = reader.stats().projectionScans;
  await reader.read(session, query);
  assert.equal(reader.stats().projectionScans, scans);
  assert.equal(reader.stats().navigationCacheHits, 1);
  const pageQuery = { operation: "user-window" as const, historyEpoch: first.historyEpoch, options: { offset: 500, limit: 48 } };
  const response = await reader.read(session, pageQuery);
  const page = response.data as UserWindow;
  assert.equal(page.entries[0]?.ordinal, 501);
  assert.equal(page.entries[0]?.id, records[1000]!.id);
  assert.equal(page.entries.length, 48);
  validateHistoryReply(session, pageQuery, response);
  const poisoned = structuredClone(response);
  (poisoned.data as UserWindow).entries[0]!.sessionId = "another-session";
  assert.throws(() => validateHistoryReply(session, pageQuery, poisoned), /Invalid native history response/);
  for (let offset = 0; offset < 10; offset++) await reader.read(session, { ...pageQuery, options: { offset, limit: 1 } });
  assert.ok(reader.stats().cachedNavigationPages <= 8);
  await appendFile(path, JSON.stringify(event(randomUUID())) + "\n");
  const appended = await reader.read(session, { ...query, historyEpoch: first.historyEpoch });
  assert.equal((appended.data as UserOverview).total, 1001);
  await writeFile(path, JSON.stringify(event(randomUUID())) + "\n");
  await assert.rejects(reader.read(session, { ...query, historyEpoch: first.historyEpoch }),
    error => error instanceof HistorySourceError && error.code === "history_changed");
  await rm(path);
  await assert.rejects(reader.read(session, query),
    error => error instanceof HistorySourceError && error.code === "history_missing");
});

test("the server negotiates navigation without sending unsupported operations to old daemons", async context => {
  const home = await mkdtemp(join(process.cwd(), ".abr-navigation-wire-"));
  const token = "navigation-test-token-".repeat(3), machineId = randomUUID(), nativeSessionId = randomUUID();
  const service = await startServer({ home, host: "127.0.0.1", port: 0, token });
  const address = service.server.address();
  assert.ok(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;
  const socket = new WebSocket(`${origin.replace("http:", "ws:")}/bridge/daemon`, { headers: { authorization: `Bearer ${token}` } });
  context.after(async () => { socket.terminate(); await service.close(); await rm(home, { recursive: true, force: true }); });
  await once(socket, "open");
  const session: Session = { id: sessionKey(machineId, "extension", nativeSessionId), nativeSessionId, machineId,
    adapter: "extension", generation: "binding", title: "Fixture", cwd: home, connected: true, activity: "idle",
    capabilities: { read: true, prompt: true, interrupt: true, terminal: false }, updatedAt: new Date().toISOString() };
  const snapshot = { type: "snapshot", machineId, sessions: [session] };
  const contact = async () => {
    const reply = once(socket, "message");
    socket.send(JSON.stringify({ type: "heartbeat" }));
    assert.deepEqual(JSON.parse(String((await reply)[0])), { type: "heartbeat" });
  };
  socket.send(JSON.stringify(snapshot));
  await contact();
  let reads = 0;
  socket.on("message", data => {
    const frame = JSON.parse(String(data));
    if (frame.type !== "history-read-request") return;
    reads++;
    socket.send(JSON.stringify({ type: "history-read-result", requestId: frame.requestId,
      sessionId: frame.sessionId, generation: frame.generation, operation: frame.query.operation,
      status: "ok", reply: { historyEpoch: "native-source", data: { total: 0, highWatermark: 0, samples: [] } } }));
  });
  const url = `${origin}/api/sessions/${encodeURIComponent(session.id)}/user-overview`;
  const options = { headers: { authorization: `Bearer ${token}` } };
  assert.equal((await fetch(url)).status, 401);
  assert.equal((await fetch(url, options)).status, 409);
  assert.equal(reads, 0);
  await contact();
  assert.equal(service.store.getSession(session.id)?.connected, true);
  socket.send(JSON.stringify({ ...snapshot, historyCapabilities: { userNavigation: true } }));
  await contact();
  const response = await fetch(url, options);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { total: 0, highWatermark: 0, samples: [], historyEpoch: "native-source" });
  assert.equal(reads, 1);
});

test("overview includes a verified last window only when requested and never mixes changed snapshots", async context => {
  const home = await mkdtemp(join(process.cwd(), ".abr-navigation-bundle-")), token = "navigation-bundle-test-".repeat(4);
  const nativeSessionId = randomUUID(), machineId = randomUUID();
  const session: Session = { id: sessionKey(machineId, "extension", nativeSessionId), nativeSessionId, machineId,
    adapter: "extension", generation: "binding", title: "Fixture", cwd: home, connected: true, activity: "idle",
    capabilities: { read: true, prompt: true, interrupt: true, terminal: false }, updatedAt: new Date().toISOString() };
  const entry = (ordinal: number) => ({ ordinal, sequence: ordinal, id: `user-${ordinal}`, sessionId: session.id,
    generation: "native:epoch", timestamp: "2026-11-11T00:00:00.000Z", preview: `Question ${ordinal}` });
  const operations: string[] = [];
  let partial = false, change = false;
  const service = await startServer({ home, host: "127.0.0.1", port: 0, token, historyRead: async (_session, query) => {
    operations.push(query.operation);
    if (query.operation === "user-overview") return { historyEpoch: "epoch", data: {
      total: 100, samples: [entry(1), entry(100)], highWatermark: 100, complete: !partial, scannedThrough: partial ? 10 : 100,
    } };
    assert.ok(query.operation === "user-window");
    assert.deepEqual(query.options, { offset: 96, limit: 48 });
    assert.equal(query.historyEpoch, "epoch");
    return { historyEpoch: "epoch", data: { total: change ? 101 : 100, matched: change ? 101 : 100,
      offset: 96, entries: [entry(97), entry(98), entry(99), entry(100)], highWatermark: change ? 101 : 100,
      hasMore: change, complete: true } };
  } });
  context.after(async () => { await service.close(); await rm(home, { recursive: true, force: true }); });
  service.store.putSession(session);
  const address = service.server.address(); assert.ok(address && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}/api/sessions/${encodeURIComponent(session.id)}/user-overview`;
  const headers = { authorization: `Bearer ${token}` };
  const plain = await (await fetch(url, { headers })).json() as Record<string, unknown>;
  assert.equal(plain.window, undefined);
  assert.deepEqual(operations, ["user-overview"]);
  operations.length = 0;
  const bundled = await (await fetch(`${url}?includeWindow=true`, { headers })).json() as { window: UserWindow };
  assert.deepEqual(bundled.window.entries.map(item => item.ordinal), [97, 98, 99, 100]);
  assert.deepEqual(operations, ["user-overview", "user-window"]);
  partial = true; operations.length = 0;
  const incomplete = await (await fetch(`${url}?includeWindow=true`, { headers })).json() as Record<string, unknown>;
  assert.equal(incomplete.window, undefined);
  assert.equal(incomplete.complete, false);
  assert.deepEqual(operations, ["user-overview"]);
  partial = false; change = true;
  assert.equal((await (await fetch(`${url}?includeWindow=true`, { headers })).json() as Record<string, unknown>).window, undefined);
  assert.equal((await fetch(`${url}?includeWindow=invalid`, { headers })).status, 400);
});
