import test from "node:test";
import assert from "node:assert/strict";
import { cachedHistory, historyPath, loadHistory, needsHistory } from "../../web/src/features/timeline/history.ts";
import { TimelineController } from "../../web/src/features/timeline/controller.ts";
import { BoundedCache } from "../../web/src/features/timeline/state.ts";
import { VirtualList } from "../../web/src/features/timeline/virtual-list.ts";

test("empty scanned pages advance independent cursors without losing trimmed window history", () => {
  const timeline = { window: { oldest: 100, newest: 200, entries: [] }, ui: { events: { clientHeight: 600 } },
    list: { totalHeight: 0 }, path: suffix => suffix, scope: () => "",
    historyBefore: { oldest: 100, cursor: 50 }, historyAfter: { newest: 200, cursor: 500 } };
  assert.match(historyPath.call(timeline, "older"), /before=50&/);
  assert.match(historyPath.call(timeline, "newer"), /after=500&/);
  timeline.window.oldest = 120; timeline.window.newest = 240;
  assert.match(historyPath.call(timeline, "older"), /before=120&/);
  assert.match(historyPath.call(timeline, "newer"), /after=240&/);
  assert.match(historyPath.call(timeline, null, 150), /after=149&/);
});

test("history pages adapt to rendered density instead of downloading 500 long messages at every edge", () => {
  const timeline = { window: { oldest: 100, newest: 200, entries: Array.from({ length: 80 }, () => ({})) },
    ui: { events: { clientHeight: 600 } }, list: { totalHeight: 12000 }, path: suffix => suffix, scope: () => "" };
  assert.match(historyPath.call(timeline, "older"), /limit=80(?:&|$)/);
  timeline.list.totalHeight = 250;
  assert.match(historyPath.call(timeline, "older"), /limit=500(?:&|$)/, "A dense tool tail needs enough raw records to fill the screen");
  assert.match(historyPath.call(timeline, null, 150), /limit=80(?:&|$)/, "Explicit jumps remain small and responsive");
});

test("a prefetched page survives a density change without another read but never crosses history epochs", async () => {
  const reads = [], page = { events: [], cursor: 0, oldestCursor: null, hasEarlier: true, hasMore: false, highWatermark: 200, scanBefore: 50 };
  const timeline = {
    session: { id: "session" }, visible: true, booted: true, windowReady: true, version: 1, historyRevision: 0, historyEpoch: "epoch",
    window: { oldest: 100, newest: 200, entries: Array(80) }, ui: { events: { clientHeight: 600 } },
    list: { totalHeight: 250 }, historyPages: new BoundedCache(10), historyLatency: 200, reading: { revision: 1 },
    path(suffix) { return `${suffix}&historyEpoch=${this.historyEpoch}`; }, scope: () => "",
    active(version) { return version === this.version; }, signal: signal => signal,
    request: async path => { reads.push(path); return page; }, validatePage: page => page,
    needsHistory: () => false, sourceRecovered() {}, stateChanged() {}, fillViewport() {},
    onError(error) { throw error; },
  };
  timeline.historyPath = historyPath.bind(timeline);
  timeline.cachedHistory = cachedHistory.bind(timeline);
  await loadHistory.call(timeline, "older");
  assert.equal(reads.length, 1);
  assert.match(reads[0], /limit=500&/);
  timeline.list.totalHeight = 12000;
  assert.match(timeline.historyPath("older"), /limit=80&/);
  await loadHistory.call(timeline, "older");
  assert.equal(reads.length, 1, "The same validated boundary can reuse a larger prefetched page");
  timeline.historyEpoch = "replacement";
  await loadHistory.call(timeline, "older");
  assert.equal(reads.length, 2);
  assert.match(reads[1], /historyEpoch=replacement$/);
});

for (const direction of ["older", "newer"]) test(`a delayed ${direction} page cannot splice across an evicted boundary`, async () => {
  let release, paints = 0, merges = 0;
  const gate = new Promise(resolve => { release = resolve; });
  const timeline = {
    session: { id: "session" }, visible: true, booted: true, windowReady: true, version: 1, historyRevision: 0,
    historyEpoch: "epoch", historyLatency: 200, reading: { revision: 1 },
    window: { oldest: 100, newest: 200, entries: Array(80), merge() { merges++; } },
    ui: { events: { clientHeight: 600 } }, list: { totalHeight: 12000 },
    historyPages: new BoundedCache(10), path: suffix => suffix, scope: () => "",
    active(version) { return version === this.version; }, signal: signal => signal,
    request: async () => {
      await gate;
      return { events: [], cursor: 99, oldestCursor: null, hasEarlier: true, hasMore: true, scanBefore: 50 };
    },
    validatePage: page => page, needsHistory: () => true, sourceRecovered() {}, stateChanged() {}, fillViewport() {},
    paint() { paints++; }, onError(error) { throw error; },
  };
  timeline.historyPath = historyPath.bind(timeline);
  timeline.cachedHistory = cachedHistory.bind(timeline);
  const pending = loadHistory.call(timeline, direction);
  timeline.window.oldest = 120;
  timeline.window.newest = 220;
  release(); await pending;
  assert.equal(merges, 0);
  assert.equal(paints, 0);
  assert.equal(timeline.fillCursor, null);
  assert.equal(timeline.filling, false);
  assert.match(timeline.historyPath(direction), direction === "older" ? /before=120&/ : /after=220&/);
});

