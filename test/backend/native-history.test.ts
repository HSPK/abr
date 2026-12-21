import test from "node:test";
import assert from "node:assert/strict";
import { appendFile, mkdtemp, mkdir, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocketServer, type WebSocket } from "ws";
import { initialize, setToolDetailCapture } from "../../dist/shared/config.js";
import { startDaemon } from "../../dist/daemon.js";
import { NativeHistoryReader, type NativeHistoryReaderOptions } from "../../dist/history/native-history.js";
import type { HistoryToolResult } from "../../dist/history/history-source.js";
import { sessionKey, wireSchema, type Session, type WireMessage } from "../../dist/protocol.js";

function toolEvent(
  type: "tool.execution_start" | "tool.execution_complete",
  data: Record<string, unknown>,
  options: { agentId?: string; timestamp?: string } = {},
): Record<string, unknown> {
  return {
    id: randomUUID(),
    parentId: null,
    timestamp: options.timestamp ?? new Date().toISOString(),
    type,
    data,
    ...(options.agentId ? { agentId: options.agentId } : {}),
  };
}

async function fixture() {
  const home = await mkdtemp(join(process.cwd(), ".abr-native-copilot-"));
  const nativeSessionId = randomUUID();
  await mkdir(join(home, "session-state", nativeSessionId), { recursive: true, mode: 0o700 });
  return {
    home,
    nativeSessionId,
    path: join(home, "session-state", nativeSessionId, "events.jsonl"),
    async cleanup() { await rm(home, { recursive: true, force: true }); },
  };
}

function recoveryReader(options: NativeHistoryReaderOptions): NativeHistoryReader {
  return new NativeHistoryReader({ canReadToolDetails: async () => true, ...options });
}

async function writeJournal(path: string, events: readonly Record<string, unknown>[]): Promise<void> {
  await writeFile(path, events.map((event) => JSON.stringify(event)).join("\n") + "\n", { mode: 0o600 });
}

async function until<T>(read: () => T, ready: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 5000;
  for (;;) {
    const value = read();
    if (ready(value)) return value;
    if (Date.now() > deadline) throw new Error("Timed out waiting for native history fixture");
    await delay(10);
  }
}

test("native reader merges start and completion records with public metadata", async () => {
  const f = await fixture();
  try {
    const startedAt = "2026-01-02T03:04:05.000Z";
    const endedAt = "2026-01-02T03:04:06.000Z";
    await writeJournal(f.path, [
      toolEvent("tool.execution_start", {
        toolCallId: "call-1", toolName: "bash", parentToolCallId: "parent-1",
        arguments: { command: "echo hello" },
      }, { timestamp: startedAt }),
      toolEvent("tool.execution_complete", {
        toolCallId: "call-1", success: true,
        result: { content: "short", detailedContent: "hello\n" },
      }, { timestamp: endedAt }),
    ]);
    const result = await recoveryReader({ copilotHome: f.home }).toolDetails(f.nativeSessionId, "call-1");
    assert.equal(result.status, "found");
    assert.equal(result.details.toolName, "bash");
    assert.equal(result.details.parentToolCallId, "parent-1");
    assert.equal(result.details.success, true);
    assert.equal(result.details.startedAt, startedAt);
    assert.equal(result.details.endedAt, endedAt);
    assert.equal(result.details.recovered, true);
    assert.equal(result.details.detailsCaptured, true);
    assert.match(result.details.arguments ?? "", /echo hello/);
    assert.equal(result.details.output, "hello\n");
  } finally { await f.cleanup(); }
});

test("native reader returns completion-only details without fabricated arguments", async () => {
  const f = await fixture();
  try {
    await writeJournal(f.path, [
      toolEvent("tool.execution_complete", {
        toolCallId: "complete-only", success: false,
        toolDescription: { name: "fallback-name" },
        result: { content: "visible output" },
        error: { message: "visible failure", stack: "not public" },
      }),
    ]);
    const result = await recoveryReader({ copilotHome: f.home }).toolDetails(f.nativeSessionId, "complete-only");
    assert.equal(result.status, "found");
    assert.equal(result.details.toolName, "fallback-name");
    assert.equal(result.details.success, false);
    assert.equal(result.details.arguments, undefined);
    assert.equal(result.details.output, "visible output");
    assert.equal(result.details.error, "visible failure");
    assert.doesNotMatch(JSON.stringify(result.details), /not public/);
  } finally { await f.cleanup(); }
});

