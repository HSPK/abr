import test from "node:test";
import assert from "node:assert/strict";
import { MessageRecovery } from "../../web/src/features/timeline/message-recovery.ts";
import { BoundedCache, OrderedWindow } from "../../web/src/features/timeline/state.ts";
import { Outbox } from "../../web/src/features/timeline/outbox.ts";
import { loadHistory } from "../../web/src/features/timeline/history.ts";
import { ReadingView } from "../../web/src/features/timeline/reading-view.ts";
import { TimelinePublication } from "../../web/src/features/timeline/publication.ts";

function fixture(context, request) {
  const event = { id: "reply", sessionId: "session", generation: "native:epoch", type: "assistant.message",
    data: { content: "Compact body", contentTruncated: true, phase: "final_answer" } };
  const item = { key: "event:reply", sequence: 50, event }, tasks = [], reads = [], errors = [], windows = [];
  const t = {
    session: { id: "session", generation: "extension-1", adapter: "extension", connected: true },
    visible: true, booted: true, mainTail: true, activeSequence: null, pendingJump: null, version: 1,
    historyEpoch: "epoch", sourceUnavailable: false, rangedHistory: true,
    outbox: new Outbox(), publication: { active: false },
    pendingDetails: new Map(), fullEvents: new BoundedCache(10), historyPages: new BoundedCache(10),
    window: new OrderedWindow(80), live: new OrderedWindow(80),
    list: { mounted: new Set([item.key]), positions: new Map([[item.key, 0]]), items: [item], following: true,
      cache: new Map([[item.key, { wrapper: { getBoundingClientRect: () => ({ top: 100, bottom: 200 }) } }]]) },
    ui: { events: { getBoundingClientRect: () => ({ top: 0, bottom: 600 }) },
      "history-source-message": {}, "history-source-notice": { hidden: true } },
    active(version) { return this.version === version; },
    acceptSource(result) { assert.equal(result.historyEpoch, this.historyEpoch); },
    signal: () => new AbortController().signal,
    scope: () => "",
    path(suffix) { return `/api/sessions/session/${suffix}${suffix.includes("?") ? "&" : "?"}historyEpoch=${this.historyEpoch}`; },
    request: async (path, options) => { reads.push(path); return request(path, options); },
    schedulePaint() {}, updateLoading() {},
    queueDetail(key, run) {
      this.pendingDetails.set(key, true);
      tasks.push(async () => { try { await run(); } finally { this.pendingDetails.delete(key); } });
    },
    cancelHistory() { this.filling = false; },
    async loadHistory(direction, sequence, options) {
      windows.push({ direction, sequence, options });
      this.window.replace([{ sequence, event }]);
      this.mainTail = false;
    },
    onError: error => errors.push(error),
  };
  const recovery = new MessageRecovery(t);
  t.reading = new ReadingView(t);
  t.publication = new TimelinePublication(() => {});
  context.after(() => recovery.clear());
  const full = { sequence: 50, historyEpoch: "epoch", event: { ...event, data: { content: "Full native reply", phase: "final_answer" } } };
  return { t, item, recovery, full, reads, errors, windows, flush: async () => { while (tasks.length) await tasks.shift()(); } };
}

test("lazy body recovery retries network reads, coalesces requests and never touches commands", async context => {
  let calls = 0, f;
  f = fixture(context, async () => {
    if (++calls === 1) throw { kind: "network" };
    return f.full;
  });
  f.t.rangedHistory = false;
  f.recovery.visible(f.item); f.recovery.visible(f.item);
  await f.flush();
  const failed = f.t.fullEvents.peek("reply");
  assert.match(failed.error, /Retrying history only/);
  assert.ok(failed.retryAt > Date.now());
  f.recovery.refresh();
  assert.equal(calls, 1, "Backoff prevents immediate duplicate reads");
  f.t.fullEvents.set("reply", { ...failed, retryAt: 0 });
  f.t.visible = false;
  f.recovery.refresh();
  assert.equal(calls, 1, "Hidden views pause automatic reads");
  f.t.visible = true;
  f.recovery.refresh();
  await f.flush();
  assert.equal(f.t.fullEvents.peek("reply").event.data.content, "Full native reply");
  f.recovery.refresh(); f.recovery.visible(f.item);
  assert.equal(calls, 2);
  assert.ok(f.reads.every(path => path === "/api/sessions/session/events/reply?sequence=50&historyEpoch=epoch"));
});

