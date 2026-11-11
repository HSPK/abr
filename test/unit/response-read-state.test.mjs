import test from "node:test";
import assert from "node:assert/strict";
import { markResponseRead, unreadResponse, MAX_READ_RESPONSES } from "../../web/src/domain/response-read-state.ts";

test("read receipts follow exact response identity, not heartbeat timestamps or bridge generations", () => {
  const read = new Map();
  const session = { id: "machine:extension:session", generation: "one", lastResponse: { id: "reply-1", completed: false } };
  assert.equal(unreadResponse(session, read), false);
  session.lastResponse.completed = true;
  assert.equal(unreadResponse(session, read), true);
  assert.equal(markResponseRead(session, read), true);
  assert.equal(unreadResponse({ ...session, generation: "two", updatedAt: new Date().toISOString() }, read), false);
  assert.equal(markResponseRead(session, read), false);
  assert.equal(unreadResponse({ ...session, id: "other-machine:extension:session" }, read), true);
  assert.equal(unreadResponse({ ...session, lastResponse: { id: "reply-2", completed: true } }, read), true);
  assert.equal(unreadResponse(session, new Map([...read])), false);
  read.clear();
  assert.equal(unreadResponse(session, read), true);
});

test("read receipt memory is bounded and retains recently opened responses", () => {
  const read = new Map();
  for (let index = 0; index <= MAX_READ_RESPONSES; index++) {
    markResponseRead({ id: String(index), lastResponse: { id: "reply", completed: true } }, read);
  }
  assert.equal(read.size, MAX_READ_RESPONSES);
  assert.equal(read.has("0"), false);
  assert.equal(read.get(String(MAX_READ_RESPONSES)), "reply");
});
