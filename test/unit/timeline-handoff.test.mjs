import test from "node:test";
import assert from "node:assert/strict";
import { TimelineController } from "../../web/src/features/timeline/controller.ts";
import { cachedHistory, historyPath, loadHistory, sync } from "../../web/src/features/timeline/history.ts";
import { applyLiveUpdate } from "../../web/src/features/timeline/live-update.ts";
import { BootstrapIntent, validateBootstrap } from "../../web/src/features/timeline/bootstrap-data.ts";
import { ReadingView } from "../../web/src/features/timeline/reading-view.ts";
import { retainReadingWindow } from "../../web/src/features/timeline/reading-window.ts";
import { TimelinePublication } from "../../web/src/features/timeline/publication.ts";
import { bootstrap, rebind, reloadSource } from "../../web/src/features/timeline/source-handoff.ts";
import { OrderedWindow, BoundedCache } from "../../web/src/features/timeline/state.ts";

const event = (sequence, id, content = id) => ({ sequence, event: {
  id, sessionId: "session", generation: "native", type: "user.message", data: { content },
} });
const page = (events, options = {}) => ({ events, historyEpoch: "new", hasEarlier: true, hasMore: false,
  cursor: events.at(-1)?.sequence ?? 0, oldestCursor: events[0]?.sequence ?? null, highWatermark: 10000, ...options });
const tail = page([event(9000, "tail")], { hasMore: true });
const initial = { historyEpoch: "new", events: tail,
  users: { messages: [], cursor: 9800, hasEarlier: true, hasMore: false }, highWatermark: 10000 };

function fixture(context) {
  const cancel = globalThis.cancelAnimationFrame;
  globalThis.cancelAnimationFrame = () => {};
  context.after(() => { if (cancel) globalThis.cancelAnimationFrame = cancel; else delete globalThis.cancelAnimationFrame; });
  const t = Object.create(TimelineController.prototype), reads = [], paints = [], notices = [];
  Object.assign(t, {
    session: { id: "session", generation: "binding-1", adapter: "extension" },
    version: 1, contextController: new AbortController(), sourcePending: true, historyEpoch: "old",
    visible: true, mainTail: false, booted: true, usersBooted: true, windowReady: true,
    liveCursor: 110, userCursor: 110, activeSequence: 40, savedView: null,
    window: new OrderedWindow(), live: new OrderedWindow(), users: new OrderedWindow(), lifecycle: new OrderedWindow(),
    historyPages: new BoundedCache(10), fullEvents: new BoundedCache(10), toolDetails: new BoundedCache(10),
    toolUpdates: new Map(), pendingDetails: new Map(), toolRefresh: new Map(), detailQueue: [],
    ui: { "history-source-notice": { hidden: true } },
    render: { setRunningEntry() {}, closeToolDialog() {} },
    navigation: { clear() {} }, agents: { clear() {} },
    messageRecovery: { clear() {}, reconnect() {} }, messageArrival: { stop() {} },
    list: { items: [], positions: new Map(), following: false, anchor: () => ({ key: "event:anchor", offset: 19 }),
      resetFollowGap() {}, invalidations: 0, invalidateItems() { this.invalidations++; } },
    userList: { invalidations: 0, invalidateItems() { this.invalidations++; } },
    sourceRecovered() { this.cached = this.sourceUnavailable = false; }, cancelOlderUsers() {}, cancelHistory() {},
    paintUsers() {}, stateChanged() {}, scheduleOlderUsers() {}, fillViewport() {}, closeTool() {}, retrySource() {},
    onHistoryReset() { this.wakes = (this.wakes ?? 0) + 1; },
    notify: message => notices.push(message),
    paint(follow, anchor) { paints.push({ epoch: this.historyEpoch, entries: [...this.window.entries], follow, anchor }); },
    async request(path, options) {
      assert.equal(options?.signal.aborted, false);
      reads.push(path);
      const url = new URL(path, "http://fixture");
      if (url.pathname.endsWith("/bootstrap")) return initial;
      if (url.pathname.endsWith("/events/anchor")) return { sequence: 4000, historyEpoch: "new", event: event(4000, "anchor").event };
      if (url.searchParams.get("before") === "4000") return page([event(3990, "before")], { hasMore: true, scanBefore: 3900 });
      if (url.searchParams.get("after") === "3999") return page([event(4000, "anchor"), event(4001, "after")], { hasMore: true });
      throw new Error(`Unexpected history read: ${path}`);
    },
  });
  t.window.replace([event(40, "anchor")]);
  t.live.replace([event(110, "old-tail")]);
  t.list.items = [{ ...t.window.entries[0], key: "event:anchor" }];
  t.list.positions.set("event:anchor", 0);
  t.reading = new ReadingView(t);
  t.publication = new TimelinePublication((follow, anchor) => t.paint(follow, anchor), () => {}, () => t.reading.capture());
  return { t, reads, paints, notices, run: () => bootstrap(t, t.version, t.signal()) };
}

