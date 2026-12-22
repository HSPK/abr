import test from "node:test";
import assert from "node:assert/strict";
import { currentMarkerKey, navigationBuckets, navigationSampleIndices, ordinalAtPosition, positionAtOrdinal } from "../../web/src/features/timeline/navigation-model.ts";
import { UserNavigation } from "../../web/src/features/timeline/user-navigation.ts";
import { RecentQuestions } from "../../web/src/features/timeline/recent-questions.ts";
import { mergeNavigationWindow, MAX_NAVIGATION_ENTRIES, NavigationPages } from "../../web/src/features/timeline/navigation-window.ts";

const entry = (ordinal, sequence = ordinal) => ({ ordinal, sequence, id: String(ordinal), sessionId: "session",
  generation: "native:epoch", timestamp: "2026-01-01T00:00:00.000Z", preview: `Question ${ordinal}` });
const window = (offset, count = 48, matched = 1000) => ({
  offset, entries: Array.from({ length: count }, (_, index) => entry(offset + index + 1)),
  total: matched, matched, highWatermark: matched, hasMore: offset + count < matched,
});

test("shared search pages exclude partial scans, stale results and other session bindings", () => {
  const timeline = { historyEpoch: "epoch", session: { id: "session", generation: "a" }, latestUserSequence: 90 };
  const pages = new NavigationPages(timeline);
  const page = { ...window(0), historyEpoch: "epoch" };
  pages.accept({ ...page, complete: false }, 0, "question");
  assert.equal(pages.get(0, "question"), undefined);
  assert.throws(() => pages.accept({ ...page, historyEpoch: "replaced" }, 0, "question"), /history changed/);
  assert.throws(() => pages.accept(page, 48, "question"), /Invalid message range/);
  pages.accept(page, 0, "question");
  assert.equal(pages.get(0, "question"), page);
  assert.equal(pages.get(0, "Question"), page);
  assert.equal(pages.get(0, "QUESTION"), undefined, "uppercase I depends on the daemon locale");
  timeline.session.generation = "b";
  assert.deepEqual([...pages.values()], []);
  assert.equal(pages.get(0, "question"), undefined);
  pages.accept(page, 0, "question");
  timeline.latestUserSequence = page.highWatermark + 1;
  assert.equal(pages.get(0, "question"), undefined);
  assert.deepEqual([...pages.values()], []);
});

test("only a current complete miss can answer a longer literal search without a read", () => {
  const timeline = { historyEpoch: "epoch", session: { id: "session", generation: "a" }, latestUserSequence: 90 };
  const pages = new NavigationPages(timeline);
  const miss = { ...window(0, 0, 0), total: 100, highWatermark: 100, historyEpoch: "epoch" };
  pages.accept({ ...miss, complete: false }, 0, "找不到");
  assert.equal(pages.get(0, "找不到了"), undefined);
  pages.accept(miss, 0, "找不到");
  assert.equal(pages.get(0, "找不到了"), miss);
  assert.equal(pages.get(0, "找不"), undefined);
  assert.equal(pages.get(48, "找不到了"), undefined);
  pages.accept(miss, 0, "ΟΣ");
  assert.equal(pages.get(0, "ΟΣΑ"), undefined);
  timeline.latestUserSequence = 101;
  assert.equal(pages.get(0, "找不到了"), undefined);
});

test("a reply highlights only a known question, not a gap in filtered results", () => {
  const rows = [2, 3, 6].map(n => ({ ...entry(n, n * 10), key: `user:${n}` }));
  const marker = (sequence, currentId, total = 7) => currentMarkerKey(rows, sequence, currentId, total);
  assert.equal(marker(null), undefined);
  assert.equal(marker(19), undefined);
  assert.equal(marker(29), "user:2");
  assert.equal(marker(30), "user:3");
  assert.equal(marker(39), undefined);
  assert.equal(marker(39, "3"), "user:3");
  assert.equal(marker(61), undefined);
  assert.equal(marker(61, undefined, 6), "user:6");
});

test("infinite index windows merge contiguous pages in either direction and reject mixed positions", () => {
  const middle = window(48);
  const both = mergeNavigationWindow(mergeNavigationWindow(middle, window(96), "newer"), window(0), "older");
  assert.equal(both.offset, 0);
  assert.equal(both.entries.length, 144);
  assert.deepEqual(both.entries.map(entry => entry.ordinal), Array.from({ length: 144 }, (_, index) => index + 1));
  assert.throws(() => mergeNavigationWindow(middle, window(200), "newer"), /Noncontiguous/);
  const conflict = window(48); conflict.entries[0] = { ...conflict.entries[0], id: "replacement" };
  assert.throws(() => mergeNavigationWindow(middle, conflict, "refresh"), /order changed/);
  const unordered = window(96); unordered.entries[0] = entry(48);
  assert.throws(() => mergeNavigationWindow(middle, unordered, "newer"), /order changed/);
  const old = { ...middle, historyEpoch: "old" }, fresh = { ...window(96), historyEpoch: "new" };
  assert.throws(() => mergeNavigationWindow(old, fresh, "newer"), { code: "history_changed" });
});

