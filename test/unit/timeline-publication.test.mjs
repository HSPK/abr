import test from "node:test";
import assert from "node:assert/strict";
import { TimelinePublication } from "../../web/src/features/timeline/publication.ts";
import { Outbox } from "../../web/src/features/timeline/outbox.ts";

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
  assert.equal(outbox.project(session)[0].localStatus, "Pending");
  assert.equal(outbox.project(session)[0].isUserMessage, true);
});

test("unidentified native arrivals wait for receipts without matching equal text", () => {
  const outbox = new Outbox(), session = { id: "s", generation: "g", activity: "running" };
  outbox.add({ id: "command", sessionId: "s", generation: "g", kind: "prompt", text: "same" }, session, 10, "epoch");
  outbox.update("command", "queued");
  const native = { sequence: 11, event: { id: "other-event", sessionId: "s", type: "user.message", data: { messageId: "other", content: "same" } } };
  outbox.observe([native], "epoch");
  assert.equal(outbox.awaitsReceipt(native, "epoch", session), true);
  outbox.update("command", "accepted", { messageId: "mine" });
  assert.equal(outbox.awaitsReceipt(native, "epoch", session), false);
  assert.equal(outbox.project(session).length, 1);
  outbox.observe([{ sequence: 12, event: { id: "my-event", sessionId: "s", type: "user.message", data: { messageId: "mine", content: "same" } } }], "epoch");
  assert.equal(outbox.project(session).length, 0);
});

test("uncertain delivery releases publication and retains a user message with a short status", () => {
  const outbox = new Outbox(), session = { id: "s", generation: "g", activity: "running" };
  outbox.add({ id: "command", sessionId: "s", generation: "g", kind: "prompt", text: "private input" }, session, 10, "epoch");
  outbox.update("command", "queued");
  const native = { sequence: 11, event: { id: "event", sessionId: "s", type: "user.message", data: { messageId: "native" } } };
  outbox.observe([native], "epoch");
  outbox.update("command", "delivery_unknown");
  assert.equal(outbox.awaitsReceipt(native, "epoch", session), false);
  assert.equal(outbox.project(session)[0].isUserMessage, true);
  assert.equal(outbox.project(session)[0].localStatus, "Delivery unconfirmed");
});