test("a prepared journal read is discarded when its binding or response changes before selection", context => {
  const { t } = fixture(context);
  for (const change of [{ id: "other" }, { generation: "new" }, { lastResponse: { id: "next" } }]) {
    const target = { ...t.session };
    let read;
    const intent = new BootstrapIntent(async (_, options) => { read = options.signal; return initial; }, target);
    Object.assign(target, change);
    assert.equal(intent.take(target, t.signal()), undefined);
    assert.equal(read.aborted, true);
  }
});

test("switching away cancels a prepared journal read after the active reader takes it", async context => {
  const { t } = fixture(context);
  const intent = new BootstrapIntent((_, { signal }) => new Promise((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  }), t.session);
  const read = intent.take(t.session, t.signal());
  t.contextController.abort();
  await assert.rejects(read, { name: "AbortError" });
});

test("sync validates the complete response before changing epochs, lifecycle entries or cursors", async context => {
  const { t } = fixture(context);
  t.sourcePending = false;
  t.session.capabilities = { read: true };
  t.updateLoading = () => {};
  t.messageRecovery.refresh = () => {};
  const entry = event(111, "new-start");
  entry.event.type = "session.start";
  t.request = async () => ({ historyEpoch: "old", highWatermark: 112,
    events: page([entry], { historyEpoch: "old" }), users: { messages: "invalid" } });
  await assert.rejects(sync.call(t, t.session), /Invalid user-message index/);
  assert.equal(t.historyEpoch, "old");
  assert.equal(t.liveCursor, 110);
  assert.equal(t.userCursor, 110);
  assert.equal(t.lifecycle.entries.length, 0);
  assert.equal(t.live.entries[0].event.id, "old-tail");
});

test("a legacy reader cannot silently adopt a newly introduced native epoch", async context => {
  const { t } = fixture(context);
  t.sourcePending = false;
  t.historyEpoch = null;
  t.session.capabilities = { read: true };
  t.updateLoading = () => {};
  t.messageRecovery.refresh = () => {};
  t.request = async () => initial;
  await assert.rejects(sync.call(t, t.session), error => error.code === "history_changed");
  assert.equal(t.historyEpoch, null);
  assert.equal(t.liveCursor, 110);
  assert.equal(t.window.entries[0].event.id, "anchor");
});

test("live updates extend a contiguous reading window without forcing the reader to the tail", context => {
  const { t, paints } = fixture(context);
  t.sourcePending = false;
  t.historyAfter = { newest: 40, cursor: 110 };
  t.live.replace([event(40, "anchor")]);
  t.agents.observe = () => false;
  t.ui.events = { dataset: {} };
  t.ui["user-message-markers"] = { dataset: {} };
  const source = validateBootstrap({ historyEpoch: "old", highWatermark: 140,
    events: page([event(120, "next")], { historyEpoch: "old", cursor: 140 }),
    users: { messages: [], cursor: 140, hasEarlier: false, hasMore: false } }, t.session, "old");
  applyLiveUpdate(t, source, false);
  assert.deepEqual(t.window.entries.map(item => item.event.id), ["anchor", "next"]);
  assert.equal(t.mainTail, false);
  assert.equal(paints.at(-1).follow, false);
  assert.deepEqual(t.historyAfter, { newest: 120, cursor: 140 });
  t.historyAfter = { newest: 120, cursor: 120 };
  applyLiveUpdate(t, { ...source, events: page([event(150, "far-tail")], { historyEpoch: "old", cursor: 160 }) }, false);
  assert.deepEqual(t.window.entries.map(item => item.event.id), ["anchor", "next"], "A historical gap must be paged, never spliced out");
});

