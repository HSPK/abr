import test from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { OrderedWindow, BoundedCache, pageCursor, packRows, estimatedBytes } from "../../web/src/features/timeline/state.ts";
import { commandId, supportsSecureIds } from "../../web/src/shared/command-id.ts";
import { conversationGap, conversationAfter } from "../../web/src/domain/model.ts";
import { TimelineController } from "../../web/src/features/timeline/controller.ts";
import { cancelHistory, fillViewport, updateLoading } from "../../web/src/features/timeline/history.ts";

test("message sync indicator follows active reads without covering cached history or following Working", () => {
  const syncing = { hidden: true }, loading = { hidden: true, dataset: {}, firstElementChild: { textContent: "" } };
  const timeline = { session: { id: "session", activity: "running" }, visible: true, busy: true, syncPending: false, cached: true,
    loading: false, filling: false, list: { items: [{}], scrollTop: 0 }, messageRecovery: { pending: false },
    publication: { active: false }, reading: { pending: false },
    ui: { events: { dataset: {}, scrollTop: 0, setAttribute() {} }, "history-loading": loading, "history-syncing": syncing } };
  updateLoading.call(timeline);
  assert.equal(syncing.hidden, false);
  assert.equal(loading.hidden, true);
  assert.equal(loading.firstElementChild.textContent, "");
  timeline.busy = false; updateLoading.call(timeline);
  assert.equal(syncing.hidden, true);
  timeline.syncPending = true; updateLoading.call(timeline);
  assert.equal(syncing.hidden, false, "queued synchronization remains visible between retry attempts");
  timeline.syncPending = false;
  timeline.reconnecting = true; updateLoading.call(timeline);
  assert.equal(syncing.hidden, false, "connection recovery keeps cached messages visibly pending");
  timeline.reconnecting = false; updateLoading.call(timeline);
  assert.equal(syncing.hidden, true);
  timeline.publication.active = true; updateLoading.call(timeline);
  assert.equal(syncing.hidden, false, "A prepared window waiting for receipts is still being synchronized");
  timeline.publication.active = false;
  timeline.busy = true; timeline.visible = false; updateLoading.call(timeline);
  assert.equal(syncing.hidden, true);
  timeline.visible = true; timeline.session = null; updateLoading.call(timeline);
  assert.equal(syncing.hidden, true);
  timeline.session = { id: "next" }; timeline.busy = false; timeline.cached = false; timeline.loading = true;
  updateLoading.call(timeline);
  assert.equal(syncing.hidden, true);
  assert.equal(loading.hidden, false);
  timeline.busy = true; updateLoading.call(timeline);
  assert.equal(loading.hidden, false);
  assert.equal(syncing.hidden, true, "Explicit history loading already supplies the header animation");
});

test("first-message presentation distinguishes new journals from unavailable recorded history", () => {
  const session = { connected: true, adapter: "extension", capabilities: { prompt: true } };
  const timeline = { session, visible: true, mainTail: true, sourceMissing: true, sourceUnavailable: true,
    historyEpoch: null, window: { entries: [] }, windowReady: false, loading: false, list: { items: [] }, messageRecovery: { pending: false },
    publication: { active: false }, reading: { pending: false },
    ui: { events: { dataset: {}, scrollTop: 0, setAttribute() {} },
      "history-loading": { dataset: {}, firstElementChild: {} }, "history-syncing": {} } };
  const cases = [
    [{}, true],
    [{ list: { items: [{}] } }, false],
    [{ session: { ...session, lastResponse: { id: "recorded", completed: true } } }, false],
    [{ session: { ...session, connected: false } }, false],
    [{ historyEpoch: "previously-read", liveCursor: 1 }, false],
    [{ window: { entries: [{ sequence: 1 }] } }, false],
    [{ sourceMissing: false }, false],
    [{ sourceMissing: false, sourceUnavailable: false, windowReady: true }, true],
    [{ sourceMissing: false, sourceUnavailable: false, windowReady: true, loading: true }, false],
    [{ sourceMissing: false, sourceUnavailable: false, windowReady: true, hasEarlier: true }, false],
  ];
  for (const [changes, expected] of cases) {
    updateLoading.call({ ...timeline, ...changes });
    assert.equal(timeline.ui.events.dataset.firstMessage, String(expected), JSON.stringify(changes));
  }
  assert.equal(timeline.sourceUnavailable, true, "Missing journals remain read errors, not successful empty history");
});

test("known history backlog skips notification debounce without scheduling hidden readers aggressively", () => {
  const timeline = Object.create(TimelineController.prototype);
  timeline.visible = true;
  timeline.moreSync = false;
  assert.equal(timeline.syncDelay, 40);
  timeline.moreSync = true;
  assert.equal(timeline.syncDelay, 0);
  timeline.visible = false;
  assert.equal(timeline.syncDelay, 40);
});

