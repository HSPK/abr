import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { appendFile, chmod, mkdtemp, mkdir, readFile, readdir, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocketServer, WebSocket } from "ws";
import { initialize, setToolDetailCapture } from "../../dist/shared/config.js";
import { ErgaClient } from "../../dist/client.js";
import { startDaemon } from "../../dist/daemon.js";
import { extensionStatus, installExtension, removeExtension } from "../../dist/sessions/extension.js";
import { wireSchema, type Command, type WireMessage } from "../../dist/protocol.js";
import {
  daemonUrl, readExtensionConfig, startBridge,
  type BridgeOptions, type CopilotEvent, type JoinedSession,
} from "../../extensions/copilot/runtime.mjs";
import { inputCapabilities, promptSyntaxError } from "../../extensions/copilot/input.mjs";
import { projectInspection } from "../../extensions/copilot/session-inspection.mjs";

import { hostClose } from "../../extensions/copilot/host-lifecycle.mjs";

class FakeSession implements JoinedSession {
  readonly listeners = new Set<(event: CopilotEvent) => void>();
  readonly prompts: Parameters<JoinedSession["send"]>[0][] = [];
  aborts = 0;
  sendImpl: (() => Promise<string>) | undefined;
  rpc?: NonNullable<JoinedSession["rpc"]>;

  constructor(readonly sessionId = "fixture-foreground") {}

  on(handler: (event: CopilotEvent) => void): () => void {
    this.listeners.add(handler);
    return () => { this.listeners.delete(handler); };
  }
  async send(options: Parameters<JoinedSession["send"]>[0]): Promise<string> {
    this.prompts.push(options);
    return this.sendImpl ? this.sendImpl() : "accepted-message-id";
  }
  async abort(): Promise<void> { this.aborts++; }
  emit(type: string, data: Record<string, unknown>, agentId?: string): CopilotEvent {
    const event = { id: randomUUID(), type, data, timestamp: new Date().toISOString(), ...(agentId === undefined ? {} : { agentId }) };
    for (const handler of this.listeners) handler(event);
    return event;
  }
}

  test("native message edits are durably claimed, exact-targeted and never sent as prompts", async context => {
    let edits = 0;
    const items = [{ id: "queued-id", messageId: "message-id", kind: "message", displayText: "Original queued text" }];
    const snapshot = projectInspection("messages", { items });
    if (snapshot.kind !== "messages") throw new Error("Missing snapshot");
    const f = await fixture(context, {}, session => {
      session.rpc = {
        metadata: { snapshot: async () => ({ sessionId: session.sessionId, workingDirectory: process.cwd(), isRemote: false }) },
        queue: { pendingItems: async () => ({ items }),
          updateText: async ({ prompt }) => { edits++; items[0]!.displayText = prompt; return { updated: true }; },
          removeAt: async () => ({ removed: true }) },
      };
    });
    assert.equal(f.bridge.registration.capabilities.input?.messageControls?.queue, true);
    const command: Command = { id: randomUUID(), sessionId: f.command().sessionId, generation: f.bridge.generation,
      kind: "message", action: "edit", targetId: "queued-id", expected: snapshot.rows[0]!.fingerprint, text: "Revised queued text" };
    f.send(command);
    await until(() => f.results(command.id), results => results.length === 1);
    assert.equal(f.results(command.id)[0]?.status, "completed");
    f.send(command);
    await until(() => f.results(command.id), results => results.length === 2);
    assert.equal(f.results(command.id)[1]?.status, "completed");
    f.send({ ...command, targetId: "different-item" });
    await until(() => f.results(command.id), results => results.length === 3);
    assert.equal(f.results(command.id)[2]?.status, "rejected");
    assert.equal(edits, 1);
    assert.equal(f.session.prompts.length, 0);
    assert.equal(f.session.aborts, 0);
  });

  test("native message controls do not dispatch after a timed-out queue preflight", async context => {
    let blocked = false, release!: () => void, edits = 0;
    const items = [{ id: "queued-id", kind: "message", displayText: "Original" }];
    const snapshot = projectInspection("messages", { items });
    if (snapshot.kind !== "messages") throw new Error("Missing snapshot");
    const f = await fixture(context, { commandTimeoutMs: 30 }, session => {
      session.rpc = {
        metadata: { snapshot: async () => ({ sessionId: session.sessionId, workingDirectory: process.cwd(), isRemote: false }) },
        queue: { pendingItems: async () => { if (blocked) await new Promise<void>(resolve => { release = resolve; }); return { items }; },
          updateText: async () => { edits++; return { updated: true }; }, removeAt: async () => ({ removed: true }) },
      };
    });
    blocked = true;
    const command: Command = { id: randomUUID(), sessionId: f.command().sessionId, generation: f.bridge.generation,
      kind: "message", action: "edit", targetId: "queued-id", expected: snapshot.rows[0]!.fingerprint, text: "New" };
    f.send(command);
    await until(() => f.results(command.id), results => results.length === 1);
    assert.equal(f.results(command.id)[0]?.status, "delivery_unknown");
    release(); await delay(50);
    assert.equal(edits, 0);
    assert.equal(f.session.prompts.length, 0);
  });
test("root usage snapshots and the model catalog stay bounded and survive reconnect without journaling", async context => {
  const f = await fixture(context, {}, session => {
    session.rpc = { model: {
      getCurrent: async () => ({ modelId: "model-a" }),
      list: async () => ({ list: [{ id: "model-a", name: "Model A" }, { id: "model-b" }] }),
    } };
  });
  assert.deepEqual(f.bridge.registration.models, [{ id: "model-a", name: "Model A" }, { id: "model-b", name: "model-b" }]);
  assert.deepEqual(f.bridge.registration.usage, {});
  f.session.emit("session.usage_info", { currentTokens: 32000, tokenLimit: 100000 });
  f.session.emit("assistant.usage", { model: "model-a", inputTokens: 1200, outputTokens: 0, cacheReadTokens: 800, duration: 2500, privateData: "never-forward" });
  await until(() => f.frames.filter(({ frame }) => frame.type === "session-metadata").length, count => count >= 2);
  const snapshot = structuredClone(f.bridge.registration.usage);
  assert.equal(snapshot?.turn, undefined, "Attaching after the prompt cannot establish a full-reply total");
  assert.equal(snapshot?.context?.currentTokens, 32000);
  assert.equal(snapshot?.lastCall?.outputTokens, 0);
  assert.equal(snapshot?.lastCall?.cacheWriteTokens, undefined);
  assert.equal(snapshot?.lastCall?.durationMs, 2500);
  f.session.emit("session.usage_info", { currentTokens: 999, tokenLimit: 1000 }, "child");
  f.session.emit("assistant.usage", { inputTokens: 999, parentToolCallId: "child-tool" });
  f.session.emit("session.usage_info", { currentTokens: -1, tokenLimit: 1000 });
  f.session.emit("assistant.usage", { outputTokens: NaN });
  assert.deepEqual(f.bridge.registration.usage, snapshot);
  assert.ok(f.logs.some(message => message.includes("invalid context counters")));
  assert.ok(f.logs.some(message => message.includes("invalid token counters")));
  f.connections.at(-1)?.close();
  await until(() => f.frames.filter(({ frame }) => frame.type === "register"), frames => frames.length === 2);
  const registration = f.frames.flatMap(({ frame }) => frame.type === "register" ? [frame.session] : []).at(-1);
  assert.deepEqual(registration?.usage, snapshot);
  assert.doesNotMatch(JSON.stringify(f.frames.map(({ frame }) => frame)), /never-forward/);
  assert.equal(f.frames.some(({ frame }) => frame.type === "event" && frame.event.type.includes("usage")), false);
  f.session.emit("session.model_change", { newModel: "model-b" });
  assert.equal(f.bridge.registration.usage?.context, undefined);
  assert.deepEqual(f.bridge.registration.usage?.lastCall, snapshot?.lastCall);
  f.session.emit("assistant.usage", { outputTokens: 50, duration: -1 });
  assert.equal(f.bridge.registration.usage?.lastCall?.outputTokens, 50);
  assert.equal(f.bridge.registration.usage?.lastCall?.durationMs, undefined);
  assert.ok(f.logs.some(message => message.includes("invalid request duration")));
});

test("extension tracks cumulative current-turn tool progress and tokens (including cache) without child pollution", async context => {
  const f = await fixture(context);
  f.session.emit("user.message", { content: "Run checks" });
  assert.equal(f.bridge.registration.usage?.turn?.toolCount, 0);
  assert.equal(f.bridge.registration.usage?.turn?.activeToolCount, 0);
  assert.equal(f.bridge.registration.usage?.turn?.inputTokens, 0);
  assert.equal(f.bridge.registration.usage?.turn?.outputTokens, 0);

  f.session.emit("assistant.usage", { inputTokens: 10000, outputTokens: 400, cacheReadTokens: 8500, cacheWriteTokens: 500 });
  assert.equal(f.bridge.registration.usage?.turn?.inputTokens, 10000);
  assert.equal(f.bridge.registration.usage?.turn?.outputTokens, 400);

  f.session.emit("tool.execution_start", { toolCallId: "tc-1", toolName: "grep" });
  assert.equal(f.bridge.registration.usage?.turn?.toolCount, 1);
  assert.equal(f.bridge.registration.usage?.turn?.activeToolCount, 1);
  assert.equal(f.bridge.registration.usage?.turn?.currentToolIndex, 1);
  assert.equal(f.bridge.registration.usage?.turn?.currentToolName, "grep");

  // Child subagent tool and usage must not alter root turn counters.
  f.session.emit("tool.execution_start", { toolCallId: "child-tc", toolName: "view", parentToolCallId: "tc-1" }, "child-agent");
  f.session.emit("assistant.usage", { inputTokens: 99999, outputTokens: 9999 }, "child-agent");
  assert.equal(f.bridge.registration.usage?.turn?.toolCount, 1);
  assert.equal(f.bridge.registration.usage?.turn?.inputTokens, 10000);

  // Parallel second root tool call and second usage call accumulate cleanly.
  f.session.emit("user.message", { content: "Continue the same reply", isAutopilotContinuation: true });
  f.session.emit("user.message", { content: "Skill instructions", source: "skill-example" });
  f.session.emit("tool.execution_start", { toolCallId: "tc-2", toolName: "bash" });
  f.session.emit("assistant.usage", { inputTokens: 2400, outputTokens: 1400, cacheReadTokens: 2000 });
  assert.equal(f.bridge.registration.usage?.turn?.toolCount, 2);
  assert.equal(f.bridge.registration.usage?.turn?.activeToolCount, 2);
  assert.equal(f.bridge.registration.usage?.turn?.currentToolIndex, 2);
  assert.equal(f.bridge.registration.usage?.turn?.currentToolName, "bash");
  assert.equal(f.bridge.registration.usage?.turn?.inputTokens, 12400);
  assert.equal(f.bridge.registration.usage?.turn?.outputTokens, 1800);

  // Finishing tc-2 falls back to remaining active tool tc-1; finishing tc-1 leaves 0 active.
  f.session.emit("tool.execution_complete", { toolCallId: "tc-2", toolName: "bash", success: true });
  assert.equal(f.bridge.registration.usage?.turn?.activeToolCount, 1);
  assert.equal(f.bridge.registration.usage?.turn?.currentToolIndex, 1);
  assert.equal(f.bridge.registration.usage?.turn?.currentToolName, "grep");

  f.session.emit("tool.execution_complete", { toolCallId: "tc-1", toolName: "grep", success: true });
  assert.equal(f.bridge.registration.usage?.turn?.toolCount, 2);
  assert.equal(f.bridge.registration.usage?.turn?.activeToolCount, 0);
  assert.equal(f.bridge.registration.usage?.turn?.currentToolIndex, undefined);
  assert.equal(f.bridge.registration.usage?.turn?.currentToolName, undefined);

  // New user turn resets counters; session.idle clears turn metadata.
  f.session.emit("user.message", { content: "Next turn" });
  assert.equal(f.bridge.registration.usage?.turn?.toolCount, 0);
  assert.equal(f.bridge.registration.usage?.turn?.inputTokens, 0);
  f.session.emit("session.idle", {});
  assert.equal(f.bridge.registration.usage?.turn, undefined);
});

test("initial context reads use the reported display limit and never overwrite a newer usage event", async context => {
  const f = await fixture(context, {}, session => {
    session.rpc = { metadata: { contextInfo: async options => {
      assert.deepEqual(options, { promptTokenLimit: 0, outputTokenLimit: 0 });
      return { contextInfo: { totalTokens: 12345, limit: 128000 } };
    } } };
  });
  assert.equal(f.bridge.registration.usage?.context?.currentTokens, 12345);
  assert.equal(f.bridge.registration.usage?.context?.tokenLimit, 128000);
  const racing = await fixture(context, {}, session => {
    session.rpc = { metadata: { contextInfo: async () => {
      session.emit("session.usage_info", { currentTokens: 20000, tokenLimit: 200000 });
      return { contextInfo: { totalTokens: 10000, limit: 100000 } };
    } } };
  });
  assert.equal(racing.bridge.registration.usage?.context?.currentTokens, 20000);
  assert.equal(racing.bridge.registration.usage?.context?.tokenLimit, 200000);
});

test("ask_user forms without an object type advertise attention and dispatch typed native responses", async context => {
  const responses: unknown[] = [];
  const f = await fixture(context, {}, session => {
    session.rpc = { ui: { handlePendingElicitation: async value => {
      responses.push(value);
      return { success: true };
    } } };
  });
  f.session.emit("elicitation.requested", {
    requestId: "ask-user-form", message: "Choose the configuration",
    requestedSchema: { properties: {
      new_worktree: { type: "boolean", title: "Use a separate worktree", default: true },
      installation: { type: "string", oneOf: [
        { const: "preinstalled", title: "Preinstalled image" }, { const: "native", title: "Native install" },
      ], default: "preinstalled" },
      version: { type: "string", default: "2.1.198" },
    } },
  });
  await until(() => f.frames.some(({ frame }) => frame.type === "session-metadata" &&
    frame.metadata.pendingInteractions === 1 && frame.metadata.activity === "waiting_input"), Boolean);
  const sessionId = `${f.config.machineId}:extension:${f.session.sessionId}`;
  const readId = randomUUID();
  f.connections.at(-1)!.send(JSON.stringify({
    type: "interaction-read-request", requestId: readId, sessionId, generation: f.bridge.generation,
  }));
  const replies = await until(() => f.frames.flatMap(({ frame }) =>
    frame.type === "interaction-read-result" && frame.requestId === readId && frame.status === "ok" ? [frame] : []),
  frames => frames.length === 1);
  const pending = replies[0]!.snapshot.requests[0]!;
  assert.equal(pending.canRespond, true);
  assert.deepEqual(pending.fields?.map(field => [field.type, field.default]), [
    ["boolean", true], ["select", "preinstalled"], ["string", "2.1.198"],
  ]);
  const id = randomUUID();
  const values = { new_worktree: true, installation: "native", version: "2.1.198" };
  f.send({ id, sessionId, generation: f.bridge.generation, kind: "respond",
    requestId: pending.requestId, requestFingerprint: pending.fingerprint, response: { action: "submit", values } });
  await until(() => f.results(id).some(result => result.status === "completed"), Boolean);
  assert.deepEqual(JSON.parse(JSON.stringify(responses)), [
    { requestId: "ask-user-form", result: { action: "accept", content: values } },
  ]);
  assert.equal(f.session.prompts.length, 0);
});

test("advertised environment and context inspections work over the actual extension socket", async context => {
  const f = await fixture(context, {}, session => {
    session.rpc = {
      metadata: { getContextAttribution: async () => ({ contextAttribution: null }) },
      mcp: { listConfigured: async () => ({ servers: [] }) },
      skills: { list: async () => ({ skills: [] }) },
      lsp: { list: async () => ({ configs: [], userServers: [], projectServers: [], pluginServers: [],
        userDisabledServers: [], projectProblems: [], warnings: [], pluginWarnings: [] }) },
    };
  });

  const sessionId = `${f.config.machineId}:extension:${f.session.sessionId}`;
  for (const kind of ["mcp", "lsp", "skills", "context"]) {
    const requestId = randomUUID();
    f.connections.at(-1)!.send(JSON.stringify({ type: "session-inspection-request", requestId,
      sessionId, generation: f.bridge.generation, kind }));
    const result = await until(() => f.frames.find(({ frame }) =>
      frame.type === "session-inspection-result" && frame.requestId === requestId)?.frame, Boolean);
    assert.ok(result?.type === "session-inspection-result" && result.status === "ok" && result.snapshot.kind === kind);
  }
  assert.equal(f.connections.at(-1)!.readyState, WebSocket.OPEN);
  const closed = once(f.connections.at(-1)!, "close");
  f.connections.at(-1)!.send(JSON.stringify({ type: "session-inspection-request", requestId: randomUUID(),
    sessionId, generation: "stale", kind: "context" }));
  assert.equal((await closed)[0], 3008);
});

test("account inspection and a claimed /user switch recover identity, clear cached models, and publish metadata before completion", async context => {
  let active = "old", authReads = 0, switches = 0;
  const accounts = () => ["old", "new"].map(login => ({ accountId: `id:${login}`, login, host: "github.example",
    kind: "gitHubEnterpriseCloud" as const, supportsInference: true, active: active === login }));
  const f = await fixture(context, {}, session => {
    session.rpc = {
      gitHubAuth: { getStatus: async () => {
        if (!authReads++) throw new Error("offline");
        return { isAuthenticated: true, login: "old", host: "github.example" };
      } },
      accounts: { list: async () => accounts(), getActive: async () => {
        if (active === "old") throw new Error("unavailable");
        return { account: accounts()[1]!, authInfo: { token: "must-not-be-published" } };
      }, switchActive: async ({ accountId }) => { assert.equal(accountId, "id:new"); switches++; active = "new"; } },
      model: {
        getCurrent: async () => { if (active === "old") throw new Error("offline"); return { modelId: "new-model" }; },
        list: async () => ({ list: [{ id: "old-model", name: "Old account model" }] }),
      },
    };
  });
  assert.equal(f.bridge.registration.user, undefined);
  assert.equal(authReads, 1);
  assert.ok(f.bridge.registration.capabilities.inspection?.includes("accounts"));
  const command: Command = { ...f.command(), kind: "slash", text: "/user switch id:new" };
  const modelsRequestId = randomUUID();
  f.connections.at(-1)!.send(JSON.stringify({ type: "session-inspection-request", requestId: modelsRequestId,
    sessionId: command.sessionId, generation: command.generation, kind: "models" }));
  await until(() => f.bridge.registration.models?.length, count => count === 1);
  const requestId = randomUUID();
  f.connections.at(-1)!.send(JSON.stringify({ type: "session-inspection-request", requestId,
    sessionId: command.sessionId, generation: command.generation, kind: "accounts" }));
  const inspection = await until(() => f.frames.find(({ frame }) => frame.type === "session-inspection-result" && frame.requestId === requestId)?.frame, Boolean);
  assert.ok(inspection?.type === "session-inspection-result" && inspection.status === "ok" && inspection.snapshot.kind === "accounts");
  assert.deepEqual(inspection.snapshot.rows, accounts());
  f.send(command);
  await until(() => f.results(command.id).length, count => count === 1);
  assert.equal(f.results(command.id)[0]?.status, "completed");
  assert.deepEqual(f.bridge.registration.user, { login: "new", host: "github.example" });
  assert.equal(f.bridge.registration.models, undefined);
  const published = f.frames.findIndex(({ frame }) => frame.type === "session-metadata" && frame.metadata.user?.login === "new");
  assert.ok(published >= 0 && published < f.frames.findIndex(({ frame }) => frame.type === "result" && frame.result.commandId === command.id));
  assert.equal(f.bridge.registration.model, "new-model");
  f.send(command);
  await until(() => f.results(command.id).length, count => count === 2);
  assert.equal(switches, 1);
  assert.doesNotMatch(JSON.stringify(f.frames.map(({ frame }) => frame)), /must-not-be-published/);
  assert.equal(f.session.prompts.length, 0);
});