test("nonadvancing partial pages fail before any state is committed", context => {
  const { t } = fixture(context);
  assert.throws(() => applyLiveUpdate(t, { ...initial, epoch: "old",
    events: page([], { hasMore: true, cursor: 110 }) }, false), /did not advance/);
  assert.equal(t.liveCursor, 110);
  assert.equal(t.historyEpoch, "old");
});

test("validating a cached or partial event tail republishes progress even on an empty final event page", context => {
  const { t, paints } = fixture(context);
  t.ui.events = { dataset: {} };
  t.ui["user-message-markers"] = { dataset: {} };
  t.agents.observe = () => false;
  t.cached = true;
  t.moreEvents = false;
  const source = { epoch: "old", events: page([], { historyEpoch: "old", cursor: 120, highWatermark: 120 }),
    users: { messages: [], cursor: 115, hasMore: true } };
  applyLiveUpdate(t, source, false);
  assert.equal(paints.length, 1);
  assert.equal(t.moreSync, true);
  assert.equal(t.moreEvents, false);
  t.moreEvents = true;
  applyLiveUpdate(t, { ...source, users: { messages: [], cursor: 120, hasMore: false } }, false);
  assert.equal(paints.length, 2);
  assert.equal(t.moreEvents, false);
});

test("a new source stages a contiguous identity-relocated window before publishing any epoch or cursor", async context => {
  const { t, reads, paints, run } = fixture(context);
  const original = t.request;
  let release, entered;
  const gate = new Promise(resolve => { release = resolve; }), started = new Promise(resolve => { entered = resolve; });
  t.request = async (path, options) => {
    if (new URL(path, "http://fixture").searchParams.has("after")) { entered(); await gate; }
    return original(path, options);
  };
  const loading = run();
  await started;
  assert.equal(t.historyEpoch, "old");
  assert.equal(t.liveCursor, 110);
  assert.deepEqual(t.window.entries.map(entry => entry.sequence), [40]);
  assert.equal(paints.length, 0);
  release();
  await loading;
  assert.equal(t.historyEpoch, "new");
  assert.equal(t.liveCursor, 9000, "A partial tail cannot advance to the source high watermark");
  assert.equal(t.userCursor, 10000);
  assert.equal(t.activeSequence, 4000, "Selected navigation identities are relocated, not discarded or compared across epochs");
  assert.deepEqual(t.window.entries.map(entry => entry.sequence), [3990, 4000, 4001]);
  assert.deepEqual(t.historyBefore, { oldest: 3990, cursor: 3900 });
  assert.equal(paints.length, 1);
  assert.deepEqual(paints[0].anchor, { key: "event:anchor", offset: 19 });
  assert.ok(reads.some(path => path.endsWith("/events/anchor?historyEpoch=new")));
  assert.ok(reads.every(path => !path.includes("sequence=40") && !path.includes("after=39&")));
  assert.equal(t.list.invalidations, 1, "Same-ID DOM entries must be rendered from the new source too");
  assert.equal(t.userList.invalidations, 1);
});

