import test from "node:test";
import assert from "node:assert/strict";
import { responseAfterEvent } from "../../dist/sessions/session-response.js";
import type { BridgeEvent } from "../../dist/protocol.js";

const event = (type: string, data: BridgeEvent["data"] = {}): BridgeEvent => ({
  id: "bridge-event", sessionId: "session", generation: "generation",
  timestamp: "2026-11-06T00:00:00.000Z", type, data,
});

test("completion metadata requires an observed public root reply followed by non-aborted idle", () => {
  assert.equal(responseAfterEvent(undefined, event("session.idle")), undefined);
  const pending = responseAfterEvent(undefined, event("assistant.message", { nativeEventId: "native-response" }));
  assert.deepEqual(pending, { id: "native-response", completed: false });
  assert.equal(responseAfterEvent(pending, event("tool.execution_complete")), pending);
  const completed = responseAfterEvent(pending, event("session.idle"));
  assert.deepEqual(completed, { id: "native-response", completed: true });
  assert.equal(responseAfterEvent(completed, event("session.idle")), completed);
  assert.equal(responseAfterEvent(completed, event("assistant.message", { nativeEventId: "native-response" })), completed);
  assert.deepEqual(responseAfterEvent(pending, event("session.idle", { aborted: true })), pending);
  assert.equal(responseAfterEvent(completed, event("user.message")), undefined);
});

test("child activity and private messages cannot create or complete root unread metadata", () => {
  const pending = { id: "root-response", completed: false };
  for (const data of [{ agentId: "child" }, { parentToolCallId: "child-launch" }]) {
    assert.equal(responseAfterEvent(pending, event("session.idle", data)), pending);
    assert.equal(responseAfterEvent(pending, event("assistant.message", data)), pending);
    assert.equal(responseAfterEvent(pending, event("user.message", data)), pending);
  }
  for (const phase of ["analysis", "thinking", "reasoning"]) {
    assert.equal(responseAfterEvent(pending, event("assistant.message", { phase })), pending);
  }
});