test("cancelling prefetch allows the same short reading window to fill again", () => {
  const previous = globalThis.requestAnimationFrame;
  const frames = [];
  globalThis.requestAnimationFrame = callback => { frames.push(callback); return frames.length; };
  try {
    let reads = 0;
    const request = new AbortController();
    const timeline = {
      visible: true, sourceUnavailable: false, restoringView: false, publication: { active: false },
      list: { following: true }, ui: { events: { clientHeight: 600 } },
      session: { id: "session" }, booted: true, windowReady: true, loading: false, filling: false,
      window: { entries: [{ sequence: 10 }], oldest: 10, newest: 10 }, version: 1, mainTail: true,
      historyPages: { peek: () => undefined }, historyPath: () => "/older", needsHistory: () => true,
      loadHistory: async () => { reads++; }, historyController: request,
    };
    fillViewport.call(timeline);
    frames.shift()();
    assert.equal(reads, 1);
    cancelHistory.call(timeline);
    assert.equal(request.signal.aborted, true);
    fillViewport.call(timeline);
    frames.shift()();
    assert.equal(reads, 2);
  } finally {
    if (previous === undefined) delete globalThis.requestAnimationFrame;
    else globalThis.requestAnimationFrame = previous;
  }
});

test("history response validation rejects malformed entries and preserves exact binding scope", () => {
  const controller = Object.create(TimelineController.prototype);
  controller.session = { id: "session", generation: "current", adapter: "tmux" };
  controller.historyEpoch = null;
  controller.ui = { "history-source-notice": { hidden: false } };
  controller.lifecycle = new OrderedWindow();
  controller.outbox = { reconcile() { assert.fail("Validation must not remove outgoing messages"); } };
  const event = { id: "event", sessionId: "session", generation: "current", type: "assistant.message", data: { content: "Visible text" } };
  const page = { events: [{ sequence: 1, event }], hasMore: false, hasEarlier: false, cursor: 1, historyEpoch: "source-a" };
  assert.equal(controller.validatePage(page), page);
  assert.equal(controller.historyEpoch, "source-a");
  assert.throws(() => controller.validatePage({ ...page, events: [null] }), /Invalid timeline event/);
  assert.throws(() => controller.validatePage({ ...page, events: [{ sequence: 1, event: { ...event, generation: "old" } }] }), /Invalid timeline event/);
  assert.throws(() => controller.validatePage({ ...page, historyEpoch: "source-b" }), { code: "history_changed" });
  controller.session.adapter = "extension";
  assert.doesNotThrow(() => controller.validatePage({ ...page, events: [{ sequence: 1, event: { ...event, generation: "old" } }] }));
});

test("user index response validation rejects malformed entries before marker projection", () => {
  const controller = Object.create(TimelineController.prototype);
  controller.session = { id: "session" };
  controller.historyEpoch = null;
  controller.ui = { "history-source-notice": { hidden: false } };
  const page = { messages: [{ id: "message", sequence: 4, sessionId: "session", preview: "Question" }], hasMore: false, cursor: 4 };
  assert.equal(controller.validateUsers(page).messages[0].key, "user:message");
  assert.throws(() => controller.validateUsers({ ...page, messages: [null] }), /Invalid user-message entry/);
  assert.throws(() => controller.validateUsers({ ...page, messages: [{ ...page.messages[0], sessionId: "other" }] }), /Invalid user-message entry/);
});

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
  assert.deepEqual(layout.rows.map((row) => row.gap), [12, 0, 0, 2, 0, 0, 12]);
  assert.deepEqual(layout.rows.map((row) => row.after), [0, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual(layout.prefix, [0, 72, 172, 200, 230, 330, 380, 452]);
  assert.deepEqual(layout.rows.map((row) => [row.start, row.end]), [[0, 1], [1, 2], [2, 4], [4, 5], [5, 6], [6, 7], [7, 8]]);
});

test("capsule rows reserve text insets without narrowing full-width message sections", () => {
  const items = [{ width: null }, { width: 60 }, { width: 60 }, { width: 60 }, { width: null }];
  const layout = packRows(items, 200, (item) => item.width, () => 28, 6, () => 0, { start: 16, end: 46 });
  assert.deepEqual(layout.rows.map((row) => [row.start, row.end]), [[0, 1], [1, 3], [3, 4], [4, 5]]);
  assert.deepEqual([...layout.widths], [0, 60, 60, 60, 0]);
  assert.equal(packRows([{ width: 300 }], 200, (item) => item.width, () => 28, 6, () => 0, { start: 16, end: 46 }).widths[0], 138);
});

