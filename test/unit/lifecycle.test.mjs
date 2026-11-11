import test from "node:test";
import assert from "node:assert/strict";
import { lifecycleEvent, projectTimeline } from "../../web/src/domain/model.ts";

const entry = (sequence, type, data = {}) => ({
  sequence, event: { id: `lifecycle-${sequence}`, sessionId: "s", generation: "g", type, data, timestamp: new Date(sequence * 1000).toISOString() },
});

test("new and legacy extension stops are distinct from actual Copilot shutdowns", () => {
  const detached = lifecycleEvent(entry(1, "bridge.detached", { reason: "extension_stop" }).event);
  const legacy = lifecycleEvent(entry(2, "session.shutdown", { shutdownType: "extension_stop" }).event);
  assert.deepEqual(legacy, detached);
  assert.equal(detached.label, "Extension disconnected");
  assert.equal(detached.quiet, true);
  assert.match(detached.detail, /Copilot may still be running/);
  assert.equal(lifecycleEvent(entry(3, "session.shutdown", { shutdownType: "routine" }).event).label, "Copilot session ended");
});

test("routine lifecycle records leave chat without losing turn completion or modifying history", () => {
  const entries = [
    entry(1, "user.message", { content: "Request" }),
    entry(2, "assistant.message", { content: "Finished" }),
    entry(3, "session.idle"),
    entry(4, "session.title_changed", { title: "New title" }),
    entry(5, "session.model_change", { newModel: "next-model" }),
    entry(6, "session.shutdown", { shutdownType: "extension_stop" }),
    entry(7, "bridge.detached", { reason: "extension_stop" }),
    entry(8, "session.shutdown", { shutdownType: "routine" }),
  ];
  const rows = projectTimeline(entries);
  assert.deepEqual(rows.map((item) => item.sequence), [1, 2]);
  assert.equal(rows[1].messagePhase, "response");
  assert.equal(entries.length, 8);
  assert.equal(entries[5].event.type, "session.shutdown");
});

test("errors remain visible while pending actions belong to their dedicated panel", () => {
  const rows = projectTimeline([
    entry(1, "session.shutdown", { shutdownType: "error", errorReason: "Failed to continue" }),
    entry(2, "session.error", { message: "Known failure" }),
    entry(3, "permission.requested", { requestId: "p" }),
    entry(4, "user_input.requested", { requestId: "i" }),
    entry(5, "session.shutdown", { agentId: "child", shutdownType: "error" }),
  ]);
  assert.deepEqual(rows.map(item => item.sequence), [1, 2, 5]);
  assert.equal(lifecycleEvent(rows[0].event).label, "Copilot session ended unexpectedly");
  assert.equal(lifecycleEvent(rows[0].event).quiet, false);
  assert.equal(lifecycleEvent(rows[2].event).label, "Subagent ended unexpectedly");
});
