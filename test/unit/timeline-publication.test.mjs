import test from "node:test";
import assert from "node:assert/strict";
import { TimelinePublication } from "../../web/src/features/timeline/publication.ts";
import { Outbox } from "../../web/src/features/timeline/outbox.ts";
import { TimelineController } from "../../web/src/features/timeline/controller.ts";
import { BoundedCache, OrderedWindow } from "../../web/src/features/timeline/state.ts";
import { paint } from "../../web/src/features/timeline/presentation.ts";
import { MessageArrival } from "../../web/src/features/timeline/message-arrival.ts";

function timeline() {
  const t = Object.create(TimelineController.prototype);
  Object.assign(t, {
    session: { id: "s", generation: "g", adapter: "extension", activity: "running" },
    historyEpoch: "epoch", visible: true, mainTail: true, activeSequence: null,
    outbox: new Outbox(), window: new OrderedWindow(), live: new OrderedWindow(), lifecycle: new OrderedWindow(),
    messageArrival: new MessageArrival(),
    fullEvents: new BoundedCache(10), historyPages: new BoundedCache(10), pendingDetails: new Map(), toolUpdates: new Map(),
    ui: { events: { dataset: {} }, "history-empty": {} }, render: { setRunningEntry() {} },
    list: { items: [], replacements: new Map(), reconcileKeys(keys) { this.replacements = keys; },
      setItems(items) { this.items = items; } }, paint, messageRecovery: { load() {}, refresh() {} },
  });
  t.publication = new TimelinePublication((follow, anchor) => t.paint(follow, anchor));
  const add = (id, messageId) => {
    t.outbox.add({ id, sessionId: "s", generation: "g", kind: "prompt", text: id }, t.session, 10, "epoch");
    t.outbox.update(id, "accepted", { messageId });
  };
  const read = entries => {
    t.validatePage({ events: entries, cursor: entries.at(-1).sequence, hasEarlier: true, hasMore: false, historyEpoch: "epoch" });
    t.live.merge(entries);
  };
  const native = (sequence, messageId, content) => ({ sequence, event: {
    id: `event-${sequence}`, sessionId: "s", generation: "g", type: "user.message",
    data: { content, ...(messageId ? { messageId } : {}) },
  } });
  return { t, add, read, native };
}

test("validated native data outside the published window cannot remove a sent message", () => {
  const { t, add, read, native } = timeline();
  add("submitted", "native");
  t.paint(true);
  assert.equal(t.list.items[0].messageText, "submitted");
  const entry = native(11, "native", "submitted");
  read([entry]);
  t.paint(true);
  assert.equal(t.list.items.length, 1, "A raw/live read is not a visible replacement");
  t.window.merge([entry]);
  t.paint(true);
  assert.equal(t.list.items.length, 1);
  assert.equal(t.list.items[0].localStatus, undefined);
  assert.equal(t.outbox.entries.size, 0);
  assert.equal(t.list.replacements.get("outgoing:submitted").key, t.list.items[0].key);
});

test("a confirmed native message behind another message's hydration gate keeps its local replacement", () => {
  const { t, add, read, native } = timeline();
  add("first", "first-native"); add("second", "second-native");
  const first = native(11, undefined, "first"), second = native(12, "second-native", "second");
  first.event.data.contentTruncated = true;
  read([first, second]);
  t.window.merge([first, second]);
  t.paint(true);
  assert.deepEqual(t.list.items.map(item => item.messageText), ["first", "second"]);
  t.fullEvents.set(first.event.id, { event: { ...first.event, data: { content: "first", messageId: "first-native" } } });
  t.paint(true);
  assert.deepEqual(t.list.items.map(item => item.messageText), ["first", "second"]);
  assert.equal(t.outbox.entries.size, 0);
});

test("only a confirmed live prompt opens an assistant header, without inventing a reply", () => {
  const { t, add, native } = timeline();
  Object.assign(t.session, { connected: true, model: "gpt-live", modelName: "Live model" });
  t.render.isRunning = () => true;
  add("prompt", "native");
  t.paint(true);
  assert.deepEqual(t.list.items.map(item => item.key), ["outgoing:prompt", "speaker:outgoing:prompt"]);
  assert.equal(t.list.items[1].waitingForReply, true);
  assert.equal(t.list.items[1].runProgress, undefined, "delivery alone is not activity");
  const prompt = native(11, "native", "prompt");
  prompt.event.timestamp = new Date().toISOString();
  prompt.event.generation = "native:epoch";
  t.window.merge([prompt]);
  t.paint(true);
  const [user, header] = t.list.items;
  assert.equal(t.list.replacements.get("outgoing:prompt"), user);
  assert.equal(header.speaker.name, "Live model");
  assert.equal(header.speaker.provider, "openai");
  assert.equal(t.list.items.length, 2);
  assert.ok(header.speakerHeader && header.runProgress);
  assert.ok(t.list.items.every(item => item.event.type !== "assistant.message"));
  t.render.isRunning = () => false;
  t.window.merge([{ sequence: 12, event: { ...prompt.event, id: "idle", type: "session.idle", data: {} } }]);
  t.paint(true);
  assert.deepEqual(t.list.items.map(item => item.key), [user.key]);
});