for (const [mode, maxRecordBytes, passesPerField] of [["buffered", 4096, 1], ["streamed", 128, 2]] as const) {
  test(`ordinary tool fields survive native history reads (${mode})`, async context => {
    const f = await fixture(), reader = recoveryReader({ copilotHome: f.home, maxRecordBytes });
    context.after(async () => { reader.close(); await f.cleanup(); });
    const fields = { tokenCount: 2048, tokenizer: "Basic usage", passwordPolicy: "local", cookiePath: "/docs" };
    await writeJournal(f.path, [toolEvent("tool.execution_start", { toolCallId: "ordinary", arguments: fields })]);
    const result = await reader.toolDetails(f.nativeSessionId, "ordinary");
    assert.equal(result.status, "found");
    assert.deepEqual(JSON.parse(result.details.arguments!), fields);
    assert.equal(result.details.detailsRedacted, false);
  });

  test(`native detail reads reuse unchanged scalar fields (${mode})`, async context => {
    const f = await fixture(), reader = recoveryReader({ copilotHome: f.home, maxRecordBytes });
    context.after(async () => { reader.close(); await f.cleanup(); });
    const fields = { arguments: "Public fixture arguments", output: "Public fixture output", error: "Public fixture error" };
    await writeJournal(f.path, [
      toolEvent("tool.execution_start", { toolCallId: "unchanged", arguments: fields.arguments }),
      toolEvent("tool.execution_complete", { toolCallId: "unchanged", result: fields.output, error: fields.error }),
    ]);
    assert.equal((await reader.toolDetails(f.nativeSessionId, "unchanged")).status, "found");
    const passes = new Map(Object.values(fields).map(value => [value, 0]));
    context.mock.method(String.prototype, "replace", new Proxy(String.prototype.replace, {
      apply(target, value, args) {
        if (passes.has(value) && args[1] === "$1 [redacted]") passes.set(value, passes.get(value)! + 1);
        return Reflect.apply(target, value, args);
      },
    }));
    const result = await reader.toolDetails(f.nativeSessionId, "unchanged");
    context.mock.restoreAll();
    assert.equal(result.status, "found");
    assert.deepEqual({ arguments: result.details.arguments, output: result.details.output, error: result.details.error }, fields);
    assert.equal(result.details.detailsTruncated, false);
    assert.equal(result.details.detailsRedacted, false);
    assert.deepEqual([...passes.values()], [passesPerField, passesPerField, passesPerField],
      "Keep one merge-stage scrub and the streaming parser's own redaction");
  });
}

test("native detail text reuse retains parsed source flags and structured privacy filtering", async context => {
  const f = await fixture(), secret = "CREDENTIAL-" + "s".repeat(2048);
  const reader = recoveryReader({ copilotHome: f.home, secrets: [secret], maxRecordBytes: 128 });
  context.after(async () => { reader.close(); await f.cleanup(); });
  await writeJournal(f.path, [
    toolEvent("tool.execution_start", { toolCallId: "source-flags", arguments: {
      content: "Visible argument", reasoning: "never-export-reasoning",
      blocks: [{ type: "analysis", text: "never-export-analysis" }, { role: "system", content: "never-export-system" }],
      binaryResultsForLlm: [{ data: "never-export-binary" }],
    } }),
    toolEvent("tool.execution_complete", { toolCallId: "source-flags",
      result: "x".repeat(16380) + secret + "tail", error: "Bearer fixture-credential" }),
  ]);
  const result = await reader.toolDetails(f.nativeSessionId, "source-flags");
  assert.equal(result.status, "found");
  assert.equal(result.details.detailsTruncated, true);
  assert.equal(result.details.detailsRedacted, true);
  assert.equal(result.details.output, "x".repeat(16380) + "[red");
  assert.equal(result.details.error, "Bearer [redacted]");
  assert.match(result.details.arguments ?? "", /Visible argument/);
  assert.doesNotMatch(JSON.stringify(result.details), /CRED|never-export/);
});

