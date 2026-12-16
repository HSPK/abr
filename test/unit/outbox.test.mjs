import test from "node:test";
import assert from "node:assert/strict";
import { Outbox } from "../../web/src/features/timeline/outbox.ts";

const session = { id: "s", generation: "g", activity: "running" };
const prompt = id => ({ id, sessionId: "s", generation: "g", kind: "prompt", text: "Identical input" });
test("submitted messages use the same authenticated avatar as native messages without borrowing another user's identity", () => {
  const outbox = new Outbox();
  const target = { ...session, adapter: "extension", user: { login: "octocat", displayName: "Octocat", host: "github.com" } };
  outbox.add(prompt("one"), target);
  const entry = outbox.project(target)[0];
  assert.equal(entry.speaker.name, "Octocat");
  assert.equal(entry.speaker.avatar, "/api/sessions/s/avatar?login=octocat");
  assert.equal(outbox.project({ ...target, generation: "reconnected" })[0].speaker.avatar, entry.speaker.avatar);
  const other = outbox.project({ ...target, user: { login: "another-user", host: "github.com" } })[0];
  assert.equal(other.speaker.name, "Octocat");
  assert.equal(other.speaker.avatar, undefined);
  assert.equal(outbox.entries.get("one").command.generation, "g");
});
test("optimistic prompts reconcile by native identity, never text or another session", () => {
  const outbox = new Outbox();
  outbox.add(prompt("one"), session); outbox.add(prompt("two"), session);
  outbox.update("one", "accepted", { messageId: "native-one" });
  outbox.update("two", "accepted", { messageId: "native-two" });
  const event = (sessionId, messageId) => [{ sequence: 10, event: {
    id: "event", sessionId, type: "user.message", data: { messageId, content: "Identical input" },
  } }];
  outbox.reconcile(event("other", "native-one"));
  outbox.reconcile(event("s", "unrelated"));
  assert.equal(outbox.entries.size, 2);
  assert.equal(outbox.project(session)[0].localStatus, undefined);
  outbox.reconcile(event("s", "native-one"));
  assert.deepEqual([...outbox.entries.keys()], ["two"]);
  assert.deepEqual(outbox.project({ ...session, generation: "replacement" }), []);
  outbox.update("two", "delivery_unknown");
  assert.equal(outbox.project(session)[0].localStatus, undefined);
  assert.equal(outbox.project(session)[0].localDeliveryUnconfirmed, true);
  outbox.clear();
  assert.equal(outbox.entries.size, 0);
});
test("outbox rejects excess memory and discards definitive rejections", () => {
  const outbox = new Outbox();
  assert.equal(outbox.canAdd("x".repeat(2 * 1024 * 1024 + 1)), false);
  for (let index = 0; index < 100; index++) outbox.add(prompt(String(index)), session);
  assert.equal(outbox.canAdd("more"), false);
  outbox.update("0", "rejected");
  assert.equal(outbox.canAdd("more"), true);
});