test("model refresh recovers an empty startup catalog over the extension socket and publishes fresh metadata", async context => {
  let calls = 0;
  const f = await fixture(context, {}, session => {
    session.rpc = { model: { getCurrent: async () => ({ modelId: "model-a" }), list: async () => {
      if (++calls === 1) throw new Error("Initial catalog unavailable");
      return { list: [{ id: "model-a", name: `Fresh catalog ${calls}`, supportedReasoningEfforts: ["low", "high"] }] };
    } } };
  });
  assert.equal(Boolean(f.bridge.registration.models), false);
  assert.ok(f.bridge.registration.capabilities.inspection?.includes("models"));
  const sessionId = `${f.config.machineId}:extension:${f.session.sessionId}`;
  for (const count of [2, 3]) {
    const requestId = randomUUID();
    f.connections.at(-1)!.send(JSON.stringify({ type: "session-inspection-request", requestId, sessionId, generation: f.bridge.generation, kind: "models" }));
    const result = await until(() => f.frames.find(({ frame }) => frame.type === "session-inspection-result" && frame.requestId === requestId)?.frame, Boolean);
    assert.ok(result?.type === "session-inspection-result" && result.status === "ok" && result.snapshot.kind === "models");
    assert.equal(result.snapshot.rows[0]?.name, `Fresh catalog ${count}`);
    assert.equal(f.bridge.registration.models?.[0]?.name, `Fresh catalog ${count}`);
  }
  assert.equal(f.session.prompts.length, 0);
  assert.equal(f.connections.at(-1)!.readyState, WebSocket.OPEN);
});

test("coalesced model readers publish one metadata snapshot while preserving replies and reader limits", async context => {
  let calls = 0;
  const releases: (() => void)[] = [];
  const catalog = { list: Array.from({ length: 128 }, (_, id) => ({
    id: `model-${id}`, name: `Model ${id}`, supportedReasoningEfforts: ["low", "high"],
  })) };
  const f = await fixture(context, {}, session => {
    session.rpc = { model: { getCurrent: async () => ({ modelId: "model-0" }), list: async () => {
      if (++calls > 1) await new Promise<void>(resolve => releases.push(resolve));
      return catalog;
    } } };
  });
  const sessionId = f.command().sessionId;
  const requests: string[] = Array.from({ length: 16 }, () => randomUUID());
  const overflow = randomUUID();
  for (const requestId of [...requests, overflow]) {
    f.connections.at(-1)!.send(JSON.stringify({ type: "session-inspection-request", requestId,
      sessionId, generation: f.bridge.generation, kind: "models" }));
  }
  const rejected = await until(() => f.frames.find(({ frame }) =>
    frame.type === "session-inspection-result" && frame.requestId === overflow)?.frame, Boolean);
  assert.ok(rejected?.type === "session-inspection-result" && rejected.status === "error");
  assert.equal(rejected.httpStatus, 429);
  assert.equal(calls, 2);
  const start = f.frames.length;
  releases[0]!();
  const replies = await until(() => f.frames.flatMap(({ frame }) =>
    frame.type === "session-inspection-result" && requests.includes(frame.requestId) ? [frame] : []),
  frames => frames.length === requests.length);
  assert.deepEqual(new Set(replies.map(frame => frame.requestId)), new Set(requests));
  assert.ok(replies.every(frame => frame.sessionId === sessionId && frame.generation === f.bridge.generation &&
    frame.status === "ok" && frame.snapshot.kind === "models" && frame.snapshot.rows.length === 128));
  assert.equal(f.frames.slice(start).filter(({ frame }) => frame.type === "session-metadata" && frame.metadata.models).length, 1);
  const refreshed = randomUUID();
  f.connections.at(-1)!.send(JSON.stringify({ type: "session-inspection-request", requestId: refreshed,
    sessionId, generation: f.bridge.generation, kind: "models" }));
  await until(() => calls, count => count === 3);
  releases[1]!();
  const result = await until(() => f.frames.find(({ frame }) =>
    frame.type === "session-inspection-result" && frame.requestId === refreshed)?.frame, Boolean);
  assert.ok(result?.type === "session-inspection-result" && result.status === "ok" && result.snapshot.kind === "models");
  assert.deepEqual(f.bridge.registration.models, result.snapshot.rows);
  assert.equal(f.frames.slice(start).filter(({ frame }) => frame.type === "session-metadata" && frame.metadata.models).length, 2);
  assert.equal(f.session.prompts.length, 0);
});

test("foreground idle clears working while background tasks survive and continuation restores it", async context => {
  const f = await fixture(context);
  f.session.emit("user.message", { content: "Start work" });
  f.session.emit("tool.execution_start", { toolCallId: "background-shell", toolName: "bash" });
  assert.equal(f.bridge.registration.activity, "running");
  f.session.emit("assistant.turn_end", { turnId: "iteration" });
  assert.equal(f.bridge.registration.activity, "running", "An iteration boundary is not foreground idle");
  f.session.emit("assistant.idle", {}, "child");
  f.session.emit("assistant.idle", { parentToolCallId: "legacy-child" });
  assert.equal(f.bridge.registration.activity, "running");
  f.session.emit("assistant.idle", {});
  await until(() => f.frames.some(({ frame }) => frame.type === "session-metadata" && frame.metadata.activity === "idle"), Boolean);
  assert.equal(f.bridge.registration.activity, "idle");
  f.session.emit("assistant.turn_start", { turnId: "child-turn" }, "child");
  f.session.emit("tool.execution_start", { toolCallId: "child-tool" }, "child");
  f.session.emit("session.background_tasks_changed", {});
  assert.equal(f.bridge.registration.activity, "idle");
  f.session.emit("assistant.turn_start", { turnId: "continuation" });
  await until(() => f.frames.some(({ frame }) => frame.type === "session-metadata" && frame.metadata.activity === "running"), Boolean);
  assert.equal(f.bridge.registration.activity, "running");
  assert.equal(f.session.aborts, 0);
  assert.ok(!f.frames.some(({ frame }) => frame.type === "event" && frame.event.type === "session.idle"),
    "Foreground idle must not fabricate completion of background work");
});

test("foreground idle counts running background work, not resumable idle agents", async context => {
  const idleAgent = { id: "agent-1", type: "agent", status: "idle" };
  let tasks = [idleAgent, { id: "shell-1", type: "shell", status: "running" }];
  const f = await fixture(context, {}, session => {
    session.rpc = { tasks: { list: async () => ({ tasks }) } };
  });
  f.session.emit("assistant.turn_start", { turnId: "foreground" });
  f.session.emit("assistant.idle", {});
  await until(() => f.frames.some(({ frame }) => frame.type === "session-metadata" && frame.metadata.activity === "waiting"), Boolean);
  assert.equal(f.bridge.registration.activity, "waiting");
  tasks = [idleAgent, { id: "shell-1", type: "shell", status: "completed" }];
  f.session.emit("session.background_tasks_changed", {});
  await until(() => f.frames.some(({ frame }) => frame.type === "session-metadata" && frame.metadata.activity === "idle"), Boolean);
  assert.equal(f.bridge.registration.activity, "idle");
  assert.ok(!f.frames.some(({ frame }) => frame.type === "event" && frame.event.type === "session.background_tasks_changed"));
});

test("after session idle, background changes can resume an agent without a new foreground turn", async context => {
  let tasks = [{ id: "agent", type: "agent", status: "idle" }];
  const f = await fixture(context, {}, session => {
    session.rpc = { metadata: { isProcessing: async () => ({ processing: false }) }, tasks: { list: async () => ({ tasks }) } };
  });
  assert.equal(f.bridge.registration.activity, "idle", "reload with just an idle agent");
  f.session.emit("session.idle", {});
  tasks = [{ id: "future", type: "client", status: "unrecognized" }];
  f.session.emit("session.background_tasks_changed", {});
  await until(() => f.bridge.registration.activity, activity => activity === "unknown");
  tasks.push({ id: "agent", type: "agent", status: "running" });
  f.session.emit("session.background_tasks_changed", {});
  await until(() => f.bridge.registration.activity, activity => activity === "waiting");
  tasks = [{ id: "agent", type: "agent", status: "idle" }];
  f.session.emit("session.background_tasks_changed", {});
  await until(() => f.bridge.registration.activity, activity => activity === "idle");
});

test("startup processing probe confirms idle and permits a durably claimed extension reload without live events", async context => {
  let processingReads = 0, reloads = 0;
  const f = await fixture(context, {}, session => {
    session.rpc = {
      metadata: { isProcessing: async () => { processingReads++; return { processing: false }; } },
      extensions: { list: async () => ({ extensions: [{ name: "abr" }] }), reload: async () => { reloads++; } },
    };
  });
  assert.equal(f.bridge.registration.activity, "idle");
  assert.equal(processingReads, 1);
  const command = { ...f.command("/extensions reload"), kind: "slash" };
  f.send(command);
  await until(() => f.results(command.id).length, count => count === 1);
  assert.equal(f.results(command.id)[0]?.status, "completed");
  assert.equal(processingReads, 2, "reload must still perform its own native preflight");
  assert.equal(reloads, 1);
  assert.equal(f.session.prompts.length, 0);
});

for (const scenario of ["empty", "completed", "active", "failed", "timeout", "processing"] as const) {
  test(`startup activity distinguishes ${scenario} background work`, async context => {
    let taskReads = 0;
    const f = await fixture(context, { metadataTimeoutMs: 30 }, session => {
      session.rpc = {
        metadata: { isProcessing: async () => ({ processing: scenario === "processing" }) },
        tasks: { list: async () => {
          taskReads++;
          if (scenario === "failed") throw new Error("private SDK failure");
          if (scenario === "timeout") return new Promise(() => {});
          return { tasks: scenario === "empty" ? [] : [{ id: "background", status: scenario === "completed" ? "completed" : "running" }] };
        } },
      };
    });
    const expected = scenario === "processing" ? "running" : scenario === "active" ? "waiting" : "idle";
    assert.equal(f.bridge.registration.activity, expected);
    assert.equal(taskReads, scenario === "processing" ? 0 : 1);
    await until(() => f.frames.some(({ frame }) => frame.type === "session-metadata" && frame.metadata.activity === expected), Boolean);
    assert.doesNotMatch(f.logs.join("\n"), /private SDK failure/);
  });
}

for (const scenario of ["absent", "non-function", "throws", "timeout", "invalid"] as const) {
  test(`startup activity stays unknown when processing metadata is ${scenario}`, async context => {
    let finish: ((value: { processing: boolean }) => void) | undefined;
    const f = await fixture(context, { metadataTimeoutMs: 30 }, session => {
      session.rpc = { metadata: {}, tasks: { list: async () => assert.fail("Unknown processing must not be guessed idle") } };
      if (scenario === "non-function") Object.assign(session.rpc.metadata!, { isProcessing: true });
      else if (scenario !== "absent") session.rpc.metadata!.isProcessing = async () => {
        if (scenario === "throws") throw new Error("private SDK failure");
        if (scenario === "timeout") return new Promise(resolve => { finish = resolve; });
        return { processing: "false" as unknown as boolean };
      };
    });
    assert.equal(f.bridge.registration.activity, "unknown");
    finish?.({ processing: false });
    await delay(10);
    assert.equal(f.bridge.registration.activity, "unknown", "a timed-out read must not publish its late result");
    assert.doesNotMatch(f.logs.join("\n"), /private SDK failure/);
    if (scenario === "absent" || scenario === "non-function") {
      assert.ok(!f.logs.some(line => line.includes("isProcessing")), "older hosts need no extra unsupported-API warning");
    }
  });
}

for (const [event, data, expected] of [
  ["assistant.turn_start", { turnId: "live-turn" }, "running"],
  ["user.message", { content: "Live input" }, "running"],
  ["permission.requested", { requestId: "permission", permissionRequest: { kind: "shell" } }, "waiting_permission"],
  ["elicitation.requested", { requestId: "form", message: "Question", requestedSchema: { properties: {} } }, "waiting_input"],
  ["session.idle", {}, "idle"],
] as const) {
  test(`live root ${event} wins over a slow startup activity probe`, async context => {
    const f = await fixture(context, {}, session => {
      session.rpc = {
        metadata: { isProcessing: async () => {
          session.emit(event, data);
          await delay(10);
          return { processing: event === "session.idle" };
        } },
        tasks: { list: async () => assert.fail("A stale startup result must not start a background read") },
      };
    });
    assert.equal(f.bridge.registration.activity, expected);
  });
}

test("a startup activity probe cannot change a bridge stopped during registration", async context => {
  let current!: FakeSession, finish!: (value: { processing: boolean }) => void;
  const f = await fixture(context, { metadataTimeoutMs: 200 }, session => {
    current = session;
    session.rpc = { metadata: { isProcessing: async () => new Promise(resolve => { finish = resolve; }) } };
  }, () => {
    current.emit("session.shutdown", { shutdownType: "normal" });
    finish({ processing: false });
  });
  assert.equal(f.bridge.registration.activity, "unknown");
  assert.equal(f.session.listeners.size, 0);
});

test("background activity reads discard an older idle epoch and refresh the latest task state", async context => {
  let reads = 0, finish!: (value: unknown) => void;
  const f = await fixture(context, {}, session => {
    session.rpc = { tasks: { list: async () => ++reads === 1
      ? new Promise(resolve => { finish = resolve; }) : { tasks: [] } } };
  });
  f.session.emit("assistant.idle", {});
  await until(() => reads, count => count === 1);
  f.session.emit("assistant.turn_start", { turnId: "new-turn" });
  f.session.emit("assistant.idle", {});
  finish({ tasks: [{ id: "stale-background", status: "running" }] });
  await until(() => f.bridge.registration.activity, activity => activity === "idle");
  assert.equal(reads, 2);
  await until(() => f.frames.some(({ frame }) => frame.type === "session-metadata" && frame.metadata.activity === "idle"), Boolean);
  assert.ok(!f.frames.some(({ frame }) => frame.type === "session-metadata" && frame.metadata.activity === "waiting"));
});

test("session idle supersedes an in-flight task read and queued background change", async context => {
  let reads = 0, finish!: (value: unknown) => void;
  const f = await fixture(context, {}, session => {
    session.rpc = { tasks: { list: async () => ++reads === 1
      ? new Promise(resolve => { finish = resolve; }) : { tasks: [{ status: "running" }] } } };
  });
  f.session.emit("assistant.idle", {});
  await until(() => reads, count => count === 1);
  f.session.emit("session.background_tasks_changed", {});
  f.session.emit("session.idle", {});
  finish({ tasks: [{ status: "running" }] });
  await delay(0);
  assert.equal(f.bridge.registration.activity, "idle");
  assert.equal(reads, 1);
});

for (const failure of [false, true]) {
  test(`background activity ${failure ? "failure" : "result"} cannot change a stopped bridge or restart queued reads`, async context => {
    let reads = 0, finish!: () => void;
    const f = await fixture(context, {}, session => {
      session.rpc = { tasks: { list: async () => {
        reads++;
        return new Promise((resolve, reject) => { finish = () => failure ? reject(new Error("failed")) : resolve({ tasks: [] }); });
      } } };
    });
    f.session.emit("assistant.turn_start", { turnId: "turn" });
    f.session.emit("assistant.idle", {});
    await until(() => reads, count => count === 1);
    f.session.emit("session.background_tasks_changed", {});
    await f.bridge.stop();
    finish();
    await delay(10);
    assert.equal(f.bridge.registration.activity, "running");
    assert.equal(reads, 1);
  });
}

for (const kind of ["user_input", "elicitation", "permission"] as const) for (const processing of [false, true]) {
  test(`root ${kind}.completed recovers ${processing ? "running" : "idle"} activity`, async context => {
    let reads = 0;
    const f = await fixture(context, {}, session => {
      session.rpc = {
        metadata: { isProcessing: async () => { reads++; return { processing }; } },
        permissions: { pendingRequests: async () => ({ items: [] }) },
      };
    });
    f.session.emit(`${kind}.requested`, { requestId: "root-request", question: "Continue?", message: "Continue?",
      requestedSchema: { properties: {} }, permissionRequest: { kind: "shell" } });
    assert.equal(f.bridge.registration.activity, kind === "permission" ? "waiting_permission" : "waiting_input");
    f.session.emit(`${kind}.completed`, { requestId: "root-request" });
    await until(() => f.bridge.registration.activity, activity => activity === (processing ? "running" : "idle"));
    assert.equal(reads, 2);
  });
}

test("root interaction completion preserves remaining permissions and forms before recovering background waiting", async context => {
  let permissions = [{ requestId: "permission", request: { kind: "shell" } }];
  let reads = 0;
  const f = await fixture(context, {}, session => {
    session.rpc = {
      metadata: { isProcessing: async () => { reads++; return { processing: false }; } },
      permissions: { pendingRequests: async () => ({ items: permissions }) },
      tasks: { list: async () => ({ tasks: [{ id: "background", status: "running" }] }) },
    };
  });
  f.session.emit("permission.requested", { requestId: "permission", permissionRequest: { kind: "shell" } });
  f.session.emit("user_input.requested", { requestId: "question", question: "Continue?" });
  f.session.emit("user_input.completed", { requestId: "question" });
  await until(() => f.bridge.registration.pendingInteractions, count => count === 1);
  assert.equal(f.bridge.registration.activity, "waiting_permission");
  f.session.emit("elicitation.requested", { requestId: "form", message: "Choose", requestedSchema: { properties: {} } });
  permissions = [];
  f.session.emit("permission.completed", { requestId: "permission" });
  await until(() => f.bridge.registration.activity, activity => activity === "waiting_input");
  assert.equal(reads, 1, "remaining interactions must not probe processing");
  f.session.emit("elicitation.completed", { requestId: "form" });
  await until(() => f.bridge.registration.activity, activity => activity === "waiting");
  assert.equal(reads, 2);
});

test("completion of one root question keeps another pending root question waiting", async context => {
  const f = await fixture(context);
  for (const requestId of ["first", "second"]) f.session.emit("user_input.requested", { requestId, question: "Continue?" });
  f.session.emit("user_input.completed", { requestId: "first" });
  assert.equal(f.bridge.registration.activity, "waiting_input");
  await delay(10);
  assert.equal(f.bridge.registration.activity, "waiting_input");
  f.session.emit("user_input.completed", { requestId: "second" });
  await until(() => f.bridge.registration.pendingInteractions, count => count === 0);
  assert.equal(f.bridge.registration.activity, "unknown", "an unsupported host cannot guess activity after completion");
});

