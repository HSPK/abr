import test from "node:test";
import assert from "node:assert/strict";
import { SessionCache } from "../../web/src/features/timeline/session-cache.ts";
import { OrderedWindow, BoundedCache, estimatedBytes } from "../../web/src/features/timeline/state.ts";

function timeline(id, at = Date.now()) {
  const bucket = () => new OrderedWindow(10000, { weigh: estimatedBytes });
  return {
    session: { id, generation: "g" }, booted: true, windowReady: true, historyEpoch: "native-epoch",
    sourceUnavailable: false, cached: false, cacheAt: at,
    window: bucket(), live: bucket(), users: bucket(), lifecycle: bucket(),
    fullEvents: new BoundedCache(512, { weigh: estimatedBytes }),
    agents: { records: new Map(), launches: new Map(), launchIds: new Set(), version: 0 },
    list: { anchor: () => ({ key: "event:one", offset: 13 }), following: false, heights: new Map(), layoutWidth: 300 },
    ui: { events: { clientWidth: 300 } }, visible: true, version: 1,
    paint(follow, anchor) { this.painted = { follow, anchor }; }, paintUsers() {},
    mainTail: false, liveCursor: 20, userCursor: 18, hasEarlier: true, liveEarlier: true, usersEarlier: false,
    usersBooted: true, moreSync: false, activeSequence: null, latestUserSequence: 18,
  };
}
test("session cache is bounded, isolates non-SDK generations and expires without extending an unvalidated snapshot", () => {
  const cache = new SessionCache();
  for (let index = 0; index < 13; index++) cache.remember(timeline(`s${index}`));
  assert.equal(cache.entries.values.size, 12);
  assert.equal(cache.restore(timeline("s0"), { id: "s0", generation: "g" }), false);
  assert.equal(cache.restore(timeline("s4"), { id: "s4", generation: "new" }), false);
  const target = timeline("s4");
  assert.equal(cache.restore(target, target.session), true);
  assert.deepEqual(target.painted, { follow: false, anchor: { key: "event:one", offset: 13 } });
  assert.equal(target.liveCursor, 20);
  assert.equal(target.cached, true);
  const warm = timeline("warm", Date.now() - 45 * 60 * 1000);
  cache.remember(warm);
  assert.equal(cache.restore(timeline("warm"), warm.session), true);
  const expired = timeline("old", Date.now() - 61 * 60 * 1000);
  cache.remember(expired);
  assert.equal(cache.restore(timeline("old"), expired.session), false);
  cache.clear();
  assert.equal(cache.entries.values.size, 0);
});

