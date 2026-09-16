import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import WebSocket from "ws";
import { startServer } from "../../dist/server.js";
import { BridgeStore } from "../../dist/store.js";
import { HistorySourceError } from "../../dist/history-source.js";
import { sessions, TEST_TOKEN, MACHINE, OTHER_MACHINE, MACHINE_HOSTNAME, OTHER_MACHINE_HOSTNAME, PAYMENTS, DOCS } from "./fixtures.mjs";

const home = await mkdtemp(join(tmpdir(), "abr-browser-"));
let journal = new BridgeStore(":memory:");
let historyEpoch = randomUUID();
const unavailableHistory = new Set();
const service = await startServer({ host: "127.0.0.1", port: 18789, token: TEST_TOKEN, home, historyRead: async (session, query) => {
  if (unavailableHistory.has(session.id) || !sockets.has(session.machineId)) {
    throw new HistorySourceError("Copilot native history is unavailable in this fixture.", 409);
  }
  if (query.historyEpoch && query.historyEpoch !== historyEpoch) {
    throw new HistorySourceError("Copilot history changed.", 409, "history_changed");
  }
  let data;
  if (query.operation === "history") data = journal.history(session.id, query.options);
  else if (query.operation === "user-messages") data = journal.userMessages(session.id, query.options);
  else if (query.operation === "sync") data = journal.sync(session.id, query.options);
  else if (query.operation === "search") data = journal.search(session.id, query.options);
  else if (query.operation === "event") {
    data = journal.publicEvent(session.id, query.eventId);
    if (!data) throw new HistorySourceError("Native event is not available in this fixture.", 404);
  } else if (query.operation === "tool-details") {
    const result = journal.toolDetails(session.id, query.toolCallId, { ...(query.agentId ? { agentId: query.agentId } : {}) });
    data = { status: result.status, tool: result.stored?.tool ?? null };
  } else throw new Error("Unknown synthetic history operation");
  return { historyEpoch, data };
} });
const database = new DatabaseSync(join(home, "server.sqlite"));
const sockets = new Map();
let commands = [];
let terminalReads = [];
const terminalContents = new Map();
let deferCommands = false;
let eventBatch = null;
const batchSessions = new Map();
function bindJournal() {
  journal.onChange(change => {
    if (change.type === "events") service.store.notifyHistory(change.sessionId);
  });
}
bindJournal();

function putSession(session) {
  service.store.putSession(session);
  journal.putSession(session);
}

async function connectMachine(machineId, hostname, inventory = []) {
  const socket = new WebSocket("ws://127.0.0.1:18789/bridge/daemon", { headers: { authorization: `Bearer ${TEST_TOKEN}` } });
  await once(socket, "open");
  const registered = once(socket, "message");
  socket.send(JSON.stringify({ type: "snapshot", machineId, hostname, sessions: inventory }));
  socket.send(JSON.stringify({ type: "heartbeat" }));
  const message = JSON.parse((await registered)[0].toString());
  if (message.type !== "heartbeat") {
    socket.close();
    throw new Error(`Fixture machine registration failed: ${JSON.stringify(message)}`);
  }
  sockets.set(machineId, socket);
  socket.on("message", (raw) => {
    const frame = JSON.parse(raw.toString());
    if (frame.type === "terminal-read-request") {
      terminalReads.push({ sessionId: frame.sessionId, generation: frame.generation });
      const session = service.store.getSession(frame.sessionId);
      if (!session || !session.connected || session.generation !== frame.generation) {
        socket.send(JSON.stringify({ ...frame, type: "terminal-read-result", status: "error", httpStatus: 409, error: "Fixture terminal binding changed" }));
      } else {
        const content = terminalContents.get(frame.sessionId) ?? "Current fixture terminal output";
        socket.send(JSON.stringify({ ...frame, type: "terminal-read-result", status: "ok", content: content.slice(-65536),
          capturedAt: new Date().toISOString(), truncated: content.length > 65536 }));
      }
      return;
    }
    if (frame.type !== "command") return;
    commands.push(frame.command);
    if (deferCommands) return;
    socket.send(JSON.stringify({ type: "result", result: {
      commandId: frame.command.id, sessionId: frame.command.sessionId, generation: frame.command.generation,
      status: frame.command.kind === "prompt" ? "accepted" : "completed",
      ...(frame.command.kind === "prompt" ? { mode: frame.command.mode ?? "auto" } : {}),
      ...(frame.command.kind === "slash" ? { output: `Handled ${frame.command.text} through the slash command API.` } : {}),
    } }));
  });
  socket.on("close", () => {
    if (sockets.get(machineId) === socket) sockets.delete(machineId);
  });
}

