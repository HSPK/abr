import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { Server } from "node:http";
import WebSocket from "ws";
import { startServer } from "../../dist/server.js";
import { startHistoryFixtureServer } from "./history-fixture.js";
import { startDaemon } from "../../dist/daemon.js";
import { ErgaClient } from "../../dist/client.js";
import { wireSchema, type WireMessage } from "../../dist/protocol.js";
import { initialize, setToolDetailCapture } from "../../dist/shared/config.js";
import { startBridge, type CopilotEvent, type JoinedSession } from "../../extensions/copilot/runtime.mjs";
import type { InteractionSnapshot } from "../../dist/protocol/interaction-protocol.js";
import type { InspectionSnapshot } from "../../dist/protocol/session-inspection-protocol.js";

function origin(server: Server): string {
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return `http://127.0.0.1:${address.port}`;
}

async function until<T>(read: () => Promise<T>, ready: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 10000;
  for (;;) {
    const result = await read();
    if (ready(result)) return result;
    if (Date.now() > deadline) throw new Error("Timed out waiting for bridge state");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

test("explicit HTTP daemon origins authenticate with the server token and still reject browser or invalid credentials", async context => {
  const home = await mkdtemp(join(tmpdir(), "abr-http-daemon-"));
  const config = await initialize(home);
  const server = await startServer({ host: "127.0.0.2", port: 0, allowRemote: true, token: config.server.token, home });
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  context.after(async () => { await daemon?.close(); await server.close(); await rm(home, { recursive: true, force: true }); });
  const url = origin(server.server).replace("127.0.0.1", "127.0.0.2");
  const upgrades: { path: string | undefined; authorization: string | undefined; origin: string | undefined }[] = [];
  server.server.prependListener("upgrade", request => {
    upgrades.push({ path: request.url, authorization: request.headers.authorization, origin: request.headers.origin });
  });
  daemon = await startDaemon({ host: "127.0.0.1", port: 0, token: config.daemon.token, home,
    machineId: config.machineId, upstream: { url, token: config.server.token } });
  await until(async () => server.store.machines(), machines => machines.some(machine => machine.id === config.machineId && machine.connected));
  assert.deepEqual(upgrades[0], { path: "/bridge/daemon", authorization: `Bearer ${config.server.token}`, origin: undefined });
  assert.throws(() => new ErgaClient(url, config.server.token), /HTTPS/);
  for (const headers of [{}, { authorization: `Bearer ${config.daemon.token}` },
    { authorization: `Bearer ${config.server.token}`, origin: url }]) {
    const socket = new WebSocket(`${url.replace("http:", "ws:")}/bridge/daemon`, { headers });
    const status = await new Promise<number | undefined>((resolve, reject) => {
      socket.once("error", reject);
      socket.once("open", () => { socket.close(); reject(new Error("Unauthenticated daemon was accepted")); });
      socket.once("unexpected-response", (_request, response) => { response.resume(); resolve(response.statusCode); });
    }).finally(() => socket.terminate());
    assert.equal(status, 401);
  }
  assert.equal(server.store.machines().filter(machine => machine.connected).length, 1);
});

test("batch extension reload crosses both hops, isolates failures, revalidates claims and never sends prompts", async context => {
  const home = await mkdtemp(join(tmpdir(), "abr-extension-reload-"));
  const config = await initialize(home);
  const server = await startServer({ host: "127.0.0.1", port: 0, token: config.server.token, home });
  const daemon = await startDaemon({ host: "127.0.0.1", port: 0, token: config.daemon.token, home,
    machineId: config.machineId, upstream: { url: origin(server.server), token: config.server.token } });
  config.daemon.port = Number(new URL(origin(daemon.server)).port);
  await writeFile(join(home, "config.json"), JSON.stringify(config), { mode: 0o600 });
  const bridges: Awaited<ReturnType<typeof startBridge>>[] = [];
  context.after(async () => {
    for (const bridge of bridges) await bridge.stop();
    await daemon.close(); await server.close(); await rm(home, { recursive: true, force: true });
  });
  const reloads: string[] = [];
  let sends = 0, aborts = 0;
  for (const name of ["first", "second", "busy", "legacy"]) {
    const listeners = new Set<(event: CopilotEvent) => void>();
    const session: JoinedSession = {
      sessionId: `reload-${name}`, on(handler) { listeners.add(handler); return () => { listeners.delete(handler); }; },
      async send() { sends++; return "unexpected"; }, async abort() { aborts++; },
      rpc: { metadata: { isProcessing: async () => ({ processing: false }) },
        ...(name === "legacy" ? {} : { extensions: {
          list: async () => ({ extensions: [{ name: "abr" }] }),
          reload: async () => { reloads.push(name); },
        } }) },
    };
    bridges.push(await startBridge({ session, home, shutdownGraceMs: 0 }));
    for (const listener of listeners) listener({ type: name === "busy" ? "user.message" : "session.idle",
      data: name === "busy" ? { content: "Fixture work" } : {} });
  }
  const client = new ErgaClient(origin(server.server), config.server.token);
  const sessions = await until(() => client.sessions(), rows => rows.length === 4 && rows.every(row =>
    row.connected && row.activity === (row.nativeSessionId === "reload-busy" ? "running" : "idle")));
  const target = (name: string) => {
    const session = sessions.find(row => row.nativeSessionId === `reload-${name}`)!;
    return { commandId: randomUUID(), sessionId: session.id, generation: session.generation };
  };
  const input = { targets: ["first", "busy", "legacy", "second"].map(target) };
  const url = `${origin(server.server)}/api/sessions/extensions/reload`;
  const headers = { authorization: `Bearer ${config.server.token}`, "content-type": "application/json" };
  assert.equal((await fetch(url, { method: "POST", body: JSON.stringify(input) })).status, 403);
  const result = await client.reloadExtensions(input);
  assert.deepEqual(result.results.map(row => row.status), ["submitted", "not_sent", "not_sent", "submitted"]);
  for (const index of [0, 3]) {
    await until(() => client.command(input.targets[index]!.commandId), row => row.result.status === "completed");
  }
  assert.deepEqual(reloads.sort(), ["first", "second"], "sessions sharing a PID remain independent targets");
  await client.reloadExtensions(input);
  assert.equal(reloads.length, 2, "repeated batches reuse durable command claims");
  assert.equal((await client.reloadExtensions({ targets: [{ ...target("first"), generation: "stale" }] })).results[0]?.status, "not_sent");
  const first = server.store.getSession(target("first").sessionId)!;
  await server.store.putSession({ ...first, connected: false });
  assert.equal((await client.reloadExtensions({ targets: [target("first")] })).results[0]?.status, "not_sent");
  await server.store.putSession(first);
  const duplicate = target("first");
  for (const invalid of [{ targets: [] }, { targets: [duplicate, { ...duplicate, commandId: randomUUID() }] },
    { targets: [duplicate, { ...target("second"), commandId: duplicate.commandId }] },
    { targets: Array.from({ length: 65 }, (_, index) => ({ ...target("first"), sessionId: `session-${index}` })) },
    { targets: [{ ...duplicate, text: "do not send this" }] }]) {
    assert.equal((await fetch(url, { method: "POST", headers, body: JSON.stringify(invalid) })).status, 400);
  }
  const claim = server.store.claimCommand.bind(server.store);
  server.store.claimCommand = async (command, receipt) => {
    const result = await claim(command, receipt);
    const session = server.store.getSession(command.sessionId)!;
    await server.store.putSession({ ...session, activity: "running" });
    return result;
  };
  try {
    const changed = await client.reloadExtensions({ targets: [target("first")] });
    assert.equal(changed.results[0]?.status, "submitted");
    if (changed.results[0]?.status === "submitted") assert.equal(changed.results[0].receipt.status, "rejected");
  } finally { server.store.claimCommand = claim; }
  const local = new ErgaClient(origin(daemon.server), config.daemon.token);
  const direct = { targets: [target("second")] };
  await local.reloadExtensions(direct);
  await until(() => local.command(direct.targets[0]!.commandId), row => row.result.status === "completed");
  assert.deepEqual(reloads, ["first", "second", "second"]);
  assert.equal(sends, 0); assert.equal(aborts, 0);
});

test("read-only session panels cross both authenticated hops and gate exact shell details separately from lists", async context => {
  const home = await mkdtemp(join(tmpdir(), "abr-inspection-integration-"));
  const config = await initialize(home);
  const server = await startServer({ host: "127.0.0.1", port: 0, token: config.server.token, home });
  const daemon = await startDaemon({ host: "127.0.0.1", port: 0, token: config.daemon.token, home,
    machineId: config.machineId, upstream: { url: origin(server.server), token: config.server.token } });
  config.daemon.port = Number(new URL(origin(daemon.server)).port);
  await writeFile(join(home, "config.json"), JSON.stringify(config), { mode: 0o600 });
  let calls = 0, progressReads = 0;
  const startedAt = new Date().toISOString();
  const session: JoinedSession = {
    sessionId: "inspection-roundtrip", on() { return () => {}; }, async send() { throw new Error("Read must not send input"); }, async abort() {},
    rpc: { tasks: { list: async () => {
      calls++;
      await new Promise(resolve => setTimeout(resolve, 40));
      return { tasks: [{ id: "agent-1", type: "agent", displayName: "Recorded agent", status: "running",
        description: "Public task metadata", prompt: "PRIVATE_TASK_PROMPT", result: "PRIVATE_TASK_RESULT" },
        { id: "shell-1", type: "shell", status: "running", command: "npm run build", startedAt }] };
    }, getProgress: async ({ id }) => {
      progressReads++;
      assert.equal(id, "shell-1");
      return { progress: { type: "shell", recentOutput: `Basic checks passed\n${config.daemon.token}` } };
    } }, quota: { get: async () => ({ snapshots: { premium: { usedRequests: 25, entitlementRequests: 100, remainingPercentage: 75 } }, planTier: "business" }) } },
  };
  const bridge = await startBridge({ session, home, shutdownGraceMs: 0 });
  context.after(async () => { await bridge.stop(); await daemon.close(); await server.close(); await rm(home, { recursive: true, force: true }); });
  const client = new ErgaClient(origin(server.server), config.server.token);
  const target = (await until(() => client.sessions(), rows => rows.some(row => row.connected)))[0]!;
  assert.ok(target.capabilities.inspection?.includes("tasks"));
  const url = `${origin(server.server)}/api/sessions/${encodeURIComponent(target.id)}/inspect?generation=${target.generation}&kind=tasks`;
  assert.equal((await fetch(url)).status, 401);
  const headers = { authorization: `Bearer ${config.server.token}` };
  const responses = await Promise.all([fetch(url, { headers }), fetch(url, { headers })]);
  assert.equal(calls, 1);
  for (const response of responses) {
    assert.equal(response.status, 200);
    const body = await response.json() as { snapshot: InspectionSnapshot };
    assert.equal(body.snapshot.kind, "tasks");
    assert.doesNotMatch(JSON.stringify(body), /PRIVATE_TASK_|npm run build|Basic checks/);
  }
  const detailUrl = `${url}&taskId=shell-1&startedAt=${encodeURIComponent(startedAt)}`;
  const disabled = await (await fetch(detailUrl, { headers })).json() as { snapshot: InspectionSnapshot };
  assert.ok(disabled.snapshot.kind === "tasks" && disabled.snapshot.detail?.disabled);
  assert.equal(progressReads, 0);
  await setToolDetailCapture(true, home);
  const response = await fetch(detailUrl, { headers });
  assert.equal(response.status, 200);
  const { snapshot } = await response.json() as { snapshot: InspectionSnapshot };
  assert.ok(snapshot.kind === "tasks");
  assert.equal(snapshot.detail?.command?.text, "npm run build");
  assert.equal(snapshot.detail?.output?.text, "Basic checks passed\n[redacted]");
  assert.equal((await fetch(`${url}&taskId=agent-1`, { headers })).status, 502);
  assert.equal((await fetch(`${url}&taskId=shell-1&startedAt=stale`, { headers })).status, 502);
  assert.equal(progressReads, 1);
  assert.equal((await fetch(url.replace(target.generation, "stale-generation"), { headers })).status, 409);
  assert.equal((await fetch(url.replace("kind=tasks", "kind=todos"), { headers })).status, 409);
  const quota = await (await fetch(url.replace("kind=tasks", "kind=quota"), { headers })).json() as { snapshot: InspectionSnapshot };
  assert.equal(quota.snapshot.kind, "quota");
  assert.doesNotMatch(JSON.stringify(server.store.sessions()), /PRIVATE_TASK_|Public task metadata|npm run build|Basic checks/);
});

test("pending requests cross both authenticated hops and responses unblock SDK admission without retaining bodies", async context => {
  const home = await mkdtemp(join(tmpdir(), "abr-human-integration-"));
  const config = await initialize(home);
  const server = await startServer({ host: "127.0.0.1", port: 0, token: config.server.token, home });
  const daemon = await startDaemon({ host: "127.0.0.1", port: 0, token: config.daemon.token, home,
    machineId: config.machineId, upstream: { url: origin(server.server), token: config.server.token } });
  config.daemon.port = Number(new URL(origin(daemon.server)).port);
  await writeFile(join(home, "config.json"), JSON.stringify(config), { mode: 0o600 });
  const listeners = new Set<(event: CopilotEvent) => void>();
  const requestId = randomUUID();
  let pending = true, handled = 0, sends = 0, answers = 0;
  let admit: (() => void) | undefined;
  const blocked = new Promise<void>(resolve => { admit = resolve; });
  const session: JoinedSession = {
    sessionId: "human-roundtrip",
    on(handler) { listeners.add(handler); return () => { listeners.delete(handler); }; },
    async send() { sends++; await blocked; return "admitted"; },
    async abort() {},
    rpc: { permissions: {
      pendingRequests: async () => ({ items: pending ? [{ requestId,
        request: { kind: "read", path: "/fixture/private-review.ts", intention: "Review the requested fixture" } }] : [] }),
      handlePendingPermissionRequest: async options => {
        assert.deepEqual(options, { requestId, result: { kind: "approve-once" } });
        handled++; pending = false; admit?.(); return { success: true };
      },
    }, ui: {
      handlePendingUserInput: async options => {
        assert.deepEqual(options.response, { answer: "private-fixture-answer", wasFreeform: true });
        answers++; return { success: true };
      },
    } },
  };
  const bridge = await startBridge({ session, home, shutdownGraceMs: 0 });
  context.after(async () => { admit?.(); await bridge.stop(); await daemon.close(); await server.close(); await rm(home, { recursive: true, force: true }); });
  const client = new ErgaClient(origin(server.server), config.server.token);
  const target = (await until(() => client.sessions(), rows => rows.some(row => row.connected)))[0]!;
  assert.equal(target.capabilities.interactions, true);
  const url = `${origin(server.server)}/api/sessions/${encodeURIComponent(target.id)}/interactions?generation=${target.generation}`;
  assert.equal((await fetch(url)).status, 401);
  const headers = { authorization: `Bearer ${config.server.token}` };
  const snapshot = await (await fetch(url, { headers })).json() as InteractionSnapshot;
  assert.equal(snapshot.requests.length, 1);
  const request = snapshot.requests[0]!;
  assert.equal(request.canRespond, true);
  const prompt = await client.send(target, "Wait for the native permission decision.");
  await until(async () => sends, count => count === 1);
  const command = { id: randomUUID(), sessionId: target.id, generation: target.generation,
    kind: "respond" as const, requestId, requestFingerprint: request.fingerprint, response: { action: "allow_once" as const } };
  const stale = { ...command, id: randomUUID(), requestFingerprint: "0".repeat(64) };
  await client.submit(stale);
  await until(() => client.command(stale.id), receipt => receipt.result.status === "rejected");
  assert.equal(handled, 0);
  await client.submit(command);
  await until(() => client.command(command.id), receipt => receipt.result.status === "completed");
  await until(() => client.command(prompt.commandId), receipt => receipt.result.status === "accepted");
  assert.equal(handled, 1);
  assert.equal((await client.submit(command)).status, "completed");
  assert.equal(handled, 1);
  await assert.rejects(() => client.submit({ ...command, response: { action: "deny" } }), /409/);
  assert.equal((await fetch(url.replace(target.generation, "stale"), { headers })).status, 409);
  for (const store of [server.store, daemon.store]) {
    const saved = await store.command(command.id);
    assert.ok(saved);
    assert.equal("response" in saved.command, false);
    assert.doesNotMatch(JSON.stringify(saved), /private-review|requestFingerprint/);
    assert.equal("pendingEvents" in store, false);
  }
  const empty = await (await fetch(url, { headers })).json() as InteractionSnapshot;
  assert.deepEqual(empty.requests, []);
  const questionId = randomUUID();
  for (const listener of listeners) listener({ id: randomUUID(), timestamp: new Date().toISOString(), type: "user_input.requested",
    data: { requestId: questionId, question: "Private fixture question", allowFreeform: true } });
  const questions = await (await fetch(url, { headers })).json() as InteractionSnapshot;
  assert.equal(questions.requests[0]?.requestId, questionId);
  const answer = { ...command, id: randomUUID(), requestId: questionId, requestFingerprint: questions.requests[0]!.fingerprint,
    response: { action: "answer" as const, answer: "private-fixture-answer", wasFreeform: true } };
  await client.submit(answer);
  await until(() => client.command(answer.id), receipt => receipt.result.status === "completed");
  assert.equal(answers, 1);
  for (const store of [server.store, daemon.store]) {
    const saved = await store.command(answer.id);
    assert.ok(saved);
    assert.doesNotMatch(JSON.stringify(saved), /private-fixture-answer|Private fixture question/);
    assert.equal("pendingCommand" in saved, false);
  }
});

test("a model-bound queue crosses both durable delivery hops without changing the model on replay", async context => {
  const home = await mkdtemp(join(tmpdir(), "abr-prompt-model-"));
  const config = await initialize(home);
  const server = await startServer({ host: "127.0.0.1", port: 0, token: config.server.token, home });
  const daemon = await startDaemon({ host: "127.0.0.1", port: 0, token: config.daemon.token, home,
    machineId: config.machineId, upstream: { url: origin(server.server), token: config.server.token } });
  config.daemon.port = Number(new URL(origin(daemon.server)).port);
  await writeFile(join(home, "config.json"), JSON.stringify(config), { mode: 0o600 });
  let processing = true, modelId = "before";
  const dispatched: string[] = [];
  const bridge = await startBridge({ home, shutdownGraceMs: 0, session: {
    sessionId: randomUUID(), on() { return () => {}; }, async abort() {},
    async send(options) { dispatched.push(`${options.mode}:${modelId}:${options.prompt}`); return "native-message"; },
    rpc: {
      metadata: { isProcessing: async () => ({ processing }) },
      queue: { pendingItems: async () => ({ items: [] }) },
      model: { getCurrent: async () => ({ modelId }), switchTo: async options => ({ modelId: modelId = options.modelId }) },
    },
  } });
  context.after(async () => { await bridge.stop(); await daemon.close(); await server.close(); await rm(home, { recursive: true, force: true }); });
  const client = new ErgaClient(origin(server.server), config.server.token);
  const [session] = await until(() => client.sessions(), rows => Boolean(rows[0]?.capabilities.input?.promptModel));
  const command = { id: randomUUID(), sessionId: session!.id, generation: session!.generation,
    kind: "prompt" as const, mode: "enqueue" as const, text: "model-bound fixture", model: { id: "after" } };
  assert.equal((await client.submit(command)).status, "queued");
  assert.equal((await client.submit(command)).status, "queued");
  await assert.rejects(() => client.submit({ ...command, model: { id: "different" } }), /409/);
  assert.deepEqual(dispatched, []);
  processing = false;
  const receipt = await until(() => client.command(command.id), row => row.result.status === "accepted");
  assert.equal(receipt.result.messageId, "native-message");
  assert.equal("model" in receipt.command, false, "settled receipts retain only command metadata");
  assert.equal((await client.submit(command)).status, "accepted");
  assert.deepEqual(dispatched, ["enqueue:after:model-bound fixture"]);
});

test("authenticated extension -> daemon -> server -> client round trip, deduplication and lifecycle safety", async (context) => {
  const home = await mkdtemp(join(tmpdir(), "abr-integration-"));
  const token = "b".repeat(64);
  const daemonToken = "a".repeat(64);
  const server = await startServer({ host: "127.0.0.1", port: 0, token, home });
  const daemon = await startDaemon({
    host: "127.0.0.1", port: 0, token: daemonToken, home,
    machineId: randomUUID(), upstream: { url: origin(server.server), token },
  });
  const client = new ErgaClient(origin(server.server), token);
  const socket = new WebSocket(`${origin(daemon.server).replace("http:", "ws:")}/bridge/extension`,
    ["abr", `abr-token.${daemonToken}`]);
  const messages: WireMessage[] = [];
  socket.on("message", (data) => messages.push(wireSchema.parse(JSON.parse(data.toString()))));
  context.after(async () => {
    socket.terminate();
    await daemon.close();
    await server.close();
    await rm(home, { recursive: true, force: true });
  });
  await once(socket, "open");
  assert.equal((await fetch(`${origin(server.server)}/api/sessions`)).status, 401);
  assert.equal((await fetch(`${origin(server.server)}/health`)).status, 200);
  const generation = randomUUID();
  const input = {
    modes: ["auto", "enqueue", "immediate"], defaultMode: "auto",
    slashCommands: [{ name: "help", description: "Show supported commands", usage: "/help" },
      { name: "context", description: "Legacy context command", usage: "/context" }],
  };
  socket.send(JSON.stringify({ type: "register", session: {
    nativeSessionId: "fixture-session", generation, title: "Protocol fixture, not a live Copilot",
    cwd: "/tmp", pid: process.pid, capabilities: { read: true, prompt: true, interrupt: true, terminal: false, input },
    activity: "idle",
  } }));
  const sessions = await until(() => client.sessions(), (items) => items.some((session) => session.connected));
  const session = sessions[0]!;
  assert.equal(session.adapter, "extension");
  assert.deepEqual(session.capabilities.input, input);
  const usage = { context: { currentTokens: 32000, tokenLimit: 100000, reportedAt: new Date().toISOString() } };
  const models = [{ id: "new-model", name: "New Model" }];
  socket.send(JSON.stringify({
    type: "session-metadata", sessionId: session.id, generation,
    metadata: { user: { login: "octocat", host: "github.com" }, model: "new-model", modelName: "New Model", models, usage },
  }));
  const refreshed = await until(() => client.sessions(), (items) => items[0]?.model === "new-model");
  assert.deepEqual(refreshed[0]?.user, { login: "octocat", host: "github.com" });
  assert.equal(refreshed[0]?.modelName, "New Model");
  assert.deepEqual(refreshed[0]?.usage, usage);
  assert.deepEqual(refreshed[0]?.models, models);
  assert.equal(refreshed[0]?.generation, generation);
  assert.equal(refreshed[0]?.id, session.id);
  assert.deepEqual(refreshed[0]?.capabilities, session.capabilities);
  await assert.rejects(() => startDaemon({
    host: "127.0.0.1", port: Number(new URL(origin(daemon.server)).port),
    token: daemonToken, home, machineId: session.machineId,
  }), /EADDRINUSE|running writer/);
  assert.equal((await client.sessions())[0]?.connected, true);
  await until(async () => messages, (items) => items.some((message) => message.type === "registered"));
  const command = { id: randomUUID(), sessionId: session.id, generation, kind: "prompt" as const, text: "fixture prompt\n第二行" };
  const receipt = await client.submit(command);
  assert.equal(receipt.status, "queued");
  const delivered = await until(async () => messages, (items) => items.some((message) => message.type === "command"));
  const received = delivered.find((message) => message.type === "command");
  assert.ok(received?.type === "command");
  assert.deepEqual(received.command, command);
  socket.send(JSON.stringify({ type: "result", result: {
    commandId: command.id, sessionId: session.id, generation, status: "accepted",
  } }));
  await until(() => client.command(command.id), (saved) => saved.result.status === "accepted");
  assert.equal((await client.submit(command)).status, "accepted");
  assert.equal(messages.filter((message) => message.type === "command").length, 1);
  socket.send(JSON.stringify({ type: "session-metadata", sessionId: session.id, generation, metadata: {} }));
  const cleared = await until(() => client.sessions(), (items) => items[0]?.model === undefined);
  assert.equal(cleared[0]?.user, undefined);
  assert.equal(cleared[0]?.usage, undefined);
  assert.equal(cleared[0]?.models, undefined);
  assert.equal((await client.submit(command)).status, "accepted", "metadata updates do not reset command receipts");
  await assert.rejects(() => client.submit({ ...command, text: "different task" }), /409/);
  await assert.rejects(() => client.submit({ ...command, mode: "enqueue" }), /409/);
  await assert.rejects(() => client.submit({ ...command, id: randomUUID(), generation: "stale" }), /409/);
  const immediate = await client.send(session, "explicit immediate fixture", "immediate");
  await until(async () => messages, (items) => items.some((message) =>
    message.type === "command" && message.command.id === immediate.commandId &&
    message.command.kind === "prompt" && message.command.mode === "immediate"));
  socket.send(JSON.stringify({ type: "result", result: {
    commandId: immediate.commandId, sessionId: session.id, generation, status: "accepted", mode: "immediate",
  } }));
  const immediateResult = await until(() => client.command(immediate.commandId), (saved) => saved.result.status === "accepted");
  assert.equal(immediateResult.result.mode, "immediate");
  const slash = await client.send(session, "/help");
  await until(async () => messages, (items) => items.some((message) =>
    message.type === "command" && message.command.id === slash.commandId && message.command.kind === "slash"));
  socket.send(JSON.stringify({ type: "result", result: {
    commandId: slash.commandId, sessionId: session.id, generation, status: "completed", output: "Supported: /help\nFixture only",
  } }));
  const slashResult = await until(() => client.command(slash.commandId), (saved) => saved.result.status === "completed");
  assert.equal(slashResult.result.output, "Supported: /help\nFixture only");
  assert.equal(slashResult.command.kind, "slash");
  assert.equal((await client.submit({ ...slashResult.command, kind: "slash", text: "/help" })).output, slashResult.result.output);
  await assert.rejects(() => client.send(session, "/clear"), /403/);
  await assert.rejects(() => client.send(session, "/context"), /Usage > Context window/);
  await assert.rejects(() => client.submit({ ...command, id: randomUUID(), text: "/help" }), /400/);
  await assert.rejects(() => client.send(session, "!echo fixture"), /local Copilot terminal/);
  await assert.rejects(() => client.send(session, "Please inspect @src/example.ts"), /Write paths as ordinary text/);
  const event = {
    id: randomUUID(), sessionId: session.id, generation, type: "assistant.message",
    timestamp: new Date().toISOString(), data: { content: "fixture reply <script>not executable</script>" },
  };
  socket.send(JSON.stringify({ type: "event", event }));
  socket.send(JSON.stringify({ type: "event", event }));
  await until(async () => messages, (items) => items.filter((message) => message.type === "ack" && message.eventId === event.id).length === 2);
  await assert.rejects(() => client.history(session.id), /Native|native|history/);
  assert.equal("pendingEvents" in daemon.store, false);
  socket.send(JSON.stringify({ type: "event", event: {
    ...event, id: randomUUID(), type: "session.title_changed", data: { title: "Renamed SDK session" },
  } }));
  const renamed = (await until(() => client.sessions(), (items) => items[0]?.title === "Renamed SDK session"))[0]!;
  assert.equal(renamed.generation, generation);
  assert.equal(renamed.id, session.id);
  assert.equal(renamed.activity, session.activity);
  for (const data of [
    { title: "Child session title", agentId: "child" },
    { title: "Nested title", parentToolCallId: "child-launch" },
    { title: "   " },
  ]) socket.send(JSON.stringify({ type: "event", event: { ...event, id: randomUUID(), type: "session.title_changed", data } }));
  socket.send(JSON.stringify({ type: "heartbeat" }));
  await until(async () => messages, (items) => items.filter((message) => message.type === "ack").length === 6);
  assert.equal((await client.sessions())[0]?.title, "Renamed SDK session", "child, blank and heartbeat updates cannot replace the root title");
  const interrupted = await client.interrupt(session);
  const interruptFrames = await until(async () => messages, (items) => items.some((message) =>
    message.type === "command" && message.command.id === interrupted.commandId));
  assert.ok(interruptFrames.some((message) => message.type === "command" && message.command.kind === "interrupt"));
  socket.close();
  await until(() => client.sessions(), (items) => items.every((item) => !item.connected));
  await until(() => client.command(interrupted.commandId), (saved) => saved.result.status === "delivery_unknown");
  await assert.rejects(() => client.send(session, "must not reach a shell"), /409/);
});

test("read-only registrations do not acquire input capabilities", async (context) => {
  const home = await mkdtemp(join(tmpdir(), "abr-readonly-"));
  const token = "7".repeat(64);
  const daemon = await startDaemon({ host: "127.0.0.1", port: 0, token, home, machineId: randomUUID() });
  const socket = new WebSocket(`${origin(daemon.server).replace("http:", "ws:")}/bridge/extension`,
    ["abr", `abr-token.${token}`]);
  context.after(async () => {
    socket.terminate();
    await daemon.close();
    await rm(home, { recursive: true, force: true });
  });
  await once(socket, "open");
  socket.send(JSON.stringify({ type: "register", session: {
    nativeSessionId: "read-only", generation: randomUUID(), title: "Read only", cwd: "/tmp", activity: "idle",
    capabilities: { read: true, prompt: false, interrupt: false, terminal: false },
  } }));
  const client = new ErgaClient(origin(daemon.server), token);
  const sessions = await until(() => client.sessions(), (items) => items.length === 1);
  await assert.rejects(() => client.send(sessions[0]!, "not permitted"), /403/);
  await assert.rejects(() => client.interrupt(sessions[0]!), /403/);
});

test("metadata updates cannot change a socket's session binding or command generation", async (context) => {
  const home = await mkdtemp(join(process.cwd(), ".abr-metadata-binding-"));
  const token = "8".repeat(64);
  const daemon = await startDaemon({ host: "127.0.0.1", port: 0, token, home, machineId: randomUUID() });
  const sockets: WebSocket[] = [];
  context.after(async () => {
    for (const socket of sockets) socket.terminate();
    await daemon.close();
    await rm(home, { recursive: true, force: true });
  });
  const client = new ErgaClient(origin(daemon.server), token);
  for (const mismatch of ["session", "generation"]) {
    const socket = new WebSocket(`${origin(daemon.server).replace("http:", "ws:")}/bridge/extension`, ["abr", `abr-token.${token}`]);
    sockets.push(socket);
    await once(socket, "open");
    const registered = once(socket, "message");
    socket.send(JSON.stringify({ type: "register", session: {
      nativeSessionId: mismatch, generation: "generation", title: "Bound metadata", cwd: process.cwd(), activity: "idle",
      capabilities: { read: true, prompt: true, interrupt: true, terminal: false },
      user: { login: "original", host: "github.com" }, model: "original-model",
    } }));
    const [raw] = await registered;
    const response = wireSchema.parse(JSON.parse(String(raw)));
    assert.equal(response.type, "registered");
    if (response.type !== "registered") throw new Error("Missing registration");
    const closed = once(socket, "close");
    socket.send(JSON.stringify({
      type: "session-metadata",
      sessionId: mismatch === "session" ? "another-session" : response.sessionId,
      generation: mismatch === "generation" ? "different-generation" : "generation",
      metadata: { user: { login: "replacement", host: "github.com" }, model: "replacement-model" },
    }));
    const [code] = await closed;
    assert.equal(code, 1008);
    const stored = (await client.sessions()).find((entry) => entry.id === response.sessionId)!;
    assert.equal(stored.generation, "generation");
    assert.equal(stored.model, "original-model");
    assert.equal(stored.user?.login, "original");
  }
});

test("untrusted WebSocket registrations and cross-origin control are rejected", async (context) => {
  const home = await mkdtemp(join(tmpdir(), "abr-auth-"));
  const token = "c".repeat(64);
  const daemon = await startDaemon({ host: "127.0.0.1", port: 0, token, home, machineId: randomUUID() });
  context.after(async () => { await daemon.close(); await rm(home, { recursive: true, force: true }); });
  for (const headers of [{ authorization: "Bearer wrong" }, { authorization: `Bearer ${token}`, origin: "https://untrusted.example" }]) {
    const socket = new WebSocket(`${origin(daemon.server).replace("http:", "ws:")}/bridge/extension`, { headers });
    const error = await new Promise<Error>((resolve) => socket.once("error", resolve));
    assert.match(error.message, /401/);
    socket.terminate();
  }
});

test("web assets have restrictive security headers and APIs reject invalid input", async (context) => {
  const home = await mkdtemp(join(tmpdir(), "abr-http-"));
  const token = "d".repeat(64);
  const service = await startHistoryFixtureServer({ host: "127.0.0.1", port: 0, token, home });
  context.after(async () => { await service.close(); await rm(home, { recursive: true, force: true }); });
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const page = await fetch(`${origin(service.server)}/`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
  assert.match(await page.text(), /id="root"/);
  const script = await fetch(`${origin(service.server)}/assets/app.js`);
  assert.equal(script.status, 200);
  assert.match(script.headers.get("content-type") ?? "", /javascript/);
  const invalid = await fetch(`${origin(service.server)}/api/commands`, { method: "POST", headers, body: "{}" });
  assert.equal(invalid.status, 400);
  const broken = await fetch(`${origin(service.server)}/api/commands`, { method: "POST", headers, body: "{" });
  assert.equal(broken.status, 400);
  const attachment = await fetch(`${origin(service.server)}/api/commands`, {
    method: "POST", headers, body: JSON.stringify({
      id: randomUUID(), sessionId: "fixture", generation: "g", kind: "prompt", text: "Inspect file",
      attachments: [{ type: "file", path: "fixture.ts" }],
    }),
  });
  assert.equal(attachment.status, 400);
  assert.match((await attachment.json() as { error: string }).error, /Invalid command/);
  const missing = await fetch(`${origin(service.server)}/api/sessions/unknown/events?after=-1`, { headers });
  assert.equal(missing.status, 404);
  const traversal = await fetch(`${origin(service.server)}/config.json`);
  assert.equal(traversal.status, 401);
  service.store.putSession({
    id: "history-fixture", nativeSessionId: "history-fixture", machineId: "fixture", generation: "g",
    title: "History", cwd: "/tmp", adapter: "extension", connected: false, activity: "unknown",
    updatedAt: new Date().toISOString(), capabilities: { read: true, prompt: false, interrupt: false, terminal: false },
  });
  for (const query of ["tail=true&after=0", "before=0", "before=5&after=2", "tail=invalid", "generation=", "view=invalid"]) {
    const invalidPage = await fetch(`${origin(service.server)}/api/sessions/history-fixture/events?${query}`, { headers });
    assert.equal(invalidPage.status, 400, query);
  }
  for (const path of ["/assets/app.js"]) {
    const asset = await fetch(`${origin(service.server)}${path}`);
    assert.equal(asset.status, 200, path);
    assert.match(asset.headers.get("content-type") ?? "", /javascript/);
    await asset.arrayBuffer();
  }
  const stylesheet = await fetch(`${origin(service.server)}/assets/index.css`);
  assert.equal(stylesheet.status, 200);
  assert.match(stylesheet.headers.get("content-type") ?? "", /text\/css/);
  await stylesheet.arrayBuffer();
  for (const path of ["/app.jsx", "/application.js", "/assets/../../config.json", "/assets/app.js.map"]) {
    const privateAsset = await fetch(`${origin(service.server)}${path}`);
    assert.equal(privateAsset.status, 401, path);
  }
  service.store.addEvent({
    id: randomUUID(), sessionId: "history-fixture", generation: "previous-connection",
    type: "user.message", timestamp: new Date().toISOString(), data: { content: "Earlier user question" },
  });
  service.store.addEvent({
    id: randomUUID(), sessionId: "history-fixture", generation: "g",
    type: "user.message", timestamp: new Date().toISOString(), data: { content: "Agent automation", source: "agent-fixture" },
  });
  const userIndex = await fetch(`${origin(service.server)}/api/sessions/history-fixture/user-messages?tail=true&limit=1`, { headers });
  assert.equal(userIndex.status, 200);
  const index = await userIndex.json() as { messages: { preview: string; generation: string }[] };
  assert.equal(index.messages.length, 1);
  assert.equal(index.messages[0]?.preview, "Earlier user question");
  assert.equal(index.messages[0]?.generation, "previous-connection");
  service.store.addEvents(Array.from({ length: 1001 }, (_, sequence) => ({
    id: randomUUID(), sessionId: "history-fixture", generation: "g",
    type: "user.message", timestamp: new Date().toISOString(), data: { content: `Indexed question ${sequence}` },
  })));
  const bulkIndex = await fetch(`${origin(service.server)}/api/sessions/history-fixture/user-messages?tail=true&limit=1000`, { headers });
  assert.equal(bulkIndex.status, 200);
  const bulk = await bulkIndex.json() as { messages: { preview: string }[]; hasEarlier: boolean };
  assert.equal(bulk.messages.length, 1000);
  assert.equal(bulk.hasEarlier, true);
  assert.equal(bulk.messages.at(-1)?.preview, "Indexed question 1000");
  for (const path of ["user-messages?limit=1001", "events?limit=501"]) {
    const oversized = await fetch(`${origin(service.server)}/api/sessions/history-fixture/${path}`, { headers });
    assert.equal(oversized.status, 400);
  }
  for (const path of ["/fonts/plex-sans-400.woff2", "/fonts/plex-sans-500.woff2", "/fonts/plex-sans-600.woff2", "/fonts/plex-mono-400.woff2", "/fonts/plex-mono-500.woff2"]) {
    const font = await fetch(`${origin(service.server)}${path}`);
    assert.equal(font.status, 200, path);
    assert.equal(font.headers.get("content-type"), "font/woff2");
    assert.equal(Buffer.from(await font.arrayBuffer()).subarray(0, 4).toString(), "wOF2");
  }
});

test("command receipts reconcile after restart but obsolete event journals are never replayed", async (context) => {
  const home = await mkdtemp(join(tmpdir(), "abr-replay-"));
  const token = "e".repeat(64);
  const daemonToken = "f".repeat(64);
  let server = await startServer({ host: "127.0.0.1", port: 0, token, home });
  let serverOpen = true;
  const url = origin(server.server);
  const daemon = await startDaemon({
    host: "127.0.0.1", port: 0, token: daemonToken, home, machineId: randomUUID(),
    upstream: { url, token },
  });
  const socket = new WebSocket(`${origin(daemon.server).replace("http:", "ws:")}/bridge/extension`,
    ["abr", `abr-token.${daemonToken}`]);
  const frames: WireMessage[] = [];
  socket.on("message", (data) => frames.push(wireSchema.parse(JSON.parse(data.toString()))));
  context.after(async () => {
    socket.terminate();
    await daemon.close();
    if (serverOpen) await server.close();
    await rm(home, { recursive: true, force: true });
  });
  await once(socket, "open");
  const generation = randomUUID();
  socket.send(JSON.stringify({ type: "register", session: {
    nativeSessionId: "replay-fixture", generation, title: "Replay fixture", cwd: "/tmp",
    capabilities: { read: true, prompt: true, interrupt: true, terminal: false }, activity: "idle",
  } }));
  const client = new ErgaClient(url, token);
  const sessions = await until(() => client.sessions(), (items) => items.some((item) => item.connected));
  const session = sessions[0]!;
  const receipt = await client.send(session, "receipt will arrive while server is offline");
  await until(async () => frames, (items) => items.some((item) => item.type === "command"));
  await server.close();
  serverOpen = false;
  socket.send(JSON.stringify({ type: "result", result: {
    commandId: receipt.commandId, sessionId: session.id, generation, status: "accepted",
  } }));
  const event = { id: randomUUID(), sessionId: session.id, generation, type: "assistant.message",
    timestamp: new Date().toISOString(), data: { content: "persisted while upstream is offline" } };
  socket.send(JSON.stringify({ type: "event", event }));
  await until(async () => frames, (items) => items.some((item) => item.type === "ack" && item.eventId === event.id));
  server = await startServer({ host: "127.0.0.1", port: Number(new URL(url).port), token, home });
  serverOpen = true;
  await until(() => client.sessions(), (items) => items.some((item) => item.connected));
  await until(() => client.command(receipt.commandId), (saved) => saved.result.status === "accepted");
  await assert.rejects(() => client.history(session.id), /Native|native|history/);
  assert.equal("pendingEvents" in daemon.store, false);
  assert.equal(frames.filter((frame) => frame.type === "command").length, 1);
});