test("unreadable receipts keep the original message and show confirmation until recovery", () => {
  const outbox = new Outbox();
  outbox.add(prompt("one"), session);
  outbox.update("one", "queued");
  const previous = outbox.project(session)[0];
  outbox.deferConfirmation("one");
  const delayed = outbox.project(session)[0];
  assert.equal(delayed.localDeliveryUnconfirmed, true);
  assert.equal(delayed.localStatus, undefined);
  assert.equal(delayed.localCommandId, "one");
  assert.equal(delayed.messageText, prompt("one").text);
  assert.notEqual(delayed.revision, previous.revision);
  outbox.update("one", "accepted", { messageId: "native-one" });
  assert.equal(outbox.project(session)[0].localDeliveryUnconfirmed, false);
  outbox.reconcile([{ sequence: 1, event: { id: "native-one", sessionId: "s", type: "user.message", data: { messageId: "native-one" } } }]);
  assert.equal(outbox.entries.size, 0);
});
test("native queue changes update only the matching receipt identity and generation", () => {
  const outbox = new Outbox();
  outbox.add(prompt("one"), session); outbox.add(prompt("two"), session);
  outbox.update("one", "accepted", { messageId: "native-one" });
  outbox.update("two", "accepted", { messageId: "native-two" });
  const revision = outbox.project(session)[0].revision;
  outbox.changeMessage("other", "g", "native-one", "Wrong session");
  outbox.changeMessage("s", "other", "native-one");
  assert.equal(outbox.project(session)[0].messageText, prompt("one").text);
  outbox.changeMessage("s", "g", "native-one", "Edited queued prompt");
  assert.equal(outbox.project(session)[0].messageText, "Edited queued prompt");
  assert.notEqual(outbox.project(session)[0].revision, revision);
  assert.equal(outbox.project(session)[0].localStatus, undefined);
  outbox.changeMessage("s", "g", "native-one");
  assert.deepEqual([...outbox.entries.keys()], ["two"]);
  assert.equal(outbox.project(session)[0].messageText, prompt("two").text);
});

test("delivery labels follow backend receipts, never activity or the requested input mode", () => {
  for (const activity of ["idle", "running", "waiting"]) for (const mode of ["immediate", "enqueue"]) {
    const outbox = new Outbox(), target = { ...session, activity };
    outbox.add({ ...prompt("one"), mode }, target);
    assert.equal(outbox.project(target)[0].localStatus, "Sending");
    outbox.update("one", "queued");
    assert.equal(outbox.project(target)[0].localStatus, "Pending");
    outbox.update("one", "accepted");
    assert.equal(outbox.project(target)[0].localStatus, undefined);
    assert.equal(outbox.project(target)[0].messageText, prompt("one").text);
    outbox.update("one", "completed");
    assert.equal(outbox.project(target)[0].localStatus, undefined);
    assert.equal(outbox.project(target)[0].localDeliveryUnconfirmed, false);
  }
});

test("accepted idle prompts remain visible and block stale running marks until native history arrives", () => {
  const outbox = new Outbox(), idle = { ...session, activity: "idle" };
  outbox.add(prompt("one"), idle);
  assert.equal(outbox.project(idle)[0].localStatus, "Sending");
  outbox.update("one", "accepted", { messageId: "native-one" });
  assert.equal(outbox.project(idle).length, 1);
  assert.equal(outbox.project(idle)[0].localStatus, undefined);
  assert.equal(outbox.project(idle)[0].messageText, prompt("one").text);
  assert.equal(outbox.awaitingNative(idle), true);
  outbox.reconcile([{ sequence: 42, event: { id: "native-event", sessionId: "s", type: "user.message", data: { messageId: "native-one" } } }]);
  assert.equal(outbox.awaitingNative(idle), false);
  assert.deepEqual(outbox.project(idle), []);
});

test("a delayed receipt keeps the submitted message until its native replacement is published again", () => {
  const outbox = new Outbox();
  outbox.add(prompt("one"), session);
  const native = [{ sequence: 42, event: { id: "native-event", sessionId: "s", type: "user.message", data: { messageId: "native-one" } } }];
  outbox.reconcile(native);
  outbox.reconcile([]);
  outbox.update("one", "accepted", { messageId: "native-one" });
  assert.equal(outbox.project(session)[0].localStatus, undefined);
  outbox.reconcile(native);
  assert.equal(outbox.entries.size, 0);
  outbox.add(prompt("legacy"), session);
  outbox.update("legacy", "accepted");
  assert.equal(outbox.entries.size, 1);
  assert.equal(outbox.project(session)[0].localStatus, undefined);
});