test("six substantial visited windows survive repeated round trips with their reading positions", () => {
  const cache = new SessionCache(), originals = [];
  for (let index = 0; index < 6; index++) {
    const t = timeline(`frequent-${index}`);
    const entry = { sequence: 20, event: { id: `reply-${index}`, data: { content: "x".repeat(3 * 1024 * 1024) } } };
    t.window.replace([entry]); t.live.replace([entry]);
    originals.push(entry);
    cache.remember(t);
  }
  assert.equal(cache.entries.values.size, 6);
  assert.ok(cache.entries.weight > 72 * 1024 * 1024);
  assert.ok(cache.entries.weight <= cache.entries.maxWeight);
  for (let round = 0; round < 3; round++) for (let index = 0; index < 6; index++) {
    const t = timeline(`frequent-${index}`);
    assert.equal(cache.restore(t, t.session), true, `Round ${round}, session ${index}`);
    assert.equal(t.window.entries[0], originals[index]);
    assert.equal(t.live.entries[0], originals[index]);
    assert.deepEqual(t.painted, { follow: false, anchor: { key: "event:one", offset: 13 } });
    cache.remember(t);
  }
});
test("SDK history survives a bridge generation change without restoring old command-target metadata", () => {
  const cache = new SessionCache();
  const original = timeline("sdk");
  original.session.adapter = "extension";
  cache.remember(original);
  const current = timeline("sdk");
  current.session = { id: "sdk", generation: "new-binding", adapter: "extension", model: "current-model" };
  assert.equal(cache.restore(current, current.session), true);
  assert.equal(current.session.generation, "new-binding");
  assert.equal(current.session.model, "current-model");
  assert.equal(current.historyEpoch, "native-epoch");
  assert.equal(current.liveCursor, 20);
});
test("temporarily unavailable native history remains cached without claiming a healthy source", () => {
  const cache = new SessionCache();
  const source = timeline("offline");
  source.sourceUnavailable = true;
  source.window.replace([{ sequence: 1, event: { id: "known", data: { content: "Already loaded" } } }]);
  cache.remember(source);
  const restored = timeline("offline");
  assert.equal(cache.restore(restored, source.session), true);
  assert.equal(restored.sourceUnavailable, true);
  assert.equal(restored.window.entries[0].event.data.content, "Already loaded");
});
test("a cached session with a new response opens its latest native tail while preserving the old reading window", () => {
  const cache = new SessionCache(), source = timeline("new-reply");
  source.session.adapter = "extension";
  source.session.lastResponse = { id: "old", completed: true };
  source.window.replace([{ sequence: 20, event: { id: "old", data: { content: "Old reply" } } }]);
  cache.remember(source);
  const restored = timeline("new-reply");
  restored.session = { ...source.session, lastResponse: { id: "new", completed: true } };
  assert.equal(cache.restore(restored, restored.session), true);
  assert.equal(restored.sourcePending, true);
  assert.equal(restored.window.entries[0].event.data.content, "Old reply");
  assert.deepEqual(restored.painted.anchor, { key: "event:one", offset: 13 });
});
for (const count of [0, 1]) test(`cached ${count ? "short" : "empty"} native windows resume from their scanned boundaries`, () => {
  const cache = new SessionCache(), source = timeline("partial");
  source.session.adapter = "extension";
  source.rangedHistory = true;
  source.window.replace(count ? [{ sequence: 100, event: { id: "tail", data: { content: "Short tail" } } }] : []);
  source.historyBefore = { oldest: count ? 100 : null, cursor: 50 };
  source.historyAfter = { newest: count ? 100 : 0, cursor: 900 };
  cache.remember(source);
  const restored = timeline("partial");
  assert.equal(cache.restore(restored, source.session), true);
  assert.equal(restored.rangedHistory, true);
  assert.deepEqual(restored.historyBefore, source.historyBefore);
  assert.deepEqual(restored.historyAfter, source.historyAfter);
});
test("oversized conversation snapshots are skipped and hidden restores retain their anchor", () => {
  const cache = new SessionCache();
  const large = timeline("large");
  large.window.replace([{ sequence: 1, data: "x".repeat(9 * 1024 * 1024) }]);
  cache.remember(large);
  assert.equal(cache.entries.values.size, 0);
  const normal = timeline("small");
  cache.remember(normal);
  const restored = timeline("small");
  restored.visible = false;
  assert.equal(cache.restore(restored, normal.session), true);
  assert.deepEqual(restored.savedView.anchor, { key: "event:one", offset: 13 });
  const at = restored.cacheAt;
  cache.remember(restored);
  assert.equal([...cache.entries.values.values()][0].at, at);
});

test("switching sessions reuses weighted payload accounting instead of serializing conversation bodies again", () => {
  const source = timeline("large-window"), cache = new SessionCache();
  let serializations = 0;
  const entry = { sequence: 1, event: { id: "one", data: { content: "Native content",
    toJSON() { serializations++; return { content: "Native content" }; } } } };
  source.window.replace([entry]);
  source.live.replace([entry]);
  source.fullEvents.set("one", { sequence: 1, event: entry.event });
  const measured = serializations;
  cache.remember(source);
  assert.equal(serializations, measured, "A session click must not JSON.stringify already weighed history");
  assert.ok(cache.entries.weight >= source.window.weight + source.live.weight + source.fullEvents.weight);
  const target = timeline("large-window");
  assert.equal(cache.restore(target, target.session), true);
  assert.equal(target.window.entries[0], entry);
  assert.equal(serializations, measured);
});

test("saved windows remain stable when the current session appends, prepends or clears its history", () => {
  const source = timeline("stable-window"), cache = new SessionCache();
  const original = { sequence: 20, event: { id: "one", data: { content: "Original" } } };
  for (const window of [source.window, source.live, source.users, source.lifecycle]) window.replace([original]);
  const savedEntries = source.window.entries;
  cache.remember(source);
  source.window.merge([{ sequence: 21 }]);
  source.live.merge([{ sequence: 19 }], "older");
  source.users.clear();
  source.lifecycle.replace([]);
  const restored = timeline("stable-window");
  assert.equal(cache.restore(restored, restored.session), true);
  assert.equal(restored.window.entries, savedEntries);
  for (const window of [restored.window, restored.live, restored.users, restored.lifecycle]) {
    assert.deepEqual(window.entries, [original]);
    assert.equal(window.weight, estimatedBytes(original));
  }
  assert.deepEqual(restored.painted.anchor, { key: "event:one", offset: 13 });
});