test("a source commit waiting for receipts cannot override a newer reading intent", async context => {
  const { t, paints, run } = fixture(context);
  const release = t.publication.hold();
  await run();
  assert.equal(t.historyEpoch, "old");
  assert.equal(paints.length, 0);
  t.reading.follow();
  release();
  assert.equal(t.historyEpoch, "old");
  assert.equal(t.sourcePending, true);
  assert.equal(paints.length, 0);
  assert.equal(t.wakes, 1);
  t.list.following = true;
  await run();
  assert.equal(t.historyEpoch, "new");
  assert.equal(paints.length, 1);
  assert.equal(paints[0].follow, true);
  assert.deepEqual(t.window.entries, tail.events);
});

test("a failed anchor read retains the committed view and retries reads without commands", async context => {
  const { t, paints, run } = fixture(context);
  const original = t.request;
  const error = { code: "history_unavailable", status: 504, kind: "http" };
  t.request = async (path, options) => {
    if (path.includes("/events/anchor")) throw error;
    return original(path, options);
  };
  await assert.rejects(run, value => value === error);
  assert.equal(t.historyEpoch, "old");
  assert.equal(t.window.entries[0].event.id, "anchor");
  assert.equal(paints.length, 0);
  t.request = original;
  await run();
  assert.equal(t.historyEpoch, "new");
  assert.equal(paints.length, 1);
});

test("a missing direct message link still explains the fallback to the latest messages", async context => {
  const { t, notices, run } = fixture(context);
  t.booted = false;
  t.historyEpoch = null;
  t.reading.navigate(4000);
  const original = t.request;
  t.request = async (path, options) => path.includes("after=3999") ? page([event(4001, "after")]) : original(path, options);
  await run();
  assert.deepEqual(notices, ["The linked message is no longer available. Showing the latest messages."]);
  assert.equal(t.mainTail, true);
});

test("an absent saved anchor falls back silently, while an invalid bootstrap cannot masquerade as an empty source", async context => {
  const { t, notices, run } = fixture(context);
  const original = t.request;
  t.request = async (path, options) => {
    if (path.includes("/events/anchor")) throw { status: 404, kind: "http", code: "history_unavailable" };
    return original(path, options);
  };
  await run();
  assert.deepEqual(t.window.entries, tail.events);
  assert.equal(t.mainTail, true);
  assert.equal(t.activeSequence, null);
  assert.deepEqual(notices, []);
  t.request = async () => null;
  await assert.rejects(run, /Invalid initial timeline response/);
  assert.deepEqual(t.window.entries, tail.events);
});

test("rebinding and repeated invalidations cancel reads without a cache round-trip or clearing the picture", context => {
  const { t } = fixture(context);
  t.sourcePending = false;
  const controller = t.contextController;
  const window = t.window.entries, live = t.live.entries;
  t.fullEvents.set("anchor", { event: window[0].event });
  t.fullEvents.set("pending", { loading: true });
  rebind(t, { ...t.session, generation: "binding-2" });
  assert.equal(controller.signal.aborted, true);
  assert.equal(t.session.generation, "binding-2");
  assert.equal(t.sourcePending, false);
  assert.equal(t.historyEpoch, "old");
  assert.equal(t.booted, true);
  assert.equal(t.fullEvents.peek("pending"), undefined);
  assert.equal(t.fullEvents.peek("anchor").event, window[0].event);
  reloadSource(t);
  reloadSource(t);
  assert.equal(t.window.entries, window);
  assert.equal(t.live.entries, live);
  assert.equal(t.sourcePending, true);
  assert.equal(t.cached, true);
  assert.equal(t.list.invalidations, 0);
});

test("a prepared old binding cannot publish after generation changes", async context => {
  const { t, paints, run } = fixture(context);
  const release = t.publication.hold();
  await run();
  rebind(t, { ...t.session, generation: "binding-2" });
  release();
  assert.equal(paints.length, 0);
  assert.equal(t.historyEpoch, "old");
  await run();
  assert.equal(paints.length, 1);
  assert.equal(t.historyEpoch, "new");
});