for (const status of ["accepted", "completed"]) {
  test(`${status} without a native identity preserves idle, running and explicitly queued prompts`, () => {
    for (const [activity, mode] of [["idle", "immediate"], ["running", "immediate"], ["idle", "enqueue"]]) {
      const outbox = new Outbox(), target = { ...session, activity };
      outbox.add({ ...prompt("one"), mode }, target, 10, "epoch");
      outbox.update("one", status);
      assert.equal(outbox.entries.size, 1);
      const projected = outbox.project({ ...target, activity: "idle" });
      assert.equal(projected.length, 1);
      assert.equal(projected[0].localStatus, undefined);
      assert.equal(projected[0].messageText, "Identical input");
      assert.equal(projected[0].isUserMessage, true);
      outbox.reconcile([{ sequence: 10, event: { id: "old", sessionId: "s", type: "user.message", data: { content: "Identical input" } } }]);
      assert.equal(outbox.project(target)[0].localStatus, undefined);
      outbox.reconcile([{ sequence: 11, event: { id: "other", sessionId: "other", type: "user.message", data: { content: "Identical input" } } }]);
      assert.equal(outbox.project(target)[0].localStatus, undefined);
      outbox.reconcile([{ sequence: 11, event: { id: "new", sessionId: "s", type: "user.message", data: { messageId: "native", content: "Identical input" } } }]);
      assert.equal(outbox.entries.size, 1);
      assert.equal(outbox.project(target)[0].localStatus, undefined);
      assert.equal(outbox.project(target)[0].isUserMessage, true);
      assert.equal(outbox.project(target)[0].messageText, "Identical input");
    }
  });
  test(`${status} with an identity keeps the pending row until the exact native event arrives`, () => {
    const outbox = new Outbox();
    outbox.add(prompt("one"), session);
    outbox.update("one", status, { messageId: "mine" });
    assert.equal(outbox.project(session)[0].localStatus, undefined);
    outbox.reconcile([{ sequence: 1, event: { id: "another", sessionId: "s", type: "user.message", data: { content: "Identical input" } } }]);
    assert.equal(outbox.project(session).length, 1);
    outbox.reconcile([{ sequence: 2, event: { id: "mine", sessionId: "s", type: "user.message", data: { content: "Identical input" } } }]);
    assert.equal(outbox.project(session).length, 0);
  });
}

test("native-before-receipt without a receipt identity releases publication but keeps submitted input", () => {
  const outbox = new Outbox();
  outbox.add(prompt("one"), session, 10, "epoch");
  outbox.update("one", "queued");
  const native = { sequence: 11, event: { id: "native", sessionId: "s", type: "user.message", data: { messageId: "native" } } };
  outbox.reconcile([native]);
  assert.equal(outbox.awaitsReceipt(native, "epoch", session), true);
  outbox.update("one", "accepted");
  assert.equal(outbox.awaitsReceipt(native, "epoch", session), false);
  assert.equal(outbox.project(session)[0].localStatus, undefined);
  assert.equal(outbox.project(session)[0].isUserMessage, true);
  outbox.update("one", "accepted", { messageId: "native" });
  assert.equal(outbox.entries.size, 1);
  outbox.reconcile([native]);
  assert.equal(outbox.entries.size, 0);
});

test("idle compatibility receipts without identity retain visible messages until explicitly reconciled", () => {
  const outbox = new Outbox(), idle = { ...session, activity: "idle" };
  for (const status of ["accepted", "completed"]) {
    outbox.add(prompt(status), idle);
    outbox.update(status, status);
    assert.equal(outbox.entries.size, 1);
    assert.equal(outbox.project(idle)[0].localStatus, undefined);
    assert.equal(outbox.awaitingNative(idle), true);
    outbox.update(status, status, { messageId: `native-${status}` });
    outbox.reconcile([{ sequence: 42, event: {
      id: `native-${status}`, sessionId: "s", type: "user.message", data: { content: "Identical input" },
    } }]);
    assert.equal(outbox.entries.size, 0);
  }
});