test("index retention stays bounded while preserving an anchor after a scroll direction reversal", () => {
  const full = window(48, MAX_NAVIGATION_ENTRIES);
  const next = window(48 + MAX_NAVIGATION_ENTRIES);
  const atTop = mergeNavigationWindow(full, next, "newer", full.entries[0].id);
  assert.equal(atTop.entries.length, MAX_NAVIGATION_ENTRIES);
  assert.equal(atTop.entries[0].id, full.entries[0].id);
  const atBottom = mergeNavigationWindow(full, next, "newer", full.entries.at(-1).id);
  assert.equal(atBottom.offset, 96);
  assert.equal(atBottom.entries.length, MAX_NAVIGATION_ENTRIES);
  const prepended = mergeNavigationWindow(atBottom, window(48), "older", atBottom.entries.at(-1).id);
  assert.ok(prepended.entries.some(entry => entry.id === atBottom.entries.at(-1).id));
  assert.equal(prepended.entries.length, MAX_NAVIGATION_ENTRIES);
});

test("a cold index pages past its retention limit, reverses direction, and keeps its range when indexing finishes", async () => {
  const recent = new RecentQuestions(), all = Array.from({ length: 420 }, (_, i) => entry(i + 1, (i + 1) * 5));
  let reads = 0;
  const timeline = { session: { id: "session" }, historyEpoch: "epoch", users: { entries: [] }, userList: { items: [] },
    usersEarlier: true, userCursor: all.at(-1).sequence + 400,
    signal: signal => signal, path: suffix => new URL(suffix, "https://fixture.invalid"),
    request: async url => {
      reads++;
      const before = Number(url.searchParams.get("before")), after = Number(url.searchParams.get("after"));
      const limit = Number(url.searchParams.get("limit"));
      if (before > all.at(-1).sequence + 1) return { messages: [], hasEarlier: true, hasMore: false, cursor: 0, scanBefore: all.at(-1).sequence + 1 };
      const messages = before ? all.filter(row => row.sequence < before).slice(-limit) : all.filter(row => row.sequence > after).slice(0, limit);
      return { messages, cursor: messages.at(-1).sequence, hasEarlier: messages[0] !== all[0], hasMore: !before && messages.at(-1) !== all.at(-1) };
    } };
  for (let i = 0; i < 10; i++) {
    assert.ok(await recent.load(timeline, "older"));
    assert.ok(recent.entries.length <= MAX_NAVIGATION_ENTRIES);
  }
  assert.equal(await recent.load(timeline, "older"), false);
  assert.deepEqual(recent.entries.map(row => row.id), all.slice(0, MAX_NAVIGATION_ENTRIES).map(row => row.id));
  const overview = { samples: [all[0], all.at(-1)], total: all.length, highWatermark: timeline.userCursor };
  assert.equal(recent.indexed(overview).offset, 0);
  const before = reads;
  assert.ok(await recent.load(timeline, "newer"));
  assert.equal(recent.indexed(overview).offset, 36);
  assert.ok(await recent.load(timeline, "older"));
  assert.equal(recent.indexed(overview).offset, 0);
  assert.equal(reads, before, "reversing a partial final page reuses its exact scan boundary");
  for (let i = 0; i < 3; i++) {
    assert.ok(await recent.load(timeline, "newer"));
    assert.ok(recent.entries.length <= MAX_NAVIGATION_ENTRIES);
  }
  assert.equal(await recent.load(timeline, "newer"), false);
  assert.deepEqual(recent.entries.map(row => row.id), all.slice(-MAX_NAVIGATION_ENTRIES).map(row => row.id));
  assert.equal(recent.indexed(overview).offset, all.length - MAX_NAVIGATION_ENTRIES);
  assert.equal(recent.indexed(overview).hasMore, false);
  timeline.session.generation = "replacement";
  assert.equal(await recent.load(timeline, "older"), false);
  assert.equal(recent.entries, null);
});