test("revalidating the same native epoch preserves already hydrated message bodies", async context => {
  const { t, run } = fixture(context);
  t.historyEpoch = "new";
  t.mainTail = t.list.following = true;
  const body = { event: event(9000, "tail", "Previously read full native body").event };
  t.fullEvents.set("tail", body);
  await run();
  assert.equal(t.fullEvents.peek("tail"), body);
  assert.equal(t.list.invalidations, 0);
  assert.equal(t.userList.invalidations, 0);
});

test("revalidating a narrow tail preserves the wider continuous reading window without extra reads", async context => {
  const { t, paints, run } = fixture(context);
  t.mainTail = t.list.following = true;
  t.window.replace([event(20, "previous"), event(40, "anchor")]);
  t.historyBefore = { oldest: 20, cursor: 15 };
  t.hasEarlier = true;
  let requests = 0;
  t.request = async path => {
    requests++;
    assert.match(path, /\/bootstrap\?/);
    return { ...initial, historyEpoch: "old",
      events: page([event(40, "anchor"), event(41, "reply")], { historyEpoch: "old" }) };
  };
  await run();
  assert.equal(requests, 1);
  assert.deepEqual(t.window.entries.map(entry => entry.event.id), ["previous", "anchor", "reply"]);
  assert.deepEqual(t.historyBefore, { oldest: 20, cursor: 15 });
  assert.equal(paints.length, 1);
});

test("retained windows require a matching source and proven continuity, never an unscanned gap", context => {
  const { t } = fixture(context);
  t.window.replace([event(20, "previous"), event(40, "anchor")]);
  t.hasEarlier = true;
  const adjacent = page([event(41, "reply")], { historyEpoch: "old", hasMore: true, highWatermark: 100 });
  assert.equal(retainReadingWindow(t, adjacent, "new"), null);
  assert.equal(retainReadingWindow(t, { ...adjacent, historyEpoch: "new" }, "old"), null);
  assert.equal(retainReadingWindow(t, page([event(60, "unrelated")], { historyEpoch: "old" }), "old"), null);
  assert.equal(retainReadingWindow(t, page([event(40, "different-identity")], { historyEpoch: "old" }), "old"), null);
  const retained = retainReadingWindow(t, adjacent, "old");
  assert.deepEqual(retained.events.map(entry => entry.sequence), [20, 40, 41]);
  t.window.limit = 2;
  t.reading.commit(retained, { follow: true });
  assert.deepEqual(t.window.entries.map(entry => entry.sequence), [40, 41], "Existing cache bounds still apply");
  assert.equal(t.hasEarlier, true);
  assert.deepEqual(t.historyAfter, { newest: 41, cursor: 41 }, "A partial page cannot advance to the high watermark");
  const scanned = retainReadingWindow(t, page([event(60, "later")], { historyEpoch: "old", scanBefore: 41 }), "old");
  assert.deepEqual(scanned.events.map(entry => entry.sequence), [40, 41, 60], "A scanned invisible gap is continuous");
});

test("sending preserves the wider loaded history, scan boundaries and hydrated messages", context => {
  const { t, paints, reads } = fixture(context);
  t.sourcePending = false;
  t.list.finishInteraction = () => {};
  t.window.replace([event(20, "previous"), event(40, "anchor"), event(60, "reply")]);
  t.live.replace([event(40, "anchor"), event(60, "reply")]);
  t.liveCursor = 70;
  t.liveEarlier = true;
  t.hasEarlier = false;
  t.historyBefore = { oldest: 20, cursor: 1 };
  const detail = { event: event(20, "previous", "Full previously loaded message").event };
  t.fullEvents.set("previous", detail);
  t.showOutgoing();
  assert.deepEqual(t.window.entries.map(entry => entry.event.id), ["previous", "anchor", "reply"]);
  assert.deepEqual(t.historyBefore, { oldest: 20, cursor: 1 });
  assert.deepEqual(t.historyAfter, { newest: 60, cursor: 70 });
  assert.equal(t.hasEarlier, false, "Sending must not turn a fully loaded history into a partial tail");
  assert.equal(t.fullEvents.peek("previous"), detail);
  assert.equal(t.mainTail, true);
  assert.equal(t.activeSequence, null);
  assert.equal(paints.length, 1);
  assert.equal(paints[0].follow, true);
  assert.deepEqual(reads, []);
});