test("outgoing messages belong to their submission window, not its scroll-follow flag or a scan cursor", () => {
  const outbox = new Outbox();
  outbox.add(prompt("one"), session, 100, "epoch", 80);
  assert.equal(outbox.project(session, { epoch: "epoch", newest: 80 }).length, 1);
  assert.equal(outbox.project(session, { epoch: "epoch", newest: 79 }).length, 0);
  assert.equal(outbox.project(session, { epoch: "rewritten", newest: 800 }).length, 0);
  assert.equal(outbox.project(session).length, 1);
  assert.equal(outbox.awaitingNative(session, { epoch: "epoch", newest: 80 }), true);
  assert.equal(outbox.awaitingNative(session, { epoch: "epoch", newest: 79 }), false);
  assert.equal(outbox.awaitingNative(session, { epoch: "rewritten", newest: 800 }), false);
  assert.equal(outbox.awaitingNative({ ...session, id: "other" }), false);
});

test("extension reconnection preserves a submitted message without retargeting its command", () => {
  const outbox = new Outbox(), original = { ...session, adapter: "extension" };
  const reconnected = { ...original, generation: "new-binding" };
  outbox.add(prompt("one"), original, 10, "epoch");
  const native = { sequence: 11, event: { id: "native", sessionId: "s", type: "user.message", data: { content: "Identical input" } } };
  assert.equal(outbox.project(reconnected)[0].event.generation, "g");
  assert.equal(outbox.entries.get("one").command.generation, "g");
  assert.equal(outbox.awaitingNative(reconnected), true);
  assert.equal(outbox.awaitsReceipt(native, "epoch", reconnected), true);
  assert.equal(outbox.canReadIdentity(native, "epoch", reconnected), true);
  assert.equal(outbox.canReadIdentity(native, "rewritten", reconnected), false);
  assert.deepEqual(outbox.project({ ...reconnected, id: "another-session" }), []);
  outbox.update("one", "accepted", { messageId: "native" });
  assert.equal(outbox.project(reconnected)[0].localStatus, undefined);
  outbox.reconcile([native]);
  assert.deepEqual(outbox.project(reconnected), []);
});

test("settled delivery_unknown transitions from confirming to unconfirmed and supports dismissal or late recovery", () => {
  const outbox = new Outbox();
  outbox.add(prompt("one"), session);
  assert.equal(outbox.dismiss("one"), false);
  outbox.update("one", "delivery_unknown", { error: "Machine disconnected before confirming delivery" });
  let entry = outbox.project(session)[0];
  assert.equal(entry.localDeliveryUnconfirmed, true);
  assert.equal(entry.localDeliveryState, "confirming");
  assert.equal(entry.localDeliveryError, "Machine disconnected before confirming delivery");

  outbox.settleUnconfirmed("one");
  entry = outbox.project(session)[0];
  assert.equal(entry.localDeliveryUnconfirmed, true);
  assert.equal(entry.localDeliveryState, "unconfirmed");
  // Repeated delivery_unknown receipt reads keep the settled state without flickering back.
  outbox.update("one", "delivery_unknown", { error: "Machine disconnected before confirming delivery" });
  assert.equal(outbox.project(session)[0].localDeliveryState, "unconfirmed");

  // A late accepted receipt still resolves and reconciles cleanly.
  outbox.update("one", "accepted", { messageId: "late-native" });
  assert.equal(outbox.project(session)[0].localDeliveryUnconfirmed, false);
  assert.equal(outbox.project(session)[0].localDeliveryState, undefined);
  assert.equal(outbox.dismiss("one"), false);
  outbox.reconcile([{ sequence: 12, event: { id: "late-native", sessionId: "s", type: "user.message", data: { messageId: "late-native" } } }]);
  assert.equal(outbox.entries.size, 0);

  // Explicit dismissal removes an unconfirmed local entry without touching other entries.
  outbox.add(prompt("two"), session);
  outbox.update("two", "delivery_unknown", { error: "Durable command claim was not confirmed before timeout" });
  outbox.settleUnconfirmed("two");
  assert.equal(outbox.dismiss("two"), true);
  assert.equal(outbox.entries.size, 0);
});