test("overscan message bodies do not occupy read slots before they enter the viewport", async context => {
  let f, top = -400;
  f = fixture(context, async () => f.full);
  f.t.list.cache.get(f.item.key).wrapper.getBoundingClientRect = () => ({ top, bottom: top + 200 });
  f.recovery.visible(f.item);
  f.recovery.refresh();
  await f.flush();
  assert.equal(f.reads.length, 0);
  assert.equal(f.t.pendingDetails.size, 0);
  top = -50;
  f.recovery.refresh();
  await f.flush();
  assert.equal(f.reads.length, 1);
  assert.equal(f.t.fullEvents.peek("reply").event.data.content, "Full native reply");
});

test("completed and in-flight message bodies require no layout measurements during scrolling", context => {
  const f = fixture(context, () => assert.fail("Cached bodies must not be fetched"));
  const wrapper = f.t.list.cache.get(f.item.key).wrapper;
  wrapper.getBoundingClientRect = () => assert.fail("A settled read must not measure its row");
  for (const detail of [f.full, { loading: true }, { error: "Explicit retry required" }]) {
    f.t.fullEvents.set("reply", detail);
    f.recovery.visible(f.item);
    f.recovery.refresh();
  }
  assert.equal(f.reads.length, 0);
});

test("a missing lastResponse outside the tail loads a contiguous reading window without splicing the live source", async context => {
  let f;
  f = fixture(context, async () => f.full);
  f.t.session.lastResponse = { id: "reply", completed: true };
  f.t.list.mounted.clear();
  f.t.window.replace([{ sequence: 100, event: { ...f.item.event, id: "later-tool", type: "tool.execution_start" } }]);
  f.t.filling = true;
  f.recovery.refresh(); f.recovery.refresh();
  await f.flush();
  assert.equal(f.reads.length, 1);
  assert.equal(f.windows.length, 1);
  assert.equal(f.windows[0].sequence, 50);
  assert.equal(f.windows[0].options.follow, false);
  assert.equal(f.windows[0].options.readingAnchor, undefined, "A background read does not select the reply's first line");
  assert.equal(f.t.live.entries.length, 0);
  assert.equal(f.t.window.entries[0].event.id, "reply");
  f.t.mainTail = true;
  f.recovery.refresh();
  assert.equal(f.reads.length, 1, "Repeated opening does not manufacture another command or reread a resolved reply");
});

test("a newer recorded reply can recover while the prompt's exact native identity is still pending", async context => {
  let f;
  f = fixture(context, async () => f.full);
  f.t.session.lastResponse = { id: "reply", completed: true };
  f.t.list.mounted.clear();
  f.t.outbox.add({ id: "new", sessionId: "session", generation: "extension-1", kind: "prompt", text: "New input" }, f.t.session, 40, "epoch");
  f.t.outbox.update("new", "accepted");
  f.recovery.refresh();
  await f.flush();
  assert.equal(f.windows.length, 1);
  assert.equal(f.windows[0].sequence, 50);
  assert.equal(f.windows[0].options.follow, true);
  assert.equal(f.windows[0].options.readingAnchor, undefined);
  assert.equal(f.t.outbox.project(f.t.session)[0].messageText, "New input", "Reply recovery does not guess delivery identity");
});

test("a reply in the live cache but not the reading window still needs publication", async context => {
  let f;
  f = fixture(context, async () => f.full);
  f.t.session.lastResponse = { id: "reply", completed: true };
  f.t.list.mounted.clear();
  f.t.live.replace([f.item]);
  f.recovery.refresh();
  await f.flush();
  assert.equal(f.windows.length, 1);
  assert.equal(f.t.window.entries[0].event.id, "reply");
});

test("a delayed body hydrates an already published reply without selecting its first line", async context => {
  let resolve;
  const f = fixture(context, () => new Promise(done => { resolve = done; }));
  f.t.session.lastResponse = { id: "reply", completed: true };
  f.t.list.mounted.clear();
  f.recovery.refresh();
  const pending = f.flush();
  f.t.window.merge([f.item]);
  f.t.live.merge([f.item]);
  resolve(f.full);
  await pending;
  assert.equal(f.windows.length, 0);
  assert.equal(f.t.mainTail, true);
  assert.equal(f.t.fullEvents.peek("reply").event.data.content, "Full native reply");
});