test("native reader redacts secrets and excludes binary, reasoning and private-message content", async () => {
  const f = await fixture();
  try {
    const secret = "s".repeat(64);
    await writeJournal(f.path, [
      toolEvent("tool.execution_start", {
        toolCallId: "redacted", toolName: "mcp",
        arguments: {
          command: `curl -H "Authorization: Bearer raw-secret-token" https://example.invalid?token=${secret}`,
          apiKey: "hidden-api-key",
          reasoningText: "never-export-reasoning",
          encryptedContent: "never-export-encrypted",
          messages: [
            { role: "system", content: "never-export-system" },
            { role: "developer", content: "never-export-developer" },
            { role: "user", content: "public request" },
          ],
        },
      }),
      toolEvent("tool.execution_complete", {
        toolCallId: "redacted", success: false,
        result: {
          content: "short",
          detailedContent: `Detailed ${secret}`,
          binaryResultsForLlm: [{ data: "never-forward-binary" }],
          contents: [{ type: "image", data: "never-forward-image" }],
        },
        error: { message: "Authorization: Basic credential", stack: "never-forward-stack" },
      }),
    ]);
    const result = await recoveryReader({ copilotHome: f.home, secrets: [secret] })
      .toolDetails(f.nativeSessionId, "redacted");
    assert.equal(result.status, "found");
    assert.equal(result.details.detailsRedacted, true);
    assert.match(result.details.arguments ?? "", /public request/);
    const serialized = JSON.stringify(result.details);
    for (const forbidden of [
      secret, "raw-secret-token", "hidden-api-key", "never-export-reasoning", "never-export-encrypted",
      "never-export-system", "never-export-developer", "never-forward-binary", "never-forward-image",
      "never-forward-stack", "reasoningText", "encryptedContent",
    ]) {
      assert.equal(serialized.includes(forbidden), false, forbidden);
    }
  } finally { await f.cleanup(); }
});

test("native reader handles interleaved calls and agent disambiguation", async () => {
  const f = await fixture();
  try {
    await writeJournal(f.path, [
      toolEvent("tool.execution_start", { toolCallId: "same", toolName: "bash", arguments: "agent a" }, { agentId: "agent-a" }),
      toolEvent("tool.execution_start", { toolCallId: "root", toolName: "view", arguments: "root args" }),
      toolEvent("tool.execution_start", { toolCallId: "same", toolName: "bash", arguments: "agent b" }, { agentId: "agent-b" }),
      toolEvent("tool.execution_complete", { toolCallId: "same", success: true, result: { content: "A" } }, { agentId: "agent-a" }),
      toolEvent("tool.execution_complete", { toolCallId: "root", success: true, result: { content: "root" } }),
      toolEvent("tool.execution_complete", { toolCallId: "same", success: true, result: { content: "B" } }, { agentId: "agent-b" }),
    ]);
    const reader = recoveryReader({ copilotHome: f.home });
    assert.deepEqual(await reader.toolDetails(f.nativeSessionId, "same"), {
      status: "unavailable",
      error: "Tool call ID is ambiguous across agents; specify agentId",
    });
    const agent = await reader.toolDetails(f.nativeSessionId, "same", "agent-b");
    assert.equal(agent.status, "found");
    assert.equal(agent.details.agentId, "agent-b");
    assert.equal(agent.details.arguments, "agent b");
    assert.equal(agent.details.output, "B");
    const root = await reader.toolDetails(f.nativeSessionId, "root");
    assert.equal(root.status, "found");
    assert.equal(root.details.agentId, undefined);
    assert.equal(root.details.output, "root");
  } finally { await f.cleanup(); }
});