test("tool runs stay compact within a turn and reserve space before the next human turn", () => {
  const tool = { tool: {} };
  const continuation = { event: { type: "assistant.message" }, showAssistantHeader: false };
  assert.equal(conversationGap(tool, continuation), 0);
  assert.equal(conversationAfter(tool, continuation), conversationGap(tool, { speakerHeader: true }));
  assert.equal(conversationAfter(tool, { ...continuation, showAssistantHeader: true }), 0);
  assert.equal(conversationAfter(tool, { ...continuation, speakerHeader: true }), 0);
  assert.equal(conversationAfter(tool, { event: { type: "user.message" }, showAssistantHeader: false }), 0);
  const user = { isUserMessage: true, event: { type: "user.message" } };
  assert.equal(conversationAfter(tool, user) + conversationGap(user, tool), 12);
  assert.equal(conversationAfter(continuation, user) + conversationGap(user, continuation), 12);
  assert.equal(conversationAfter(tool, undefined), 4);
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

test("disjoint history pages only weigh additions and evictions without mutating retained snapshots", () => {
  for (const direction of ["older", "newer"]) {
    let weighed = 0;
    const window = new OrderedWindow(1000, { maxWeight: 2000, weigh: entry => { weighed++; return entry.size; } });
    window.replace(Array.from({ length: 1000 }, (_, index) => ({ sequence: index + 10, size: 2 })));
    const saved = window.entries, original = [...saved];
    weighed = 0;
    const next = { sequence: direction === "older" ? 9 : 1010, size: 2 };
    window.merge([next], direction);
    assert.ok(weighed <= 2, `A one-entry page must not reweigh ${weighed} entries`);
    assert.deepEqual(saved, original);
    assert.equal(window.entries.length, 1000);
    assert.equal(window.weight, 2000);
    assert.equal(direction === "older" ? window.entries[0] : window.entries.at(-1), next);
  }
});

test("replaying a retained range preserves its snapshot but replacing a sequence updates the weight", () => {
  const window = new OrderedWindow(3, { weigh: entry => entry.size });
  const rows = [1, 2, 3].map(sequence => ({ sequence, size: 1 }));
  window.merge(rows);
  const saved = window.snapshot();
  assert.equal(window.merge([rows[0], rows[2]]), false);
  assert.equal(window.entries, saved.entries);
  const replacement = { sequence: 2, size: 4 };
  assert.equal(window.merge([rows[0], replacement, rows[2]]), true);
  assert.equal(window.weight, 6);
  assert.equal(window.entries[1], replacement);
  window.merge([{ sequence: 4, size: 1 }]);
  assert.deepEqual(saved.entries, rows);
});

test("incremental history merges match contiguous weighted trimming for duplicates, overlaps and oversized pages", () => {
  const rows = sequences => sequences.map((sequence, index) => ({ sequence, size: index % 4 + 1 }));
  for (const direction of ["older", "newer"]) for (const anchor of [undefined, 10, 11, 12, 100]) {
    for (const sequences of [[1, 2, 3], [15, 14, 14, 13], [11, 10, 13, 11], [9, 10, 11, 12, 13]]) {
      const window = new OrderedWindow(4, { maxWeight: 8, weigh: entry => entry.size });
      window.replace(rows([10, 11, 12]));
      const incoming = rows(sequences), expected = new Map(window.entries.map(entry => [entry.sequence, entry]));
      for (const entry of [...incoming].reverse()) expected.set(entry.sequence, entry);
      const entries = [...expected.values()].sort((a, b) => a.sequence - b.sequence);
      while (entries.length > 1 && (entries.length > 4 || entries.reduce((sum, entry) => sum + entry.size, 0) > 8)) {
        if (direction === "older" && entries.at(-1).sequence !== anchor || entries[0].sequence === anchor) entries.pop();
        else entries.shift();
      }
      window.merge(incoming, direction, anchor);
      assert.deepEqual(window.entries, entries, `${direction}, anchor ${anchor}, page ${sequences}`);
      assert.equal(window.weight, entries.reduce((sum, entry) => sum + entry.size, 0));
    }
  }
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

test("failed cache measurements preserve payloads, bounds and recency", () => {
  const cache = new BoundedCache(2, { maxWeight: 8, weigh: value => {
    if (value === "invalid") throw new Error("Invalid payload");
    return value.length;
  } });
  cache.set("a", "1234"); cache.set("b", "5678"); cache.get("a");
  for (const key of ["a", "new"]) {
    assert.throws(() => cache.set(key, "invalid"), /Invalid payload/);
    assert.deepEqual([...cache.values], [["b", "5678"], ["a", "1234"]]);
    assert.equal(cache.weight, 8);
  }
  cache.set("c", "abcd");
  assert.deepEqual([...cache.values.keys()], ["a", "c"]);
  assert.equal(cache.weight, 8);
});

test("cached undefined values still refresh recency rather than behaving like a missing key", () => {
  const cache = new BoundedCache(2);
  cache.set("undefined", undefined);
  cache.set("old", 1);
  cache.get("undefined");
  cache.set("new", 2);
  assert.equal(cache.values.has("undefined"), true);
  assert.equal(cache.values.has("old"), false);
  assert.equal(cache.weight, 2);
});

test("command UUIDs use cryptographic random values when randomUUID is unavailable on HTTP", () => {
  const source = { getRandomValues: (bytes) => webcrypto.getRandomValues(bytes) };
  assert.equal(supportsSecureIds(source), true);
  const ids = new Set(Array.from({ length: 100 }, () => commandId(source)));
  assert.equal(ids.size, 100);
  for (const id of ids) assert.match(id, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  assert.throws(() => commandId({}), /Secure randomness/);
});
