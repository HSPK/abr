import test from "node:test";
import assert from "node:assert/strict";
import { pendingCommand, pendingInputBytes, modelChangePending } from "../../web/src/app/runtime-state.ts";

const prompt = (id, text = "中文\n\"quoted\"") => ({ id, sessionId: "session", generation: "generation", kind: "prompt", text });
const size = command => JSON.stringify(command).length * 2;

test("pending payload accounting preserves escaped Unicode sizes, replacements and receipt cleanup", () => {
  const pending = new Map();
  const first = pendingCommand(prompt("first"));
  const second = pendingCommand(prompt("second", "Other input"));
  second.status = "queued";
  pending.set("first", first).set("second", second);
  const next = pendingCommand(prompt("next"));
  assert.equal(pendingInputBytes(pending, next), size(first.command) + size(second.command) + size(next.command));
  first.status = "delivery_unknown";
  assert.equal(pendingInputBytes(pending, next), size(first.command) + size(second.command) + size(next.command));
  const replacement = pendingCommand(prompt("first", "Replacement"));
  pending.set("first", replacement);
  assert.equal(pendingInputBytes(pending, next), size(replacement.command) + size(second.command) + size(next.command));
  assert.equal(pending.delete("missing"), false);
  pending.delete("second");
  assert.equal(pendingInputBytes(pending, next), size(replacement.command) + size(next.command));
  pending.clear();
  assert.equal(pendingInputBytes(pending, next), size(next.command));
  pending.set("first", first);
  assert.equal(pendingInputBytes(pending, next), size(first.command) + size(next.command));
});

test("budget reads do not reserialize or allow mutation of already submitted image payloads", () => {
  const pending = new Map();
  let reads = 0;
  const command = { ...prompt("image"), get text() { reads++; return "Image prompt"; },
    attachments: [{ data: "x".repeat(1024), mimeType: "image/png", name: "image.png" }] };
  const record = pendingCommand(command);
  pending.set(command.id, record);
  const measured = reads, bytes = record.inputBytes;
  for (let index = 0; index < 100; index++) pendingInputBytes(pending, pendingCommand(prompt(`next-${index}`)));
  assert.equal(reads, measured);
  assert.throws(() => { command.attachments[0].data = "Changed"; }, TypeError);
  assert.throws(() => command.attachments.push({ data: "", mimeType: "image/png" }), TypeError);
  assert.throws(() => { command.generation = "Changed"; }, TypeError);
  record.status = "accepted";
  assert.equal(record.inputBytes, bytes);
});

test("model-change blocking remains exact-generation-bound and ignores settled receipts", () => {
  const pendingCommands = new Map(), state = { pendingCommands };
  const target = { id: "session", generation: "generation" };
  const record = pendingCommand({ ...prompt("model"), kind: "slash", text: "/model fixture" }, { preserveDraft: true });
  pendingCommands.set(record.command.id, record);
  assert.equal(modelChangePending(state, target), true);
  assert.equal(modelChangePending(state, { ...target, generation: "other" }), false);
  assert.equal(modelChangePending(state, null), false);
  record.status = "delivery_unknown";
  assert.equal(modelChangePending(state, target), false);
  record.status = "queued";
  assert.equal(modelChangePending(state, target), true);
  record.status = "completed";
  assert.equal(modelChangePending(state, target), false);
});
