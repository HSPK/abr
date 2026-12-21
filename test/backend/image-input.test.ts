import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { commandSchema } from "../../dist/protocol.js";
import { BridgeStore, commandFingerprint } from "../../dist/storage/store.js";
import { binaryBytes, imageInputError, MAX_IMAGE_BYTES } from "../../extensions/copilot/image-input.mjs";
import { validateInput } from "../../extensions/copilot/input.mjs";

const image = { mimeType: "image/png" as const, name: "test.png",
  data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aA1sAAAAASUVORK5CYII=" };
const prompt = { id: randomUUID(), sessionId: "machine:extension:session", generation: "one", kind: "prompt" as const, text: "" };

test("image-only input is bounded and requires advertised image capability", () => {
  const command = commandSchema.parse({ ...prompt, attachments: [image] });
  assert.equal(command.kind, "prompt");
  if (command.kind !== "prompt") throw new Error("Expected prompt");
  assert.equal(imageInputError(command.attachments), undefined);
  const capabilities = { modes: ["immediate" as const], defaultMode: "immediate" as const, slashCommands: [] };
  assert.throws(() => validateInput(command, capabilities), /supported prompt/);
  assert.doesNotThrow(() => validateInput(command, { ...capabilities, images: true }));
  for (const attachments of [[], Array(11).fill(image), [{ ...image, mimeType: "image/svg+xml" }],
    [{ ...image, data: Buffer.alloc(MAX_IMAGE_BYTES + 1).toString("base64") }],
    [{ ...image, data: "not-an-image" }], [{ ...image, name: "../image.png" }], [{ type: "file", path: "/tmp/image.png" }]]) {
    assert.equal(commandSchema.safeParse({ ...prompt, attachments }).success, false);
  }
  assert.equal(commandSchema.safeParse(prompt).success, false);
  assert.equal(commandSchema.safeParse({ ...prompt, kind: "slash", text: "/help", attachments: [image] }).success, false);
});

test("binary copies preserve every byte value and empty preview assets", () => {
  const bytes = Buffer.alloc(256);
  for (let index = 0; index < bytes.length; index++) bytes[index] = index;
  assert.deepEqual(Buffer.from(binaryBytes(bytes.toString("latin1"))), bytes);
  assert.equal(binaryBytes("").length, 0);
});

test("image validation copies dense binary bytes without generic per-byte callbacks", context => {
  const bytes = Buffer.alloc(64 * 1024);
  for (let index = 0; index < bytes.length; index++) bytes[index] = index % 256;
  Buffer.from(image.data, "base64").subarray(0, 24).copy(bytes);
  const from = context.mock.method(Uint8Array, "from");
  assert.equal(imageInputError([{ ...image, data: bytes.toString("base64") }]), undefined);
  assert.equal(from.mock.callCount(), 0, "Validated binary strings must not use a generic mapped conversion");
});

test("image identity survives settlement without retaining image bodies", () => {
  const store = new BridgeStore(":memory:", { history: false });
  try {
    const command = commandSchema.parse({ ...prompt, attachments: [image] });
    const changed = commandSchema.parse({ ...command, attachments: [{ ...image, name: "other.png" }] });
    assert.notEqual(commandFingerprint(command), commandFingerprint(changed));
    store.addCommand(command, { commandId: command.id, sessionId: command.sessionId, generation: command.generation, status: "queued" });
    assert.ok(store.pendingPayloadBytes() > image.data.length);
    store.setResult({ commandId: command.id, sessionId: command.sessionId, generation: command.generation, status: "accepted" });
    assert.equal(store.pendingPayloadBytes(), 0);
    assert.equal(JSON.stringify(store.command(command.id)).includes(image.data), false);
    assert.equal(store.command(command.id)?.fingerprint, commandFingerprint(command));
  } finally { store.close(); }
});

test("receipt updates retain queued input without parsing it and release bytes only on settlement", t => {
  const store = new BridgeStore(":memory:", { history: false });
  try {
    const command = commandSchema.parse({ ...prompt, text: "Fixture \u4f60\u597d", mode: "auto", attachments: [image] });
    const receipt = { commandId: command.id, sessionId: command.sessionId, generation: command.generation,
      status: "queued" as const, mode: "immediate" as const };
    store.addCommand(command, receipt);
    const bytes = Buffer.byteLength(JSON.stringify(command));
    const parse = t.mock.method(JSON, "parse");
    store.setResult({ ...receipt, error: "Waiting for confirmation" });
    assert.equal(parse.mock.calls.some(call => String(call.arguments[0]).includes(image.data)), false);
    assert.equal(store.pendingPayloadBytes(), bytes);
    assert.deepEqual(store.command(command.id)?.pendingCommand, command);
    const metadata = store.commandReceipt(command.id)?.command;
    assert.ok(metadata?.kind === "prompt");
    assert.equal(metadata.mode, "auto");
    parse.mock.resetCalls();
    store.setResult({ ...receipt, status: "accepted" });
    assert.equal(parse.mock.calls.some(call => String(call.arguments[0]).includes(image.data)), false);
    assert.equal(store.pendingPayloadBytes(), 0);
    assert.equal(store.command(command.id)?.pendingCommand, undefined);
    assert.equal(store.command(command.id)?.fingerprint, commandFingerprint(command));
  } finally { store.close(); }
});
