import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFile, mkdir, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { NativeHistoryReader } from "../../dist/history/native-history.js";
import { NativeEventMapper } from "../../dist/history/native-events.js";
import { HISTORY_REPLY_BUDGET, HistorySourceError, type HistoryReply } from "../../dist/history/history-source.js";
import { sessionKey, type Session } from "../../dist/protocol.js";
import type { HistoryPage, SyncPage, StoredEvent } from "../../dist/storage/store.js";
import type { UserOverview, UserWindow } from "../../dist/protocol/navigation-protocol.js";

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
  const coldBytes = f.reader.stats().bytesRead;
  const reopened = await f.reader.read(f.session, { operation: "sync", options: { after: 0, usersAfter: 0, tail: true, limit: 80 } });
  assert.deepEqual(reopened, initial);
  assert.equal(f.reader.stats().bytesRead, coldBytes, "An unchanged ranged bootstrap needs no journal payload reads");
  (reopened.data as SyncPage).events.events.length = 0;
  assert.equal(page.events.events.length, 80);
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

test("a root bootstrap looks past a dense child-only tail without including child messages", async context => {
  const f = await fixture(context);
  const children = Array.from({ length: 900 }, () => event("assistant.message", { agentId: "worker", content: "Child" }));
  await appendFile(f.path, children.map(row => JSON.stringify(row) + "\n").join(""));
  const { data } = await f.reader.read(f.session, { operation: "sync",
    options: { after: 0, usersAfter: 0, tail: true, limit: 80, excludeSubagents: true } });
  const { events, users } = data as SyncPage;
  assert.deepEqual(events.events.map(row => row.event.id), f.recent.slice(-80).map(row => row.id));
  assert.equal(users.messages.at(-1)?.id, f.recent.findLast(row => row.type === "user.message")!.id);
  assert.equal(events.hasEarlier, true);
});

