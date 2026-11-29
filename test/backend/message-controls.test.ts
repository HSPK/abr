import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { dispatchMessageControl, readMessageControls, messageControlIdentity } from "../../extensions/copilot/message-controls.mjs";
import { projectInspection } from "../../extensions/copilot/session-inspection.mjs";
import { modelContextOptions } from "../../extensions/copilot/input.mjs";
import type { JoinedSession } from "../../extensions/copilot/runtime.mjs";
import { commandSchema, type Command } from "../../dist/protocol.js";
import { commandFingerprint, commandMetadata } from "../../dist/storage/store.js";
import { responseAfterEvent } from "../../dist/sessions/session-response.js";

type MessageCommand = Extract<Command, { kind: "message" }>;
function fixture() {
  const items = [{ id: "queue-1", kind: "message", displayText: "Original text", messageId: "native-message" }];
  const calls: unknown[] = [];
  let busy = false, cursor = "native-tail", outcome = "success";
  const session: JoinedSession = {
    sessionId: "session", on: () => () => {}, send: async () => { assert.fail("Must never send"); }, abort: async () => { assert.fail("Must not abort"); },
    rpc: {
      queue: { pendingItems: async () => ({ items, steeringMessages: [] }),
        updateText: async input => { calls.push(input); return { updated: true }; },
        removeAt: async input => { calls.push(input); return { removed: true }; } },
      eventLog: { tail: async () => ({ cursor }) },
      metadata: { isProcessing: async () => ({ processing: busy }) },
      history: { rewind: async input => { calls.push(input); return { outcome }; } },
    },
  };
  const snapshot = async () => {
    const value = projectInspection("messages", await readMessageControls(session));
    if (value.kind !== "messages") throw new Error("Missing message controls");
    return value;
  };
  const command = (action: MessageCommand["action"], expected: string): MessageCommand => ({
    id: randomUUID(), sessionId: "session", generation: "g1", kind: "message", action, targetId: "queue-1", expected,
    ...(action === "edit" ? { text: "Revised text" } : {}),
  });
  return { session, calls, items, snapshot, command,
    setBusy: (value: boolean) => { busy = value; }, setCursor: (value: string) => { cursor = value; },
    setOutcome: (value: string) => { outcome = value; } };
}
test("native queue edits and withdrawal target exact stable IDs and never dispatch prompts", async () => {
  const f = fixture(), snapshot = await f.snapshot();
  for (const action of ["edit", "withdraw"] as const) {
    const result = await dispatchMessageControl(f.session, f.command(action, snapshot.rows[0]!.fingerprint), new AbortController().signal, () => true);
    assert.equal(result.status, "completed");
  }
  assert.deepEqual(f.calls, [{ id: "queue-1", prompt: "Revised text", displayPrompt: "Revised text" }, { id: "queue-1" }]);
  f.items[0]!.displayText = "Edited elsewhere";
  const rejected = await dispatchMessageControl(f.session, f.command("withdraw", snapshot.rows[0]!.fingerprint), new AbortController().signal, () => true);
  assert.equal(rejected.status, "rejected");
  assert.equal(f.calls.length, 2);
});
test("rewind is conversation-only, checks the native tail and idle state, and reports ambiguous outcomes", async () => {
  const f = fixture(); f.items.length = 0;
  const snapshot = await f.snapshot();
  const command = f.command("rewind", snapshot.historyVersion!);
  f.setBusy(true);
  assert.equal((await dispatchMessageControl(f.session, command, new AbortController().signal, () => true)).status, "rejected");
  f.setBusy(false); f.setCursor("changed");
  assert.equal((await dispatchMessageControl(f.session, command, new AbortController().signal, () => true)).status, "rejected");
  assert.equal(f.calls.length, 0);
  f.setCursor("native-tail");
  assert.equal((await dispatchMessageControl(f.session, command, new AbortController().signal, () => true)).status, "completed");
  assert.deepEqual(f.calls, [{ eventId: "queue-1", mode: "conversation" }]);
  f.setOutcome("truncation-failed");
  assert.equal((await dispatchMessageControl(f.session, command, new AbortController().signal, () => true)).status, "delivery_unknown");
});
test("timed-out preflight cannot execute a late mutation", async () => {
  const f = fixture(), snapshot = await f.snapshot(), controller = new AbortController();
  let release!: () => void;
  f.session.rpc!.queue!.pendingItems = async () => {
    await new Promise<void>(resolve => { release = resolve; });
    return { items: f.items };
  };
  const pending = dispatchMessageControl(f.session, f.command("edit", snapshot.rows[0]!.fingerprint), controller.signal, () => true);
  controller.abort(); release();
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(f.calls.length, 0);
});
test("queue previews are bounded and redacted; receipts retain fingerprints rather than edited bodies", async () => {
  const source = { items: Array.from({ length: 60 }, (_, id) => ({ id: String(id), kind: "message", displayText: "secret-value " + "x".repeat(9000) })) };
  const snapshot = projectInspection("messages", source, ["secret-value"]);
  assert.equal(snapshot.kind, "messages");
  assert.ok(Buffer.byteLength(JSON.stringify(snapshot)) < 96 * 1024);
  assert.doesNotMatch(JSON.stringify(snapshot), /secret-value/);
  if (snapshot.kind !== "messages") return;
  assert.ok(snapshot.truncated);
  assert.ok(snapshot.rows.every(row => !row.editable));
  const f = fixture(), command = f.command("edit", (await f.snapshot()).rows[0]!.fingerprint);
  assert.notEqual(commandFingerprint(command), commandFingerprint({ ...command, targetId: "other" }));
  assert.notEqual(commandFingerprint(command), commandFingerprint({ ...command, text: "other" }));
  assert.deepEqual(messageControlIdentity(command), ["edit", "queue-1", command.expected, "Revised text"]);
  assert.equal("text" in commandMetadata(command), false);
  assert.equal(commandSchema.safeParse({ ...command, action: "rewind" }).success, false);
});