test("native reader incrementally indexes appends and ignores incomplete trailing lines", async () => {
  const f = await fixture();
  try {
    const first = toolEvent("tool.execution_complete", { toolCallId: "first", success: true, result: { content: "one" } });
    const laterStart = toolEvent("tool.execution_start", { toolCallId: "later", toolName: "bash", arguments: "later args" });
    await writeFile(f.path, `${JSON.stringify(first)}\n${JSON.stringify(laterStart)}`, { mode: 0o600 });
    const reader = recoveryReader({ copilotHome: f.home });
    assert.equal((await reader.toolDetails(f.nativeSessionId, "first")).status, "found");
    assert.equal((await reader.toolDetails(f.nativeSessionId, "later")).status, "missing");
    await appendFile(f.path, `\n${JSON.stringify(toolEvent("tool.execution_complete", {
      toolCallId: "later", success: true, result: { content: "two" },
    }))}\n{"type":"tool.execution_start"`);
    const result = await reader.toolDetails(f.nativeSessionId, "later");
    assert.equal(result.status, "found");
    assert.equal(result.details.arguments, "later args");
    assert.equal(result.details.output, "two");
  } finally { await f.cleanup(); }
});

test("native reader rebuilds after journal replacement or truncation", async () => {
  const f = await fixture();
  try {
    await writeJournal(f.path, [
      toolEvent("tool.execution_complete", { toolCallId: "old", success: true, result: { content: "old".repeat(100) } }),
    ]);
    const reader = recoveryReader({ copilotHome: f.home });
    assert.equal((await reader.toolDetails(f.nativeSessionId, "old")).status, "found");
    await writeJournal(f.path, [
      toolEvent("tool.execution_complete", { toolCallId: "new", success: true, result: { content: "new" } }),
    ]);
    assert.equal((await reader.toolDetails(f.nativeSessionId, "old")).status, "missing");
    const result = await reader.toolDetails(f.nativeSessionId, "new");
    assert.equal(result.status, "found");
    assert.equal(result.details.output, "new");
  } finally { await f.cleanup(); }
});

test("native reader refuses linked journals, reports missing sources and streams past buffer limits", async () => {
  const f = await fixture();
  try {
    assert.equal((await recoveryReader({ copilotHome: f.home }).toolDetails(f.nativeSessionId, "missing")).status, "unavailable");
    const real = join(f.home, "real-events.jsonl");
    await writeJournal(real, [
      toolEvent("tool.execution_complete", { toolCallId: "linked", success: true, result: { content: "nope" } }),
    ]);
    await symlink(real, f.path);
    const linked = await recoveryReader({ copilotHome: f.home }).toolDetails(f.nativeSessionId, "linked");
    assert.equal(linked.status, "unavailable");
    assert.match(linked.error ?? "", /linked native history journal/);
    await unlink(f.path);
    await writeJournal(f.path, [
      toolEvent("tool.execution_complete", { toolCallId: "huge", success: true, result: { content: "x".repeat(512) } }),
    ]);
    const huge = await recoveryReader({ copilotHome: f.home, maxRecordBytes: 128 }).toolDetails(f.nativeSessionId, "huge");
    assert.equal(huge.status, "found");
    if (huge.status === "found") assert.equal(huge.details.output, "x".repeat(512));
  } finally { await f.cleanup(); }
});

test("native reader coalesces concurrent scans over large histories", async () => {
  const f = await fixture();
  try {
    const events: Record<string, unknown>[] = [];
    for (let index = 0; index < 1200; index++) {
      events.push(toolEvent("tool.execution_start", {
        toolCallId: `bulk-${index}`, toolName: "bulk", arguments: { index, payload: "a".repeat(256) },
      }));
      events.push(toolEvent("tool.execution_complete", {
        toolCallId: `bulk-${index}`, success: true, result: { content: `result-${index}-${"b".repeat(256)}` },
      }));
    }
    await writeJournal(f.path, events);
    const reader = recoveryReader({ copilotHome: f.home });
    const [first, last] = await Promise.all([
      reader.toolDetails(f.nativeSessionId, "bulk-0"),
      reader.toolDetails(f.nativeSessionId, "bulk-1199"),
    ]);
    assert.equal(first.status, "found");
    assert.equal(last.status, "found");
    assert.match(last.details.output ?? "", /result-1199/);
    assert.equal(reader.stats().cachedSessions, 1);
    assert.ok(reader.stats().coalescedScans >= 1);
  } finally { await f.cleanup(); }
});

