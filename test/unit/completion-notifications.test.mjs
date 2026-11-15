import test from "node:test";
import assert from "node:assert/strict";
import { CompletionTracker } from "../../web/src/domain/completion-notifications.ts";

const session = (activity, extra = {}) => ({ id: "session", generation: "one", connected: true, activity,
  updatedAt: "2026-11-11T18:00:00.000Z", ...extra });
const watch = { session: { name: "", tags: [], revision: 1, notifyWhenFinish: true } };

test("continuous watches emit once per confirmed running-to-idle transition, never on initial or repeated idle", () => {
  const tracker = new CompletionTracker();
  assert.deepEqual(tracker.observe([session("idle")], watch), []);
  assert.deepEqual(tracker.observe([session("running")], watch), []);
  assert.deepEqual(tracker.observe([session("waiting")], watch), []);
  const first = tracker.observe([session("idle")], watch);
  assert.equal(first.length, 1); assert.equal(first[0].sessionId, "session");
  assert.deepEqual(tracker.observe([session("idle", { updatedAt: "2026-11-11T18:00:01.000Z" })], watch), []);
  tracker.observe([session("running")], watch);
  const second = tracker.observe([session("idle", { updatedAt: "2026-11-11T18:01:00.000Z" })], watch);
  assert.equal(second.length, 1); assert.notEqual(second[0].key, first[0].key);
});
test("offline, unknown, generation changes, disabled watches and reconnects never report completion", () => {
  for (const change of [{ connected: false }, { generation: "two" }, { activity: "unknown" }, { activity: "waiting_input" }, { pendingInteractions: 1 }]) {
    const tracker = new CompletionTracker(); tracker.observe([session("running")], watch);
    assert.deepEqual(tracker.observe([session("idle", change)], watch), []);
  }
  const tracker = new CompletionTracker();
  tracker.observe([session("running")], watch); tracker.clear();
  assert.deepEqual(tracker.observe([session("idle")], watch), []);
  tracker.observe([session("running")], watch);
  assert.deepEqual(tracker.observe([session("idle")], {}), []);
});
