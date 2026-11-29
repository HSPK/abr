import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocketServer } from "ws";
import { eventData } from "../../extensions/copilot/event-data.mjs";
import { startBridge } from "../../extensions/copilot/runtime.mjs";
import { initialize, setToolDetailCapture } from "../../dist/shared/config.js";

async function until(read, ready = Boolean) {
  for (let attempt = 0; attempt < 300; attempt++) {
    const value = read();
    if (ready(value)) return value;
    await delay(10);
  }
  throw new Error("Fixture did not become ready");
}

async function fixture(context, options = {}) {
  const home = await mkdtemp(join(process.cwd(), ".abr-runtime-native-"));
  const config = await initialize(home);
  await setToolDetailCapture(true, home);
  const frames = [];
  const sockets = [];
  const bridges = [];
  const listeners = new Set();
  const prompts = [];
  let acknowledge = true;
  let failure = false;
  const session = {
    sessionId: randomUUID(),
    on(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    async send(input) {
      prompts.push(input);
      if (failure) throw new Error(`SDK echoed private prompt: ${input.prompt}`);
      return randomUUID();
    },
    async abort() {},
    rpc: {
      metadata: { snapshot: async () => ({ sessionId: session.sessionId, workingDirectory: process.cwd(), initialName: "Fixture" }) },
      gitHubAuth: { getStatus: async () => ({ isAuthenticated: true, login: "fixture-user" }) },
      model: { getCurrent: async () => ({ modelId: "fixture-model" }), list: async () => ({ list: [] }) },
    },
  };
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  config.daemon.port = server.address().port;
  await writeFile(join(home, "config.json"), JSON.stringify(config), { mode: 0o600 });
  server.on("connection", (socket) => {
    sockets.push(socket);
    socket.on("message", (raw) => {
      const frame = JSON.parse(raw.toString());
      frames.push(frame);
      if (frame.type === "register") socket.send(JSON.stringify({ type: "registered", sessionId: `${config.machineId}:extension:${session.sessionId}` }));
      if (frame.type === "event" && acknowledge) socket.send(JSON.stringify({ type: "ack", eventId: frame.event.id }));
      if (frame.type === "heartbeat") socket.send(JSON.stringify({ type: "heartbeat" }));
    });
  });
  context.after(async () => {
    for (const bridge of bridges) await bridge.stop();
    for (const socket of sockets) socket.terminate();
    await new Promise((resolve) => server.close(resolve));
    await rm(home, { recursive: true, force: true });
  });
  const start = async () => {
    const previous = frames.filter((frame) => frame.type === "session-metadata").length;
    const bridge = await startBridge({
      home, session, log() {}, reconnectMinMs: 10, reconnectMaxMs: 20,
      heartbeatMs: 100, shutdownGraceMs: 0, ...options,
    });
    bridges.push(bridge);
    await until(() => frames.filter((frame) => frame.type === "session-metadata").length > previous);
    return bridge;
  };
  const emit = (type, data, agentId) => {
    const event = { id: randomUUID(), timestamp: new Date().toISOString(), type, data, ...(agentId ? { agentId } : {}) };
    for (const listener of listeners) listener(event);
  };
  return {
    home, session, prompts, frames, sockets, start, emit,
    events: () => frames.filter((frame) => frame.type === "event").map((frame) => frame.event),
    setAcknowledge(value) { acknowledge = value; },
    setFailure(value) { failure = value; },
    send(command) { sockets.at(-1).send(JSON.stringify({ type: "command", command })); },
    results: (id) => frames.filter((frame) => frame.type === "result" && frame.result.commandId === id).map((frame) => frame.result),
    command: (bridge, text) => ({ id: randomUUID(), sessionId: `${config.machineId}:extension:${session.sessionId}`, generation: bridge.generation, kind: "prompt", text }),
  };
}

test("shared native/producer normalization has a strict metadata-only projection", () => {
  const cases = [
    ["assistant.message", { content: "forbidden-reply", messageId: "m1", model: "model" }],
    ["user.message", { content: "forbidden-prompt", transformedContent: "forbidden-wrapper", attachments: ["forbidden-path"] }],
    ["tool.execution_start", { toolCallId: "call", toolName: "view", arguments: "forbidden-arguments" }],
    ["tool.execution_complete", { toolCallId: "call", result: { content: "forbidden-output" }, error: { message: "forbidden-error" } }],
    ["subagent.failed", { toolCallId: "call", error: "forbidden-child-error" }],
    ["session.error", { errorType: "fixture", message: "forbidden-error-message" }],
    ["session.shutdown", { shutdownType: "exit", errorReason: "forbidden-error-reason" }],
  ];
  for (const [type, data] of cases) {
    const projected = eventData({ type, data }, [], true);
    assert.ok(projected);
    assert.doesNotMatch(JSON.stringify(projected), /forbidden-/);
    for (const field of ["content", "arguments", "output", "error", "message", "result", "errorReason"]) assert.equal(projected[field], undefined);
  }
  assert.equal(eventData({ type: "assistant.message", data: { phase: "analysis", content: "private" } }, [], true), undefined);
  assert.equal(eventData({ type: "user.message", data: { source: "skill-fixture", content: "private" } }, [], true), undefined);
  assert.equal(eventData({ type: "assistant.message", data: { content: "Public native body" } }).content, "Public native body");
});

test("producer sends only activity/metadata hints even with tool detail capture enabled", async (context) => {
  const f = await fixture(context);
  const bridge = await f.start();
  f.emit("user.message", { content: "forbidden-user-body" });
  f.emit("subagent.started", { toolCallId: "launch", agentName: "worker", agentDisplayName: "Fixture reviewer", model: "child-model" }, "child");
  f.emit("assistant.message", { content: "forbidden-assistant-body" }, "child");
  f.emit("tool.execution_start", { toolCallId: "call", toolName: "view", arguments: { content: "forbidden-tool-arguments" } }, "child");
  f.emit("tool.execution_complete", { toolCallId: "call", success: false, result: { detailedContent: "forbidden-tool-output" }, error: "forbidden-tool-error" }, "child");
  f.emit("session.title_changed", { title: "Changed root title" });
  f.emit("session.model_change", { newModel: "changed-root-model" });
  const hints = await until(f.events, (value) => value.length === 7);
  assert.doesNotMatch(JSON.stringify(hints), /forbidden-/);
  assert.equal(hints.find((item) => item.type === "assistant.message").data.agentDisplayName, "Fixture reviewer");
  assert.equal(hints.find((item) => item.type === "tool.execution_complete").data.toolName, "view");
  assert.equal(bridge.registration.activity, "running");
  assert.equal(bridge.registration.title, "Changed root title");
  assert.equal(bridge.registration.model, "changed-root-model");
  assert.equal(f.frames.at(-1).type, "event");
  assert.ok(f.frames.some((frame) => frame.type === "session-metadata" && frame.metadata.model === "changed-root-model"));
  const paths = await readdir(f.home);
  assert.ok(!paths.some((path) => /events|history|index/.test(path)));
});

test("hint reconnect replay and overflow do not require journal bodies or imply durable native history", async (context) => {
  const f = await fixture(context, { maxPendingEvents: 2 });
  await f.start();
  f.setAcknowledge(false);
  for (let index = 0; index < 5; index++) f.emit("assistant.message", { content: `forbidden-${index}` });
  const first = await until(f.events, (value) => value.length === 2);
  f.sockets.at(-1).terminate();
  await until(() => f.sockets.length === 2);
  const replay = await until(f.events, (value) => value.length >= 4);
  assert.deepEqual(replay.slice(0, 2).map((item) => item.id), replay.slice(2, 4).map((item) => item.id));
  f.setAcknowledge(true);
  f.sockets.at(-1).send(JSON.stringify({ type: "ack", eventId: first[0].id }));
  const overflow = await until(() => f.events().find((item) => item.data.errorType === "abr.event_overflow"));
  assert.equal(overflow.data.droppedEvents, 3);
  assert.doesNotMatch(JSON.stringify(f.events()), /forbidden-|durabl|events were lost/);
});

test("command receipts retain idempotency across reconnect and restart without persisting prompts or SDK echoes", async (context) => {
  const f = await fixture(context);
  let bridge = await f.start();
  const command = f.command(bridge, "forbidden-private-prompt");
  f.send(command);
  await until(() => f.results(command.id).length === 1);
  f.send(command);
  await until(() => f.results(command.id).length === 2);
  assert.equal(f.prompts.length, 1);
  await bridge.stop();
  bridge = await f.start();
  f.send({ ...command, generation: bridge.generation });
  await until(() => f.results(command.id).length === 3);
  assert.equal(f.prompts.length, 1);
  f.send({ ...command, generation: bridge.generation, text: "conflicting input" });
  await until(() => f.results(command.id).length === 4);
  assert.equal(f.results(command.id).at(-1).status, "rejected");
  f.setFailure(true);
  const failed = f.command(bridge, "forbidden-SDK-echo");
  f.send(failed);
  await until(() => f.results(failed.id).length === 1);
  assert.equal(f.results(failed.id)[0].status, "delivery_unknown");
  const receiptDirectory = join(f.home, "copilot-commands", createHash("sha256").update(f.session.sessionId).digest("hex"));
  for (const id of [command.id, failed.id]) {
    const raw = await readFile(join(receiptDirectory, `${id}.json`), "utf8");
    assert.doesNotMatch(raw, /forbidden-|SDK echoed/);
    assert.match(JSON.parse(raw).fingerprint, /^[a-f0-9]{64}$/);
  }
  await bridge.stop();
  bridge = await f.start();
  f.send({ ...failed, generation: bridge.generation });
  await until(() => f.results(failed.id).length === 2);
  assert.equal(f.prompts.length, 2);
  assert.equal(f.results(failed.id).at(-1).status, "delivery_unknown");
});