test("a pinned jump cannot select a replacement event at the same sequence", async () => {
  let failure, published = false;
  const timeline = {
    session: { id: "session" }, visible: true, booted: true, windowReady: true, version: 1, historyRevision: 0,
    window: { newest: 200 }, reading: { revision: 1, changed() {}, publish() { published = true; } },
    historyPath: () => "events", cachedHistory: () => ({
      events: [{ sequence: 42, event: { id: "replacement", type: "assistant.message" } }],
    }),
    active: () => true, stateChanged() {}, activate() {}, fillViewport() {}, onError(error) { failure = error; },
  };
  await loadHistory.call(timeline, "newer", 42, { eventId: "pinned" });
  assert.match(failure.message, /no longer available/);
  assert.equal(published, false);
});

test("slow scrolling leaves a useful reading buffer, while fast scrolling can prefetch farther ahead", () => {
  const timeline = Object.assign(Object.create(TimelineController.prototype), {
    hasEarlier: true, ui: { events: { clientHeight: 600, scrollTop: 1400 } },
    list: { totalHeight: 3000, scrollTop: 1400 }, window: { entries: Array(80), newest: 100, limit: 10000, weight: 10000, maxWeight: 1000000 },
    live: { newest: 100 }, historyLatency: 500, scrollSample: null, scrollVelocity: 0,
  });
  assert.equal(needsHistory.call(timeline, "older", false), false, "A small scroll with two screens still buffered must not start another read");
  timeline.list.scrollTop = 200;
  assert.equal(needsHistory.call(timeline, "older", false), true);
  timeline.list.scrollTop = 1400;
  timeline.scrollSample = { at: performance.now(), top: 1400, direction: "older" };
  timeline.scrollVelocity = 3;
  assert.equal(needsHistory.call(timeline, "older", false), true, "Read-ahead responds to measured speed and latency");
  timeline.list.totalHeight = 500;
  assert.equal(needsHistory.call(timeline, "older", true), true, "Automatic filling cannot stop below one screen");
  timeline.list.totalHeight = 1900;
  assert.equal(needsHistory.call(timeline, "older", true), false, "Three screens are sufficient initial headroom");
});

test("a missing virtual anchor cannot reuse an offset beyond a replacement window", () => {
  const list = { positions: new Map([["kept", 0]]), cache: new Map(), itemRows: [0], prefix: [0],
    layoutRows: [{ gap: 0, height: 900 }], totalHeight: 900, leadingSpace: 0, scrollTop: 24000, viewport: { clientHeight: 600 } };
  assert.equal(VirtualList.prototype.offset.call(list, { key: "missing", offset: 10 }, false), 300);
  assert.equal(VirtualList.prototype.offset.call(list, { key: "kept", offset: 650 }, false), 650,
    "An available anchor still permits the intentional bottom slack used by history navigation");
  assert.equal(VirtualList.prototype.offset.call(list, { key: "kept", offset: 24000 }, false), 300,
    "A shortened native message cannot retain an offset beyond its measured row");
});

test("bottom-origin spacer updates ignore subpixel scrollHeight overshoot without losing explicit slack", () => {
  const list = Object.assign(Object.create(VirtualList.prototype), {
    origin: "end", following: false, startSlack: 0, endSlack: 0, endPadding: 24, layoutHeight: 706,
    items: [{}], viewport: { clientHeight: 706 }, prefix: [0, 7439.814375],
    top: { style: { height: "" } }, bottom: { style: { height: "" } },
  });
  const maximum = list.totalHeight - list.layoutHeight;
  // Subpixel scrollHeight rounding (ceil -> +0.185625px) must not inflate bottom spacer.
  for (let i = 0; i < 5; i++) {
    list.endSlack = VirtualList.prototype.updateSpacers.call(list, 0, 1, Math.ceil(maximum), "keep");
    assert.equal(list.bottom.style.height, "24px");
    list.endSlack = VirtualList.prototype.updateSpacers.call(list, 0, 1, Math.ceil(maximum), "layout");
    assert.equal(list.bottom.style.height, "24px");
  }
  // Explicit navigation slack is applied and remains stable under subpixel overshoot, then shrinks as user scrolls up.
  list.endSlack = VirtualList.prototype.updateSpacers.call(list, 0, 1, maximum + 200, "explicit");
  assert.equal(list.bottom.style.height, "224px");
  list.endSlack = VirtualList.prototype.updateSpacers.call(list, 0, 1, maximum + 201.2, "keep");
  assert.equal(list.bottom.style.height, "224px");
  list.endSlack = VirtualList.prototype.updateSpacers.call(list, 0, 1, maximum + 80, "keep");
  assert.equal(list.bottom.style.height, "104px");
});