test("the first root prepends reuse compact rows from the exact ranged bootstrap snapshot", async context => {
  const f = await fixture(context);
  const sync = await f.reader.read(f.session, { operation: "sync", options: { after: 0, usersAfter: 0, tail: true, limit: 20, excludeSubagents: true } });
  const opts = { after: 0, tail: false, compact: true, visible: true, excludeSubagents: true, limit: 20 };
  let before = (sync.data as SyncPage).events.oldestCursor!;
  const bytes = f.reader.stats().bytesRead;
  for (let i = 1; i <= 2; i++) {
    const { data } = await f.reader.read(f.session, { operation: "history", historyEpoch: sync.historyEpoch, options: { ...opts, before } });
    const page = data as HistoryPage;
    assert.deepEqual(page.events.map(item => item.event.id), f.recent.slice(-20 * (i + 1), -20 * i).map(item => item.id));
    assert.equal(page.hasEarlier, true);
    assert.equal(page.highWatermark, f.bytes);
    assert.equal(page.scanBefore, page.oldestCursor);
    assert.equal(f.reader.stats().bytesRead, bytes);
    before = page.scanBefore!;
  }
  const scoped = await f.reader.read(f.session, { operation: "history", options: { ...opts, excludeSubagents: false, agentId: "other", before } });
  assert.deepEqual((scoped.data as HistoryPage).events, []);
  await appendFile(f.path, JSON.stringify(event("user.message", { content: "Later" })) + "\n");
  const previous = f.reader.stats().rangeReads;
  const fresh = await f.reader.read(f.session, { operation: "history", historyEpoch: sync.historyEpoch, options: { ...opts, before } });
  assert.ok(f.reader.stats().rangeReads > previous);
  const freshPage = fresh.data as HistoryPage;
  assert.ok(freshPage.highWatermark > f.bytes);
  const freshBytes = f.reader.stats().bytesRead;
  const next = await f.reader.read(f.session, { operation: "history", historyEpoch: sync.historyEpoch,
    options: { ...opts, before: freshPage.oldestCursor! } });
  assert.deepEqual((next.data as HistoryPage).events.map(item => item.event.id), f.recent.slice(-100, -80).map(item => item.id));
  assert.equal(f.reader.stats().bytesRead, freshBytes, "A fresh history scan supplies the following prepend too");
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

test("small backward pages do not repeatedly project messages outside the requested window", async context => {
  const f = await fixture(context);
  const mapping = context.mock.method(NativeEventMapper.prototype, "map");
  let before: number | undefined, epoch: string | undefined;
  const ids: string[] = [];
  for (let index = 0; index < 3; index++) {
    const reply = await f.reader.read(f.session, { operation: "history", ...(epoch ? { historyEpoch: epoch } : {}),
      options: { compact: true, visible: true, limit: 20, ...(before === undefined ? { tail: true } : { before }) } });
    const page = reply.data as HistoryPage;
    epoch = reply.historyEpoch;
    ids.unshift(...page.events.map(item => item.event.id));
    before = page.scanBefore;
    assert.equal(page.events.length, 20);
    assert.equal(page.hasEarlier, true);
  }
  assert.deepEqual(ids, f.recent.slice(-60).map(item => item.id));
  const messages = mapping.mock.calls.filter(call => ["user.message", "assistant.message"].includes(
    (call.arguments[0] as { type: string }).type));
  assert.equal(messages.length, 60, "Only returned messages need public projection; context scans need metadata, not message bodies");
  assert.equal(f.reader.stats().toolLookupScans, 0);
  assert.equal(f.reader.stats().projectionScans, 0);
});

test("compact backward history fills sparse tool pages within one bounded read", async context => {
  const f = await fixture(context);
  const tools = Array.from({ length: 24 }, (_, index) => [
    event("tool.execution_start", { toolCallId: `sparse-${index}`, toolName: "bash", arguments: { command: "fixture" } }),
    event("tool.execution_complete", { toolCallId: `sparse-${index}`, success: true, result: { content: "x".repeat(96 * 1024) } }),
  ]).flat();
  const records = [...f.all.slice(0, 4), ...f.recent.slice(0, 100), ...tools];
  await writeFile(f.path, records.map(value => JSON.stringify(value) + "\n").join(""));
  const reply = await f.reader.read(f.session, { operation: "history",
    options: { tail: true, compact: true, visible: true, limit: 80 } });
  const page = reply.data as HistoryPage;
  assert.deepEqual(page.events.map(item => item.event.id), records.slice(-80).map(item => item.id),
    "A byte-limited tool slice must not require another browser round trip for every few capsules");
  assert.equal(page.hasEarlier, true);
  assert.ok(page.events.some(item => item.event.type === "assistant.message"));
  assert.equal(f.reader.stats().toolLookupScans, 0);
  assert.ok(f.reader.stats().bytesRead < 12 * 1024 * 1024, "Read-ahead must not scan the whole journal");
  for (const item of page.events.filter(item => item.event.type.startsWith("tool."))) {
    assert.equal(item.event.data.result, undefined);
    assert.equal(item.event.data.arguments, undefined);
  }
});

test("bounded backward pages advance through filtered records without losing messages or metadata", async context => {
  const f = await fixture(context);
  const first = event("user.message", { content: "Earlier request" });
  const last = event("assistant.message", { content: "Later reply" });
  const records = [
    event("assistant.turn_start", { turnId: "oversized", ignored: "x".repeat(12 * 1024 * 1024) }),
    event("session.start", { selectedModel: "recorded-model" }), first,
    ...Array.from({ length: 60 }, (_, index) => event("assistant.turn_start", { turnId: `turn-${index}` })),
    last,
  ];
  await writeFile(f.path, records.map(value => JSON.stringify(value) + "\n").join(""));
  const ids: string[] = [];
  let before: number | undefined, epoch: string | undefined, emptyPages = 0, finished = false;
  for (let count = 0; count < 10; count++) {
    const reply = await f.reader.read(f.session, { operation: "history", ...(epoch ? { historyEpoch: epoch } : {}),
      options: { compact: true, visible: true, limit: 10, ...(before === undefined ? { tail: true } : { before }) } });
    const page = reply.data as HistoryPage;
    epoch = reply.historyEpoch;
    ids.unshift(...page.events.map(item => item.event.id));
    for (const item of page.events) assert.equal(item.event.data.model, "recorded-model");
    if (!page.events.length) emptyPages++;
    if (!page.hasEarlier) { finished = true; break; }
    assert.ok(page.scanBefore !== undefined);
    if (before !== undefined) assert.ok(page.scanBefore < before);
    before = page.scanBefore;
  }
  assert.ok(finished);
  assert.equal(emptyPages, 0, "A short filtered run should be crossed within the same request");
  assert.deepEqual(ids, [first.id, last.id]);
  assert.equal(f.reader.stats().toolLookupScans, 0);
});

test("sparse read-ahead stays bounded and advances across a long invisible run", async context => {
  const f = await fixture(context);
  const first = event("user.message", { content: "Before the hidden run" });
  const records = [first, ...Array.from({ length: 144 }, (_, index) =>
    event("assistant.turn_start", { turnId: `hidden-${index}`, ignored: "x".repeat(64 * 1024) }))];
  const content = records.map(value => JSON.stringify(value) + "\n").join("");
  await writeFile(f.path, content);
  let before: number | undefined, epoch: string | undefined, finished = false;
  const ids: string[] = [];
  for (let count = 0; count < 6; count++) {
    const reply = await f.reader.read(f.session, { operation: "history", ...(epoch ? { historyEpoch: epoch } : {}),
      options: { compact: true, visible: true, limit: 80, ...(before === undefined ? { tail: true } : { before }) } });
    const page = reply.data as HistoryPage;
    epoch = reply.historyEpoch;
    if (count === 0) { assert.deepEqual(page.events, []); assert.equal(page.hasEarlier, true); }
    assert.ok(page.scanBefore !== undefined);
    const end = before === undefined ? Buffer.byteLength(content) : before - 1;
    assert.ok(end - (page.scanBefore - 1) <= 4 * 1024 * 1024 + 128 * 1024);
    if (before !== undefined) assert.ok(page.scanBefore < before);
    before = page.scanBefore;
    ids.unshift(...page.events.map(item => item.event.id));
    if (!page.hasEarlier) { finished = true; break; }
  }
  assert.ok(finished, "The browser must not need dozens of empty page requests");
  assert.deepEqual(ids, [first.id]);
  assert.equal(f.reader.stats().toolLookupScans, 0);
});

test("batched history respects the combined UTF-8 reply budget and snapshot without dropping boundary events", async context => {
  const f = await fixture(context);
  const messages = Array.from({ length: 120 }, () => event("assistant.message", { content: "\u4e2d".repeat(8192) }));
  const tools = Array.from({ length: 4 }, (_, index) => [
    event("tool.execution_start", { toolCallId: `budget-${index}`, toolName: "bash" }),
    event("tool.execution_complete", { toolCallId: `budget-${index}`, success: true, result: { content: "x".repeat(128 * 1024) } }),
  ]).flat();
  const records = [...f.all.slice(0, 4), ...messages, ...tools];
  await writeFile(f.path, records.map(value => JSON.stringify(value) + "\n").join(""));
  const ids: string[] = [];
  let before: number | undefined, epoch: string | undefined, snapshot: number | undefined, finished = false;
  for (let count = 0; count < 8; count++) {
    const reply = await f.reader.read(f.session, { operation: "history", ...(epoch ? { historyEpoch: epoch } : {}),
      options: { compact: true, visible: true, limit: 200, ...(snapshot === undefined ? {} : { snapshot }),
        ...(before === undefined ? { tail: true } : { before }) } });
    const page = reply.data as HistoryPage;
    assert.ok(Buffer.byteLength(JSON.stringify(reply)) <= HISTORY_REPLY_BUDGET);
    if (count === 0) {
      snapshot = page.highWatermark;
      assert.equal(page.hasEarlier, true);
      assert.ok(page.events.length < messages.length + tools.length);
      await appendFile(f.path, JSON.stringify(event("assistant.message", { content: "After snapshot" })) + "\n");
    }
    assert.equal(page.highWatermark, snapshot);
    epoch = reply.historyEpoch;
    ids.unshift(...page.events.map(item => item.event.id));
    if (!page.hasEarlier) { finished = true; break; }
    assert.ok(page.scanBefore !== undefined);
    if (before !== undefined) assert.ok(page.scanBefore < before);
    before = page.scanBefore;
  }
  assert.ok(finished);
  assert.deepEqual(ids, records.slice(1).map(item => item.id));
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
  const acrossBatches = (await f.reader.read(f.session, { operation: "user-window", historyEpoch: reply.historyEpoch,
    options: { offset: 3, limit: 3, q: "Recent" } })).data as UserWindow;
  assert.equal(acrossBatches.matched, 8);
  assert.equal(acrossBatches.hasMore, true);
  assert.deepEqual(acrossBatches.entries.map(entry => entry.ordinal), [5, 6, 7]);
});

test("a previously read record rewritten away from endpoint guards is detected when revisited", async context => {
  const f = await fixture(context);
  const initial = await f.reader.read(f.session, { operation: "history", options: { tail: true, compact: true, limit: 80 } });
  const value = f.recent[350]!, modified = JSON.stringify({ ...value, data: { ...value.data, content: String(value.data.content).replace("Recent", "Edited") } }) + "\n";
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
