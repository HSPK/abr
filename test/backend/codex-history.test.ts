import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { CodexHistory } from "../../dist/codex/history.js";
import { itemKey } from "../../dist/codex/items.js";
import { CodexRpc, type Fields } from "../../dist/codex/rpc.js";
import { validateHistoryReply } from "../../dist/history/history-rpc.js";
import type { HistoryQuery, HistoryToolResult } from "../../dist/history/history-source.js";
import type { Session } from "../../dist/protocol.js";
import type { HistoryPage, StoredEvent, SyncPage } from "../../dist/storage/store.js";
import type { UserOverview, UserWindow } from "../../dist/history/user-navigation.js";

const session: Session = {
  adapter: "codex", machineId: "test", nativeSessionId: "thread", id: "test:codex:thread", generation: randomUUID(),
  connected: true, activity: "idle", updatedAt: new Date().toISOString(), cwd: "/tmp", title: "fixture",
  capabilities: { read: true, prompt: true, terminal: false, interrupt: true },
};

function history(paginated: boolean, count: number, generate: (n: number) => Fields, tools = false) {
  const rpc = new CodexRpc(() => {}, () => {});
  const calls: string[] = [];
  rpc.call = async (method, params) => {
    calls.push(method);
    assert.equal(params.threadId, "thread");
    if (method === "thread/items/read") {
      const n = Number(params.turnId);
      const item = generate(n);
      assert.deepEqual(params.itemIds, [item.id]);
      return { data: [{ turnId: String(n), item }] };
    }
    if (method === "thread/images/read") {
      assert.deepEqual(params, { threadId: "thread", turnId: "1", itemId: "file", index: 1, sourceKey: "source" });
      return { url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=" };
    }
    assert.equal(method, paginated ? "thread/items/list" : "thread/turns/list");
    const n = Number(params.cursor ?? count);
    const item = generate(n);
    return { data: [paginated ? { turnId: String(n), item } : { id: String(n), items: [item] }],
      nextCursor: n > 1 ? String(n - 1) : null };
  };
  const source = new CodexHistory(rpc, session, paginated, ["sensitive-fixture"], async () => tools);
  return { calls, source, read: async (query: HistoryQuery) => validateHistoryReply(session, query, await source.read(query)) };
}

for (const paginated of [true, false]) {
  const mode = paginated ? "items" : "turns";
  test(`Codex ${mode} deep scans find old events, navigation, search and forward windows without skipping pages`, async () => {
    const { read } = history(paginated, 150, n => ({
      type: "userMessage", id: `u${n}`, content: [{ type: "text", text: `question ${n}.` }],
    }));
    const first = await read({ operation: "history", options: { limit: 4 } });
    const page = first.data as HistoryPage;
    assert.equal(page.hasMore, true);
    assert.deepEqual(page.events.map(row => row.event.data.content), ["question 1.", "question 2.", "question 3.", "question 4."]);
    const oldest = page.events[0]!;
    const direct = await read({ operation: "event", eventId: itemKey("1", "u1") });
    assert.deepEqual(direct.data, oldest);
    const result = await read({ operation: "sync", historyEpoch: first.historyEpoch,
      options: { after: oldest.sequence, usersAfter: oldest.sequence, limit: 10 } });
    const sync = result.data as SyncPage;
    assert.ok(sync.events.hasMore && sync.events.cursor < sync.highWatermark);
    assert.equal(sync.events.events.length, 10);
    assert.equal(sync.users.messages.at(-1)?.preview, "question 11.");
    const find = await read({ operation: "search", options: { q: "question 1.", limit: 1 } });
    assert.equal((find.data as HistoryPage).events[0]?.sequence, oldest.sequence);
    const overview = (await read({ operation: "user-overview" })).data as UserOverview;
    assert.equal(overview.complete, true);
    assert.equal(overview.total, 150);
    const window = (await read({ operation: "user-window", options: { offset: 130, limit: 3 } })).data as UserWindow;
    assert.equal(window.entries[0]?.preview, "question 131.");
    const earlier = (await read({ operation: "history", options: { before: oldest.sequence + 7, limit: 5 } })).data as HistoryPage;
    assert.deepEqual(earlier.events.map(e => e.sequence - oldest.sequence), [2, 3, 4, 5, 6]);
  });

  test(`Codex ${mode} reads long text on demand with reversible UTF-16 offsets and cross-segment redaction`, async () => {
    let text = "a".repeat(65535) + "😀" + "b".repeat(65529) + "sensitive-fixture" + "z".repeat(70000);
    const { read } = history(paginated, 1, () => ({ id: "large", type: "agentMessage", text }));
    const { data, historyEpoch } = await read({ operation: "history", options: { tail: true, compact: true } });
    const row = (data as HistoryPage).events[0]!;
    assert.equal(row.event.data.fullContentLength, text.length);
    const query = { operation: "event" as const, sequence: row.sequence, eventId: row.event.id, historyEpoch };
    const offsets = [0];
    const parts: string[] = [];
    for (let i = 0; i < 10; i++) {
      const result = await read({ ...query, offset: offsets[i]! });
      const stored = result.data as StoredEvent;
      const part = stored.event.data;
      assert.equal(stored.sequence, row.sequence);
      assert.equal(stored.event.id, row.event.id);
      assert.equal(part.fullContentLength, text.length);
      assert.equal(part.contentOffset, offsets[i]);
      assert.equal(part.previousContentOffset, offsets[i - 1]);
      parts.push(String(part.content));
      if (typeof part.nextContentOffset !== "number") break;
      offsets.push(part.nextContentOffset);
    }
    assert.equal(parts.join("").replaceAll("[redacted]", ""), text.replace("sensitive-fixture", ""));
    assert.ok(parts.every(part => !/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/.test(part)));
    const end = await read({ operation: "search", options: { q: "zzzzzz" } });
    assert.equal((end.data as HistoryPage).events[0]?.event.id, row.event.id);
    assert.match(String((end.data as HistoryPage).events[0]?.event.data.searchPreview), /zzzzzz/);
    const hidden = await read({ operation: "search", options: { q: "sensitive-fixture" } });
    assert.equal((hidden.data as HistoryPage).events.length, 0);
    await assert.rejects(read({ operation: "event", eventId: row.event.id, offset: 65536 }), /changed/);
    text = text.slice(0, -1) + "x";
    await assert.rejects(read({ ...query, offset: 65536 }), /changed/);
  });
}

test("Codex fetches tool details only on authorized explicit read and never returns private fields", async () => {
  const generate = () => ({ id: "tool", type: "commandExecution", command: "echo sensitive-fixture", cwd: "/tmp",
    aggregatedOutput: "public output", reasoning: "hidden" });
  const query = { operation: "tool-details" as const, toolCallId: "tool" };
  const disabled = history(true, 1, generate);
  assert.equal(((await disabled.read(query)).data as HistoryToolResult).status, "unavailable");
  assert.equal(disabled.calls.length, 0);
  const { read, calls } = history(true, 1, generate, true);
  const page = await read({ operation: "history", options: { tail: true } });
  assert.doesNotMatch(JSON.stringify(page), /sensitive-fixture|public output|hidden/);
  assert.deepEqual(calls, ["thread/items/list"]);
  const { data } = await read({ ...query, eventId: itemKey("1", "tool") });
  assert.equal((data as HistoryToolResult).tool?.output, "public output");
  assert.equal((data as HistoryToolResult).tool?.detailsRedacted, true);
  assert.doesNotMatch(JSON.stringify(data), /sensitive-fixture|hidden/);
  assert.equal(calls.at(-1), "thread/items/read");
});

test("Codex legacy detail follows a long live reply after the original four-turn head has moved", async () => {
  const rpc = new CodexRpc(() => {}, () => {});
  const turns = [{ id: "1", items: [{ type: "agentMessage", id: "a", text: "x".repeat(70000) + "end" }] }];
  rpc.call = async (_method, params) => {
    const start = Number(params.cursor ?? 0);
    return { data: turns.slice(start, start + 4), nextCursor: start + 4 < turns.length ? String(start + 4) : null };
  };
  const source = new CodexHistory(rpc, session, false, []);
  const first = await source.read({ operation: "history", options: { tail: true } });
  const stored = (first.data as HistoryPage).events[0]!;
  const query = { operation: "event" as const, sequence: stored.sequence, eventId: stored.event.id,
    historyEpoch: first.historyEpoch, offset: 65536 };
  const before = await source.read(query);
  for (let i = 2; i <= 7; i++) {
    const item = { type: "agentMessage", id: `a${i}`, text: "next" };
    turns.unshift({ id: String(i), items: [item] });
    source.notify("item/completed", { turnId: String(i), item });
  }
  const after = await source.read(query);
  assert.deepEqual(after, before);
  assert.equal(String((after.data as StoredEvent).event.data.content).length, 4467);
});

test("Codex pages inside a single oversized legacy turn without dropping earlier tools", async () => {
  const rpc = new CodexRpc(() => {}, () => {});
  rpc.call = async () => ({ data: [{ id: "turn", items: Array.from({ length: 1200 }, (_, i) =>
    ({ id: `call-${i}`, type: "commandExecution", status: "completed" })) }], nextCursor: null });
  const source = new CodexHistory(rpc, session, false, []);
  const query: HistoryQuery = { operation: "history", options: { limit: 2 } };
  const result = validateHistoryReply(session, query, await source.read(query));
  const page = result.data as HistoryPage;
  assert.deepEqual(page.events.map(entry => entry.event.data.toolCallId), ["call-0", "call-1"]);
  assert.ok(page.hasMore);
  const old = await source.read({ operation: "event", eventId: itemKey("turn", "call-0"), sequence: page.events[0]!.sequence });
  assert.deepEqual(old.data, page.events[0]);
});

test("Codex deferred user images bind native content position to the exact item without fetching URLs", async () => {
  const { read, calls } = history(true, 1, () => ({
    id: "file", type: "userMessage", content: [
      { type: "image", url: "https://example.invalid/private" },
      { type: "image", imageRef: { itemId: "file", turnId: "1", index: 1, sourceKey: "source" } },
      { type: "localImage", path: "/private" },
    ],
  }));
  const page = await read({ operation: "history", options: { tail: true, compact: true, visible: true } });
  assert.doesNotMatch(JSON.stringify(page), /private|base64|sourceKey/);
  const row = (page.data as HistoryPage).events[0]!;
  assert.ok(row.event.data.images);
  const query = { operation: "image" as const, sequence: row.sequence, eventId: row.event.id, index: 0 };
  const result = await read(query);
  assert.ok("status" in result.data && result.data.status === "ready" && result.data.width === 1);
  assert.equal(calls.at(-1), "thread/images/read");
  await assert.rejects(read({ ...query, index: 1 }), /unavailable/);
});
