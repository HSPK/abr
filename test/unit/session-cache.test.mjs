import test from "node:test";
import assert from "node:assert/strict";
import { SessionCache } from "../../web/src/features/timeline/session-cache.ts";

function timeline(id, at = Date.now()) {
  const bucket = () => ({ entries: [], replace(entries) { this.entries = [...entries]; } });
  return {
    session: { id, generation: "g" }, booted: true, windowReady: true, historyEpoch: "native-epoch",
    sourceUnavailable: false, cached: false, cacheAt: at,
    window: bucket(), live: bucket(), users: bucket(), lifecycle: bucket(),
    fullEvents: { values: new Map(), set() {} },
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
  for (let index = 0; index < 9; index++) cache.remember(timeline(`s${index}`));
  assert.equal(cache.entries.values.size, 8);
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
  source.window.entries = [{ sequence: 1, event: { id: "known", data: { content: "Already loaded" } } }];
  cache.remember(source);
  const restored = timeline("offline");
  assert.equal(cache.restore(restored, source.session), true);
  assert.equal(restored.sourceUnavailable, true);
  assert.equal(restored.window.entries[0].event.data.content, "Already loaded");
});
for (const count of [0, 1]) test(`cached ${count ? "short" : "empty"} native windows resume from their scanned boundaries`, () => {
  const cache = new SessionCache(), source = timeline("partial");
  source.session.adapter = "extension";
  source.rangedHistory = true;
  source.window.entries = count ? [{ sequence: 100, event: { id: "tail", data: { content: "Short tail" } } }] : [];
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
  large.window.entries = [{ sequence: 1, data: "x".repeat(9 * 1024 * 1024) }];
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
