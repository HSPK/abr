import test from "node:test";
import assert from "node:assert/strict";
import { navigationBuckets, ordinalAtPosition } from "../../web/src/features/timeline/navigation-model.ts";
import { UserNavigation } from "../../web/src/features/timeline/user-navigation.ts";
import { mergeNavigationWindow, MAX_NAVIGATION_ENTRIES } from "../../web/src/features/timeline/navigation-window.ts";

const entry = (ordinal, sequence = ordinal) => ({ ordinal, sequence, id: String(ordinal), sessionId: "session",
  generation: "native:epoch", timestamp: "2026-01-01T00:00:00.000Z", preview: `Question ${ordinal}` });
const window = (offset, count = 48, matched = 1000) => ({
  offset, entries: Array.from({ length: count }, (_, index) => entry(offset + index + 1)),
  total: matched, matched, highWatermark: matched, hasMore: offset + count < matched,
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
  assert.deepEqual(buckets.map(bucket => bucket.position), [0, 50, 100]);
  assert.deepEqual(buckets.map(bucket => [bucket.start, bucket.end]), [[1, 1], [2, 2], [3, 3]]);
  assert.equal(ordinalAtPosition(-100, 100, 400, 100000), 1);
  assert.equal(ordinalAtPosition(1000, 100, 400, 100000), 100000);
  assert.equal(ordinalAtPosition(300, 100, 400, 100001), 50001);
});

test("limited tick capacity covers the entire overview without gaps and retains endpoints", () => {
  const overview = { total: 100000, highWatermark: 100000,
    samples: Array.from({ length: 48 }, (_, index) => entry(1 + Math.round(index * 99999 / 47))) };
  const buckets = navigationBuckets(overview, 12);
  assert.equal(buckets.length, 12);
  assert.equal(buckets[0].start, 1);
  assert.equal(buckets.at(-1).end, 100000);
  for (let index = 1; index < buckets.length; index++) assert.equal(buckets[index].start, buckets[index - 1].end + 1);
  assert.deepEqual(navigationBuckets({ total: 0, highWatermark: 0, samples: [] }, 48), []);
  assert.equal(navigationBuckets({ total: 1, highWatermark: 1, samples: [entry(1)] }, 48)[0].position, 50);
});