test("scroll intent pauses recovery even before the controller's scroll callback catches up", async context => {
  let f;
  f = fixture(context, async () => f.full);
  f.t.session.lastResponse = { id: "reply", completed: true };
  f.t.list.mounted.clear();
  f.t.list.following = false;
  f.recovery.refresh();
  await f.flush();
  assert.equal(f.reads.length, 0);
  assert.equal(f.windows.length, 0);
});

for (const outcome of ["follow", "scrolled", "published", "superseded", "failed"]) test(`a delayed recovery page respects the current viewport: ${outcome}`, async context => {
  let resolve, reject;
  const f = fixture(context, path => path === "/page"
    ? new Promise((done, fail) => { resolve = done; reject = fail; })
    : Promise.resolve({ events: [], historyEpoch: "epoch", cursor: 0, oldestCursor: null, hasMore: false, hasEarlier: false }));
  const before = { sequence: 40, event: { ...f.item.event, id: "before-reply", type: "user.message" } };
  const paints = [];
  Object.assign(f.t, {
    historyRevision: 0, windowReady: true, hasEarlier: false,
    historyPath: () => "/page", cachedHistory: () => undefined, validatePage: value => value,
    sourceRecovered() {}, stateChanged() {}, fillViewport() {}, activate() {},
    paint: (follow, anchor) => paints.push({ follow, anchor }),
  });
  f.t.list.anchor = () => null;
  f.t.window.replace([before]);
  f.t.live.replace([before]);
  const pending = loadHistory.call(f.t, "newer", 50, { follow: true, recoverReply: true });
  assert.equal(f.t.mainTail, true, "Fetching a background page must not disable follow intent");
  if (outcome === "scrolled" || outcome === "failed") { f.t.mainTail = false; f.t.list.following = false; }
  if (outcome === "published") f.t.window.merge([f.item]);
  if (outcome === "superseded") f.t.session.lastResponse = { id: "newer-reply", completed: true };
  if (outcome === "failed") reject({ kind: "network" });
  else resolve({ events: [f.item], historyEpoch: "epoch", highWatermark: 50, cursor: 50, oldestCursor: 50, hasMore: false, hasEarlier: true });
  await pending;
  assert.deepEqual(f.t.live.entries, [before], "A recovery page never splices a separate range into the live source");
  if (outcome === "follow") {
    assert.deepEqual(paints, [{ follow: true, anchor: undefined }]);
    assert.deepEqual(f.t.window.entries, [f.item]);
  } else {
    assert.deepEqual(paints, []);
    assert.equal(f.t.window.entries[0], before, "Late page replacement cannot remove the user's existing window");
  }
  if (outcome === "scrolled" || outcome === "failed") assert.equal(f.t.mainTail, false);
  assert.deepEqual(f.errors, outcome === "failed" ? [{ kind: "network" }] : []);
});

test("recovering a reply behind background tools follows its end without splicing or following a disjoint live tail", async context => {
  const f = fixture(context, async path => path === "/page" ? ({ events: [f.item, { ...f.item, sequence: 60,
    event: { ...f.item.event, id: "later-tool", type: "tool.execution_start" } }],
  historyEpoch: "epoch", cursor: 60, oldestCursor: 50, highWatermark: 100, hasMore: true, hasEarlier: true })
    : { events: [], historyEpoch: "epoch", cursor: 0, oldestCursor: null, hasMore: false, hasEarlier: false });
  const paints = [];
  Object.assign(f.t, {
    historyRevision: 0, windowReady: true, hasEarlier: true,
    historyPath: () => "/page", cachedHistory: () => undefined, validatePage: value => value,
    sourceRecovered() {}, stateChanged() {}, fillViewport() {}, activate() {},
    paint: (follow, anchor) => paints.push({ follow, anchor }),
  });
  f.t.list.anchor = () => null;
  const tail = { ...f.item, sequence: 100, event: { ...f.item.event, id: "tail-tool", type: "tool.execution_start" } };
  f.t.window.replace([tail]); f.t.live.replace([tail]);
  await loadHistory.call(f.t, "newer", 50, { follow: false, recoverReply: true });
  assert.deepEqual(f.errors, []);
  assert.deepEqual(paints, [{ follow: true, anchor: undefined }]);
  assert.deepEqual(f.t.window.entries, [f.item]);
  assert.deepEqual(f.t.live.entries, [tail]);
  assert.equal(f.t.mainTail, false);
  assert.equal(f.t.historyAfter.cursor, 50, "Later tool rows remain reachable through contiguous forward paging");
  assert.equal(f.t.historyNavigation, false);
});