test("search windows use matched offsets rather than original message ordinals and retain newer totals", () => {
  const first = { ...window(0, 3, 5), total: 100, highWatermark: 100, entries: [entry(3), entry(30), entry(60)] };
  const second = { ...window(3, 2, 5), total: 101, highWatermark: 101, entries: [entry(80), entry(100)] };
  const merged = mergeNavigationWindow(first, second, "newer");
  assert.deepEqual(merged.entries.map(entry => entry.ordinal), [3, 30, 60, 80, 100]);
  assert.equal(merged.hasMore, false);
  const refreshed = mergeNavigationWindow(merged, first, "refresh");
  assert.equal(refreshed.highWatermark, 101);
  assert.equal(refreshed.total, 101);
});

test("frequent timeline refreshes cannot postpone the first overview request indefinitely", context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  let calls = 0;
  const navigation = { timeline: { visible: true, session: { id: "session" }, historyEpoch: "epoch", sourceUnavailable: false,
    rangedHistory: false }, overview: null, pump: () => {
      if (navigation.running) return;
      navigation.running = true; navigation.pendingOverview = false; calls++;
    } };
  for (let index = 0; index < 4; index++) {
    UserNavigation.prototype.scheduleOverview.call(navigation);
    context.mock.timers.tick(100);
  }
  assert.equal(calls, 1);
});

test("overview geometry follows message order rather than record byte sizes", () => {
  const buckets = navigationBuckets({ total: 3, highWatermark: 10000001,
    samples: [entry(1, 1), entry(2, 10000000), entry(3, 10000001)] }, 48);
  assert.deepEqual(buckets.map(bucket => bucket.position), [-12, 0, 12]);
  assert.deepEqual(buckets.map(bucket => [bucket.start, bucket.end]), [[1, 1], [2, 2], [3, 3]]);
  assert.equal(ordinalAtPosition(-100, 100, 400, 100000), 1);
  assert.equal(ordinalAtPosition(1000, 100, 400, 100000), 100000);
  assert.equal(ordinalAtPosition(300, 100, 400, 100001), 50001);
});

test("limited tick capacity covers the entire overview without gaps and retains endpoints", () => {
  const overview = { total: 100000, highWatermark: 100000,
    samples: Array.from({ length: 48 }, (_, index) => entry(index === 47 ? 100000 : 1 + index * 2048)) };
  const buckets = navigationBuckets(overview, 12);
  assert.equal(buckets.length, 11);
  assert.equal(buckets[0].start, 1);
  assert.equal(buckets.at(-1).end, 100000);
  for (let index = 1; index < buckets.length; index++) {
    assert.equal(buckets[index].start, buckets[index - 1].end + 1);
    assert.equal(buckets[index].position - buckets[index - 1].position, 12);
    if (index < buckets.length - 1) assert.equal(buckets[index].start - buckets[index - 1].start, 5 * 2048);
  }
  assert.deepEqual(navigationBuckets({ total: 0, highWatermark: 0, samples: [] }, 48), []);
  assert.equal(navigationBuckets({ total: 1, highWatermark: 1, samples: [entry(1)] }, 48)[0].position, 0);
  assert.equal(navigationBuckets(overview, 1).length, 1);
});

test("overview sampling uses a fixed stride with only a final endpoint exception", () => {
  assert.deepEqual(navigationSampleIndices(0, 48), []);
  assert.deepEqual(navigationSampleIndices(2, 48), [0, 1]);
  assert.deepEqual(navigationSampleIndices(15, 6), [0, 3, 6, 9, 12, 14]);
  assert.deepEqual(navigationSampleIndices(15, 2), [0, 14]);
  assert.deepEqual(navigationSampleIndices(15, 1), [0]);
  const bounded = navigationSampleIndices(1000, 1000);
  assert.ok(bounded.length <= 48);
  assert.equal(bounded.at(-1), 999);
  for (let index = 1; index < bounded.length - 1; index++) assert.equal(bounded[index] - bounded[index - 1], 22);
});

test("fixed-spacing ticks and pointer positions identify the same messages including skipped ordinals", () => {
  const buckets = navigationBuckets({ total: 100, highWatermark: 100, samples: [1, 33, 65, 97, 100].map(value => entry(value)) }, 48);
  for (const height of [60, 200]) {
    for (const bucket of buckets) {
      assert.equal(ordinalAtPosition(20 + height / 2 + bucket.position, 20, height, 100, buckets), bucket.start);
    }
    for (let ordinal = 1; ordinal <= 100; ordinal++) {
      const position = positionAtOrdinal(ordinal, height, 100, buckets);
      assert.equal(ordinalAtPosition(20 + position, 20, height, 100, buckets), ordinal);
    }
    assert.equal(ordinalAtPosition(-100, 20, height, 100, buckets), 1);
    assert.equal(ordinalAtPosition(1000, 20, height, 100, buckets), 100);
  }
});
