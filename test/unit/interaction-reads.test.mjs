import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { createInteractionReads } from "../../extensions/copilot/interaction-reads.mjs";

test("pending reads coalesce and timed-out work cannot accumulate abandoned SDK calls", async () => {
  let finish, calls = 0;
  const work = new Promise(resolve => { finish = resolve; });
  const reader = createInteractionReads(() => { calls++; return work; }, { timeoutMs: 10 });
  const replies = [];
  const frame = requestId => ({ requestId, sessionId: "session", generation: "generation" });
  reader.read(frame("one"), result => replies.push(result));
  reader.read(frame("two"), result => replies.push(result));
  await delay(30);
  assert.equal(calls, 1);
  assert.deepEqual(replies.map(result => result.httpStatus), [504, 504]);
  reader.read(frame("three"), result => replies.push(result));
  assert.equal(replies.at(-1).httpStatus, 504);
  assert.equal(calls, 1);
  finish({ requests: [], incomplete: false });
  await delay(0);
  reader.read(frame("four"), result => replies.push(result));
  await delay(0);
  assert.equal(calls, 2);
  assert.equal(replies.at(-1).status, "ok");
  reader.close();
  reader.read(frame("five"), result => replies.push(result));
  assert.equal(replies.at(-1).httpStatus, 409);
});