test("an older reply is cached without repeated reads or moving a pending prompt's window", async context => {
  let f;
  f = fixture(context, async () => f.full);
  f.t.session.lastResponse = { id: "reply", completed: true };
  f.t.list.mounted.clear();
  f.t.outbox.add({ id: "new", sessionId: "session", generation: "extension-1", kind: "prompt", text: "New input" }, f.t.session, 100, "epoch");
  f.recovery.refresh();
  await f.flush();
  f.recovery.refresh();
  await f.flush();
  assert.equal(f.reads.length, 1);
  assert.equal(f.windows.length, 0);
  assert.equal(f.recovery.pending, false);
});

test("message read loading and retry backoff end when the body becomes available", async context => {
  let resolve, f, calls = 0;
  f = fixture(context, () => ++calls === 1 ? new Promise(done => { resolve = done; }) : Promise.resolve(f.full));
  f.recovery.load(f.item);
  const pending = f.flush();
  assert.equal(f.recovery.pending, true);
  resolve(f.full);
  await pending;
  assert.equal(f.recovery.pending, false);
  f.t.fullEvents.set("reply", { error: "Retrying", retryAt: Date.now() + 1000 });
  assert.equal(f.recovery.pending, true);
  f.t.list.mounted.clear();
  assert.equal(f.recovery.pending, false, "Offscreen retry placeholders cannot leave a permanent spinner");
  f.t.fullEvents.set("reply", { error: "Unavailable without automatic retry" });
  f.t.list.mounted.add(f.item.key);
  assert.equal(f.recovery.pending, false);
});

test("a read completing after a user starts historical reading cannot move that reading window", async context => {
  let resolve;
  const f = fixture(context, () => new Promise(done => { resolve = done; }));
  f.t.session.lastResponse = { id: "reply", completed: true };
  f.t.list.mounted.clear();
  f.recovery.refresh();
  const pending = f.flush();
  f.t.mainTail = false;
  f.t.activeSequence = 12;
  resolve(f.full);
  await pending;
  assert.equal(f.windows.length, 0);
  assert.equal(f.t.activeSequence, 12);
  assert.equal(f.t.fullEvents.peek("reply").event.data.content, "Full native reply");
  f.t.mainTail = true;
  f.t.activeSequence = null;
  f.recovery.refresh();
  await f.flush();
  assert.equal(f.windows.length, 1);
  assert.equal(f.reads.length, 1, "Returning to the tail reuses the recorded reply instead of losing or rereading it");
});

test("a pending submission from another native epoch cannot be compared to a recovered reply's sequence", async context => {
  let f;
  f = fixture(context, async () => f.full);
  f.t.session.lastResponse = { id: "reply", completed: true };
  f.t.list.mounted.clear();
  f.t.outbox.add({ id: "new", sessionId: "session", generation: "extension-1", kind: "prompt", text: "New input" }, f.t.session, 40, "old-epoch");
  f.recovery.refresh();
  await f.flush();
  assert.equal(f.windows.length, 0);
  assert.equal(f.t.outbox.project(f.t.session)[0].messageText, "New input");
});

test("a stale reply read cannot replace a newly submitted message's window", async context => {
  let resolve;
  const f = fixture(context, () => new Promise(done => { resolve = done; }));
  f.t.session.lastResponse = { id: "reply", completed: true };
  f.t.list.mounted.clear();
  f.recovery.refresh();
  const pending = f.flush();
  f.t.outbox.add({ id: "new", sessionId: "session", generation: "extension-1", kind: "prompt", text: "New input" }, f.t.session, 100, "epoch");
  resolve(f.full);
  await pending;
  assert.equal(f.windows.length, 0);
  assert.equal(f.t.mainTail, true);
});

