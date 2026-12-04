import test from "node:test";
import assert from "node:assert/strict";
import { unreadResponse } from "../../web/src/domain/response-read-state.ts";

test("read receipts follow exact response identity, not heartbeat timestamps or bridge generations", () => {
  const read = { responseId: null, manualUnread: false };
  const session = { id: "machine:extension:session", generation: "one", lastResponse: { id: "reply-1", completed: false } };
  assert.equal(unreadResponse(session, read), false);
  session.lastResponse.completed = true;
  assert.equal(unreadResponse(session, read), true);
  read.responseId = session.lastResponse.id;
  assert.equal(unreadResponse({ ...session, generation: "two", updatedAt: new Date().toISOString() }, read), false);
  assert.equal(unreadResponse({ ...session, lastResponse: { id: "reply-2", completed: true } }, read), true);
  assert.equal(unreadResponse(session, { ...read, manualUnread: true }), true);
  assert.equal(unreadResponse({ ...session, lastResponse: undefined }, { ...read, manualUnread: true }), true);
});