test("releasing a receipt publication wakes recovery after its native handoff is visible", () => {
  const { t, add, native } = timeline();
  add("submitted", "native");
  const states = [];
  t.messageRecovery.refresh = () => states.push({ waiting: t.outbox.awaitingNative(t.session), published: t.list.items.length });
  const release = t.publication.hold();
  t.window.merge([native(11, "native", "submitted")]);
  t.paint(true);
  assert.deepEqual(states, []);
  release();
  assert.deepEqual(states, [{ waiting: false, published: 1 }]);
});

for (const mode of ["immediate", "enqueue"]) test(`a pending ${mode} prompt only preserves the previous run for explicit Queue`, () => {
  const { t, native } = timeline();
  t.session.connected = true;
  t.render.isRunning = () => true;
  const first = native(9, "first", "First");
  first.event.timestamp = "2026-04-20T10:00:00Z";
  const reply = { sequence: 10, event: { ...first.event, id: "reply", type: "assistant.message", data: { content: "Working" } } };
  t.window.merge([first, reply]);
  t.outbox.add({ id: "next", sessionId: "s", generation: "g", kind: "prompt", mode, text: "Next" }, t.session, 10, "epoch");
  t.outbox.update("next", "queued");
  t.paint(true);
  assert.equal(t.list.items.some(row => row.runProgress), mode === "enqueue");
  const next = native(11, "next-native", "Next");
  next.event.timestamp = "2026-04-20T10:01:00Z";
  t.window.merge([next]);
  t.paint(true);
  assert.equal(t.list.items.at(-1).localStatus, "Pending");
  assert.equal(t.list.items.at(-2).runProgress?.ownerKey, mode === "enqueue" ? "event:reply" : undefined);
  assert.equal(t.outbox.blocksReply(10, "epoch", t.session), mode !== "enqueue");
  t.outbox.update("next", "accepted", { messageId: "next-native" });
  t.paint(true);
  assert.equal(t.list.items.at(-1).runProgress.startedAt, next.event.timestamp);
  assert.equal(t.outbox.entries.size, 0);
});

test("catch-up keeps a confirmed run but cannot start a run or move it to a historical window", () => {
  const { t, native } = timeline();
  t.session.connected = true;
  t.render.isRunning = () => true;
  const prompt = native(11, "native", "Check the changes");
  prompt.event.timestamp = "2026-04-20T10:00:00Z";
  prompt.event.generation = "native:epoch";
  t.window.merge([prompt]);
  t.live.merge([prompt]);
  t.moreSync = true;
  t.moreEvents = true;
  t.paint(true);
  assert.ok(!t.list.items.some(row => row.runProgress));
  t.moreEvents = false;
  t.paint(true);
  const progress = t.list.items.find(row => row.speakerHeader)?.runProgress;
  assert.ok(progress);
  t.moreEvents = true;
  t.paint(true);
  assert.deepEqual(t.list.items.at(-1).runProgress, progress);
  t.sourceUnavailable = true;
  t.paint(true);
  assert.deepEqual(t.list.items.at(-1).runProgress, progress);
  t.sourceUnavailable = false;
  Object.assign(t, { moreEvents: false, mainTail: false, windowReady: true, liveCursor: 20,
    historyAfter: { newest: 11, cursor: 20 } });
  t.paint(false);
  assert.ok(t.list.items.find(row => row.speakerHeader)?.runProgress);
  t.historyAfter.cursor = 15;
  t.paint(false);
  assert.ok(!t.list.items.some(row => row.runProgress));
});

test("an incomplete update never carries progress across a native turn boundary", () => {
  const { t, native } = timeline();
  t.session.connected = true;
  t.render.isRunning = () => true;
  const first = native(1, "one", "First"), next = native(2, "two", "Next");
  first.event.timestamp = "2026-04-20T10:00:00Z";
  next.event.timestamp = "2026-04-20T10:01:00Z";
  t.window.merge([first]);
  t.paint(true);
  assert.equal(t.list.items.at(-1).runProgress.startedAt, first.event.timestamp);
  t.moreEvents = true;
  t.window.merge([next]);
  t.paint(true);
  assert.ok(!t.list.items.some(row => row.runProgress));
  t.moreEvents = false;
  t.paint(true);
  assert.equal(t.list.items.at(-1).runProgress.startedAt, next.event.timestamp);
});

test("an identity-only native record filtered out of the projection is not a visible handoff", () => {
  const { t, add, read, native } = timeline();
  add("submitted", "native");
  const entry = native(11, "native", "");
  read([entry]);
  t.window.merge([entry]);
  t.paint(true);
  assert.deepEqual(t.list.items.map(item => item.messageText), ["submitted"]);
});