test("a reply older than the newest native user message cannot pull the view out of the live tail", async context => {
  let f;
  f = fixture(context, async () => f.full);
  f.t.session.lastResponse = { id: "reply", completed: true };
  f.t.list.mounted.clear();
  f.t.latestUserSequence = 80;
  f.recovery.refresh();
  await f.flush();
  assert.equal(f.windows.length, 0);
  assert.equal(f.t.mainTail, true);
});

test("late old-generation message details are discarded instead of populating the new binding", async context => {
  let resolve;
  const f = fixture(context, () => new Promise(done => { resolve = done; }));
  f.recovery.load(f.item);
  const pending = f.flush();
  f.t.session = { ...f.t.session, generation: "extension-2" };
  f.t.version++;
  f.t.fullEvents.clear();
  f.recovery.clear();
  resolve(f.full);
  await pending;
  assert.equal(f.t.fullEvents.peek("reply"), undefined);
  assert.equal(f.windows.length, 0);
  assert.deepEqual(f.errors, []);
});

test("a superseded lastResponse hint cannot move the window or leave an owned loading placeholder behind", async context => {
  let resolve;
  const f = fixture(context, () => new Promise(done => { resolve = done; }));
  f.t.session.lastResponse = { id: "reply", completed: true };
  f.t.list.mounted.clear();
  f.recovery.refresh();
  const pending = f.flush();
  f.t.session.lastResponse = { id: "new-reply", completed: false };
  resolve(f.full);
  await pending;
  assert.equal(f.windows.length, 0);
  assert.equal(f.t.fullEvents.peek("reply"), undefined);
  assert.deepEqual(f.errors, []);
});

test("confirmed missing native history is distinct from a temporary failure and retries when the session reconnects", async context => {
  let calls = 0, f;
  f = fixture(context, async () => {
    if (++calls === 1) throw { kind: "http", status: 404, code: "history_missing" };
    return f.full;
  });
  f.t.session = { ...f.t.session, lastResponse: { id: "reply", completed: true },
    connected: false, nativeDirectory: "missing", processState: "missing" };
  f.recovery.load(f.item);
  await f.flush();
  const missing = f.t.fullEvents.peek("reply");
  assert.match(missing.error, /Restore that history/);
  assert.equal(missing.retryAt, undefined, "Known absent source is not presented as an in-progress reply");
  f.recovery.refresh();
  assert.equal(calls, 1);
  f.t.session = { ...f.t.session, connected: true, nativeDirectory: "present", processState: "present" };
  f.recovery.reconnect(); f.recovery.refresh();
  await f.flush();
  assert.equal(calls, 2);
  assert.equal(f.t.fullEvents.peek("reply").event.data.content, "Full native reply");
});

test("permission failures remain explicit and require a new read rather than automatic endless polling", async context => {
  let calls = 0;
  const f = fixture(context, async () => { calls++; throw { kind: "http", status: 403 }; });
  f.recovery.load(f.item);
  await f.flush();
  assert.match(f.t.fullEvents.peek("reply").error, /Retry the history read/);
  assert.equal(f.t.fullEvents.peek("reply").retryAt, undefined);
  f.recovery.refresh();
  assert.equal(calls, 1);
  assert.equal(f.errors[0].status, 403);
});

test("restored authoritative history unblocks a missing reply even before the extension reconnects", async context => {
  let calls = 0, f;
  f = fixture(context, async () => {
    if (++calls === 1) throw { kind: "http", status: 404, code: "history_missing" };
    return f.full;
  });
  f.t.session = { ...f.t.session, lastResponse: { id: "reply", completed: true },
    connected: false, nativeDirectory: "missing", processState: "missing" };
  f.recovery.load(f.item);
  await f.flush();
  assert.equal(f.t.fullEvents.peek("reply").sourceMissing, true);
  f.recovery.sourceRecovered();
  f.recovery.refresh();
  await f.flush();
  assert.equal(f.t.fullEvents.peek("reply").event.data.content, "Full native reply");
  assert.equal(f.t.session.connected, false);
});
