import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFile, mkdir, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { NativeHistoryReader } from "../native-history.js";
import { HistorySourceError, type HistoryReply } from "../history-source.js";
import { sessionKey, type Session } from "../protocol.js";
import type { HistoryPage, SyncPage, StoredEvent } from "../store.js";
import type { UserOverview, UserWindow } from "../navigation-protocol.js";

const event = (type: string, data: Record<string, unknown> = {}) => ({
  id: randomUUID(), timestamp: "2026-11-07T18:20:00.000Z", type, data,
});
async function fixture(context: TestContext, details = false) {
  const home = await mkdtemp(join(process.cwd(), ".abr-native-ranges-")), id = randomUUID();
  const directory = join(home, "session-state", id);
  await mkdir(directory, { recursive: true });
  const path = join(directory, "events.jsonl");
  const prefix = [
    event("session.start", { selectedModel: "recorded-model" }),
    event("user.message", { content: "Original request" }),
    event("tool.execution_start", { toolCallId: "large", toolName: "read_bash" }),
    event("tool.execution_complete", { toolCallId: "large", success: true, result: { content: "x".repeat(12 * 1024 * 1024) } }),
  ];
  const recent = Array.from({ length: 400 }, (_, i) => event(i % 50 ? "assistant.message" : "user.message", {
    content: `Recent ${i} ${"public text ".repeat(20)}`,
  }));
  const all = [...prefix, ...recent], offsets = new Map<string, number>();
  let bytes = 0;
  const chunks = all.map(value => {
    offsets.set(value.id, bytes);
    const text = JSON.stringify(value) + "\n"; bytes += Buffer.byteLength(text); return text;
  });
  await writeFile(path, chunks.join(""));
  const reader = new NativeHistoryReader({ copilotHome: home, canReadToolDetails: async () => details });
  const session: Session = {
    id: sessionKey("fixture", "extension", id), nativeSessionId: id, machineId: "fixture", adapter: "extension",
    generation: randomUUID(), title: "Range fixture", cwd: process.cwd(), connected: true, activity: "idle",
    updatedAt: new Date().toISOString(), capabilities: { read: true, prompt: true, interrupt: true, terminal: false },
  };
  context.after(async () => { reader.close(); await rm(home, { recursive: true, force: true }); });
  return { reader, session, path, recent, offsets, bytes, all };
}

test("large journal bootstrap reads a bounded tail, hydrates by position and reads only appended bytes", async context => {
  const f = await fixture(context);
  const probe = await open(f.path, "r");
  const reads = context.mock.method(Object.getPrototypeOf(probe), "read");
  await probe.close();
  const initial = await f.reader.read(f.session, { operation: "sync", options: { after: 0, usersAfter: 0, tail: true, limit: 80 } });
  const page = initial.data as SyncPage;
  assert.equal(page.events.events.length, 80);
  assert.deepEqual(page.events.events.map(item => item.event.id), f.recent.slice(-80).map(item => item.id));
  assert.equal(page.events.hasEarlier, true);
  assert.equal(page.highWatermark, f.bytes);
  assert.ok(reads.mock.callCount() < 64, "A bounded tail must use chunked I/O rather than one filesystem read per record");
  assert.ok(f.reader.stats().bytesRead < 1536 * 1024, "An 80-event bootstrap must not reread several megabytes of already bounded native records");
  assert.equal(f.reader.stats().projectionScans, 0);
  const uncached = f.all[1]!;
  const beforeHint = f.reader.stats().bytesRead;
  const hinted = await f.reader.read(f.session, { operation: "event", historyEpoch: initial.historyEpoch,
    eventId: uncached.id, sequence: f.offsets.get(uncached.id)! + 1 });
  assert.equal((hinted.data as StoredEvent).event.id, uncached.id);
  assert.ok(f.reader.stats().bytesRead - beforeHint < 128 * 1024);
  const previous = f.reader.stats().bytesRead;
  const detail = await f.reader.read(f.session, { operation: "event", historyEpoch: initial.historyEpoch, eventId: f.recent.at(-1)!.id });
  assert.equal((detail.data as StoredEvent).event.id, f.recent.at(-1)!.id);
  assert.ok(f.reader.stats().bytesRead - previous < 65536);
  const added = event("user.message", { content: "Appended user input" });
  await appendFile(f.path, JSON.stringify(added) + "\n");
  const before = f.reader.stats().bytesRead;
  const next = await f.reader.read(f.session, { operation: "sync", historyEpoch: initial.historyEpoch,
    options: { after: page.highWatermark, usersAfter: page.highWatermark, limit: 80 } });
  assert.equal(next.historyEpoch, initial.historyEpoch);
  assert.deepEqual((next.data as SyncPage).events.events.map(item => item.event.id), [added.id]);
  assert.deepEqual((next.data as SyncPage).users.messages.map(item => item.id), [added.id]);
  assert.ok(f.reader.stats().bytesRead - before < 256 * 1024);
});

