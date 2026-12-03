import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createSpaceTools } from "../../extensions/copilot/space-tools.mjs";

test("Space tools discard replies after disconnect and never replay uncertain writes", async () => {
  const tools = createSpaceTools();
  const handoffId = randomUUID(), args = { handoffId, requestId: randomUUID(), baseRevision: 2,
    operations: [{ type: "update", id: randomUUID(), patch: { title: "Done" } }] };
  const sent = [];
  const invocation = { sessionId: "sdk-native-id" };
  const binding = { generation: randomUUID(), sessionId: "owning-machine:extension:sdk-native-id",
    nativeSessionId: invocation.sessionId, send(frame) { sent.push(frame); return true; } };
  const apply = tools.tools[1].handler;
  assert.equal((await apply(args, invocation)).resultType, "failure");
  tools.bind(binding);
  assert.equal((await apply(args, { ...invocation, agentId: "child" })).resultType, "failure");
  assert.equal((await apply(args, { ...invocation, signal: AbortSignal.abort() })).resultType, "failure");
  assert.equal((await apply({ ...args, sessionId: "different" }, invocation)).resultType, "failure");
  assert.equal((await apply({ ...args, operations: [{ type: "remove", id: randomUUID() }] }, invocation)).resultType, "failure");
  assert.equal((await apply({ ...args, operations: [{ type: "update", id: randomUUID(), patch: { decisionAnswer: "Yes" } }] }, invocation)).resultType, "failure");
  assert.equal(sent.length, 0);
  const pending = apply(args, invocation);
  assert.equal(sent.length, 1);
  const frame = sent[0];
  assert.equal(frame.sessionId, binding.sessionId);
  assert.equal(frame.generation, binding.generation);
  tools.receive({ ...frame, generation: randomUUID(), ok: true, text: "wrong-generation" });
  tools.disconnect();
  tools.bind(binding);
  tools.receive({ ...frame, ok: true, text: "late reply" });
  assert.match((await pending).textResultForLlm, /No automatic retry/);
  assert.equal(sent.length, 1);
});
