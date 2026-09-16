import test from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { OrderedWindow, BoundedCache, pageCursor, packRows, estimatedBytes } from "../../web/timeline-state.js";
import { commandId, supportsSecureIds } from "../../web/command-id.js";
import { conversationGap, conversationAfter } from "../../web/model.js";

test("flow rows pack consecutive capsules and keep messages as chronological full-width boundaries", () => {
  const items = [
    { width: 60, height: 34 }, { width: 80, height: 34 }, { width: 100, height: 34 },
    { width: null, height: 70 }, { width: 50, height: 34 },
  ];
  const layout = packRows(items, 150, (item) => item.width, (item) => item.height);
  assert.deepEqual(layout.rows.map((row) => [row.start, row.end]), [[0, 2], [2, 3], [3, 4], [4, 5]]);
  assert.deepEqual(layout.prefix, [0, 34, 68, 138, 172]);
  assert.deepEqual([...layout.itemRows], [0, 0, 1, 2, 3]);
  assert.deepEqual([...layout.widths], [60, 80, 100, 0, 50]);
  const narrow = packRows(items, 80, (item) => item.width, (item) => item.height);
  assert.deepEqual([...narrow.itemRows], [0, 1, 2, 3, 4]);
  assert.equal(narrow.widths[2], 80);
});

test("flow row indexing stays linear and bounded for 100k capsules", () => {
  const items = Array.from({ length: 100000 }, (_, sequence) => ({ sequence }));
  const layout = packRows(items, 560, () => 50, () => 34);
  assert.equal(layout.rows.length, 10000);
  assert.equal(layout.prefix.at(-1), 340000);
  assert.equal(layout.itemRows[99999], 9999);
  assert.deepEqual(packRows([], 300, () => null, () => 30).prefix, [0]);
});

test("message rhythm adds one gap per physical row, including wrapped capsule rows", () => {
  const user = { isUserMessage: true, event: { type: "user.message", data: {} }, width: null, height: 60 };
  const assistant = { event: { type: "assistant.message", data: {} }, width: null, height: 100 };
  const tool = { tool: {}, event: { type: "tool.execution_start", data: {} }, width: 70, height: 28 };
  const items = [user, assistant, tool, tool, tool, assistant, { ...assistant, height: 50 }, user];
  const layout = packRows(items, 150, (item) => item.width, (item) => item.height, 6, conversationGap, { start: 0, end: 0 }, conversationAfter);
  assert.deepEqual(layout.rows.map((row) => row.gap), [0, 0, 12, 10, 0, 0, 0]);
  assert.deepEqual(layout.rows.map((row) => row.after), [0, 0, 0, 12, 0, 0, 0]);
  assert.deepEqual(layout.prefix, [0, 60, 160, 200, 250, 350, 400, 460]);
  assert.deepEqual(layout.rows.map((row) => [row.start, row.end]), [[0, 1], [1, 2], [2, 4], [4, 5], [5, 6], [6, 7], [7, 8]]);
});

test("capsule rows reserve text insets without narrowing full-width message sections", () => {
  const items = [{ width: null }, { width: 60 }, { width: 60 }, { width: 60 }, { width: null }];
  const layout = packRows(items, 200, (item) => item.width, () => 28, 6, () => 0, { start: 16, end: 46 });
  assert.deepEqual(layout.rows.map((row) => [row.start, row.end]), [[0, 1], [1, 3], [3, 4], [4, 5]]);
  assert.deepEqual([...layout.widths], [0, 60, 60, 60, 0]);
  assert.equal(packRows([{ width: 300 }], 200, (item) => item.width, () => 28, 6, () => 0, { start: 16, end: 46 }).widths[0], 138);
});