test("sending retains newer displayed messages and still enforces the history cache budget", context => {
  const { t } = fixture(context);
  t.sourcePending = false;
  t.list.finishInteraction = () => {};
  t.window.replace([event(20, "previous"), event(40, "anchor"), event(60, "reply")]);
  t.live.replace([event(40, "anchor")]);
  t.window.limit = 2;
  t.liveCursor = 40;
  t.showOutgoing();
  assert.deepEqual(t.window.entries.map(entry => entry.sequence), [40, 60]);
  assert.equal(t.hasEarlier, true);
  assert.equal(t.live.newest, 40, "The separate live cache must not be replaced by the reading window");
});

test("sending from a disconnected historical range returns to the tail without splicing a gap", context => {
  const { t } = fixture(context);
  t.sourcePending = false;
  t.list.finishInteraction = () => {};
  t.historyBefore = { oldest: 40, cursor: 35 };
  t.liveEarlier = true;
  t.showOutgoing();
  assert.deepEqual(t.window.entries.map(entry => entry.sequence), [110]);
  assert.equal(t.hasEarlier, true);
  assert.equal(t.historyBefore, null);
});

test("sending before bootstrap or during source replacement does not erase the pending window", context => {
  const { t } = fixture(context);
  t.list.finishInteraction = () => {};
  t.showOutgoing();
  assert.deepEqual(t.window.entries.map(entry => entry.sequence), [40]);
  assert.equal(t.wakes, 1);
  t.sourcePending = false;
  t.booted = t.windowReady = false;
  t.loading = true;
  t.window.clear();
  t.live.clear();
  t.showOutgoing();
  assert.equal(t.windowReady, false);
  assert.equal(t.loading, true);
});

test("a lagging contiguous tail keeps newer displayed messages but an older reply recovery stays at its target", context => {
  const { t } = fixture(context);
  t.window.replace([event(20, "previous"), event(40, "anchor"), event(60, "newer")]);
  const incoming = page([event(40, "anchor"), event(50, "reply")], { historyEpoch: "old", hasMore: true });
  const retained = retainReadingWindow(t, incoming, "old", true);
  assert.deepEqual(retained.events.map(entry => entry.sequence), [20, 40, 50, 60]);
  assert.equal(retained.cursor, 60);
  assert.equal(retained.hasMore, true);
  assert.deepEqual(retainReadingWindow(t, incoming, "old").events.map(entry => entry.sequence), [20, 40, 50]);
});

test("a tail beginning inside a cached disclosure keeps only the wider span and the refreshed answer", context => {
  const { t } = fixture(context);
  const summary = event(20, "first");
  summary.event.type = "assistant.activity";
  summary.event.data = { activity: { through: 90, answerId: "answer" } };
  const answer = event(120, "answer");
  t.window.replace([event(5, "prompt"), summary, answer]);
  const refreshed = event(120, "answer", "Refreshed");
  const partial = { sequence: 50, event: { ...summary.event, id: "later" } };
  const incoming = page([partial, refreshed, event(140, "next")], { historyEpoch: "old" });
  const retained = retainReadingWindow(t, incoming, "old", true);
  assert.deepEqual(retained.events, [t.window.entries[0], summary, refreshed, incoming.events[2]]);
  assert.equal(retained.cursor, 140);
  assert.equal(incoming.events[0], partial);
});

test("forward reads resume past all events in a summary at a cached jump or trimmed window boundary", context => {
  const { t } = fixture(context);
  const entries = Array.from({ length: 81 }, (_, i) => event(i * 10 + 1, `id-${i}`));
  entries[79].event.type = "assistant.activity";
  entries[79].event.data = { activity: { through: 799, answerId: "id-80" } };
  t.live.replace(entries);
  const jump = cachedHistory.call(t, "jump", 1);
  assert.equal(jump.cursor, 799);
  assert.equal(jump.hasMore, true);
  t.window.replace(jump.events);
  t.historyAfter = { newest: 791, cursor: 791 };
  assert.match(historyPath.call(t, "newer"), /after=799&/);
  t.historyAfter = { newest: 791, cursor: 800 };
  assert.match(historyPath.call(t, "newer"), /after=800&/);
});