test("queue previews never expose a known credential crossing the visible text boundary", () => {
  const secret = "CREDENTIAL-" + "s".repeat(2048);
  const snapshot = projectInspection("messages", { items: [
    { id: "long-credential", kind: "message", displayText: "x".repeat(8188) + secret + "tail" },
  ] }, [secret]);
  assert.ok(snapshot.kind === "messages");
  assert.equal(snapshot.rows.length, 1);
  assert.equal(snapshot.rows[0]?.editable, false);
  assert.equal(snapshot.rows[0]?.text.slice(8188), "[red");
});

test("queue preview row limits preserve the exact encoded byte boundary", () => {
  for (const size of [80 * 1024 - 1, 80 * 1024, 80 * 1024 + 1]) {
    const items = Array.from({ length: 32 }, (_, id) => ({ id: String(id), kind: "message", displayText: id === 31 ? "" : "a".repeat(2300) }));
    const original = projectInspection("messages", { items });
    assert.equal(original.rows.length, 32);
    const padding = size - Buffer.byteLength(JSON.stringify(original.rows));
    assert.ok(padding >= 0 && padding <= 8192);
    items[31]!.displayText = "a".repeat(padding);
    const snapshot = projectInspection("messages", { items });
    assert.equal(snapshot.rows.length, size > 80 * 1024 ? 31 : 32);
    assert.equal(snapshot.truncated, size > 80 * 1024);
    assert.ok(Buffer.byteLength(JSON.stringify(snapshot.rows)) <= 80 * 1024);
  }
});

test("queue truncation preserves UTF-8, escaping, fingerprints and invalid-entry errors", () => {
  const items = Array.from({ length: 32 }, (_, id) => ({ id: String(id), kind: "message", displayText: '界\n"\\'.repeat(1500) }));
  const rows = items.flatMap(item => {
    const snapshot = projectInspection("messages", { items: [item] });
    if (snapshot.kind !== "messages") assert.fail("Expected message preview");
    return snapshot.rows;
  });
  while (Buffer.byteLength(JSON.stringify(rows)) > 80 * 1024) rows.pop();
  const snapshot = projectInspection("messages", { items });
  assert.deepEqual(snapshot.rows, rows);
  assert.equal(snapshot.total, items.length);
  assert.equal(snapshot.truncated, true);
  items[31]!.id = "";
  assert.throws(() => projectInspection("messages", { items }), /Invalid native queue entry/);
});

test("native rewind clears a removed lastResponse without manufacturing completion", () => {
  assert.equal(responseAfterEvent({ id: "removed", completed: true }, {
    id: "rewind", sessionId: "session", generation: "g1", timestamp: new Date().toISOString(),
    type: "session.snapshot_rewind", data: {},
  }), undefined);
});
test("numeric context capacities come from prompt budgets plus the advertised output limit", () => {
  assert.deepEqual(modelContextOptions({ supportedContextTiers: ["default", "long_context"],
    capabilities: { limits: { max_output_tokens: 64000 } },
    billing: { tokenPrices: { maxPromptTokens: 136000, longContext: { maxPromptTokens: 936000 } } },
  }).contextTiers, [
    { id: "default", maxPromptTokens: 136000, contextWindowTokens: 200000 },
    { id: "long_context", maxPromptTokens: 936000, contextWindowTokens: 1000000 },
  ]);
  assert.equal(modelContextOptions({ id: "model-1m" }).contextTiers, undefined);
  for (const tokenPrices of [
    { contextMax: 192000, longContext: { contextMax: 936000 } },
    { default: { max_prompt_tokens: 192000 }, long_context: { max_prompt_tokens: 936000 } },
  ]) {
    assert.deepEqual(modelContextOptions({ capabilities: { limits: { max_output_tokens: 64000 } },
      billing: { token_prices: tokenPrices },
    }).contextTiers, [
      { id: "default", maxPromptTokens: 192000, contextWindowTokens: 256000 },
      { id: "long_context", maxPromptTokens: 936000, contextWindowTokens: 1000000 },
    ]);
  }
});