test("subagent pending interactions do not leave root stuck waiting after root interaction completes", async context => {
  let processing = true;
  const f = await fixture(context, {}, session => {
    session.rpc = { metadata: { isProcessing: async () => ({ processing }) } };
  });
  f.session.emit("user_input.requested", { requestId: "child-q", question: "Subagent?" }, "worker-1");
  f.session.emit("user_input.requested", { requestId: "root-q", question: "Root?" });
  await until(() => f.bridge.registration.pendingInteractions, count => count === 2);
  assert.equal(f.bridge.registration.activity, "waiting_input");
  f.session.emit("user_input.completed", { requestId: "root-q" });
  await until(() => f.bridge.registration.activity, activity => activity === "running");
  assert.equal(f.bridge.registration.pendingInteractions, 1);

  processing = false;
  f.session.emit("user_input.requested", { requestId: "root-q2", question: "Root 2?" });
  assert.equal(f.bridge.registration.activity, "waiting_input");
  f.session.emit("user_input.completed", { requestId: "root-q2" });
  await delay(20);
  assert.equal(f.bridge.registration.activity, "unknown", "a pending subagent interaction still prevents marking the session idle");
  assert.equal(f.bridge.registration.pendingInteractions, 1);
});

test("unavailable permission snapshots do not prevent processing recovery after the last observed interaction", async context => {
  const f = await fixture(context, {}, session => {
    session.rpc = {
      metadata: { isProcessing: async () => ({ processing: false }) },
      permissions: { pendingRequests: async () => { throw new Error("private permission error"); } },
    };
  });
  f.session.emit("user_input.requested", { requestId: "question", question: "Continue?" });
  f.session.emit("user_input.completed", { requestId: "question" });
  await until(() => f.bridge.registration.activity, activity => activity === "idle");
  assert.doesNotMatch(f.logs.join("\n"), /private permission error/);
});

test("interaction recovery cannot overwrite newer root work or a new pending interaction", async context => {
  let finish: ((value: { processing: boolean }) => void) | undefined;
  const f = await fixture(context, {}, session => {
    session.rpc = { metadata: { isProcessing: async () => ({ processing: false }) } };
  });
  f.session.rpc!.metadata!.isProcessing = async () => new Promise(resolve => { finish = resolve; });
  for (const event of ["assistant.turn_start", "elicitation.requested"]) {
    finish = undefined;
    f.session.emit("user_input.requested", { requestId: "question", question: "Continue?" });
    f.session.emit("user_input.completed", { requestId: "question" });
    const resolve = await until(() => finish, Boolean);
    f.session.emit(event, { turnId: "new-turn", requestId: "new-form", message: "Choose", requestedSchema: { properties: {} } });
    resolve!({ processing: false });
    await delay(10);
    assert.equal(f.bridge.registration.activity, event === "assistant.turn_start" ? "running" : "waiting_input");
  }
});

test("failed startup activity reads can recover after root errors and interaction completion", async context => {
  let reads = 0, processing = false;
  const f = await fixture(context, {}, session => {
    session.rpc = { metadata: { isProcessing: async () => {
      if (++reads === 1) throw new Error("startup state unavailable");
      return { processing };
    } } };
  });
  assert.equal(f.bridge.registration.activity, "unknown");
  f.session.emit("user_input.requested", { requestId: "question", question: "Continue?" });
  f.session.emit("user_input.completed", { requestId: "question" });
  await until(() => f.bridge.registration.activity, activity => activity === "idle");
  for (const busy of [true, false]) {
    processing = busy;
    f.session.emit("session.error", { errorType: "fixture" });
    await until(() => f.bridge.registration.activity, activity => activity === (busy ? "running" : "idle"));
  }
  assert.equal(reads, 4);
  let finish!: (value: { processing: boolean }) => void;
  f.session.rpc!.metadata!.isProcessing = async () => new Promise(resolve => { finish = resolve; });
  f.session.emit("session.error", { errorType: "fixture" });
  await until(() => finish, Boolean);
  f.session.emit("user.message", { content: "New work after the error" });
  finish({ processing: false });
  await delay(10);
  assert.equal(f.bridge.registration.activity, "running");
});

test("native task completion emits a lightweight assistant reply hint without copying the summary", async context => {
  const f = await fixture(context);
  const event = f.session.emit("session.task_complete", { summary: "PRIVATE_SUMMARY_BODY", success: true });
  const result = await until(() => f.frames.find(({ frame }) =>
    frame.type === "event" && frame.event.data.nativeEventId === event.id)?.frame, Boolean);
  assert.ok(result?.type === "event");
  assert.equal(result.event.type, "assistant.message");
  assert.equal(result.event.data.phase, "final_answer");
  assert.equal(result.event.data.source, "task_complete");
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_SUMMARY_BODY/);
});

test("agent mode reads startup state, tracks root mode_changed events, and switches via /mode", async context => {
  let activeMode: "interactive" | "plan" | "autopilot" = "interactive";
  let activeModel = "gpt-default";
  let confirmNext = false;
  const f = await fixture(context, {}, session => {
    session.rpc = {
      model: { getCurrent: async () => ({ modelId: activeModel }) },
      mode: {
        get: async () => activeMode,
        set: async ({ mode }) => {
          if (confirmNext) return { status: "confirmation_required", modelChanged: false, confirmation: { kind: "compact" } };
          activeMode = mode;
          if (mode === "plan") { activeModel = "gpt-plan"; return { status: "ok", modelChanged: true, modeApplied: true }; }
          return { status: "ok", modelChanged: false, modeApplied: true };
        },
      },
    };
  });
  assert.equal(f.bridge.registration.agentMode, "interactive");
  assert.ok(f.bridge.registration.capabilities.input?.slashCommands.some(c => c.name === "mode"));

  // Sub-agent mode_changed must not alter root mode.
  f.session.emit("session.mode_changed", { newMode: "autopilot", previousMode: "interactive" }, "child-1");
  await delay(10);
  assert.equal(f.bridge.registration.agentMode, "interactive");

  // Root mode_changed updates registration and publishes metadata.
  f.session.emit("session.mode_changed", { newMode: "autopilot", previousMode: "interactive" });
  await until(() => f.bridge.registration.agentMode, value => value === "autopilot");

  // /mode plan switches mode and refreshes model when modelChanged is true.
  const switchCmd = { ...f.command("/mode plan"), kind: "slash" as const };
  f.send(switchCmd);
  const switched = await until(() => f.results(switchCmd.id).at(-1), Boolean);
  assert.equal(switched?.status, "completed");
  assert.match(switched?.output ?? "", /Current mode: plan/);
  await until(() => f.bridge.registration.agentMode, value => value === "plan");
  await until(() => f.bridge.registration.model, value => value === "gpt-plan");

  // confirmation_required rejects cleanly without supplying approval.
  confirmNext = true;
  const rejectCmd = { ...f.command("/mode interactive"), kind: "slash" as const };
  f.send(rejectCmd);
  const rejected = await until(() => f.results(rejectCmd.id).at(-1), Boolean);
  assert.equal(rejected?.status, "rejected");
  assert.match(rejected?.error ?? "", /confirmation/i);
  assert.equal(f.bridge.registration.agentMode, "plan");
});

test("unsupported CLI syntax is explicit without rejecting ordinary paths, email addresses, or punctuation", () => {
  for (const input of ["!ls", "  ! echo hello", "@src/file.ts", "Inspect @src/file.ts", "@" ]) {
    assert.match(promptSyntaxError(input) ?? "", /local Copilot terminal/);
  }
  for (const input of ["Explain src/file.ts", "Email user@example.invalid", "Great! Next step.", "Explain `@decorator`"]) {
    assert.equal(promptSyntaxError(input), undefined, input);
  }
});

async function until<T>(read: () => T, ready: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 5000;
  for (;;) {
    const value = read();
    if (ready(value)) return value;
    if (Date.now() > deadline) throw new Error("Timed out waiting for extension fixture");
    await delay(10);
  }
}

async function fixture(context: TestContext, options: Partial<BridgeOptions> = {}, configure?: (session: FakeSession) => void, registered?: () => void) {
  const home = await mkdtemp(join(process.cwd(), ".abr-extension-"));
  const config = await initialize(home);
  const session = new FakeSession();
  configure?.(session);
  const logs: string[] = [];
  const frames: { socket: WebSocket; frame: WireMessage }[] = [];
  const connections: WebSocket[] = [];
  const protocols: string[] = [];
  const bridges: Awaited<ReturnType<typeof startBridge>>[] = [];
  const state = { acknowledge: true, heartbeat: true, register: true };
  const server = new WebSocketServer({
    host: "127.0.0.1", port: 0,
    handleProtocols: (offered) => {
      protocols.push(...offered);
      return offered.has("abr") && offered.has(`abr-token.${config.daemon.token}`) ? "abr" : false;
    },
  });
  context.after(async () => {
    for (const bridge of bridges) await bridge.stop();
    for (const socket of connections) socket.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(home, { recursive: true, force: true });
  });
  server.on("connection", (socket, request) => {
    assert.equal(request.url, "/bridge/extension");
    connections.push(socket);
    socket.on("message", (raw) => {
      const frame = wireSchema.parse(JSON.parse(raw.toString()));
      frames.push({ socket, frame });
      if (frame.type === "register" && state.register) {
        socket.send(JSON.stringify({ type: "registered", sessionId: `${config.machineId}:extension:${frame.session.nativeSessionId}` }));
        registered?.();
      } else if (frame.type === "event" && state.acknowledge) {
        socket.send(JSON.stringify({ type: "ack", eventId: frame.event.id }));
      } else if (frame.type === "heartbeat" && state.heartbeat) {
        socket.send(JSON.stringify(frame));
      }
    });
  });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  config.daemon.port = address.port;
  await writeFile(join(home, "config.json"), JSON.stringify(config), { mode: 0o600 });
  async function start(currentSession = session) {
    const count = frames.filter(({ frame }) => frame.type === "register").length;
    const bridge = await startBridge({
      session: currentSession, home, log: (message) => logs.push(message),
      reconnectMinMs: 10, reconnectMaxMs: 40, heartbeatMs: 1000, shutdownGraceMs: 0,
      ...options,
    });
    bridges.push(bridge);
    await until(() => frames.filter(({ frame }) => frame.type === "register").length, (length) => length > count);
    await delay(10);
    return bridge;
  }
  const bridge = await start();
  const sessionId = `${config.machineId}:extension:${session.sessionId}`;
  const send = (command: unknown) => {
    const socket = connections.at(-1);
    assert.ok(socket);
    socket.send(JSON.stringify({ type: "command", command }));
  };
  const command = (text = "fixture prompt"): Command => ({
    id: randomUUID(), sessionId, generation: bridge.generation, kind: "prompt", text,
  });
  const results = (id: string) => frames.flatMap(({ frame }) => frame.type === "result" && frame.result.commandId === id ? [frame.result] : []);
  return { home, config, session, logs, frames, connections, protocols, state, bridge, start, send, command, results };
}

test("startup capability discovery runs concurrently and shares one binding snapshot", async () => {
  const session = new FakeSession();
  const calls: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  session.rpc = {
    metadata: {
      snapshot: async () => { calls.push("snapshot"); await gate; return { sessionId: session.sessionId, workingDirectory: process.cwd(), isRemote: false }; },
      isProcessing: async () => ({ processing: false }),
    },
    extensions: { list: async () => { calls.push("extensions"); await gate; return { extensions: [{ name: "abr" }] }; }, reload: async () => {} },
    commands: { list: async () => { calls.push("commands"); await gate; return { commands: [] }; }, invoke: async () => ({ kind: "text" }), enqueue: async () => ({ queued: true }) },
    queue: { pendingItems: async () => { calls.push("queue"); await gate; return { items: [] }; },
      updateText: async () => ({ updated: true }), removeAt: async () => ({ removed: true }) },
  };
  const discovery = inputCapabilities(session, 1000, async () => {});
  try {
    await delay(0);
    assert.deepEqual([...calls].sort(), ["commands", "extensions", "queue", "snapshot"]);
  } finally { release(); await discovery; }
  const capabilities = await discovery;
  assert.ok(capabilities.slashCommands.some(command => command.name === "exit"));
  assert.ok(capabilities.slashCommands.some(command => command.name === "restart"));
  assert.equal(capabilities.messageControls?.queue, true);
  assert.equal(session.prompts.length, 0);
});

test("extension registers before optional model metadata completes", async context => {
  let release!: () => void, snapshots = 0;
  const registered = new Promise<void>(resolve => { release = resolve; });
  const f = await fixture(context, { metadataTimeoutMs: 200, closeHost: async () => {} }, session => {
    session.rpc = {
      metadata: { snapshot: async () => { snapshots++; return { sessionId: session.sessionId, workingDirectory: process.cwd(), isRemote: false }; } },
      model: { getCurrent: async () => { await registered; return { modelId: "ready-model" }; },
        list: async () => { await registered; return { list: [{ id: "ready-model" }] }; } },
    };
  }, release);
  assert.equal(f.bridge.registration.model, "ready-model");
  assert.equal(snapshots, 1);
  await until(() => f.frames.some(({ frame }) => frame.type === "session-metadata" && frame.metadata.model === "ready-model"), Boolean);
  assert.equal(f.session.prompts.length, 0);
});