for (const interruption of ["timeout", "epoch", "generation", "reading"]) test(`reply backfill preserves the committed window after ${interruption} changes`, async context => {
  const { t, paints } = fixture(context);
  const errors = [];
  Object.assign(t, { sourcePending: false, mainTail: true, historyRevision: 0, latestUserSequence: 40,
    outbox: { blocksReply: () => false }, onError: error => errors.push(error) });
  t.historyPath = historyPath.bind(t);
  t.cachedHistory = cachedHistory.bind(t);
  t.session.lastResponse = { id: "reply" };
  t.list.following = true;
  const reply = event(60, "reply");
  reply.event.type = "assistant.message";
  t.request = async (path, options) => {
    assert.equal(options?.method, undefined, "Recovery must only read history");
    const url = new URL(path, "http://fixture");
    if (url.searchParams.has("after")) return page([reply], { historyEpoch: "old" });
    assert.equal(url.searchParams.get("before"), "60");
    assert.deepEqual(t.window.entries.map(entry => entry.event.id), ["anchor"]);
    assert.equal(paints.length, 0);
    if (interruption === "timeout") throw { code: "history_unavailable", status: 504, kind: "http" };
    if (interruption === "generation") rebind(t, { ...t.session, generation: "binding-2" });
    if (interruption === "reading") t.reading.read();
    return page([event(40, "anchor"), event(50, "context")], {
      historyEpoch: interruption === "epoch" ? "new" : "old",
    });
  };
  await loadHistory.call(t, "newer", 60, { follow: true, recoverReply: true });
  assert.equal(paints.length, 0);
  assert.deepEqual(t.window.entries.map(entry => entry.event.id), ["anchor"]);
  if (interruption === "timeout") assert.equal(errors[0]?.code, "history_unavailable");
  if (interruption === "epoch") assert.equal(errors[0]?.code, "history_changed");
});

test("automatic source commits wait for touch momentum and recheck reading intent when it settles", async context => {
  const { t, paints, run } = fixture(context);
  t.list.interacting = true;
  await run();
  assert.equal(t.historyEpoch, "old");
  assert.equal(paints.length, 0);
  t.reading.read();
  t.list.interacting = false;
  t.reading.flush();
  assert.equal(paints.length, 0);
  assert.equal(t.wakes, 1, "The new anchor must be prepared after the gesture");
  await run();
  assert.equal(paints.length, 1);
});

test("a saved offset inside a long message hydrates its anchor before publishing a compact window", async context => {
  const { t, paints, run } = fixture(context);
  let release, entered;
  const gate = new Promise(resolve => { release = resolve; }), started = new Promise(resolve => { entered = resolve; });
  const compact = event(40, "anchor", "Short preview");
  compact.event.data.contentTruncated = true;
  t.list.anchor = () => ({ key: "event:anchor", offset: 12000 });
  t.request = async path => {
    if (path.includes("/bootstrap")) return { ...initial, historyEpoch: "old",
      events: page([compact], { historyEpoch: "old", scanBefore: 0 }) };
    assert.match(path, /\/events\/anchor\?sequence=40&historyEpoch=old$/);
    entered();
    await gate;
    return { historyEpoch: "old", sequence: 40, event: event(40, "anchor", "Full recorded body. ".repeat(1000)).event };
  };
  const loading = run();
  await started;
  assert.equal(paints.length, 0, "A large reading offset must not be applied to a short preview");
  release();
  await loading;
  assert.equal(paints.length, 1);
  assert.equal(t.fullEvents.peek("anchor").event.data.content.length, 20000);
  assert.equal(paints[0].anchor.offset, 12000);
});
