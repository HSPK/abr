import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { commandSchema } from "../protocol.js";
import { BridgeStore, commandFingerprint } from "../store.js";
import { imageInputError, MAX_IMAGE_BYTES } from "../../extensions/copilot/image-input.mjs";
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
  for (const attachments of [[], Array(5).fill(image), [{ ...image, mimeType: "image/svg+xml" }],
    [{ ...image, data: Buffer.alloc(MAX_IMAGE_BYTES + 1).toString("base64") }],
    [{ ...image, data: "not-an-image" }], [{ ...image, name: "../image.png" }], [{ type: "file", path: "/tmp/image.png" }]]) {
    assert.equal(commandSchema.safeParse({ ...prompt, attachments }).success, false);
  }
  assert.equal(commandSchema.safeParse(prompt).success, false);
  assert.equal(commandSchema.safeParse({ ...prompt, kind: "slash", text: "/help", attachments: [image] }).success, false);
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