test("tool-run spacing balances visible continuation edges without changing tails or sender boundaries", () => {
  const tool = { tool: {} };
  const continuation = { event: { type: "assistant.message" }, showAssistantHeader: false };
  assert.equal(conversationGap(tool, continuation) + 8, 20);
  assert.equal(conversationAfter(tool, continuation) + 4, 20);
  assert.equal(conversationAfter(tool, { ...continuation, showAssistantHeader: true }), 12);
  assert.equal(conversationAfter(tool, { ...continuation, speakerHeader: true }), 12);
  assert.equal(conversationAfter(tool, { event: { type: "user.message" }, showAssistantHeader: false }), 12);
  assert.equal(conversationAfter(tool, undefined), 12);
  assert.equal(conversationAfter(tool, tool), 0);
});

test("ordered windows merge monotonically, deduplicate and preserve independent views", () => {
  const live = new OrderedWindow(100);
  const reading = new OrderedWindow(300);
  const rows = (start, count) => Array.from({ length: count }, (_, i) => ({ sequence: start + i }));
  live.merge(rows(1000, 100));
  reading.replace(rows(100, 100));
  live.merge(rows(1100, 100));
  assert.equal(live.oldest, 1100);
  assert.equal(reading.oldest, 100);
  reading.merge(rows(50, 100), "older");
  assert.equal(reading.entries.length, 150);
  assert.equal(reading.oldest, 50);
  assert.equal(reading.newest, 199);
  const version = reading.version;
  reading.replace([]);
  assert.equal(reading.entries.length, 0);
  assert.ok(reading.version > version);
});

test("bounded caches evict least recently used details and cursors skip consumed watermarks", () => {
  const cache = new BoundedCache(2);
  cache.set("a", 1); cache.set("b", 2); cache.get("a"); cache.set("c", 3);
  assert.equal(cache.get("b"), undefined);
  assert.equal(cache.get("a"), 1);
  assert.equal(pageCursor({ cursor: 10, hasMore: true }, 100), 10);
  assert.equal(pageCursor({ cursor: 10, hasMore: false }, 100), 100);
});

test("history budgets retain a contiguous reading anchor and account for replaced payloads", () => {
  const window = new OrderedWindow(10, { maxWeight: 9, weigh: (entry) => entry.size });
  const rows = (start, count) => Array.from({ length: count }, (_, index) => ({ sequence: start + index, size: 3 }));
  window.replace(rows(5, 3));
  window.merge(rows(1, 4), "older", 6);
  assert.deepEqual(window.entries.map((entry) => entry.sequence), [4, 5, 6]);
  assert.equal(window.weight, 9);
  window.merge([{ sequence: 5, size: 6 }], "newer", 5);
  assert.deepEqual(window.entries.map((entry) => entry.sequence), [5, 6]);
  assert.equal(window.weight, 9);
  window.clear();
  assert.equal(window.weight, 0);
});

test("byte-bounded caches reuse recent pages and retain at most one oversized item", () => {
  const cache = new BoundedCache(10, { maxWeight: 8, weigh: (value) => value.length });
  cache.set("a", "1234"); cache.set("b", "5678"); cache.get("a"); cache.set("c", "abcd");
  assert.equal(cache.get("b"), undefined);
  assert.equal(cache.get("a"), "1234");
  cache.set("a", "x");
  assert.equal(cache.weight, 5);
  cache.set("large", "123456789");
  assert.equal(cache.values.size, 1);
  assert.equal(cache.get("large"), "123456789");
  cache.clear();
  assert.equal(cache.weight, 0);
  const value = { content: "Unicode text" };
  assert.equal(estimatedBytes(value), 256 + JSON.stringify(value).length * 2);
});

test("command UUIDs use cryptographic random values when randomUUID is unavailable on HTTP", () => {
  const source = { getRandomValues: (bytes) => webcrypto.getRandomValues(bytes) };
  assert.equal(supportsSecureIds(source), true);
  const ids = new Set(Array.from({ length: 100 }, () => commandId(source)));
  assert.equal(ids.size, 100);
  for (const id of ids) assert.match(id, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  assert.throws(() => commandId({}), /Secure randomness/);
});