test("publication batches render once, preserves explicit anchors and invalidates old-session releases", () => {
  const paints = [];
  const publication = new TimelinePublication((follow, anchor) => paints.push({ follow, anchor }));
  const release = publication.hold(), nested = publication.hold();
  publication.defer(false, { key: "message", offset: 4 });
  publication.defer(false);
  release();
  assert.equal(paints.length, 0);
  nested();
  assert.deepEqual(paints, [{ follow: false, anchor: { key: "message", offset: 4 } }]);
  const stale = publication.hold();
  publication.defer(true);
  publication.reset();
  stale();
  assert.equal(paints.length, 1);
  assert.equal(publication.defer(true), false);
  const current = publication.hold();
  publication.defer(false, { key: "new-session", offset: 0 });
  stale();
  assert.equal(publication.active, true);
  current();
  current();
  assert.equal(paints.length, 2);
});

test("a deferred publication cannot override scrolling that happened while receipts were being read", () => {
  const paints = [];
  let position = { revision: 1, follow: true, anchor: null };
  const publication = new TimelinePublication((follow, anchor) => paints.push({ follow, anchor }), () => {}, () => position);
  const release = publication.hold();
  publication.defer(true);
  position = { revision: 2, follow: false, anchor: { key: "reading", offset: 19 } };
  release();
  assert.deepEqual(paints, [{ follow: false, anchor: position.anchor }]);
  const next = publication.hold();
  publication.defer(false, { key: "old-target", offset: 0 });
  position = { revision: 3, follow: true, anchor: null };
  publication.defer(false);
  next();
  assert.deepEqual(paints.at(-1), { follow: false, anchor: undefined }, "A later publication cannot inherit an obsolete jump anchor");
});

test("identity reads exclude old records and generations, and missing identities stop blocking publication", () => {
  const outbox = new Outbox(), session = { id: "s", generation: "g", activity: "running" };
  outbox.add({ id: "command", sessionId: "s", generation: "g", kind: "prompt", text: "same" }, session, 10, "epoch");
  const old = { sequence: 10, event: { id: "old", sessionId: "s", type: "user.message", data: {} } };
  const fresh = { ...old, sequence: 11, event: { ...old.event, id: "new" } };
  assert.equal(outbox.needsIdentity(old, "epoch", session), false);
  assert.equal(outbox.needsIdentity(fresh, "epoch", { ...session, generation: "other" }), false);
  assert.equal(outbox.canReadIdentity(fresh, "rewritten", session), false);
  assert.equal(outbox.needsIdentity(fresh, "epoch", session), true);
  assert.equal(outbox.canReadIdentity(fresh, "epoch", session), true);
  assert.equal(outbox.awaitsReceipt(fresh, "epoch", session), true);
  outbox.unavailableIdentity(fresh, "epoch", session);
  assert.equal(outbox.awaitsReceipt(fresh, "epoch", session), false);
  assert.equal(outbox.project(session)[0].localStatus, "Sending");
  assert.equal(outbox.project(session)[0].isUserMessage, true);
});

test("a metadata-only publication wakes deferred work once even without a pending paint", () => {
  let wakes = 0;
  const publication = new TimelinePublication(() => assert.fail("No paint is pending"), () => wakes++);
  const release = publication.hold(), nested = publication.hold();
  release();
  assert.equal(wakes, 0);
  nested(); nested();
  assert.equal(wakes, 1);
  const stale = publication.hold();
  publication.reset();
  stale();
  assert.equal(wakes, 1, "An old session's release cannot wake a new one");
});

test("unidentified native arrivals wait for receipts without matching equal text", () => {
  const outbox = new Outbox(), session = { id: "s", generation: "g", activity: "running" };
  outbox.add({ id: "command", sessionId: "s", generation: "g", kind: "prompt", text: "same" }, session, 10, "epoch");
  outbox.update("command", "queued");
  const native = { sequence: 11, event: { id: "other-event", sessionId: "s", type: "user.message", data: { messageId: "other", content: "same" } } };
  outbox.reconcile([native]);
  assert.equal(outbox.awaitsReceipt(native, "epoch", session), true);
  outbox.update("command", "accepted", { messageId: "mine" });
  assert.equal(outbox.awaitsReceipt(native, "epoch", session), false);
  assert.equal(outbox.project(session).length, 1);
  outbox.reconcile([{ sequence: 12, event: { id: "my-event", sessionId: "s", type: "user.message", data: { messageId: "mine", content: "same" } } }]);
  assert.equal(outbox.project(session).length, 0);
});

test("uncertain delivery releases publication and retains a user message with a separate delivery warning", () => {
  const outbox = new Outbox(), session = { id: "s", generation: "g", activity: "running" };
  outbox.add({ id: "command", sessionId: "s", generation: "g", kind: "prompt", text: "private input" }, session, 10, "epoch");
  outbox.update("command", "queued");
  const native = { sequence: 11, event: { id: "event", sessionId: "s", type: "user.message", data: { messageId: "native" } } };
  outbox.reconcile([native]);
  outbox.update("command", "delivery_unknown");
  assert.equal(outbox.awaitsReceipt(native, "epoch", session), false);
  assert.equal(outbox.project(session)[0].isUserMessage, true);
  assert.equal(outbox.project(session)[0].localStatus, undefined);
  assert.equal(outbox.project(session)[0].localDeliveryUnconfirmed, true);
});