test("images enter the native SDK as blobs and durable receipts reject changed attachments", async context => {
  const f = await fixture(context);
  const image = { mimeType: "image/png", name: "test.png",
    data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aA1sAAAAASUVORK5CYII=" };
  const command = { ...f.command(""), attachments: [image], mode: "enqueue" };
  const decode = context.mock.method(globalThis, "atob");
  assert.equal(f.bridge.registration.capabilities.input?.images, true);
  f.send(command);
  await until(() => f.results(command.id), results => results.some(result => result.status === "accepted"));
  assert.equal(decode.mock.callCount(), 1, "Validate the owned input once before queuing it");
  assert.deepEqual(f.session.prompts, [{ prompt: "", mode: "enqueue",
    attachments: [{ type: "blob", data: image.data, mimeType: image.mimeType, displayName: image.name }] }]);
  f.send(command);
  await until(() => f.results(command.id).length, length => length === 2);
  assert.equal(decode.mock.callCount(), 2);
  assert.equal(f.session.prompts.length, 1);
  f.send({ ...command, attachments: [{ ...image, name: "changed.png" }] });
  await until(() => f.results(command.id), results => results.some(result => result.status === "rejected"));
  assert.equal(decode.mock.callCount(), 3);
  assert.equal(f.session.prompts.length, 1);
});

test("ten 512 KiB images fit one command frame and reach the SDK together", async context => {
  const f = await fixture(context);
  const bytes = Buffer.alloc(512 * 1024);
  Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB", "base64").copy(bytes);
  const image = { mimeType: "image/png", data: bytes.toString("base64") };
  const command = { ...f.command(""), attachments: Array(10).fill(image), mode: "immediate" };
  f.send(command);
  await until(() => f.results(command.id), results => results.some(result => result.status === "accepted"));
  assert.equal(f.session.prompts.length, 1);
  assert.equal(f.session.prompts[0]?.attachments?.length, 10);
});

test("queued input reuses validation while dispatch checks the current model and parsed slash command", async context => {
  const f = await fixture(context, {}, session => {
    session.rpc = { model: {
      getCurrent: async () => ({ modelId: "image-model" }),
      list: async () => ({ list: [
        { id: "image-model", capabilities: { supports: { vision: true } } },
        { id: "text-model", capabilities: { supports: { vision: false } } },
      ] }),
    } };
  });
  let finish!: (messageId: string) => void;
  f.session.sendImpl = () => new Promise(resolve => { finish = resolve; });
  const first = f.command("hold the queue");
  f.send(first);
  await until(() => f.session.prompts.length, count => count === 1);
  const decode = context.mock.method(globalThis, "atob");
  const image = { ...f.command(""), attachments: [{ mimeType: "image/png",
    data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aA1sAAAAASUVORK5CYII=" }] };
  const help = { ...f.command("/help"), kind: "slash" };
  try {
    f.send(image);
    f.send(help);
    await until(() => decode.mock.callCount(), count => count === 1);
    f.session.emit("session.model_change", { newModel: "text-model" });
  } finally {
    f.session.sendImpl = undefined;
    finish("accepted");
  }
  await until(() => f.results(help.id).length, count => count === 1);
  assert.equal(f.results(first.id)[0]?.status, "accepted");
  assert.equal(f.results(image.id)[0]?.status, "rejected");
  assert.match(f.results(image.id)[0]?.error ?? "", /does not support images/);
  assert.equal(f.results(help.id)[0]?.status, "completed");
  assert.match(f.results(help.id)[0]?.output ?? "", /\/status/);
  assert.equal(f.session.prompts.length, 1);
  assert.equal(decode.mock.callCount(), 1, "Queueing must not repeat static image validation");
});

test("timed-out image deliveries retain their memory budget until the native SDK settles", async context => {
  const f = await fixture(context, { commandTimeoutMs: 20 });
  const releases: (() => void)[] = [];
  f.session.sendImpl = () => new Promise(resolve => releases.push(() => resolve("late")));
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aA1sAAAAASUVORK5CYII=", "base64");
  const image = { mimeType: "image/png", data: Buffer.concat([png, Buffer.alloc(250 * 1024)]).toString("base64") };
  let full = false;
  for (let index = 0; index < 14; index++) {
    const command = { ...f.command(""), mode: "immediate", attachments: Array(4).fill(image) };
    f.send(command);
    const results = await until(() => f.results(command.id), results => results.length > 0);
    if (results[0]!.status === "rejected") { assert.match(results[0]!.error!, /capacity/); full = true; break; }
    assert.equal(results[0]!.status, "delivery_unknown");
  }
  assert.equal(full, true);
  const stop = { ...f.command(), kind: "interrupt", text: undefined };
  f.send(stop);
  await until(() => f.results(stop.id), results => results.some(result => result.status === "completed"));
  f.session.sendImpl = undefined;
  for (const release of releases) release();
  await delay(10);
  const next = { ...f.command(""), mode: "immediate", attachments: Array(4).fill(image) };
  f.send(next);
  await until(() => f.results(next.id), results => results.some(result => result.status === "accepted"));
});

test("installer is idempotent, respects scope/home, protects modifications and removes only its file", async () => {
  const home = await mkdtemp(join(process.cwd(), ".abr-install-"));
  const previous = process.env.COPILOT_HOME;
  process.env.COPILOT_HOME = join(home, "copilot");
  try {
    const expected = join(home, "copilot", "extensions", "erga", "extension.mjs");
    const absent = await extensionStatus();
    assert.equal(absent.path, expected);
    assert.equal(absent.installed, false);
    assert.equal(absent.installedFingerprint, null);
    assert.equal(await installExtension(), expected);
    const source = await readFile(new URL("../../extensions/copilot/extension.mjs", import.meta.url), "utf8");
    assert.equal(await readFile(expected, "utf8"), source);
    assert.equal(await installExtension(), expected);
    assert.equal((await extensionStatus()).installed, true);
    const sibling = join(dirname(expected), "keep.txt");
    await writeFile(sibling, "not owned by abr");
    await writeFile(expected, "locally customized");
    await assert.rejects(() => installExtension(), /--force/);
    await assert.rejects(() => removeExtension(), /--force/);
    assert.equal(await readFile(expected, "utf8"), "locally customized");
    await installExtension({ force: true });
    await removeExtension();
    await removeExtension();
    assert.equal(await readFile(sibling, "utf8"), "not owned by abr");
    assert.equal((await extensionStatus()).installed, false);
    const project = { scope: "project" as const, projectDir: join(home, "project") };
    assert.equal(await installExtension(project), join(project.projectDir, ".github", "extensions", "erga", "extension.mjs"));
    assert.equal((await extensionStatus(project)).installed, true);
    await removeExtension(project);
  } finally {
    if (previous === undefined) delete process.env.COPILOT_HOME;
    else process.env.COPILOT_HOME = previous;
    await rm(home, { recursive: true, force: true });
  }
});

test("installer refuses symlinked managed files and directories", async () => {
  if (process.platform === "win32") return;
  const home = await mkdtemp(join(process.cwd(), ".abr-install-link-"));
  const options = { scope: "project" as const, projectDir: home, force: true };
  try {
    const destination = (await extensionStatus(options)).path;
    await mkdir(dirname(destination), { recursive: true });
    const target = join(home, "keep.mjs");
    await writeFile(target, "keep");
    await symlink(target, destination);
    await assert.rejects(() => installExtension(options), /non-regular/);
    await assert.rejects(() => removeExtension(options), /non-regular/);
    assert.equal(await readFile(target, "utf8"), "keep");
    await rm(destination);
    await rm(dirname(destination), { recursive: true });
    await symlink(home, dirname(destination));
    await assert.rejects(() => installExtension(options), /linked extension directory/);
  } finally { await rm(home, { recursive: true, force: true }); }
});

for (const scenario of [
  { name: "supports the legacy SDK", namespaces: ["@github"], failure: "" },
  { name: "supports the current SDK", namespaces: ["@microsoft"], failure: "" },
  { name: "does not fall back after a current SDK dependency error", namespaces: ["@microsoft", "@github"], failure: "dependency" },
  { name: "does not retry a rejected current SDK join", namespaces: ["@microsoft", "@github"], failure: "join" },
]) test(`installed entrypoint ${scenario.name} when imported by a host bootstrap`, async (context) => {
  const home = await mkdtemp(join(process.cwd(), ".abr-bootstrap-"));
  const bridgeHome = join(home, "abr");
  const config = await initialize(bridgeHome);
  const daemon = await startDaemon({
    host: "127.0.0.1", port: 0, token: config.daemon.token, home: bridgeHome, machineId: config.machineId,
  });
  const address = daemon.server.address();
  assert.ok(address && typeof address !== "string");
  config.daemon.port = address.port;
  await writeFile(join(bridgeHome, "config.json"), JSON.stringify(config), { mode: 0o600 });
  const projectDir = join(home, "project");
  const entry = await installExtension({ scope: "project", projectDir });
  for (const namespace of scenario.namespaces) {
    const sdk = join(projectDir, "node_modules", namespace, "copilot-sdk");
    await mkdir(sdk, { recursive: true });
    await writeFile(join(sdk, "package.json"), JSON.stringify({
      name: `${namespace}/copilot-sdk`, type: "module", exports: { "./extension": "./extension.mjs" },
    }));
    await writeFile(join(sdk, "extension.mjs"), `
    ${namespace === "@microsoft" && scenario.failure === "dependency" ? 'import "./missing-sdk-dependency.mjs";' : ""}
    export async function joinSession(options) {
      if (options?.tools?.length) throw new Error("Unexpected session tools");
      ${namespace === "@microsoft" && scenario.failure === "join" ? `
        const error = new Error("Cannot find package '@microsoft/copilot-sdk' inside joinSession");
        error.code = "ERR_MODULE_NOT_FOUND";
        throw error;
      ` : ""}
      return {
        sessionId: "host-bootstrap-fixture-${namespace.slice(1)}",
        on() { return () => {}; },
        async send() { return "accepted"; },
        async abort() {},
      };
    }
  `);
  }
  const child = spawn(process.execPath, ["--input-type=module", "--eval", `await import(${JSON.stringify(pathToFileURL(entry).href)});`], {
    env: { ...process.env, ABR_HOME: bridgeHome }, stdio: ["ignore", "pipe", "pipe"],
  });
  let diagnostics = "";
  child.stderr.on("data", (data: Buffer) => { diagnostics += data.toString(); });
  context.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill("SIGTERM");
      await exited;
    }
    await daemon.close();
    await rm(home, { recursive: true, force: true });
  });
  if (scenario.failure) {
    const [code] = await once(child, "exit", { signal: AbortSignal.timeout(10000) });
    assert.equal(code, 1, diagnostics);
    assert.match(diagnostics, /Extension startup failed/);
    assert.match(diagnostics, scenario.failure === "dependency" ? /missing-sdk-dependency/ : /inside joinSession/);
    assert.equal(daemon.store.sessions().length, 0);
  } else {
    const sessions = await until(() => daemon.store.sessions(), (items) => items.some((item) => item.connected));
    assert.equal(sessions[0]?.nativeSessionId, `host-bootstrap-fixture-${scenario.namespaces[0]!.slice(1)}`, diagnostics);
    assert.equal(sessions[0]?.extensionVersion, (await extensionStatus()).bundledVersion);
  }
});

test("runtime config validates credentials, private permissions and IPv6 endpoints without dependencies", async () => {
  const home = await mkdtemp(join(process.cwd(), ".abr-runtime-config-"));
  try {
    await assert.rejects(() => readExtensionConfig(home), /erga init/);
    const config = await initialize(home);
    assert.deepEqual(await readExtensionConfig(home), config);
    assert.equal(daemonUrl({ host: "::1", port: 7788 }), "ws://[::1]:7788/bridge/extension");
    assert.equal(daemonUrl({ host: "[::1]", port: 7788 }), "ws://[::1]:7788/bridge/extension");
    for (const host of ["user@example.com", "host/path", "host?query", "[::bad::]", "host#fragment"]) {
      assert.throws(() => daemonUrl({ host, port: 7788 }));
    }
    await writeFile(join(home, "config.json"), '{"token":"do-not-leak-this",');
    await assert.rejects(() => readExtensionConfig(home), (error: Error) => {
      assert.equal(error.message, "Invalid JSON in erga configuration");
      return true;
    });
    await writeFile(join(home, "config.json"), JSON.stringify({ ...config, daemon: { ...config.daemon, token: "invalid" } }));
    await assert.rejects(() => readExtensionConfig(home), /Invalid erga daemon configuration/);
    if (process.platform !== "win32") {
      await writeFile(join(home, "config.json"), JSON.stringify(config));
      await chmod(join(home, "config.json"), 0o644);
      await assert.rejects(() => readExtensionConfig(home), /private permissions/);
      await chmod(join(home, "config.json"), 0o600);
      await chmod(home, 0o755);
      await assert.rejects(() => readExtensionConfig(home), /private permissions/);
    }
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("native WebSocket registers foreground identity and forwards only allowlisted event metadata", async (context) => {
  const f = await fixture(context, { heartbeatMs: 20 });
  const registered = f.frames.find(({ frame }) => frame.type === "register")?.frame;
  assert.ok(registered?.type === "register");
  assert.equal(registered.session.nativeSessionId, f.session.sessionId);
  assert.equal(registered.session.generation, f.bridge.generation);
  assert.equal(registered.session.pid, process.ppid);
  assert.equal(registered.session.cwd, process.cwd());
  assert.equal(registered.session.activity, "unknown");
  assert.deepEqual(registered.session.capabilities, {
    read: true, prompt: true, interrupt: true, terminal: false, interactions: false, input: f.bridge.registration.capabilities.input,
  });
  assert.deepEqual(registered.session.capabilities.input?.modes, ["auto", "enqueue", "immediate"]);
  assert.equal(registered.session.capabilities.input?.defaultMode, "immediate");
  assert.deepEqual(f.protocols, ["abr", `abr-token.${f.config.daemon.token}`]);
  f.session.emit("assistant.reasoning", { content: "private reasoning" });
  f.session.emit("system.message", { content: "private instructions" });
  f.session.emit("user.message", { content: "hidden skill", source: "skill-fixture" });
  f.session.emit("assistant.message", { content: "public reply", messageId: "m1", encryptedContent: "private", reasoning: "private" });
  f.session.emit("user.message", { content: "public prompt\nsecond line", transformedContent: "private wrapping", attachments: ["private path"] });
  f.session.emit("tool.execution_start", { toolCallId: "t1", toolName: "bash", arguments: { command: "private" } });
  f.session.emit("tool.execution_complete", { toolCallId: "t1", success: false, result: { content: "private result" }, error: { message: "private args" } });
  f.session.emit("permission.requested", { requestId: "p1", permissionRequest: { kind: "shell", fullCommandText: "private command" } });
  f.session.emit("session.idle", { aborted: false });
  f.session.emit("session.error", { errorType: "fixture", message: "public error", stack: "private stack" });
  const events = await until(
    () => f.frames.flatMap(({ frame }) => frame.type === "event" ? [frame.event] : []),
    (items) => items.length === 7,
  );
  assert.equal(events[0]?.type, "assistant.message");
  assert.equal(events[0]?.data.messageId, "m1");
  assert.equal(events[1]?.type, "user.message");
  assert.equal(events[1]?.data.attachmentCount, 1);
  assert.deepEqual(events[4]?.data.permissionRequest, { kind: "shell" });
  assert.ok(events.every((event) => event.generation === f.bridge.generation && event.sessionId === f.command().sessionId));
  assert.doesNotMatch(JSON.stringify(events), /private|hidden skill|public reply|public prompt|public error/);
  for (const event of events) {
    for (const field of ["content", "arguments", "output", "error", "result", "message"]) assert.equal(event.data[field], undefined);
  }
  await until(() => f.frames.some(({ frame }) => frame.type === "heartbeat"), Boolean);
  assert.equal(f.logs.length, 7);
  assert.ok(f.logs.every((entry) => entry.startsWith("Copilot public metadata ")));
});

test("empty tool envelopes are not exported as blank assistant messages", async (context) => {
  const f = await fixture(context);
  f.session.emit("assistant.message", { content: "", toolRequests: [{ name: "bash" }], reasoningText: "never-export-internal" });
  f.session.emit("assistant.message", { content: " \n\t ", encryptedContent: "never-export-encrypted" });
  f.session.emit("assistant.message", { content: [{ type: "text", text: "Visible " }, { type: "reasoning", text: "never-export-internal" }, { type: "output_text", text: "text" }] });
  f.session.emit("user.message", { content: "", attachments: [{ type: "file", path: "/private/attachment" }], turnId: "turn-a" });
  const exported = await until(
    () => f.frames.flatMap(({ frame }) => frame.type === "event" ? [frame.event] : []),
    (events) => events.length === 2,
  );
  assert.equal(exported[0]?.type, "assistant.message");
  assert.equal(exported[0]?.data.content, undefined);
  assert.equal(exported[1]?.data.attachmentCount, 1);
  assert.equal(exported[1]?.data.turnId, "turn-a");
  assert.doesNotMatch(JSON.stringify(exported), /never-export|private\/attachment|Visible text/);
});

test("native subagent lifecycles preserve public names and parentage without conflating task launches", async (context) => {
  const f = await fixture(context);
  f.session.emit("subagent.started", {
    toolCallId: "launch-a", agentName: "research", agentDisplayName: "API investigator",
    agentDescription: `Inspect documented APIs ${f.config.daemon.token}`, parentId: "parent-worker",
    agentType: "research", executionMode: "background", model: "fixture-model", resumable: false,
    prompt: "never-export-prompt", reasoningText: "never-export-reasoning", tools: ["never-export-tools"],
  }, "worker-a");
  f.session.emit("subagent.started", {
    toolCallId: "launch-b", agentName: "reviewer", agentDisplayName: "Test reviewer", agentDescription: "Check coverage",
  }, "worker-b");
  f.session.emit("tool.execution_complete", {
    toolCallId: "launch-a", toolName: "task", success: true, result: { content: "never-parse-name-or-status" },
  });
  f.session.emit("assistant.message", { content: "Still investigating" }, "worker-a");
  f.session.emit("assistant.message", { content: "Independent review" }, "worker-b");
  f.session.emit("assistant.message", { content: "Root response" });
  f.session.emit("assistant.message", { content: "Unknown worker response" }, "worker-unknown");
  f.session.emit("tool.execution_start", { toolCallId: "shared-id", toolName: "view" }, "worker-a");
  f.session.emit("tool.execution_start", { toolCallId: "shared-id", toolName: "rg" }, "worker-b");
  f.session.emit("tool.execution_start", { toolCallId: "shared-id", toolName: "bash" });
  f.session.emit("tool.execution_complete", { toolCallId: "shared-id", success: true }, "worker-b");
  f.session.emit("tool.execution_complete", { toolCallId: "shared-id", success: true }, "worker-a");
  f.session.emit("tool.execution_complete", { toolCallId: "shared-id", success: true });
  f.session.emit("subagent.configured", { model: "resolved", multiTurn: true, contextTier: "default", reasoningEffort: "high", systemPrompt: "never-export-system" }, "worker-a");
  f.session.emit("subagent.completed", { toolCallId: "launch-a", agentName: "research", agentDisplayName: "API investigator", cancelled: true, durationMs: 123 }, "worker-a");
  f.session.emit("subagent.failed", { toolCallId: "launch-b", agentName: "reviewer", agentDisplayName: "Test reviewer", error: `Failed ${f.config.server.token}`, stack: "never-export-stack" }, "worker-b");
  f.session.emit("subagent.selected", { agentName: "custom-root", agentDisplayName: "Custom root", tools: ["never-export-tools"] });
  f.session.emit("subagent.deselected", { prompt: "never-export-prompt" });
  const events = await until(
    () => f.frames.flatMap(({ frame }) => frame.type === "event" ? [frame.event] : []),
    (items) => items.length === 18,
  );
  const message = events.find((event) => event.type === "assistant.message" && event.data.agentId === "worker-a")!;
  assert.equal(message.data.agentId, "worker-a");
  assert.equal(message.data.agentName, "research");
  assert.equal(message.data.agentDisplayName, "API investigator");
  assert.match(String(message.data.agentDescription), /Inspect documented APIs \[redacted\]/);
  assert.equal(message.data.parentToolCallId, "launch-a");
  assert.equal(message.data.parentId, "parent-worker");
  assert.equal(message.data.status, undefined);
  assert.equal(events.find((event) => event.type === "assistant.message" && event.data.agentId === "worker-b")?.data.parentToolCallId, "launch-b");
  for (const agentId of [undefined, "worker-unknown"]) {
    const hint = events.find((event) => event.type === "assistant.message" && event.data.agentId === agentId);
    assert.ok(hint);
    assert.equal(hint.data.agentName, undefined);
  }
  assert.ok(events.filter((event) => event.type === "assistant.message").every((event) => event.data.content === undefined));
  const completedTools = events.filter((event) => event.type === "tool.execution_complete" && event.data.toolCallId === "shared-id");
  assert.deepEqual(completedTools.map((event) => [event.data.agentId, event.data.toolName]), [
    ["worker-b", "rg"], ["worker-a", "view"], [undefined, "bash"],
  ]);
  assert.equal(events.filter((event) => event.type === "subagent.completed").length, 1);
  assert.equal(events.find((event) => event.type === "subagent.completed")?.data.cancelled, true);
  assert.equal(events.find((event) => event.type === "subagent.failed")?.data.error, undefined);
  assert.equal(events.find((event) => event.type === "subagent.selected")?.data.agentId, undefined);
  assert.doesNotMatch(JSON.stringify(events), /never-export|never-parse/);
  assert.ok(!JSON.stringify(events).includes(f.config.daemon.token));
  assert.ok(!JSON.stringify(events).includes(f.config.server.token));
});

test("subagent public metadata is bounded and malformed identities never become root events", async (context) => {
  const f = await fixture(context);
  f.session.emit("subagent.started", {
    toolCallId: "launch", agentName: "n".repeat(1000), agentDisplayName: "d".repeat(1000),
    agentDescription: "x".repeat(10000), parentId: "p".repeat(300),
  }, "worker");
  f.session.emit("subagent.failed", { toolCallId: "launch", agentName: { private: true }, error: "e".repeat(10000), durationMs: -1 }, "worker");
  f.session.emit("session.shutdown", { shutdownType: "routine" }, "a".repeat(257));
  f.session.emit("assistant.message", { content: "Root still here", parentToolCallId: "legacy-launch" });
  const events = await until(
    () => f.frames.flatMap(({ frame }) => frame.type === "event" ? [frame.event] : []),
    (items) => items.length === 3,
  );
  assert.equal(String(events[0]?.data.agentName).length, 512);
  assert.equal(String(events[0]?.data.agentDisplayName).length, 512);
  assert.equal(String(events[0]?.data.agentDescription).length, 4096);
  assert.equal(events[0]?.data.parentId, undefined);
  assert.equal(events[1]?.data.error, undefined);
  assert.equal(events[1]?.data.durationMs, undefined);
  assert.equal(events[2]?.data.parentToolCallId, "legacy-launch");
  assert.equal(f.session.listeners.size, 1);
  assert.equal(f.bridge.registration.activity, "unknown");
  assert.ok(f.logs.some((entry) => /Invalid sub-agent identifier/.test(entry)));
});

test("nested lifecycle subject IDs remain distinct from spawning parents and launch tool IDs", async (context) => {
  const f = await fixture(context);
  f.session.emit("subagent.started", {
    toolCallId: "root-launch", agentName: "parent-agent", agentDisplayName: "Parent worker", agentDescription: "Coordinate",
  }, "parent-instance");
  f.session.emit("tool.execution_start", { toolCallId: "child-launch", toolName: "task" }, "parent-instance");
  f.session.emit("subagent.started", {
    toolCallId: "child-launch", agentName: "child-agent", agentDisplayName: "Child worker",
    agentDescription: "Inspect", parentId: "parent-instance",
  }, "child-instance");
  f.session.emit("subagent.completed", {
    toolCallId: "child-launch", agentName: "child-agent", agentDisplayName: "Child worker",
  }, "child-instance");
  f.session.emit("assistant.message", { content: "Parent still coordinating" }, "parent-instance");
  f.session.emit("assistant.message", { content: "Child result" }, "child-instance");
  f.session.emit("subagent.started", {
    toolCallId: "unidentified-launch", agentName: "unidentified", agentDisplayName: "Unidentified", agentDescription: "Unknown owner",
  });
  f.session.emit("assistant.message", { content: "Root remains root" });
  const events = await until(
    () => f.frames.flatMap(({ frame }) => frame.type === "event" ? [frame.event] : []),
    (items) => items.length === 8,
  );
  const launch = events[1]!.data;
  assert.equal(launch.agentId, "parent-instance");
  assert.equal(launch.toolCallId, "child-launch");
  assert.equal(launch.parentToolCallId, "root-launch");
  const started = events[2]!.data;
  assert.equal(started.agentId, "child-instance");
  assert.equal(started.parentId, "parent-instance");
  assert.equal(started.toolCallId, "child-launch");
  assert.equal(events[3]?.data.agentId, "child-instance");
  assert.equal(events[4]?.data.agentName, "parent-agent");
  assert.equal(events[4]?.data.parentToolCallId, "root-launch");
  assert.equal(events[5]?.data.agentName, "child-agent");
  assert.equal(events[5]?.data.parentId, "parent-instance");
  assert.equal(events[5]?.data.parentToolCallId, "child-launch");
  assert.equal(events[6]?.data.agentId, undefined);
  assert.equal(events[7]?.data.agentId, undefined);
  assert.equal(events[7]?.data.agentName, undefined);
});

test("child activity, title and shutdown cannot overwrite root registration or stop the bridge", async (context) => {
  const f = await fixture(context);
  const title = f.bridge.registration.title;
  f.session.emit("user.message", { content: "Root working" });
  for (const type of ["session.idle", "session.error", "permission.requested", "user_input.requested", "session.shutdown"]) {
    f.session.emit(type, { requestId: "child-request", shutdownType: "routine" }, "worker");
    assert.equal(f.bridge.registration.activity, "running", type);
  }
  f.session.emit("session.title_changed", { title: "Child title" }, "worker");
  f.session.emit("session.idle", { parentToolCallId: "legacy-child" });
  assert.equal(f.bridge.registration.activity, "running");
  assert.equal(f.bridge.registration.title, title);
  assert.equal(f.session.listeners.size, 1);
  f.session.emit("session.idle", {});
  f.session.emit("user.message", { content: "Child working" }, "worker");
  f.session.emit("tool.execution_start", { toolCallId: "child-tool", toolName: "view" }, "worker");
  assert.equal(f.bridge.registration.activity, "idle");
  await until(() => f.frames.filter(({ frame }) => frame.type === "event").length, (length) => length === 11);
  assert.equal(f.connections.length, 1);
  assert.equal(f.session.aborts, 0);
  f.session.emit("session.shutdown", { shutdownType: "routine" });
  await until(() => f.session.listeners.size, (length) => length === 0);
});

test("tool detail settings never authorize producer body forwarding", async (context) => {
  const f = await fixture(context);
  await setToolDetailCapture(true, f.home);
  await f.bridge.stop();
  await f.start();
  f.session.emit("tool.execution_start", {
    toolCallId: "detail-call", toolName: "bash",
    arguments: { command: "curl -H 'Authorization: Bearer fixture-credential' https://example.invalid", apiKey: "hidden-api-key", token: f.config.server.token },
  });
  f.session.emit("tool.execution_complete", {
    toolCallId: "detail-call", success: false,
    result: { content: "short version", detailedContent: `Detailed result ${f.config.daemon.token}`, binaryResultsForLlm: [{ data: "never-forward-binary" }] },
    error: { message: "password=hidden-password", stack: "never-forward-stack" },
  });
  const completed = await until(
    () => f.frames.flatMap(({ frame }) => frame.type === "event" && frame.event.type === "tool.execution_complete" && frame.event.data.toolCallId === "detail-call" ? [frame.event] : []),
    (events) => events.length === 1,
  );
  const data = completed[0]!.data;
  assert.equal(data.toolName, "bash");
  assert.equal(data.detailsCaptured, undefined);
  assert.equal(data.detailsRedacted, undefined);
  assert.equal(typeof data.startedAt, "string");
  assert.equal(data.hasError, true);
  assert.equal(data.success, false);
  for (const field of ["arguments", "output", "error", "result"]) assert.equal(data[field], undefined);
  const serialized = JSON.stringify(data);
  for (const secret of ["curl", "Detailed result", "short version", "fixture-credential", "hidden-api-key", "hidden-password", f.config.server.token, f.config.daemon.token, "never-forward-binary", "never-forward-stack"]) {
    assert.equal(serialized.includes(secret), false);
  }
  f.session.emit("tool.execution_start", { toolCallId: "large-detail", toolName: "view", arguments: { text: "x".repeat(100000) } });
  f.session.emit("tool.execution_complete", { toolCallId: "large-detail", success: true, result: { content: "y".repeat(100000) } });
  const large = await until(
    () => f.frames.flatMap(({ frame }) => frame.type === "event" && frame.event.type === "tool.execution_complete" && frame.event.data.toolCallId === "large-detail" ? [frame.event] : []),
    (events) => events.length === 1,
  );
  assert.equal(large[0]!.data.detailsTruncated, undefined);
  assert.equal(large[0]!.data.arguments, undefined);
  assert.equal(large[0]!.data.output, undefined);
  assert.ok(Buffer.byteLength(JSON.stringify(large[0])) < 4096);
});

test("commands preserve prompts, validate targets, deduplicate and persist private receipts", async (context) => {
  const f = await fixture(context);
  const command = f.command("line one\nline two");
  f.send(command);
  await until(() => f.results(command.id), (items) => items.length === 1);
  assert.equal(f.results(command.id)[0]?.status, "accepted");
  assert.equal(f.results(command.id)[0]?.messageId, "accepted-message-id");
  assert.deepEqual(f.session.prompts, [{ prompt: command.kind === "prompt" ? command.text : "", mode: "immediate" }]);
  assert.equal(f.results(command.id)[0]?.mode, "immediate");
  f.send(command);
  await until(() => f.results(command.id), (items) => items.length === 2);
  f.send({ ...command, text: "different task" });
  await until(() => f.results(command.id), (items) => items.length === 3);
  assert.equal(f.results(command.id).at(-1)?.status, "rejected");
  assert.equal(f.session.prompts.length, 1);
  const invalid = [
    { ...f.command(), generation: "stale" },
    { ...f.command(), sessionId: "other-session" },
    { ...f.command(), text: "" },
    { ...f.command(), text: "   " },
    { ...f.command(), text: "x".repeat(65537) },
    { ...f.command(), text: "!echo fixture" },
    { ...f.command(), text: "Please inspect @src/example.ts" },
    { ...f.command(), attachments: [{ type: "file", path: "example.ts" }] },
    { ...f.command(), kind: "interrupt", text: "not allowed" },
    { ...f.command(), kind: "terminal" },
  ];
  for (const item of invalid) f.send(item);
  for (const item of invalid) {
    await until(() => f.results(item.id), (items) => items.length === 1);
    assert.equal(f.results(item.id)[0]?.status, "rejected");
  }
  const interrupt = { id: randomUUID(), sessionId: command.sessionId, generation: command.generation, kind: "interrupt" };
  f.send(interrupt);
  await until(() => f.results(interrupt.id), (items) => items.length === 1);
  assert.equal(f.results(interrupt.id)[0]?.status, "completed");
  assert.equal(f.session.aborts, 1);
  const root = join(f.home, "copilot-commands");
  const directory = join(root, (await readdir(root))[0]!);
  const receipt = join(directory, `${command.id}.json`);
  const saved = JSON.parse(await readFile(receipt, "utf8")) as { result: { status: string } };
  assert.equal(saved.result.status, "accepted");
  assert.doesNotMatch(await readFile(receipt, "utf8"), /line one|line two/);
  if (process.platform !== "win32") {
    assert.equal((await stat(directory)).mode & 0o777, 0o700);
    assert.equal((await stat(receipt)).mode & 0o777, 0o600);
  }
});

test("registration derives the session's own cwd and title from public SDK metadata", async (context) => {
  const f = await fixture(context);
  await f.bridge.stop();
  f.session.rpc = {
    metadata: {
      snapshot: async () => ({
        sessionId: f.session.sessionId, workingDirectory: "/fixture/session-cwd", initialName: "Named foreground session",
      }),
    },
  };
  const next = await f.start();
  assert.equal(next.registration.cwd, "/fixture/session-cwd");
  assert.equal(next.registration.title, "Named foreground session");
  assert.equal(next.registration.activity, "unknown");
});

test("registration prefers the current workspace name over construction names and skips empty or foreign names", async (context) => {
  for (const [workspace, initialName, summary, expected] of [
    [{ id: "fixture-foreground", name: "Current renamed session", user_named: true }, "Old startup name", "Automatic summary", "Current renamed session"],
    [{ id: "another-session", name: "Foreign workspace" }, "Own startup name", "Own summary", "Own startup name"],
    [{ id: "fixture-foreground", name: "   " }, "", "Generated session name", "Generated session name"],
    [null, "", "", `Copilot: fixture-cwd`],
  ] as const) {
    const f = await fixture(context, {}, (session) => {
      session.rpc = { metadata: { snapshot: async () => ({
        sessionId: session.sessionId, workingDirectory: "/fixture/fixture-cwd", workspace, initialName, summary,
      }) } };
    });
    assert.equal(f.bridge.registration.title, expected);
  }
});

test("session identity uses credential-free SDK status and model changes preserve message and tool provenance", async (context) => {
  let authReads = 0;
  let modelReads = 0;
  let login = "octocat";
  const f = await fixture(context, {}, (session) => {
    session.rpc = {
      gitHubAuth: { getStatus: async () => { authReads++; return { isAuthenticated: true, login, host: "https://github.com" }; } },
      model: {
        getCurrent: async () => { modelReads++; return { modelId: "first-model" }; },
        list: async () => ({ list: [{ id: "first-model", name: "First Model" }, { id: "next-model", name: "Next Model" }] }),
      },
    };
  });
  assert.deepEqual(f.bridge.registration.user, { login: "octocat", host: "github.com" });
  assert.equal(f.bridge.registration.model, "first-model");
  assert.equal(f.bridge.registration.modelName, "First Model");
  f.session.emit("user.message", { content: "Public request", model: "undocumented-user-model" });
  f.session.emit("assistant.turn_start", { turnId: "turn", model: "first-model" });
  f.session.emit("tool.execution_start", { toolCallId: "old-tool", toolName: "view" });
  f.session.emit("session.model_change", { newModel: "next-model", previousModel: "first-model", source: "slash_command" });
  f.session.emit("assistant.message", { content: "Already in flight", turnId: "turn" });
  f.session.emit("tool.execution_complete", { toolCallId: "old-tool", success: true });
  f.session.emit("assistant.turn_end", { turnId: "turn" });
  f.session.emit("assistant.message", { content: "New model response" });
  f.session.emit("assistant.message", { content: "Explicit routing", model: "routed-model" });
  const events = await until(
    () => f.frames.flatMap(({ frame }) => frame.type === "event" ? [frame.event] : []),
    (items) => items.length === 7,
  );
  assert.deepEqual(events.map((event) => event.data.model), ["first-model", "first-model", "next-model", "first-model", "first-model", "next-model", "routed-model"]);
  assert.equal(events[6]?.data.modelName, undefined);
  assert.equal(events[0]?.data.user && (events[0].data.user as { login: string }).login, "octocat");
  assert.equal(authReads, 1, "messages do not poll auth");
  assert.equal(modelReads, 1, "messages and native model changes do not poll selected model");
  const updates = f.frames.flatMap(({ frame }) => frame.type === "session-metadata" ? [frame] : []);
  assert.equal(updates.at(-1)?.metadata.model, "next-model");
  assert.equal(updates.at(-1)?.generation, f.bridge.generation);
  assert.equal(f.connections.length, 1);
  login = "next-user";
  f.session.emit("session.info", { infoType: "authentication", message: "Not parsed for identity" });
  await until(() => f.bridge.registration.user?.login, (value) => value === "next-user");
  assert.equal(authReads, 2);
  assert.equal((events[0]?.data.user as { login: string }).login, "octocat", "historical identities are immutable");
  const command = f.command("Still same target");
  f.send(command);
  await until(() => f.results(command.id).length, (count) => count === 1);
  assert.equal(f.results(command.id)[0]?.status, "accepted");
});

test("root inter-agent and autopilot user events never acquire the authenticated human sender", async (context) => {
  const f = await fixture(context, {}, (session) => {
    session.rpc = { gitHubAuth: { getStatus: async () => ({ isAuthenticated: true, login: "octocat", host: "github.com" }) } };
  });
  f.session.emit("user.message", { content: "Peer agent message", source: "agent-peer" });
  f.session.emit("user.message", { content: "Auto continuation", isAutopilotContinuation: true });
  const events = await until(
    () => f.frames.flatMap(({ frame }) => frame.type === "event" ? [frame.event] : []),
    (items) => items.length === 2,
  );
  assert.ok(events.every((event) => event.data.user === undefined));
});

test("unknown and legacy child models never inherit the root model or human identity", async (context) => {
  const f = await fixture(context, {}, (session) => {
    session.rpc = {
      gitHubAuth: { getStatus: async () => ({ isAuthenticated: true, login: "octocat", host: "github.com" }) },
      model: { getCurrent: async () => ({ modelId: "root-model" }) },
    };
  });
  f.session.emit("assistant.turn_start", { turnId: "root-turn", model: "root-model" });
  f.session.emit("assistant.message", { content: "Unknown child" }, "child");
  f.session.emit("user.message", { content: "Internal child instruction" }, "child");
  f.session.emit("assistant.message", { content: "Legacy child", parentToolCallId: "parent" });
  f.session.emit("subagent.configured", { model: "child-model" }, "child");
  f.session.emit("assistant.message", { content: "Configured child" }, "child");
  f.session.emit("session.model_change", { newModel: "second-child-model" }, "child");
  f.session.emit("assistant.message", { content: "Updated child" }, "child");
  f.session.emit("tool.execution_start", { toolCallId: "collision", toolName: "root" });
  f.session.emit("tool.execution_start", { toolCallId: "collision", toolName: "legacy", parentToolCallId: "parent" });
  f.session.emit("tool.execution_complete", { toolCallId: "collision", parentToolCallId: "parent", success: true });
  const events = await until(
    () => f.frames.flatMap(({ frame }) => frame.type === "event" ? [frame.event] : []),
    (items) => items.length === 10,
  );
  for (const entry of events.slice(0, 3)) {
    assert.equal(entry.data.model, undefined);
    assert.equal(entry.data.user, undefined);
  }
  assert.equal(events[4]?.data.model, "child-model");
  assert.equal(events[6]?.data.model, "second-child-model");
  assert.equal(events[9]?.data.model, undefined);
  assert.equal(events[9]?.data.user, undefined);
  assert.equal(events[9]?.data.toolName, "legacy");
  assert.equal(f.bridge.registration.model, "root-model");
});

test("unsupported, failed and absent SDK identity metadata remains absent with bounded diagnostics", async (context) => {
  let calls = 0;
  const f = await fixture(context, { metadataTimeoutMs: 20 }, (session) => {
    session.rpc = {
      metadata: { snapshot: async () => { throw new Error("never-log-sensitive-error"); } },
      gitHubAuth: { getStatus: async () => { calls++; return new Promise(() => {}); } },
      model: { getCurrent: async () => ({}) },
    };
  });
  assert.equal(f.bridge.registration.user, undefined);
  assert.equal(f.bridge.registration.model, undefined);
  for (let i = 0; i < 10; i++) {
    f.session.emit("session.info", { infoType: "authentication", message: "ignored" });
    f.session.emit("assistant.message", { content: `Unknown ${i}` });
  }
  const events = await until(
    () => f.frames.flatMap(({ frame }) => frame.type === "event" ? [frame.event] : []),
    (items) => items.length === 10,
  );
  assert.ok(events.every((event) => event.data.user === undefined && event.data.model === undefined));
  assert.equal(calls, 1, "a timed-out SDK read cannot create unbounded abandoned RPCs");
  assert.ok(f.logs.length <= 6);
  assert.match(f.logs.join("\n"), /SDK read failed or timed out/);
  assert.doesNotMatch(f.logs.join("\n"), /never-log-sensitive-error/);
});

test("metadata snapshot fallback and model startup races preserve authoritative events", async (context) => {
  const f = await fixture(context, {}, (session) => {
    session.rpc = {
      metadata: { snapshot: async () => ({ sessionId: session.sessionId, workingDirectory: process.cwd(), selectedModel: "snapshot-model" }) },
      gitHubAuth: { getStatus: async () => ({ isAuthenticated: true, login: "enterprise-user", host: "https://github.example.com" }) },
      model: { getCurrent: async () => {
        session.emit("session.model_change", { newModel: "authoritative-model" });
        return { modelId: "stale-model" };
      } },
    };
  });
  assert.equal(f.bridge.registration.model, "authoritative-model");
  assert.equal(f.bridge.registration.user?.displayName, undefined);
  assert.deepEqual(f.bridge.registration.user, { login: "enterprise-user", host: "github.example.com" });
  await f.bridge.stop();
  f.session.rpc!.model!.getCurrent = async () => ({});
  const fallback = await f.start();
  assert.equal(fallback.registration.model, "snapshot-model");
  assert.equal(fallback.registration.modelName, undefined);
  await fallback.stop();
  f.session.rpc!.gitHubAuth!.getStatus = async () => ({ isAuthenticated: false, login: "not-authenticated", host: "github.com" });
  const anonymous = await f.start();
  assert.equal(anonymous.registration.user, undefined);
});

test("interrupt bypasses in-flight prompts and uncertain deliveries are never retried after restart", async (context) => {
  const f = await fixture(context);
  let finish: ((value: string) => void) | undefined;
  f.session.sendImpl = () => new Promise<string>((resolve) => { finish = resolve; });
  const first = f.command();
  const interrupt = { id: randomUUID(), sessionId: first.sessionId, generation: first.generation, kind: "interrupt" };
  f.send(first);
  await until(() => f.session.prompts.length, (count) => count === 1);
  f.send(first);
  f.send(interrupt);
  await until(() => f.results(interrupt.id).length, (count) => count === 1);
  assert.equal(f.session.aborts, 1);
  assert.ok(finish);
  finish("accepted");
  await until(() => f.results(first.id).length, (count) => count === 1);
  assert.equal(f.session.aborts, 1);
  f.session.sendImpl = async () => { throw new Error("RPC disconnected after sending"); };
  const uncertain = f.command("do not repeat");
  f.send(uncertain);
  await until(() => f.results(uncertain.id).length, (count) => count === 1);
  assert.equal(f.results(uncertain.id)[0]?.status, "delivery_unknown");
  f.send(uncertain);
  await until(() => f.results(uncertain.id).length, (count) => count === 2);
  assert.equal(f.session.prompts.length, 2);
  await f.bridge.stop();
  const nextSession = new FakeSession();
  const next = await f.start(nextSession);
  assert.notEqual(next.generation, f.bridge.generation);
  f.send({ ...uncertain, generation: next.generation });
  await until(() => f.results(uncertain.id).length, (count) => count === 3);
  assert.equal(f.results(uncertain.id).at(-1)?.status, "delivery_unknown");
  assert.equal(f.results(uncertain.id).at(-1)?.generation, next.generation);
  f.send({ ...first, generation: next.generation });
  await until(() => f.results(first.id).length, (count) => count === 2);
  assert.equal(f.results(first.id).at(-1)?.status, "accepted");
  assert.equal(nextSession.prompts.length, 0);
  f.connections.at(-1)!.terminate();
  await until(() => f.results(first.id).length, (count) => count === 3);
  assert.equal(f.results(first.id).at(-1)?.status, "accepted");
  assert.equal(f.results(first.id).at(-1)?.generation, next.generation);
  assert.equal(nextSession.prompts.length, 0);
});

test("a persisted in-flight claim survives a lost SDK response and prevents restart redelivery", async (context) => {
  const f = await fixture(context);
  f.session.sendImpl = () => new Promise<string>(() => {});
  const command = f.command("in-flight fixture");
  f.send(command);
  await until(() => f.session.prompts.length, (count) => count === 1);
  const root = join(f.home, "copilot-commands");
  const directory = join(root, (await readdir(root))[0]!);
  const receipt = join(directory, `${command.id}.json`);
  assert.equal((JSON.parse(await readFile(receipt, "utf8")) as { result: { status: string } }).result.status, "delivery_unknown");
  await f.bridge.stop();
  const nextSession = new FakeSession();
  const next = await f.start(nextSession);
  f.send({ ...command, generation: next.generation });
  await until(() => f.results(command.id).length, (count) => count === 1);
  assert.equal(f.results(command.id)[0]?.status, "delivery_unknown");
  assert.equal(nextSession.prompts.length, 0);
  await writeFile(receipt, "corrupted receipt", { mode: 0o600 });
  f.send({ ...command, generation: next.generation });
  await until(() => f.results(command.id).length, (count) => count === 2);
  assert.equal(f.results(command.id).at(-1)?.status, "delivery_unknown");
  assert.equal(nextSession.prompts.length, 0);
  assert.ok(f.logs.some((message) => /Corrupt erga command receipt/.test(message)));
});

test("receipt claim storage recovers for new commands without retrying rejected commands", async context => {
  const f = await fixture(context);
  const directory = join(f.home, "copilot-commands", createHash("sha256").update(f.session.sessionId).digest("hex"));
  const unavailable = `${directory}-unavailable`;
  await rename(directory, unavailable);
  const rejected = f.command("never resend this rejected input");
  f.send(rejected);
  await until(() => f.results(rejected.id).length, count => count === 1);
  assert.equal(f.results(rejected.id)[0]?.status, "rejected");
  assert.match(f.results(rejected.id)[0]?.error ?? "", /persist.*no task was sent/i);
  assert.equal(f.session.prompts.length, 0);

  await rename(unavailable, directory);
  f.send(rejected);
  await until(() => f.results(rejected.id).length, count => count === 2);
  assert.equal(f.results(rejected.id).at(-1)?.status, "rejected");
  assert.equal(f.session.prompts.length, 0);
  const freshText = "new explicit input after recovery";
  const fresh = f.command(freshText);
  f.send(fresh);
  await until(() => f.results(fresh.id).length, count => count === 1);
  assert.equal(f.results(fresh.id)[0]?.status, "accepted");
  f.send({ ...rejected, text: "different input with a failed ID" });
  await until(() => f.results(rejected.id).length, count => count === 3);
  assert.match(f.results(rejected.id).at(-1)?.error ?? "", /different input/);
  f.connections.at(-1)!.terminate();
  await until(() => f.results(fresh.id).length, count => count === 2);
  assert.deepEqual(f.session.prompts.map(prompt => prompt.prompt), [freshText]);
});

test("receipt completion storage recovers without resending uncertain work across reload", async context => {
  const f = await fixture(context);
  const directory = join(f.home, "copilot-commands", createHash("sha256").update(f.session.sessionId).digest("hex"));
  const unavailable = `${directory}-unavailable`;
  f.session.sendImpl = async () => {
    await rename(directory, unavailable);
    return "native-message-already-accepted";
  };
  const uncertain = f.command("already entered native SDK");
  f.send(uncertain);
  await until(() => f.results(uncertain.id).length, count => count === 1);
  assert.equal(f.results(uncertain.id)[0]?.status, "delivery_unknown");
  assert.equal(f.session.prompts.length, 1);
  await rename(unavailable, directory);
  f.session.sendImpl = undefined;
  f.send(uncertain);
  await until(() => f.results(uncertain.id).length, count => count === 2);
  assert.equal(f.results(uncertain.id).at(-1)?.status, "delivery_unknown");
  const fresh = f.command("separate explicit command");
  f.send(fresh);
  await until(() => f.results(fresh.id).length, count => count === 1);
  assert.equal(f.results(fresh.id)[0]?.status, "accepted");
  assert.equal(f.session.prompts.length, 2);
  await f.bridge.stop();
  const nextSession = new FakeSession();
  const next = await f.start(nextSession);
  f.send({ ...uncertain, generation: next.generation });
  await until(() => f.results(uncertain.id).length, count => count === 3);
  assert.equal(f.results(uncertain.id).at(-1)?.status, "delivery_unknown");
  assert.equal(nextSession.prompts.length, 0);
});

test("a corrupt receipt isolates its command instead of disabling fresh commands", async context => {
  const f = await fixture(context);
  const command = f.command("command with an unreadable receipt");
  const directory = join(f.home, "copilot-commands", createHash("sha256").update(f.session.sessionId).digest("hex"));
  const path = join(directory, `${command.id}.json`);
  await writeFile(path, "corrupt", { mode: 0o600 });
  f.send(command);
  await until(() => f.results(command.id).length, count => count === 1);
  assert.equal(f.results(command.id)[0]?.status, "delivery_unknown");
  const freshText = "independent new command";
  const fresh = f.command(freshText);
  f.send(fresh);
  await until(() => f.results(fresh.id).length, count => count === 1);
  assert.equal(f.results(fresh.id)[0]?.status, "accepted");
  await rm(path);
  f.send(command);
  await until(() => f.results(command.id).length, count => count === 2);
  assert.equal(f.results(command.id).at(-1)?.status, "delivery_unknown");
  assert.deepEqual(f.session.prompts.map(prompt => prompt.prompt), [freshText]);
});

test("ordinary input uses CLI-style immediate delivery even with background work; only explicit Queue enqueues", async (context) => {
  let processing = false;
  let processingReads = 0;
  const f = await fixture(context, {}, (session) => {
    session.rpc = { metadata: { isProcessing: async () => { processingReads++; return { processing }; } } };
  });
  assert.equal(processingReads, 1, "startup probes activity once");
  processingReads = 0;
  const cases = [
    { busy: false, mode: undefined, expected: "immediate" },
    { busy: false, mode: "auto", expected: "immediate" },
    { busy: true, mode: "auto", expected: "immediate" },
    { busy: true, mode: undefined, expected: "immediate" },
    { busy: false, mode: "enqueue", expected: "enqueue" },
    { busy: true, mode: "immediate", expected: "immediate" },
  ] as const;
  for (const item of cases) {
    processing = item.busy;
    if (processing) f.session.emit("tool.execution_start", { toolCallId: randomUUID(), toolName: "bash" });
    const command = { ...f.command(), ...(item.mode ? { mode: item.mode } : {}) };
    f.send(command);
    await until(() => f.results(command.id).length, (count) => count === 1);
    assert.equal(f.session.prompts.at(-1)?.mode, item.expected);
    assert.equal(f.results(command.id)[0]?.mode, item.expected);
    assert.equal(f.results(command.id)[0]?.status, "accepted");
  }
  delete f.session.rpc;
  f.session.emit("session.idle", {});
  const idle = f.command();
  f.send(idle);
  await until(() => f.results(idle.id).length, (count) => count === 1);
  assert.equal(f.session.prompts.at(-1)?.mode, "immediate");
  f.session.emit("permission.requested", { permissionRequest: { kind: "shell" } });
  const busy = f.command();
  f.send(busy);
  await until(() => f.results(busy.id).length, (count) => count === 1);
  assert.equal(f.session.prompts.at(-1)?.mode, "immediate");
  assert.equal(processingReads, 0, "background-processing state is not a prompt-routing signal");
  assert.equal(f.session.aborts, 0, "ordinary sends never cancel background work");
});

test("mode-affecting command ID conflicts are rejected both in flight and from durable receipts", async (context) => {
  const f = await fixture(context);
  let finish!: (messageId: string) => void;
  f.session.sendImpl = () => new Promise((resolve) => { finish = resolve; });
  const command = { ...f.command(), mode: "enqueue" };
  f.send(command);
  await until(() => f.session.prompts.length, (count) => count === 1);
  f.send({ ...command, mode: "immediate" });
  await until(() => f.results(command.id).length, (count) => count === 1);
  assert.equal(f.results(command.id)[0]?.status, "rejected");
  finish("accepted");
  await until(() => f.results(command.id).length, (count) => count === 2);
  f.send({ ...command, mode: "auto" });
  await until(() => f.results(command.id).length, (count) => count === 3);
  assert.equal(f.results(command.id).at(-1)?.status, "rejected");
  assert.equal(f.session.prompts.length, 1);
});

test("legacy no-mode receipts replay without redelivery after a bridge upgrade", async (context) => {
  const f = await fixture(context);
  const command = f.command();
  f.send(command);
  await until(() => f.results(command.id).length, (count) => count === 1);
  const root = join(f.home, "copilot-commands");
  const path = join(root, (await readdir(root))[0]!, `${command.id}.json`);
  const record = JSON.parse(await readFile(path, "utf8")) as { fingerprint: string; result: { mode?: string } };
  record.fingerprint = createHash("sha256").update(JSON.stringify([
    command.sessionId, command.kind, command.kind === "prompt" ? command.text : null,
  ])).digest("hex");
  delete record.result.mode;
  await writeFile(path, JSON.stringify(record), { mode: 0o600 });
  f.send(command);
  await until(() => f.results(command.id).length, (count) => count === 2);
  assert.equal(f.results(command.id).at(-1)?.status, "accepted");
  f.send({ ...command, mode: "immediate" });
  await until(() => f.results(command.id).length, (count) => count === 3);
  assert.equal(f.results(command.id).at(-1)?.status, "rejected");
  assert.equal(f.session.prompts.length, 1);
});

test("full prompt queue cannot block immediate steering or interrupts", async (context) => {
  const f = await fixture(context, { maxQueuedCommands: 1, maxCommands: 1 });
  let finish!: (messageId: string) => void;
  f.session.sendImpl = () => f.session.prompts.length === 1
    ? new Promise((resolve) => { finish = resolve; }) : Promise.resolve("steered");
  const first = f.command();
  f.send(first);
  await until(() => f.session.prompts.length, (count) => count === 1);
  const overflow = f.command("must not send");
  const steer = { ...f.command("steer fixture"), mode: "immediate" };
  const interrupt = { id: randomUUID(), sessionId: first.sessionId, generation: first.generation, kind: "interrupt" };
  f.send(overflow);
  f.send(steer);
  f.send(interrupt);
  for (const command of [overflow, steer, interrupt]) {
    await until(() => f.results(command.id).length, (count) => count === 1);
  }
  assert.equal(f.results(overflow.id)[0]?.status, "rejected");
  assert.equal(f.results(steer.id)[0]?.status, "accepted");
  assert.equal(f.results(interrupt.id)[0]?.status, "completed");
  assert.equal(f.session.aborts, 1);
  assert.equal(f.session.prompts.length, 2);
  finish("accepted");
});

test("timed-out delivery produces one durable uncertain receipt and never retries or later claims acceptance", async (context) => {
  const f = await fixture(context, { commandTimeoutMs: 40 });
  let finish!: (messageId: string) => void;
  f.session.sendImpl = () => new Promise((resolve) => { finish = resolve; });
  const command = f.command();
  f.send(command);
  await until(() => f.results(command.id).length, (count) => count === 1);
  assert.equal(f.results(command.id)[0]?.status, "delivery_unknown");
  finish("late acceptance");
  f.send(command);
  await until(() => f.results(command.id).length, (count) => count === 2);
  assert.equal(f.results(command.id).at(-1)?.status, "delivery_unknown");
  assert.equal(f.session.prompts.length, 1);
});

test("ordinary sends do not depend on background-processing lookup availability", async (context) => {
  let reads = 0;
  const f = await fixture(context, {}, (session) => {
    session.rpc = { metadata: { isProcessing: async () => { reads++; throw new Error("state unavailable"); } } };
  });
  assert.equal(reads, 1, "startup attempted to read activity");
  reads = 0;
  const command = f.command();
  f.send(command);
  await until(() => f.results(command.id).length, (count) => count === 1);
  assert.equal(f.results(command.id)[0]?.status, "accepted");
  assert.equal(f.session.prompts[0]?.mode, "immediate");
  assert.equal(reads, 0);
});

test("prompts with selected models keep queue order and never send before the requested model is confirmed", async context => {
  let modelId = "first", processing = true, nativeItems = [{ id: "older", kind: "message", displayText: "" }];
  const calls: string[] = [];
  const f = await fixture(context, {}, session => {
    session.rpc = {
      metadata: { isProcessing: async () => ({ processing }) },
      queue: { pendingItems: async () => ({ items: nativeItems }) },
      model: {
        getCurrent: async () => ({ modelId }),
        switchTo: async options => {
          calls.push(`switch ${options.modelId}`);
          modelId = options.modelId;
          return { modelId };
        },
      },
    };
    session.sendImpl = async () => {
      calls.push(`send ${session.prompts.at(-1)?.prompt} as ${modelId}`);
      processing = true;
      return `message-${calls.length}`;
    };
  });
  const same = { ...f.command("steer"), mode: "immediate", model: { id: "first" } };
  f.send(same);
  await until(() => f.results(same.id).at(-1)?.status, status => status === "accepted");
  assert.deepEqual(calls, ["send steer as first"]);
  const a = { ...f.command("one"), mode: "enqueue", model: { id: "second" } };
  const b = { ...f.command("two"), mode: "enqueue", model: { id: "first" } };
  f.send(a);
  f.send(b);
  await delay(280);
  assert.deepEqual(calls, ["send steer as first"], "running turn is not interrupted");
  processing = false;
  await delay(280);
  assert.deepEqual(calls, ["send steer as first"], "older native queue items are not bypassed");
  nativeItems = [];
  await until(() => f.results(a.id).at(-1)?.status, status => status === "accepted");
  assert.deepEqual(calls, ["send steer as first", "switch second", "send one as second"]);
  processing = false;
  await until(() => f.results(b.id).at(-1)?.status, status => status === "accepted");
  assert.deepEqual(calls, ["send steer as first", "switch second", "send one as second", "switch first", "send two as first"]);
  assert.deepEqual(f.session.prompts.map(prompt => prompt.mode), ["immediate", "enqueue", "enqueue"]);
  f.send({ ...b, model: { id: "second" } });
  await until(() => f.results(b.id).length, count => count === 2);
  assert.equal(f.results(b.id).at(-1)?.status, "rejected");
  assert.equal(f.session.prompts.length, 3);
  assert.equal(f.session.aborts, 0);
});

test("a model switch awaiting local confirmation rejects the prompt without sending it", async context => {
  const f = await fixture(context, {}, session => {
    session.rpc = {
      metadata: { isProcessing: async () => ({ processing: false }) },
      queue: { pendingItems: async () => ({ items: [] }) },
      model: { getCurrent: async () => ({ modelId: "before" }),
        switchTo: async () => ({ status: "confirmation_required", confirmation: {} }) },
    };
  });
  const command = { ...f.command("do not send under the old model"), model: { id: "after" } };
  f.send(command);
  await until(() => f.results(command.id).length, count => count === 1);
  assert.equal(f.results(command.id)[0]?.status, "rejected");
  assert.equal(f.session.prompts.length, 0);
});

test("an expired model-bound prompt is never sent when the session later becomes idle", async context => {
  let processing = true, switches = 0;
  const f = await fixture(context, { modelWaitMs: 35 }, session => {
    session.rpc = {
      metadata: { isProcessing: async () => ({ processing }) },
      queue: { pendingItems: async () => ({ items: [] }) },
      model: { getCurrent: async () => ({ modelId: "before" }),
        switchTo: async options => { switches++; return { modelId: options.modelId }; } },
    };
  });
  const command = { ...f.command("never send this late"), mode: "enqueue", model: { id: "after" } };
  f.send(command);
  await until(() => f.results(command.id).length, count => count === 1);
  assert.equal(f.results(command.id)[0]?.status, "rejected");
  processing = false;
  f.send(command);
  await until(() => f.results(command.id).length, count => count === 2);
  assert.equal(switches, 0);
  assert.equal(f.session.prompts.length, 0);
});

test("model Apply switches during a running turn without waiting for idle or reverting on stale readback", async context => {
  let switches = 0;
  const f = await fixture(context, {}, session => {
    session.rpc = { model: {
      getCurrent: async () => ({ modelId: "before" }),
      switchTo: async options => {
        switches++;
        return options.deferIfModelChangeQueued ? { deferred: true } : { modelId: options.modelId };
      },
    } };
  });
  f.session.emit("assistant.turn_start", { turnId: "active" });
  const command = { ...f.command("/model next-model"), kind: "slash" };
  f.send(command);
  await until(() => f.results(command.id).length, count => count === 1);
  assert.equal(f.results(command.id)[0]?.status, "completed");
  assert.equal(f.bridge.registration.model, "next-model");
  assert.equal(f.bridge.registration.activity, "running");
  assert.equal(switches, 1);
  assert.equal(f.session.aborts, 0);
  assert.equal(f.session.prompts.length, 0);
});

test("model reasoning is validated against the catalogue and switched atomically", async context => {
  const switches: unknown[] = [];
  const f = await fixture(context, {}, session => {
    session.rpc = { model: {
      getCurrent: async () => ({ modelId: "reasoning-model", reasoningEffort: "high" }),
      list: async () => ({ list: [{ id: "reasoning-model", capabilities: { supports: { reasoning_effort: ["low", "high"] } } }] }),
      switchTo: async options => { switches.push(options); return { modelId: options.modelId }; },
    } };
  });
  assert.equal(f.bridge.registration.reasoningEffort, "high");
  assert.deepEqual(f.bridge.registration.models?.[0]?.supportedReasoningEfforts, ["low", "high"]);
  for (const [suffix, expected] of [["--reasoning low", "completed"], ["--reasoning-default", "completed"],
    ["--reasoning extreme", "rejected"], ["--reasoning high extra", "rejected"]]) {
    const command = { ...f.command(`/model reasoning-model ${suffix}`), kind: "slash" };
    f.send(command);
    await until(() => f.results(command.id).length, count => count === 1);
    assert.equal(f.results(command.id)[0]?.status, expected);
  }
  assert.deepEqual(switches, ["low", null].map(reasoningEffort => ({
    modelId: "reasoning-model", reasoningEffort, requireAvailable: true, runCompactionPreflight: true, deferIfModelChangeQueued: false,
  })));
  f.session.emit("session.model_change", { newModel: "reasoning-model", reasoningEffort: null });
  assert.equal(f.bridge.registration.reasoningEffort, undefined);
  assert.equal(f.session.prompts.length, 0);
});

test("an unconfirmed model switch remains uncertain rather than claiming a safe rejection", async (context) => {
  let attempts = 0;
  const f = await fixture(context, {}, (session) => {
    session.rpc = { model: {
      getCurrent: async () => ({ modelId: "before" }),
      switchTo: async () => { attempts++; return { modelId: "not-confirmed" }; },
    } };
  });
  const command = { ...f.command("/model requested"), kind: "slash" };
  f.send(command);
  await until(() => f.results(command.id).length, (count) => count === 1);
  assert.equal(f.results(command.id)[0]?.status, "delivery_unknown");
  f.send(command);
  await until(() => f.results(command.id).length, (count) => count === 2);
  assert.equal(attempts, 1);
  assert.equal(f.session.prompts.length, 0);
});

for (const format of ["sdk", "native"]) test(`${format} context tiers are validated, confirmed and published without sending prompts or repeating a switch`, async context => {
  const switches: unknown[] = [];
  let contextTier = "default";
  const f = await fixture(context, {}, session => {
    session.rpc = {
      model: {
        getCurrent: async () => ({ modelId: "tiered", contextTier }),
        list: async () => ({ list: [
          { id: "tiered", supportedReasoningEfforts: ["high"], ...(format === "sdk"
            ? { supportedContextTiers: ["default", "long_context"] }
            : { capabilities: { limits: { max_context_window_tokens: 1000000, max_output_tokens: 128000 } },
              billing: { token_prices: { default: { max_prompt_tokens: 72000 }, long_context: { max_prompt_tokens: 872000 } } } }) },
          { id: "legacy" },
        ] }),
        switchTo: async options => {
          switches.push(options);
          contextTier = options.contextTier!;
          session.emit("session.model_change", { newModel: options.modelId });
          return { modelId: options.modelId };
        },
      },
      metadata: { contextInfo: async () => ({ contextInfo: { totalTokens: 12345, limit: contextTier === "default" ? 200000 : 1000000 } }) },
    };
  });
  assert.equal(f.bridge.registration.contextTier, "default");
  assert.match(f.bridge.registration.capabilities.input?.slashCommands.find(command => command.name === "model")?.usage ?? "", /--context/);
  for (const tier of ["long_context", "default"]) {
    const command = { ...f.command(`/model tiered --reasoning high --context ${tier}`), kind: "slash" };
    f.send(command);
    await until(() => f.results(command.id).length, count => count === 1);
    assert.equal(f.results(command.id)[0]?.status, "completed");
    assert.match(f.results(command.id)[0]?.output ?? "", new RegExp(`Context tier: ${tier}`));
    await until(() => f.bridge.registration.contextTier, value => value === tier);
    await until(() => f.bridge.registration.usage?.context?.tokenLimit, value => value === (tier === "default" ? 200000 : 1000000));
    f.send(command);
    await until(() => f.results(command.id).length, count => count === 2);
  }
  for (const input of ["tiered --context invented", "legacy --context long_context", "tiered --context default extra"]) {
    const command = { ...f.command(`/model ${input}`), kind: "slash" };
    f.send(command);
    await until(() => f.results(command.id).length, count => count === 1);
    assert.equal(f.results(command.id)[0]?.status, "rejected");
  }
  assert.deepEqual(switches, ["long_context", "default"].map(tier => ({
    modelId: "tiered", reasoningEffort: "high", contextTier: tier,
    requireAvailable: true, runCompactionPreflight: true, deferIfModelChangeQueued: false,
  })));
  f.session.emit("session.model_change", { newModel: "tiered", contextTier: "long_context" }, "child");
  assert.equal(f.bridge.registration.contextTier, "default");
  f.connections.at(-1)?.close();
  await until(() => f.frames.filter(({ frame }) => frame.type === "register").length, count => count === 2);
  const registration = f.frames.flatMap(({ frame }) => frame.type === "register" ? [frame.session] : []).at(-1);
  assert.equal(registration?.contextTier, "default");
  assert.equal(f.session.prompts.length, 0);
});

for (const outcome of ["confirmation", "deferred", "unconfirmed"] as const) {
  test(`context ${outcome} never auto-approves, repeats or claims the new window is active`, async context => {
    const switches: unknown[] = [];
    const f = await fixture(context, {}, session => {
      session.rpc = { model: {
        getCurrent: async () => ({ modelId: "tiered", contextTier: "default" }),
        list: async () => ({ list: [{ id: "tiered", supportedContextTiers: ["default", "long_context"] }] }),
        switchTo: async options => {
          switches.push(options);
          return { modelId: options.modelId, ...(outcome === "confirmation" ? { confirmation: { required: true } }
            : outcome === "deferred" ? { deferred: true } : {}) };
        },
      } };
    });
    const command = { ...f.command("/model tiered --context long_context"), kind: "slash" };
    f.send(command);
    await until(() => f.results(command.id).length, count => count === 1);
    assert.equal(f.results(command.id)[0]?.status, { confirmation: "rejected", deferred: "accepted", unconfirmed: "delivery_unknown" }[outcome]);
    f.send(command);
    await until(() => f.results(command.id).length, count => count === 2);
    assert.deepEqual(switches, [{
      modelId: "tiered", contextTier: "long_context", requireAvailable: true, runCompactionPreflight: true, deferIfModelChangeQueued: false,
    }]);
    assert.equal(f.bridge.registration.contextTier, "default");
    assert.equal(f.session.prompts.length, 0);
  });
}

test("a stale context metadata read cannot overwrite a newer model change", async context => {
  let current = { modelId: "tiered", contextTier: "default" };
  let delayNext = false;
  let finish!: (value: typeof current) => void;
  const f = await fixture(context, {}, session => {
    session.rpc = { model: { getCurrent: async () => {
      if (delayNext) { delayNext = false; return new Promise(resolve => { finish = resolve; }); }
      return current;
    } } };
  });
  delayNext = true;
  f.session.emit("session.model_change", { newModel: "tiered" });
  await until(() => typeof finish, value => value === "function");
  current = { modelId: "new-model", contextTier: "default" };
  f.session.emit("session.model_change", { newModel: "new-model", contextTier: "default" });
  await until(() => f.bridge.registration.contextTier, value => value === "default");
  finish({ modelId: "tiered", contextTier: "long_context" });
  await delay(20);
  assert.equal(f.bridge.registration.model, "new-model");
  assert.equal(f.bridge.registration.contextTier, "default");
  assert.equal(f.session.prompts.length, 0);
});

test("initial model metadata preserves native usage reported while the model read was pending", async context => {
  const f = await fixture(context, {}, session => {
    session.rpc = { model: { getCurrent: async () => {
      session.emit("session.usage_info", { currentTokens: 32100, tokenLimit: 200000 });
      return { modelId: "tiered", contextTier: "default" };
    } } };
  });
  assert.equal(f.bridge.registration.contextTier, "default");
  assert.equal(f.bridge.registration.usage?.context?.tokenLimit, 200000);
  assert.equal(f.bridge.registration.usage?.context?.currentTokens, 32100);
});

test("context catalog validation finishing after the command deadline never starts a switch", async context => {
  let delayed = false, switches = 0;
  const catalog = { list: [{ id: "tiered", supportedContextTiers: ["default", "long_context"] }] };
  let finish!: (value: typeof catalog) => void;
  const f = await fixture(context, { commandTimeoutMs: 30 }, session => {
    session.rpc = { model: {
      getCurrent: async () => ({ modelId: "tiered", contextTier: "default" }),
      list: async () => delayed ? new Promise(resolve => { finish = resolve; }) : catalog,
      switchTo: async options => { switches++; return { modelId: options.modelId }; },
    } };
  });
  delayed = true;
  const command = { ...f.command("/model tiered --context long_context"), kind: "slash" };
  f.send(command);
  await until(() => f.results(command.id).length, count => count === 1);
  assert.equal(f.results(command.id)[0]?.status, "delivery_unknown");
  finish(catalog);
  await delay(20);
  f.send(command);
  await until(() => f.results(command.id).length, count => count === 2);
  assert.equal(switches, 0);
  assert.equal(f.session.prompts.length, 0);
});

test("native slash commands settle late compaction receipts and deduplicate schedules without prompt emulation", async context => {
  const invocations: { name: string; input: string }[] = [];
  let finish!: (result: { kind: string; text: string }) => void;
  const f = await fixture(context, { commandTimeoutMs: 40 }, session => {
    session.rpc = {
      metadata: { isProcessing: async () => ({ processing: false }) },
      commands: {
        list: async () => ({ commands: [
          { name: "compact", description: "Compact", kind: "builtin", allowDuringAgentExecution: false },
          { name: "every", description: "Schedule", kind: "builtin", allowDuringAgentExecution: true, aliases: ["loop"] },
        ] }),
        invoke: async request => {
          invocations.push(request);
          if (request.name === "compact") return new Promise(resolve => { finish = resolve; });
          return { kind: "text", text: "\u001b[32mScheduled #1\u001b[0m" };
        },
      },
    };
  });
  const compact = { ...f.command("/compact Keep the API contracts"), kind: "slash" };
  f.send(compact);
  await until(() => f.results(compact.id).length, count => count === 1);
  assert.equal(f.results(compact.id)[0]?.status, "delivery_unknown");
  f.send(compact);
  await until(() => f.results(compact.id).length, count => count === 2);
  finish({ kind: "text", text: "Compacted." });
  await until(() => f.results(compact.id).length, count => count === 3);
  assert.equal(f.results(compact.id).at(-1)?.status, "completed");
  assert.equal(f.results(compact.id).at(-1)?.output, "Compacted.");
  f.send(compact);
  await until(() => f.results(compact.id).length, count => count === 4);
  assert.equal(f.results(compact.id).at(-1)?.status, "completed");
  const every = { ...f.command("/loop 5m Check tests\nand report failures"), kind: "slash" };
  f.send(every);
  await until(() => f.results(every.id).length, count => count === 1);
  assert.equal(f.results(every.id)[0]?.output, "Scheduled #1");
  f.send(every);
  await until(() => f.results(every.id).length, count => count === 2);
  assert.deepEqual(invocations, [
    { name: "compact", input: "Keep the API contracts" },
    { name: "every", input: "5m Check tests\nand report failures" },
  ]);
  assert.equal(f.session.prompts.length, 0);
  assert.equal(f.session.aborts, 0);
});

for (const disconnected of [false, true]) test(`native extension reload is durably claimed and not repeated after ${disconnected ? "disconnect" : "completion"}`, async context => {
  let reloads = 0, receiptPath = "";
  const f = await fixture(context, {}, session => {
    session.rpc = {
      metadata: { isProcessing: async () => ({ processing: false }) },
      extensions: { list: async () => ({ extensions: [{ name: "abr" }] }), reload: async () => {
        const receipt = JSON.parse(await readFile(receiptPath, "utf8"));
        assert.equal(receipt.result.status, "delivery_unknown", "claim must reach disk before native reload");
        reloads++;
        if (disconnected) throw new Error("Extension disconnected during native reload");
      } },
    };
  });
  assert.ok(f.bridge.registration.capabilities.input?.slashCommands.some(item => item.name === "extensions"));
  f.session.emit("session.idle", {});
  const command = { ...f.command("/extensions reload"), kind: "slash" };
  receiptPath = join(f.home, "copilot-commands", createHash("sha256").update(f.session.sessionId).digest("hex"), `${command.id}.json`);
  f.send(command);
  await until(() => f.results(command.id).length, count => count === 1);
  assert.equal(f.results(command.id)[0]?.status, disconnected ? "delivery_unknown" : "completed");
  await f.bridge.stop();
  const restarted = await f.start();
  f.session.emit("session.idle", {});
  const previous = f.results(command.id).length;
  f.send({ ...command, generation: restarted.generation });
  await until(() => f.results(command.id).length, count => count > previous);
  assert.equal(reloads, 1);
  assert.equal(f.session.prompts.length, 0);
  assert.equal(f.session.aborts, 0);
});

test("native extension reload refuses busy SDK state and a race to running during preflight", async context => {
  let processing = true, race = false, reloads = 0;
  const f = await fixture(context, {}, session => {
    session.rpc = {
      metadata: { isProcessing: async () => {
        if (race) session.emit("user.message", { content: "Work started during the read" });
        return { processing };
      } },
      extensions: { list: async () => ({ extensions: [{ name: "abr" }] }), reload: async () => { reloads++; } },
    };
  });
  for (const text of ["/extensions reload", "/extensions enable abr", "/extensions reload"]) {
    f.session.emit("session.idle", {});
    const command = { ...f.command(text), kind: "slash" };
    f.send(command);
    await until(() => f.results(command.id).length, count => count === 1);
    assert.equal(f.results(command.id)[0]?.status, "rejected");
    processing = false; race = true;
  }
  assert.equal(reloads, 0);
  assert.equal(f.session.prompts.length, 0);
});

test("timed-out extension reload preflight never invokes the native reload later", async context => {
  let reloads = 0, blocked = false;
  let finish!: (value: { processing: boolean }) => void;
  const f = await fixture(context, { commandTimeoutMs: 30 }, session => {
    session.rpc = {
      metadata: { isProcessing: async () => blocked ? new Promise(resolve => { finish = resolve; }) : { processing: false } },
      extensions: { list: async () => ({ extensions: [{ name: "abr" }] }), reload: async () => { reloads++; } },
    };
  });
  blocked = true;
  f.session.emit("session.idle", {});
  const command = { ...f.command("/extensions reload"), kind: "slash" };
  f.send(command);
  await until(() => f.results(command.id).length, count => count === 1);
  assert.equal(f.results(command.id)[0]?.status, "delivery_unknown");
  finish({ processing: false });
  await delay(20);
  f.send(command);
  await until(() => f.results(command.id).length, count => count === 2);
  assert.equal(reloads, 0);
  assert.equal(f.session.prompts.length, 0);
});

test("older runtimes do not advertise extension reload and reject it without sending input", async context => {
  let reloads = 0;
  const f = await fixture(context, {}, session => {
    session.rpc = {
      metadata: { isProcessing: async () => ({ processing: false }) },
      extensions: { list: async () => { throw new Error("Method not found"); }, reload: async () => { reloads++; } },
    };
  });
  assert.equal(f.bridge.registration.capabilities.input?.slashCommands.some(item => item.name === "extensions"), false);
  f.session.emit("session.idle", {});
  const command = { ...f.command("/extensions reload"), kind: "slash" };
  f.send(command);
  await until(() => f.results(command.id).length, count => count === 1);
  assert.equal(f.results(command.id)[0]?.status, "rejected");
  assert.equal(reloads, 0);
  assert.equal(f.session.prompts.length, 0);
});

for (const name of ["restart"]) for (const disconnected of [false, true]) test(`native ${name} uses the CLI queue, is durably claimed and not replayed after ${disconnected ? "disconnect" : "admission"}`, async context => {
  let calls = 0;
  let receiptPath = "";
  const f = await fixture(context, {}, session => {
    session.rpc = { metadata: { snapshot: async () => ({ sessionId: session.sessionId, workingDirectory: "/workspace", isRemote: false }) }, commands: {
      list: async () => ({ commands: [] }),
      invoke: async () => assert.fail("Lifecycle commands are not runtime builtins"),
      execute: async () => ({ error: `No client found for command: ${name}` }),
      enqueue: async request => {
        assert.deepEqual(request, { command: `/${name}` });
        assert.equal(JSON.parse(await readFile(receiptPath, "utf8")).result.status, "delivery_unknown");
        calls++;
        if (disconnected) throw new Error("Host disconnected");
        return { queued: true, queueId: "native-lifecycle" };
      },
    } };
  });
  const command = { ...f.command(`/${name}`), kind: "slash" };
  receiptPath = join(f.home, "copilot-commands", createHash("sha256").update(f.session.sessionId).digest("hex"), `${command.id}.json`);
  f.send(command);
  await until(() => f.results(command.id).length, count => count === 1);
  assert.equal(f.results(command.id)[0]?.status, disconnected ? "delivery_unknown" : "accepted");
  if (!disconnected) assert.match(f.results(command.id)[0]?.output ?? "", /queued.*not.*confirm/i);
  f.send(command);
  await until(() => f.results(command.id).length, count => count === 2);
  await f.bridge.stop();
  const restarted = await f.start(), previous = f.results(command.id).length;
  f.send({ ...command, generation: restarted.generation });
  await until(() => f.results(command.id).length, count => count > previous);
  assert.equal(calls, 1);
  assert.equal(f.session.prompts.length, 0);
  assert.equal(f.session.aborts, 0);
});

test("host shutdown before close acknowledgement keeps a durable uncertain receipt without resending after reload", async context => {
  let calls = 0;
  let boundSession: FakeSession;
  const configure = (session: FakeSession) => {
    boundSession = session;
    session.rpc = { metadata: { snapshot: async () => ({ sessionId: session.sessionId, workingDirectory: "/workspace", isRemote: false }) }, commands: {
      list: async () => ({ commands: [] }), invoke: async () => assert.fail("Close must use native lifecycle"),
      enqueue: async () => assert.fail("Close must not queue /exit"),
    } };
  };
  const f = await fixture(context, { closeHost: async () => {
    calls++;
    boundSession.emit("session.shutdown", { shutdownType: "routine" });
    return new Promise<never>(() => {});
  } }, configure);
  const command = { ...f.command("/exit --all-sessions"), kind: "slash" };
  f.send(command);
  await until(() => f.session.listeners.size, count => count === 0);
  await f.bridge.stop();
  const nextSession = new FakeSession();
  configure(nextSession);
  const next = await f.start(nextSession), previous = f.results(command.id).length;
  f.send({ ...command, generation: next.generation });
  await until(() => f.results(command.id).length, count => count > previous);
  assert.equal(f.results(command.id).at(-1)?.status, "delivery_unknown");
  assert.equal(calls, 1);
  assert.equal(nextSession.prompts.length, 0);
  assert.equal(nextSession.aborts, 0);
});

for (const failure of [undefined, "disconnect", "permission denied"]) test(`host close ${failure ?? "admission"} is durably claimed without queueing or replay`, async context => {
  let calls = 0;
  let receiptPath = "";
  const f = await fixture(context, { closeHost: async () => {
    assert.equal(JSON.parse(await readFile(receiptPath, "utf8")).result.status, "delivery_unknown");
    calls++;
    if (failure) throw new Error(failure);
  } }, session => {
    session.rpc = { metadata: { snapshot: async () => ({ sessionId: session.sessionId, workingDirectory: "/workspace", isRemote: false }) }, commands: {
      list: async () => ({ commands: [] }),
      invoke: async () => assert.fail("Close must not invoke a runtime builtin"),
      execute: async () => assert.fail("Close must not invoke a client-registered command"),
      enqueue: async () => assert.fail("An idle command queue cannot execute close"),
    } };
  });
  const command = { ...f.command("/exit --all-sessions"), kind: "slash" };
  receiptPath = join(f.home, "copilot-commands", createHash("sha256").update(f.session.sessionId).digest("hex"), `${command.id}.json`);
  f.send(command);
  await until(() => f.results(command.id).length, count => count === 1);
  assert.equal(f.results(command.id)[0]?.status, failure ? "delivery_unknown" : "accepted");
  if (failure) assert.ok(f.results(command.id)[0]?.error);
  else assert.match(f.results(command.id)[0]?.output ?? "", /all its sessions; exit is not yet confirmed/);
  f.send(command);
  await until(() => f.results(command.id).length, count => count === 2);
  await f.bridge.stop();
  const restarted = await f.start(), previous = f.results(command.id).length;
  f.send({ ...command, generation: restarted.generation });
  await until(() => f.results(command.id).length, count => count > previous);
  assert.equal(calls, 1);
  assert.equal(f.session.prompts.length, 0);
  assert.equal(f.session.aborts, 0);
});

for (const unavailable of ["transport", "remote", "binding"]) test(`native lifecycle controls are not advertised without a matching local ${unavailable}`, async context => {
  const f = await fixture(context, {
    ...(unavailable === "transport" ? {} : { closeHost: async () => assert.fail("Unavailable close must not be sent") }),
  }, session => {
    session.rpc = {
      metadata: { snapshot: async () => ({
      sessionId: unavailable === "binding" ? "another-session" : session.sessionId,
      workingDirectory: "/workspace", isRemote: unavailable === "remote",
    }) }, commands: {
      list: async () => ({ commands: [] }),
      invoke: async () => assert.fail("Unavailable commands must not be invoked"),
      execute: async () => assert.fail("execute alone cannot support lifecycle controls"),
      ...(unavailable === "transport" ? {} : { enqueue: async () => assert.fail("Unavailable commands must not be queued") }),
    } };
  });
  assert.equal(f.bridge.registration.capabilities.input?.slashCommands.some(item => ["exit", "restart"].includes(item.name)), false);
  const command = { ...f.command("/exit --all-sessions"), kind: "slash" };
  f.send(command);
  await until(() => f.results(command.id).length, count => count === 1);
  assert.equal(f.results(command.id)[0]?.status, "rejected");
  assert.equal(f.session.prompts.length, 0);
});

test("native close never dispatches after a timed-out binding preflight", async context => {
  let blocked = false, release!: () => void, calls = 0;
  const f = await fixture(context, { commandTimeoutMs: 30, closeHost: async () => { calls++; } }, session => {
    session.rpc = { metadata: { snapshot: async () => {
      if (blocked) await new Promise<void>(resolve => { release = resolve; });
      return { sessionId: session.sessionId, workingDirectory: "/workspace", isRemote: false };
    } }, commands: {
      list: async () => ({ commands: [] }), invoke: async () => assert.fail("Close must use native lifecycle"),
      enqueue: async () => assert.fail("Close must never queue input"),
    } };
  });
  blocked = true;
  const command = { ...f.command("/exit --all-sessions"), kind: "slash" };
  f.send(command);
  await until(() => f.results(command.id).length, count => count === 1);
  assert.equal(f.results(command.id)[0]?.status, "delivery_unknown");
  release();
  await delay(20);
  f.send(command);
  await until(() => f.results(command.id).length, count => count === 2);
  assert.equal(calls, 0);
  assert.equal(f.session.prompts.length, 0);
});

test("native close revalidates the session binding after capability discovery", async context => {
  let changed = false;
  const f = await fixture(context, { closeHost: async () => assert.fail("A changed binding must not close") }, session => {
    session.rpc = {
      metadata: { snapshot: async () => ({ sessionId: changed ? "another-session" : session.sessionId, workingDirectory: "/workspace", isRemote: false }) },
    };
  });
  assert.ok(f.bridge.registration.capabilities.input?.slashCommands.some(item => item.name === "exit"));
  changed = true;
  const command = { ...f.command("/exit --all-sessions"), kind: "slash" };
  f.send(command);
  await until(() => f.results(command.id).length, count => count === 1);
  assert.equal(f.results(command.id)[0]?.status, "rejected");
  assert.equal(f.session.prompts.length, 0);
});

test("host close signals only its original live parent and rejects reparenting or unsupported hosts", async () => {
  const signals: [number, NodeJS.Signals | number | undefined][] = [];
  let parent = 1234;
  const host: Pick<NodeJS.Process, "ppid" | "platform" | "kill"> = { get ppid() { return parent; }, platform: "linux",
    kill: (pid: number, signal?: NodeJS.Signals | number) => { signals.push([pid, signal]); return true; } };
  const close = hostClose(host)!;
  parent = 5678;
  await assert.rejects(close(), /host changed/);
  assert.deepEqual(signals, []);
  parent = 1234;
  await close();
  assert.deepEqual(signals, [[1234, "SIGTERM"]]);
  assert.equal(hostClose({ ...host, ppid: 1 }), undefined);
  assert.equal(hostClose({ ...host, ppid: -1 }), undefined);
  assert.equal(hostClose({ ...host, platform: "win32" }), undefined);
  const denied = hostClose({ ...host, kill: () => { throw new Error("Permission denied"); } })!;
  await assert.rejects(denied(), /Permission denied/);
});

test("close rejects old browser requests without explicit process-wide confirmation", async context => {
  const f = await fixture(context, { closeHost: async () => assert.fail("Unconfirmed close must not signal the host") }, session => {
    session.rpc = { metadata: { snapshot: async () => ({ sessionId: session.sessionId, workingDirectory: "/workspace", isRemote: false }) } };
  });
  for (const text of ["/exit", "/exit print", "/exit --all-sessions extra"]) {
    const command = { ...f.command(text), kind: "slash" };
    f.send(command);
    await until(() => f.results(command.id).length, count => count === 1);
    assert.equal(f.results(command.id)[0]?.status, "rejected");
    assert.match(f.results(command.id)[0]?.error ?? "", /all sessions in this CLI process/);
  }
  assert.equal(f.session.prompts.length, 0);
});

test("native command RPC failure stays uncertain and does not fall back or recreate a schedule", async context => {
  let invocations = 0;
  const f = await fixture(context, {}, session => {
    session.rpc = { commands: {
      list: async () => ({ commands: [
        { name: "every", description: "Schedule", kind: "builtin", allowDuringAgentExecution: true },
      ] }),
      invoke: async () => { invocations++; throw new Error("Connection lost after scheduling"); },
    } };
  });
  const command = { ...f.command("/every 5m Check"), kind: "slash" };
  f.send(command);
  await until(() => f.results(command.id).length, count => count === 1);
  assert.equal(f.results(command.id)[0]?.status, "delivery_unknown");
  f.send(command);
  await until(() => f.results(command.id).length, count => count === 2);
  assert.equal(f.results(command.id).at(-1)?.status, "delivery_unknown");
  assert.equal(invocations, 1);
  assert.equal(f.session.prompts.length, 0);
});

test("supported slash commands use public model APIs, return bounded output, and never become prompts", async (context) => {
  const switches: unknown[] = [];
  let confirmation = false;
  let deferred = false;
  let catalogCalls = 0;
  const f = await fixture(context, {}, (session) => {
    session.rpc = {
      commands: { list: async () => {
        catalogCalls++;
        return { commands: [{ name: "model", description: "Select a model" }, { name: "allow-all", description: "Never expose this" }] };
      } },
      metadata: { isProcessing: async () => ({ processing: false }) },
      model: {
        getCurrent: async () => ({ modelId: "fixture-model", reasoningEffort: "high" }),
        list: async () => ({ list: [{ id: "fixture-model", name: "Fixture" }, { id: "next-model" }] }),
        switchTo: async (options) => {
          switches.push(options);
          return confirmation ? { status: "confirmation_required", confirmation: {} }
            : deferred ? { deferred: true } : { modelId: options.modelId, status: "applied" };
        },
      },
    };
  });
  assert.equal(catalogCalls, 0, "registration does not depend on native terminal command discovery");
  assert.deepEqual(f.bridge.registration.capabilities.input?.slashCommands.map((entry) => entry.name), ["help", "status", "model", "models"]);
  for (const text of ["/help", "/status", "/model", "/model list", "/models", "/model next-model"]) {
    const command = { ...f.command(text), kind: "slash" };
    f.send(command);
    await until(() => f.results(command.id).length, (count) => count === 1);
    assert.equal(f.results(command.id)[0]?.status, "completed", text);
    assert.ok(f.results(command.id)[0]?.output);
    assert.ok(f.results(command.id)[0]!.output!.length <= 8192);
    if (text === "/model next-model") {
      f.send(command);
      await until(() => f.results(command.id).length, (count) => count === 2);
    }
  }
  assert.deepEqual(switches, [{
    modelId: "next-model", requireAvailable: true, runCompactionPreflight: true, deferIfModelChangeQueued: false,
  }]);
  for (const command of [
    { ...f.command("/help") },
    { ...f.command("/clear"), kind: "slash" },
    { ...f.command("/allow-all"), kind: "slash" },
    { ...f.command("/model fixture-model --allow"), kind: "slash" },
    { ...f.command("/help extra"), kind: "slash" },
    { ...f.command("/help"), kind: "slash", mode: "immediate" },
  ]) {
    f.send(command);
    await until(() => f.results(command.id).length, (count) => count === 1);
    assert.equal(f.results(command.id)[0]?.status, "rejected");
  }
  confirmation = true;
  const guarded = { ...f.command("/model next-model"), kind: "slash" };
  f.send(guarded);
  await until(() => f.results(guarded.id).length, (count) => count === 1);
  assert.equal(f.results(guarded.id)[0]?.status, "rejected");
  assert.match(f.results(guarded.id)[0]!.error!, /local Copilot terminal/);
  assert.equal(switches.length, 2, "no automatic approval or second model-switch call");
  confirmation = false;
  deferred = true;
  const queuedModel = { ...f.command("/model next-model"), kind: "slash" };
  f.send(queuedModel);
  await until(() => f.results(queuedModel.id).length, (count) => count === 1);
  assert.equal(f.results(queuedModel.id)[0]?.status, "accepted");
  assert.match(f.results(queuedModel.id)[0]!.output!, /unchanged/);
  f.session.rpc!.model!.getCurrent = async () => { throw new Error("model RPC failed"); };
  const failed = { ...f.command("/model"), kind: "slash" };
  f.send(failed);
  await until(() => f.results(failed.id).length, (count) => count === 1);
  assert.equal(f.results(failed.id)[0]?.status, "delivery_unknown");
  assert.equal(f.session.prompts.length, 0);
  assert.equal(f.session.aborts, 0);
});

test("reconnect re-registers the same generation and replays unacknowledged events and receipts, not tasks", async (context) => {
  const f = await fixture(context);
  f.state.acknowledge = false;
  f.session.emit("assistant.message", { content: "keep until ack" });
  const command = f.command();
  f.send(command);
  await until(() => f.results(command.id).length, (count) => count === 1);
  const original = f.frames.find(({ frame }) => frame.type === "event")?.frame;
  assert.ok(original?.type === "event");
  f.connections[0]!.terminate();
  await until(() => f.connections.length, (count) => count === 2);
  await until(() => f.frames.filter(({ frame }) => frame.type === "event" && frame.event.id === original.event.id).length, (count) => count === 2);
  await until(() => f.results(command.id).length, (count) => count === 2);
  const registrations = f.frames.flatMap(({ frame }) => frame.type === "register" ? [frame.session] : []);
  assert.equal(registrations.length, 2);
  assert.equal(registrations[0]?.generation, registrations[1]?.generation);
  assert.equal(f.session.prompts.length, 1);
  f.state.acknowledge = true;
  f.connections.at(-1)!.send(JSON.stringify({ type: "ack", eventId: original.event.id }));
  await delay(20);
  f.connections.at(-1)!.terminate();
  await until(() => f.connections.length, (count) => count === 3);
  await until(() => f.results(command.id).length, (count) => count === 3);
  assert.equal(f.frames.filter(({ frame }) => frame.type === "event" && frame.event.id === original.event.id).length, 2);
  assert.equal(f.session.prompts.length, 1);
});

test("event buffering is bounded and lost events produce an explicit overflow report", async (context) => {
  const f = await fixture(context, { maxPendingEvents: 2 });
  f.state.acknowledge = false;
  for (let index = 0; index < 5; index++) f.session.emit("assistant.message", { content: `event ${index}` });
  const events = await until(
    () => f.frames.flatMap(({ frame }) => frame.type === "event" ? [frame.event] : []),
    (items) => items.length === 2,
  );
  assert.equal(f.logs.filter((message) => /overflow/.test(message)).length, 1);
  f.state.acknowledge = true;
  for (const event of events) f.connections.at(-1)!.send(JSON.stringify({ type: "ack", eventId: event.id }));
  const overflow = await until(
    () => f.frames.flatMap(({ frame }) => frame.type === "event" && frame.event.data.errorType === "abr.event_overflow" ? [frame.event] : []),
    (items) => items.length === 1,
  );
  assert.equal(overflow[0]?.data.droppedEvents, 3);
  assert.equal(overflow[0]?.type, "session.error");
});

test("missing heartbeat replies trigger reconnect, while policy closure stops it", async (context) => {
  const f = await fixture(context, { heartbeatMs: 20 });
  f.state.heartbeat = false;
  await until(() => f.connections.length, (count) => count === 2);
  f.state.heartbeat = true;
  assert.ok(f.logs.some((message) => /heartbeat timed out/.test(message)));
  f.connections.at(-1)!.close(1008, "Policy rejection");
  await until(() => f.session.listeners.size, (count) => count === 0);
  await delay(70);
  assert.equal(f.connections.length, 2);
  assert.ok(f.logs.some(message => message.includes('code 1008, reason "Policy rejection"')));
});

test("registration timeout closure reconnects without losing activity or changing the binding", async context => {
  const f = await fixture(context);
  f.session.emit("tool.execution_start", { toolName: "bash", toolCallId: "active-tool" });
  f.state.register = false;
  f.connections.at(-1)!.close();
  await until(() => f.frames.filter(({ frame }) => frame.type === "register").length, count => count === 2);
  f.connections.at(-1)!.close(1008, "Registration required");
  f.state.register = true;
  await until(() => f.frames.filter(({ frame }) => frame.type === "register").length, count => count === 3);
  const registrations = f.frames.flatMap(({ frame }) => frame.type === "register" ? [frame.session] : []);
  assert.equal(registrations[2]?.generation, registrations[0]?.generation);
  assert.equal(registrations[2]?.activity, "running");
  assert.equal(f.session.listeners.size, 1);
  assert.equal(f.session.prompts.length, 0);
  assert.ok(f.logs.some(message => message.includes('reconnecting with backoff (code 1008, reason "Registration required")')));
});

for (const [code, reason] of [[1000, "Replaced"], [1008, "Registration required"]] as const) {
  test(`an established binding stops on ${code} ${reason}`, async context => {
    const f = await fixture(context);
    f.connections.at(-1)!.close(code, reason);
    await until(() => f.session.listeners.size, count => count === 0);
    await delay(70);
    assert.equal(f.connections.length, 1);
    assert.equal(f.session.aborts, 0);
    assert.ok(f.logs.some(message => message.includes(`bridge stopped (code ${code}, reason "${reason}")`)));
  });
}

test("shutdown is forwarded and stops reconnecting without aborting Copilot", async (context) => {
  const f = await fixture(context);
  f.session.emit("session.shutdown", { shutdownType: "normal", modelMetrics: { private: "usage" } });
  await until(() => f.frames.some(({ frame }) => frame.type === "event" && frame.event.type === "session.shutdown"), Boolean);
  await f.bridge.stop();
  await delay(70);
  assert.equal(f.connections.length, 1);
  assert.equal(f.session.listeners.size, 0);
  assert.equal(f.session.aborts, 0);
  assert.equal(f.frames.some(({ frame }) => frame.type === "event" && frame.event.type === "bridge.detached"), false);
});

test("stopping the extension records bridge detachment rather than a Copilot session shutdown", async (context) => {
  const f = await fixture(context);
  await f.bridge.stop();
  const detached = await until(() => f.frames.flatMap(({ frame }) =>
    frame.type === "event" && frame.event.type === "bridge.detached" ? [frame.event] : []), (events) => events.length === 1);
  assert.deepEqual(detached[0]?.data, { reason: "extension_stop" });
  assert.equal(f.frames.some(({ frame }) => frame.type === "event" && frame.event.type === "session.shutdown"), false);
  assert.equal(f.session.aborts, 0);
});

test("official runtime interoperates with the actual daemon and client using a fake Copilot session", async (context) => {
  const home = await mkdtemp(join(process.cwd(), ".abr-copilot-daemon-"));
  const previousCopilotHome = process.env.COPILOT_HOME;
  const nativeHome = join(home, "native-copilot");
  process.env.COPILOT_HOME = nativeHome;
  const session = new FakeSession(randomUUID());
  const nativeDirectory = join(nativeHome, "session-state", session.sessionId);
  await mkdir(nativeDirectory, { recursive: true, mode: 0o700 });
  const nativePath = join(nativeDirectory, "events.jsonl");
  await writeFile(nativePath, "", { mode: 0o600 });
  const config = await initialize(home);
  const daemon = await startDaemon({
    home, host: config.daemon.host, port: 0, token: config.daemon.token, machineId: config.machineId,
  });
  const address = daemon.server.address();
  assert.ok(address && typeof address !== "string");
  config.daemon.port = address.port;
  await writeFile(join(home, "config.json"), JSON.stringify(config), { mode: 0o600 });
  const logs: string[] = [];
  const bridge = await startBridge({ session, home, log: (message) => logs.push(message), shutdownGraceMs: 0 });
  context.after(async () => {
    await bridge.stop();
    await daemon.close();
    if (previousCopilotHome === undefined) delete process.env.COPILOT_HOME;
    else process.env.COPILOT_HOME = previousCopilotHome;
    await rm(home, { recursive: true, force: true });
  });
  const client = new ErgaClient(`http://127.0.0.1:${address.port}`, config.daemon.token);
  async function nativeEmit(type: string, data: Record<string, unknown>, agentId?: string): Promise<void> {
    const event = session.emit(type, data, agentId);
    await appendFile(nativePath, JSON.stringify(event) + "\n");
  }
  async function waitFor<T>(read: () => Promise<T>, ready: (value: T) => boolean): Promise<T> {
    const deadline = Date.now() + 5000;
    for (;;) {
      const value = await read();
      if (ready(value)) return value;
      if (Date.now() > deadline) throw new Error("Timed out waiting for daemon");
      await delay(10);
    }
  }
  const sessions = await waitFor(() => client.sessions(), (items) => items.length === 1);
  const registered = sessions[0]!;
  assert.equal(registered.nativeSessionId, session.sessionId);
  assert.equal(registered.activity, "unknown");
  assert.equal(registered.extensionVersion, bridge.registration.extensionVersion);
  assert.equal(registered.extensionVersion, (await extensionStatus()).bundledVersion);
  const receipt = await client.send(registered, "fixture, not a real Copilot prompt");
  const delivered = await waitFor(() => client.command(receipt.commandId), (saved) => saved.result.status === "accepted");
  assert.equal(delivered.result.status, "accepted");
  assert.equal(session.prompts.length, 1);
  await nativeEmit("assistant.message", { content: "fixture reply" });
  await nativeEmit("session.idle", {});
  const history = await waitFor(() => client.history(registered.id), (page) => page.events.length === 2);
  assert.equal(history.events[0]?.event.data.content, "fixture reply");
  assert.ok(history.historyEpoch);
  assert.equal(history.events[0]?.event.generation, `native:${history.historyEpoch}`);
  await waitFor(() => client.sessions(), (items) => items[0]?.activity === "idle");
  assert.deepEqual((await client.sessions())[0]?.lastResponse, { id: history.events[0]!.event.id, completed: true });
  assert.equal((await client.sessions())[0]?.extensionVersion, registered.extensionVersion);
  await nativeEmit("user.message", { content: "Root work continues" });
  await waitFor(() => client.sessions(), (items) => items[0]?.activity === "running");
  assert.equal((await client.sessions())[0]?.lastResponse, undefined);
  session.emit("assistant.idle", {});
  await waitFor(() => client.sessions(), items => items[0]?.activity === "idle");
  session.emit("assistant.turn_start", { turnId: "background-continuation" });
  await waitFor(() => client.sessions(), items => items[0]?.activity === "running");
  for (const type of ["session.idle", "session.error", "permission.requested", "user_input.requested", "session.shutdown"]) {
    await nativeEmit(type, { shutdownType: "routine", requestId: "child-request" }, "child-worker");
  }
  await waitFor(() => client.history(registered.id), (page) => page.events.length === 8);
  assert.equal((await client.sessions())[0]?.activity, "running");
  assert.equal((await client.sessions())[0]?.connected, true);
  assert.equal(bridge.registration.activity, "running");
  assert.equal(session.listeners.size, 1);
  await nativeEmit("session.idle", {});
  await nativeEmit("user.message", { content: "Child-only work" }, "child-worker");
  await waitFor(() => client.history(registered.id), (page) => page.events.length === 10);
  assert.equal((await client.sessions())[0]?.activity, "idle");
  const interrupt = await client.interrupt(registered);
  await waitFor(() => client.command(interrupt.commandId), (saved) => saved.result.status === "completed");
  assert.equal(session.aborts, 1);
  assert.equal(logs.length, 7);
  assert.ok(logs.every((entry) => entry.startsWith("Copilot public metadata ")));
});