async function disconnectMachine(machineId) {
  const socket = sockets.get(machineId);
  if (!socket) throw new Error("Fixture machine is not connected");
  const closed = once(socket, "close");
  socket.close();
  await closed;
}

function event(id, type, content, extra = {}, timestamp = new Date().toISOString()) {
  const session = eventBatch ? batchSessions.get(id) ?? service.store.getSession(id) : service.store.getSession(id);
  if (!session) throw new Error("Fixture session not found");
  if (eventBatch) batchSessions.set(id, session);
  const entry = {
    id: randomUUID(), sessionId: id, generation: session.generation, type,
    timestamp, data: {
      ...(!extra.agentId && session.adapter === "extension" && (type === "assistant.message" || type.startsWith("tool.execution_"))
        ? { model: session.model, modelName: session.modelName } : {}),
      ...(type === "user.message" && !extra.agentId ? { user: session.user } : {}),
      ...(content === undefined ? {} : { content }), ...extra,
    },
  };
  if (eventBatch) eventBatch.push(entry);
  else journal.addEvent(entry);
}

async function reset(options = {}) {
  for (const id of [...sockets.keys()]) await disconnectMachine(id);
  database.exec("BEGIN IMMEDIATE");
  try {
    database.exec("DELETE FROM commands; DELETE FROM sessions; DELETE FROM machines; COMMIT;");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
  commands = [];
  terminalReads = [];
  terminalContents.clear();
  unavailableHistory.clear();
  journal.close();
  journal = new BridgeStore(":memory:");
  historyEpoch = randomUUID();
  bindJournal();
  deferCommands = options.deferCommands === true;
  await connectMachine(MACHINE, MACHINE_HOSTNAME);
  await connectMachine(OTHER_MACHINE, OTHER_MACHINE_HOSTNAME);
  for (const session of sessions()) putSession(
    options.userProfile && session.adapter === "extension" ? { ...session, user: options.userProfile } : session);
  if (options.duplicateSources) {
    const primary = sessions()[0];
    putSession({
      ...primary, id: `${MACHINE}:herdr:payments-pane`, nativeSessionId: "payments-pane", adapter: "herdr", title: "Payments terminal",
      capabilities: { read: true, prompt: false, interrupt: false, terminal: true },
    });
    putSession({
      ...primary, id: `${MACHINE}:process:payments-process`, nativeSessionId: "payments-process", adapter: "process", title: "Payments process",
      capabilities: { read: false, prompt: false, interrupt: false, terminal: false },
    });
  }
  for (let i = 0; i < (options.manySessions ?? 0); i++) {
    putSession({ ...sessions()[0], id: `${MACHINE}:extension:extra-${i}`, nativeSessionId: `extra-${i}`, title: `Build worker ${i}`, pid: 5000 + i });
  }
  eventBatch = [];
  batchSessions.clear();
  if (options.large) {
    for (let i = 0; i < options.large; i++) {
      if (i % 100 === 0) event(PAYMENTS, "user.message", `User workload ${i / 100}`);
      else if (i % 100 === 99) event(PAYMENTS, "assistant.message", `Response ${i} searchable-needle-${i % 7}`, { phase: "final" });
      else if (i % 2 === 1) event(PAYMENTS, "tool.execution_start", undefined, {
        toolCallId: `load-${i}`, toolName: "view", arguments: JSON.stringify({ path: `src/module-${i}.ts`, description: `Inspect marker-${i % 17}` }), detailsCaptured: true,
      });
      else event(PAYMENTS, "tool.execution_complete", undefined, {
        toolCallId: `load-${i - 1}`, success: true, output: `Result ${i} ${"public fixture output ".repeat(15)}`, detailsCaptured: true,
      });
    }
  } else if (options.denseTools) {
    event(PAYMENTS, "user.message", "Dense tool workload start");
    const names = ["view", "bash", "glob", "apply_patch", "task", "rg", "web_fetch", "web_search"];
    for (let index = 0; index < options.denseTools; index++) {
      event(PAYMENTS, "tool.execution_start", undefined, {
        toolCallId: `dense-${index}`, toolName: names[index % names.length],
        arguments: JSON.stringify({ path: `src/dense-${index}.ts`, payload: "Detailed argument payload. ".repeat(20) }),
        detailsCaptured: true,
      });
      event(PAYMENTS, "tool.execution_complete", undefined, {
        toolCallId: `dense-${index}`, success: true,
        output: `Detailed output ${index}: ${"Recorded output payload. ".repeat(20)}`, detailsCaptured: true,
      });
    }
    if (!options.toolTail) event(PAYMENTS, "assistant.message", "Dense tool workload complete", { phase: "final" });
  } else if (options.toolBadges) {
    event(PAYMENTS, "user.message", "Review these tool calls.");
    for (const [index, name] of options.toolBadges.entries()) {
      event(PAYMENTS, "tool.execution_start", undefined, {
        toolCallId: `badge-${index}`, toolName: name,
        arguments: JSON.stringify({ description: `Inspect ${name}`, path: `src/fixture-${index}.ts` }), detailsCaptured: true,
      });
      event(PAYMENTS, "tool.execution_complete", undefined, {
        toolCallId: `badge-${index}`, success: index % 3 !== 2,
        output: `Completed output for ${name}`, ...(index % 3 === 2 ? { error: "Fixture failure" } : {}),
        detailsCaptured: true,
      });
    }
    event(PAYMENTS, "assistant.message", "Tool review complete.", { phase: "final" });
  } else if (options.subagents) {
    const agent = { agentId: "review-worker", agentName: "general-purpose", agentDisplayName: "API reviewer", agentDescription: "Review data access and API behavior", parentToolCallId: "launch-review", model: "fixture-worker" };
    event(PAYMENTS, "user.message", "Review the API changes.");
    event(PAYMENTS, "assistant.message", "Delegating a focused review.", { phase: "commentary" });
    event(PAYMENTS, "tool.execution_start", undefined, {
      toolCallId: "launch-review", toolName: "task", arguments: '{"description":"Review API changes","agent_type":"general-purpose"}', detailsCaptured: true,
    });
    event(PAYMENTS, "subagent.started", undefined, { ...agent, toolCallId: "launch-review", agentType: "general-purpose", executionMode: "background" });
    event(PAYMENTS, "tool.execution_complete", undefined, { toolCallId: "launch-review", success: true, output: "Background agent launched", detailsCaptured: true });
    event(PAYMENTS, "user.message", "Inspect the database adapter.", agent);
    event(PAYMENTS, "tool.execution_start", undefined, { ...agent, toolCallId: "child-view", toolName: "view", arguments: '{"path":"src/store.ts"}', detailsCaptured: true });
    event(PAYMENTS, "assistant.message", "Checking query behavior.", { ...agent, phase: "commentary" });
    event(PAYMENTS, "tool.execution_complete", undefined, { ...agent, toolCallId: "child-view", success: true, output: "Source inspected", detailsCaptured: true });
    event(PAYMENTS, "assistant.message", "The review continues in the background.", { phase: "final" });
    event(PAYMENTS, "session.idle", undefined);
  } else if (options.navigationTimes) {
    for (const [index, timestamp] of options.navigationTimes.entries()) {
      if (typeof timestamp !== "string" || !Number.isFinite(Date.parse(timestamp))) throw new Error("Invalid fixture navigation timestamp");
      event(PAYMENTS, "user.message", "Continue", {}, timestamp);
      for (let detail = 0; detail < 30; detail++) {
        event(PAYMENTS, "assistant.message", `Response group ${index + 1}, detail ${detail}. ${"Public fixture explanation. ".repeat(6)}`, {}, timestamp);
      }
    }
  } else if (options.navigation) {
    for (let turn = 1; turn <= 3; turn++) {
      event(PAYMENTS, "user.message", `User request ${turn}`);
      for (let i = 0; i < 350; i++) event(PAYMENTS, "assistant.message", `Turn ${turn} detail ${i}`);
    }
  } else if (options.speakerLayout) {
    event(PAYMENTS, "user.message", "Inspect this tool-first turn.");
    for (let index = 0; index < 14; index++) {
      event(PAYMENTS, "tool.execution_start", undefined, { toolCallId: `speaker-${index}`, toolName: index % 2 ? "bash" : "view" });
      event(PAYMENTS, "tool.execution_complete", undefined, { toolCallId: `speaker-${index}`, success: true });
    }
    event(PAYMENTS, "assistant.message", "The tools completed. This reply stays under the same sender.", { phase: "final" });
    event(PAYMENTS, "user.message", "Another request.");
    event(PAYMENTS, "assistant.message", "A second response.", { phase: "final" });
  } else if (options.messageRhythm) {
    event(PAYMENTS, "user.message", "First user request");
    event(PAYMENTS, "assistant.message", "I will inspect the changes.", { phase: "commentary" });
    for (let index = 0; index < 12; index++) {
      event(PAYMENTS, "tool.execution_start", undefined, { toolCallId: `rhythm-${index}`, toolName: index % 2 ? "bash" : "view" });
      event(PAYMENTS, "tool.execution_complete", undefined, { toolCallId: `rhythm-${index}`, success: true });
    }
    event(PAYMENTS, "assistant.message", "The inspection is complete.", { phase: "commentary" });
    event(PAYMENTS, "assistant.message", "Here is the final response.", { phase: "final" });
    event(PAYMENTS, "user.message", "Second user request");
  } else if (options.messageShapes) {
    event(PAYMENTS, "user.message", "Original request");
    event(PAYMENTS, "assistant.message", "", { toolRequests: [{ toolCallId: "shape-tool" }], reasoningText: "never-render-reasoning" });
    event(PAYMENTS, "assistant.message", [{ type: "text", text: "First public chunk." }, { type: "reasoning", text: "never-render-reasoning" }]);
    event(PAYMENTS, "tool.execution_start", undefined, { toolName: "view", toolCallId: "shape-tool" });
    event(PAYMENTS, "tool.execution_complete", undefined, { success: true, toolCallId: "shape-tool" });
    event(PAYMENTS, "assistant.message", "Second public chunk.");
    event(PAYMENTS, "user.message", "Agent routing", { source: "agent-worker" });
    event(PAYMENTS, "user.message", "Subagent instructions", { agentId: "worker-1" });
    event(PAYMENTS, "assistant.message", "Final public chunk.");
    event(PAYMENTS, "user.message", "", { attachments: [{ type: "file", path: "/private/sketch.png" }] });
    event(PAYMENTS, "assistant.message", "Answer for the attachment.");
  } else if (options.smoothHistory) {
    for (let turn = 0; turn < options.smoothHistory; turn++) {
      const label = String(turn).padStart(4, "0");
      event(PAYMENTS, "user.message", `User request ${label}\n\n${"Context for this request. ".repeat(3 + turn % 6)}`);
      event(PAYMENTS, "tool.execution_start", undefined, { toolCallId: `history-tool-${turn}`, toolName: "view", detailsCaptured: true });
      event(PAYMENTS, "tool.execution_complete", undefined, { toolCallId: `history-tool-${turn}`, success: true, output: "Recorded result", detailsCaptured: true });
      const repetitions = options.longMessages && turn % 7 === 0 ? 180 : 12 + turn % 9;
      event(PAYMENTS, "assistant.message", `## Response ${label}\n\n${"Public explanation. ".repeat(repetitions)}End ${label}.`, { phase: "final" });
    }
  } else if (options.history) {
    for (let i = 0; i < options.history; i++) event(PAYMENTS, "assistant.message", `History ${String(i).padStart(4, "0")}`);
  } else {
    event(PAYMENTS, "user.message", "Review the payment retry implementation and its rollout plan.", {}, new Date(Date.now() - 2000).toISOString());
    event(PAYMENTS, "tool.execution_start", undefined, {
      toolCallId: "tool-1", toolName: "bash", arguments: JSON.stringify({ command: "npm test", description: "Run payment tests" }, null, 2), detailsCaptured: true,
    }, new Date(Date.now() - 1400).toISOString());
    event(PAYMENTS, "tool.execution_complete", undefined, {
      toolCallId: "tool-1", success: true, output: "24 tests passed\nNo failures.", detailsCaptured: true,
    }, new Date(Date.now() - 200).toISOString());
    event(PAYMENTS, "assistant.message", "## Retry strategy\n\nThe implementation is ready for review. **Transient failures** use bounded exponential backoff.\n\n| Check | Result |\n| --- | --- |\n| Idempotency key | Preserved |\n| Retry budget | 3 attempts |\n\n```typescript\nconst retryBudget = 3;\nawait processPayment({ idempotencyKey, retryBudget });\n```\n\n- Keep the existing timeout boundary.\n- Ship behind the payment retry flag.\n\n[Runbook](https://example.com/runbook)\n\n<img src=\"https://example.com/unwanted-image\" onerror=\"window.__injected = true\"><script>window.__injected = true</script>\n[unsafe](javascript:window.__injected=true)");
    event(DOCS, "assistant.message", "Documentation build is complete. The preview is ready for review.");
  }
  journal.addEvents(eventBatch);
  eventBatch = null;
}
await reset();

const control = createServer((request, response) => {
  void (async () => {
    if (request.headers.authorization !== `Bearer ${TEST_TOKEN}`) { response.writeHead(401).end(); return; }
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
    if (request.url === "/reset") await reset(body);
    else if (request.url === "/machine") {
      if (typeof body.id !== "string" || typeof body.connected !== "boolean") throw new Error("Invalid fixture machine");
      if (body.connected) {
        const inventory = body.sessions ?? service.store.sessions().filter((session) => session.machineId === body.id);
        await connectMachine(body.id, body.hostname, inventory);
      } else await disconnectMachine(body.id);
    }
    else if (request.url === "/session") {
      const existing = service.store.getSession(body.id);
      if (!existing) throw new Error("Unknown fixture session");
      putSession({ ...existing, ...body.patch, updatedAt: new Date().toISOString() });
    } else if (request.url === "/events") {
      eventBatch = [];
      batchSessions.clear();
      for (let i = 0; i < (body.count ?? 1); i++) event(body.id ?? PAYMENTS, body.type ?? "assistant.message",
        `${body.prefix ?? "New event"} ${i}`, body.data ?? {});
      journal.addEvents(eventBatch);
      eventBatch = null;
    } else if (request.url === "/native-history") {
      const id = body.id ?? PAYMENTS;
      if (!service.store.getSession(id)) throw new Error("Unknown fixture history source");
      if (body.unavailable === true) unavailableHistory.add(id);
      else if (body.unavailable === false) unavailableHistory.delete(id);
      if (body.replace === true) {
        journal.close();
        journal = new BridgeStore(":memory:");
        historyEpoch = randomUUID();
        bindJournal();
        for (const session of service.store.sessions()) journal.putSession(session);
        event(id, "user.message", "Request from rewritten native history");
        event(id, "assistant.message", "Reply from rewritten native history");
      }
      if (body.notify !== false) service.store.notifyHistory(id);
    } else if (request.url === "/terminal") {
      if (typeof body.id !== "string" || typeof body.content !== "string") throw new Error("Invalid fixture terminal content");
      terminalContents.set(body.id, body.content);
    } else if (request.url === "/command-result") {
      const saved = service.store.command(body.commandId);
      if (!saved) throw new Error("Unknown fixture command");
      service.store.setResult({ commandId: saved.command.id, sessionId: saved.command.sessionId, generation: saved.command.generation, status: body.status, ...(body.error ? { error: body.error } : {}), ...(body.output ? { output: body.output } : {}) });
    } else if (request.url !== "/commands") throw new Error("Unknown fixture action");
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ sessions: service.store.sessions(), commands, terminalReads }));
  })().catch((error) => {
    response.writeHead(500, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: String(error) }));
  });
});
await new Promise((resolve) => control.listen(18790, "127.0.0.1", resolve));
let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  for (const socket of sockets.values()) socket.terminate();
  control.closeAllConnections();
  await new Promise((resolve) => control.close(resolve));
  await service.close();
  database.close();
  journal.close();
  await rm(home, { recursive: true, force: true });
}
process.once("SIGTERM", () => void stop());
process.once("SIGINT", () => void stop());
console.log("Isolated abr browser fixture ready");