test("native reader never returns malformed journal contents in errors and retries repaired records", async () => {
  const f = await fixture();
  try {
    await writeFile(f.path, '{"content":"private-malformed-payload",invalid}\n', { mode: 0o600 });
    const reader = recoveryReader({ copilotHome: f.home });
    const result = await reader.toolDetails(f.nativeSessionId, "repaired");
    assert.equal(result.status, "unavailable");
    assert.doesNotMatch(JSON.stringify(result), /private-malformed-payload/);
    await writeJournal(f.path, [
      toolEvent("tool.execution_complete", { toolCallId: "repaired", success: true, result: { content: "available" } }),
    ]);
    const repaired = await reader.toolDetails(f.nativeSessionId, "repaired");
    assert.equal(repaired.status, "found");
    assert.equal(repaired.details.output, "available");
  } finally { await f.cleanup(); }
});

test("daemon answers upstream tool-detail requests from authorized local native history", async () => {
  const abrHome = await mkdtemp(join(process.cwd(), ".abr-native-daemon-"));
  const copilot = await fixture();
  const previousCopilotHome = process.env.COPILOT_HOME;
  const upstreamMessages: WireMessage[] = [];
  try {
    process.env.COPILOT_HOME = copilot.home;
    const config = await initialize(abrHome);
    await setToolDetailCapture(true, abrHome);
    await writeJournal(copilot.path, [
      toolEvent("tool.execution_start", { toolCallId: "daemon-call", toolName: "bash", arguments: "daemon args" }),
      toolEvent("tool.execution_complete", { toolCallId: "daemon-call", success: true, result: { content: "daemon output" } }),
    ]);
    const upstream = new WebSocketServer({ host: "127.0.0.1", port: 0, path: "/bridge/daemon" });
    await once(upstream, "listening");
    const address = upstream.address();
    assert.ok(address && typeof address !== "string");
    const daemon = await startDaemon({
      host: "127.0.0.1", port: 0, token: config.daemon.token, home: abrHome, machineId: config.machineId,
      upstream: { url: `http://127.0.0.1:${address.port}`, token: config.server.token },
    });
    try {
      const [socket] = await once(upstream, "connection") as [WebSocket];
      socket.on("message", (raw) => upstreamMessages.push(wireSchema.parse(JSON.parse(raw.toString()))));
      const generation = randomUUID();
      const session: Session = {
        id: sessionKey(config.machineId, "extension", copilot.nativeSessionId),
        nativeSessionId: copilot.nativeSessionId,
        machineId: config.machineId,
        generation,
        adapter: "extension",
        title: "Offline Copilot",
        cwd: process.cwd(),
        capabilities: { read: true, prompt: false, interrupt: false, terminal: false },
        activity: "idle",
        connected: false,
        updatedAt: new Date().toISOString(),
      };
      daemon.store.putSession(session);
      socket.send(JSON.stringify({
        type: "history-read-request",
        requestId: randomUUID(),
        sessionId: session.id,
        generation,
        query: { operation: "tool-details", toolCallId: "daemon-call" },
      }));
      const result = await until(
        () => upstreamMessages.find((message) => message.type === "history-read-result"),
        (message) => message?.type === "history-read-result",
      );
      assert.ok(result?.type === "history-read-result" && result.status === "ok");
      const details = result.reply.data as HistoryToolResult;
      assert.equal(details.status, "found");
      assert.equal(details.tool?.arguments, "daemon args");
      assert.equal(details.tool?.output, "daemon output");
    } finally {
      await daemon.close();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  } finally {
    if (previousCopilotHome === undefined) delete process.env.COPILOT_HOME;
    else process.env.COPILOT_HOME = previousCopilotHome;
    await copilot.cleanup();
    await rm(abrHome, { recursive: true, force: true });
  }
});