test("backward range pages retain every public event, including an oversized record", async context => {
  const f = await fixture(context);
  const ids: string[] = [];
  let before: number | undefined, epoch: string | undefined;
  for (let count = 0; count < 20; count++) {
    const reply = await f.reader.read(f.session, { operation: "history", ...(epoch ? { historyEpoch: epoch } : {}),
      options: { compact: true, visible: true, limit: 80, ...(before === undefined ? { tail: true } : { before }) } });
    epoch = reply.historyEpoch;
    const page = reply.data as HistoryPage;
    ids.unshift(...page.events.map(item => item.event.id));
    if (!page.hasEarlier) break;
    const next = page.scanBefore ?? page.oldestCursor!;
    if (before !== undefined) assert.ok(next < before);
    before = next;
  }
  assert.deepEqual(ids, f.all.slice(1).map(item => item.id));
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(f.reader.stats().maxBufferedRecordBytes <= 256 * 1024);
});

test("message navigation advances in resumable pieces and then reads indexed user records directly", async context => {
  const f = await fixture(context);
  let reply: HistoryReply, calls = 0;
  do {
    reply = await f.reader.read(f.session, { operation: "user-overview" });
    calls++;
    assert.ok(calls < 10);
  } while ((reply.data as UserOverview).complete === false);
  assert.ok(calls >= 1);
  assert.equal((reply.data as UserOverview).total, 9);
  assert.ok(f.reader.stats().bytesRead < f.bytes + 512 * 1024, "Indexing must not reread each record after scanning its boundaries");
  const before = f.reader.stats().bytesRead;
  const window = (await f.reader.read(f.session, { operation: "user-window", historyEpoch: reply.historyEpoch,
    options: { offset: 2, limit: 3 } })).data as UserWindow;
  assert.equal(window.complete, true);
  assert.deepEqual(window.entries.map(entry => entry.ordinal), [3, 4, 5]);
  assert.ok(window.entries[0]!.preview.startsWith("Recent 50 "));
  assert.ok(f.reader.stats().bytesRead - before < 65536);
  assert.equal(f.reader.stats().bytesRead, before, "Recent user metadata is already available in the bounded index");
  const search = (await f.reader.read(f.session, { operation: "user-window", historyEpoch: reply.historyEpoch,
    options: { offset: 0, q: "Recent 150" } })).data as UserWindow;
  assert.equal(search.complete, true);
  assert.equal(search.matched, 1);
  assert.equal(search.entries[0]?.ordinal, 5);
});

test("a previously read record rewritten away from endpoint guards is detected when revisited", async context => {
  const f = await fixture(context);
  const initial = await f.reader.read(f.session, { operation: "history", options: { tail: true, compact: true, limit: 80 } });
  const value = f.recent[300]!, modified = JSON.stringify({ ...value, data: { ...value.data, content: String(value.data.content).replace("Recent", "Edited") } }) + "\n";
  const file = await open(f.path, "r+");
  try { await file.write(Buffer.from(modified), 0, Buffer.byteLength(modified), f.offsets.get(value.id)!); }
  finally { await file.close(); }
  await appendFile(f.path, JSON.stringify(event("assistant.message", { content: "New tail" })) + "\n");
  await assert.rejects(f.reader.read(f.session, { operation: "history", historyEpoch: initial.historyEpoch,
    options: { tail: true, compact: true, limit: 80 } }), error => error instanceof HistorySourceError && error.code === "history_changed");
  const fresh = await f.reader.read(f.session, { operation: "history", options: { tail: true, compact: true, limit: 80 } });
  assert.notEqual(fresh.historyEpoch, initial.historyEpoch);
});

test("visible tool pairs use their exact event anchor instead of scanning the journal again", async context => {
  const f = await fixture(context, true);
  const start = event("tool.execution_start", { toolCallId: "recent-tool", toolName: "view", arguments: { path: "README.md" } });
  const complete = event("tool.execution_complete", { toolCallId: "recent-tool", success: true, result: { content: "Recorded public result" } });
  await appendFile(f.path, `${JSON.stringify(start)}\n${JSON.stringify(complete)}\n`);
  const initial = await f.reader.read(f.session, { operation: "history", options: { tail: true, compact: true, limit: 80 } });
  const before = f.reader.stats().bytesRead;
  const result = await f.reader.read(f.session, { operation: "tool-details", historyEpoch: initial.historyEpoch,
    toolCallId: "recent-tool", eventId: complete.id });
  assert.ok("tool" in result.data);
  assert.equal(result.data.tool?.output, "Recorded public result");
  assert.match(result.data.tool?.arguments ?? "", /README.md/);
  assert.equal(f.reader.stats().toolLookupScans, 0);
  assert.ok(f.reader.stats().bytesRead - before < 65536);
});
