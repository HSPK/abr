import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, open, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { NativeHistoryReader } from "../../dist/history/native-history.js";
import { NativeRecordDecoder, NATIVE_JSON_BUFFER_BYTES, NATIVE_JSON_MAX_DEPTH } from "../../dist/history/native-json.js";
import { NativeEventMapper } from "../../dist/history/native-events.js";
import { HistorySourceError, HISTORY_REPLY_BUDGET, type HistoryToolResult } from "../../dist/history/history-source.js";
import { sessionKey, type Session } from "../../dist/protocol.js";
import type { HistoryPage, StoredEvent, SyncPage, UserMessagesPage } from "../../dist/storage/store.js";

const MiB = 1024 * 1024;
const timestamp = "2026-09-15T19:30:00.000Z";
const event = (type: string, data: Record<string, unknown>) => ({ id: randomUUID(), timestamp, type, data });
const headers = (id: string, type: string) => `,"id":${JSON.stringify(id)},"timestamp":${JSON.stringify(timestamp)},"type":${JSON.stringify(type)}}\n`;
type Part = string | { unit: string; repeat: number };

async function appendParts(path: string, parts: readonly Part[]): Promise<number> {
  const file = await open(path, "a", 0o600);
  let bytes = 0;
  try {
    for (const part of parts) {
      if (typeof part === "string") {
        await file.writeFile(part);
        bytes += Buffer.byteLength(part);
      } else {
        const batch = Math.max(1, Math.floor(65536 / Buffer.byteLength(part.unit)));
        for (let remaining = part.repeat; remaining > 0;) {
          const count = Math.min(batch, remaining);
          const buffer = Buffer.from(part.unit.repeat(count));
          await file.writeFile(buffer);
          bytes += buffer.length;
          remaining -= count;
        }
      }
    }
    return bytes;
  } finally { await file.close(); }
}

async function fixture(context: TestContext, secrets: string[] = []) {
  const home = await mkdtemp(join(process.cwd(), ".abr-native-stream-"));
  const nativeSessionId = randomUUID();
  const directory = join(home, "session-state", nativeSessionId);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, "events.jsonl");
  let details = false;
  const reader = new NativeHistoryReader({ copilotHome: home, secrets, canReadToolDetails: async () => details });
  const session: Session = {
    nativeSessionId, id: sessionKey("fixture-machine", "extension", nativeSessionId),
    machineId: "fixture-machine", adapter: "extension", generation: randomUUID(),
    title: "Streaming fixture", cwd: process.cwd(), updatedAt: timestamp, activity: "idle", connected: false,
    capabilities: { read: true, prompt: false, interrupt: false, terminal: false },
  };
  context.after(async () => { reader.close(); await rm(home, { recursive: true, force: true }); });
  return { home, directory, path, reader, session, enableDetails() { details = true; } };
}

test("reply totals survive streamed usage, billing checkpoints and automatic continuations until the next human prompt", async context => {
  const f = await fixture(context);
  const records = [
    event("user.message", { content: "Begin" }),
    event("session.usage_record", { usage: { inputTokens: 100, outputTokens: 10, ignored: "x".repeat(300 * 1024) } }),
    event("tool.execution_start", { toolName: "view", toolCallId: "a" }),
    event("session.usage_checkpoint", {}),
    event("user.message", { source: "skill-instructions", content: "continue" }),
    event("assistant.usage", { inputTokens: 20, outputTokens: 2 }),
    event("assistant.message", { content: "First reply" }),
    event("user.message", { content: "Next prompt" }),
    event("assistant.usage", { inputTokens: 5, outputTokens: 1 }),
    event("assistant.message", { content: "Second reply" }),
  ];
  await writeFile(f.path, records.map(e => JSON.stringify(e) + "\n").join(""));
  const page = (await f.reader.read(f.session, { operation: "history", options: { compact: true } })).data as HistoryPage;
  assert.deepEqual(page.events.filter(e => e.event.type === "assistant.message").map(({ event: { data } }) =>
    [data.turnInputTokens, data.turnOutputTokens]), [[120, 12], [5, 1]]);
});

test("streamed tool starts carry only a redacted one-line label while detail reads stay disabled", async context => {
  const f = await fixture(context, ["label-secret"]);
  const id = randomUUID();
  await writeFile(f.path, JSON.stringify(event("assistant.message", { toolRequests: [
    { toolCallId: "call", intentionSummary: "Run the command at /private-dir" },
    { toolCallId: "file", intentionSummary: "view the file at /private-dir/module.ts." },
  ] })) + "\n");
  await appendParts(f.path, ['{"data":{"toolCallId":"call","toolName":"bash","arguments":{"command":"',
    { unit: "unpublished ", repeat: 32000 }, '","description":"Check\\nlabel-secret"}}', headers(id, "tool.execution_start")]);
  await appendParts(f.path, ['{"data":{"toolCallId":"file","toolName":"view","arguments":{"path":"/private-dir/module.ts","ignored":"',
    { unit: "unpublished ", repeat: 32000 }, '"}}', headers(randomUUID(), "tool.execution_start")]);
  const page = (await f.reader.read(f.session, { operation: "history", options: { compact: true } })).data as HistoryPage;
  assert.equal(page.events[0]?.event.data.toolDescription, "Check [redacted]");
  assert.equal(page.events[1]?.event.data.toolDescription, "View module.ts");
  assert.doesNotMatch(JSON.stringify(page), /label-secret|unpublished|private-dir/);
});

test("large late-header task summaries retain message hydration, redaction and bounded length metadata", async context => {
  const f = await fixture(context, ["completion-secret"]);
  const id = randomUUID(), prefix = "## Result completion-secret ";
  await appendParts(f.path, ['{"data":{"summary":"', prefix, { unit: "x", repeat: MiB },
    '","success":true,"content":"Unrelated content"}', headers(id, "session.task_complete")]);
  const page = (await f.reader.read(f.session, { operation: "history", options: { compact: true } })).data as HistoryPage;
  assert.equal(page.events.length, 1);
  const message = page.events[0]!.event;
  assert.equal(message.type, "assistant.message");
  assert.equal(message.data.contentTruncated, true);
  assert.equal(message.data.fullContentLength, prefix.length + MiB);
  assert.match(String(message.data.content), /^## Result \[redacted\]/);
  assert.equal(message.data.contentRedacted, true);
  const full = (await f.reader.read(f.session, { operation: "event", eventId: id })).data as StoredEvent;
  assert.equal(String(full.event.data.content).length, 65536);
  assert.equal(full.event.data.fullContentLength, prefix.length + MiB);
  assert.doesNotMatch(JSON.stringify(full), /completion-secret|Unrelated content/);
});

test("10MiB/24MiB late-header records preserve every history surface and bounded gated tool details", async (context) => {
  const f = await fixture(context);
  const before = event("user.message", { content: "Visible request before the large records" });
  const after = event("assistant.message", { content: "following-public-message " + "R".repeat(40000) });
  const startId = randomUUID();
  const completeId = randomUUID();
  const firstBytes = await appendParts(f.path, [JSON.stringify(before) + "\n"]);
  const startBytes = await appendParts(f.path, [
    '{"data":{"arguments":{"payload":"', { unit: "a", repeat: 10 * MiB },
    '"},"toolCallId":"large-call","toolName":"fixture-bash"}', headers(startId, "tool.execution_start"),
  ]);
  const completeBytes = await appendParts(f.path, [
    '{"data":{"result":{"content":"', { unit: "b", repeat: 24 * MiB },
    '","binaryResultsForLlm":[{"data":"never-display-binary"}]},"toolCallId":"large-call","success":true,"toolDescription":{"name":"fixture-bash"}}',
    headers(completeId, "tool.execution_complete"),
  ]);
  await appendParts(f.path, [JSON.stringify(after) + "\n"]);
  assert.ok(startBytes > 8 * MiB);
  assert.ok(completeBytes > 23 * MiB);
  const original = await stat(f.path);
  const reply = await f.reader.read(f.session, { operation: "history", options: { compact: true } });
  let page = reply.data as HistoryPage;
  const collected = [...page.events];
  for (let reads = 0; page.hasMore; reads++) {
    assert.ok(reads < 10);
    const previous = page.cursor;
    page = (await f.reader.read(f.session, { operation: "history", historyEpoch: reply.historyEpoch,
      options: { compact: true, after: previous } })).data as HistoryPage;
    assert.ok(page.cursor > previous);
    collected.push(...page.events);
  }
  page = { ...page, events: collected };
  const ids = [before.id, startId, completeId, after.id];
  assert.deepEqual(page.events.map((item) => item.event.id), ids);
  assert.deepEqual(page.events.map((item) => item.sequence), [1, firstBytes + 1, firstBytes + startBytes + 1, firstBytes + startBytes + completeBytes + 1]);
  assert.equal(page.hasMore, false);
  assert.equal(page.highWatermark, original.size);
  assert.equal(page.events[2]?.event.data.toolName, "fixture-bash");
  assert.doesNotMatch(JSON.stringify(reply), /never-display-binary|payload/);
  assert.ok(Buffer.byteLength(JSON.stringify(reply)) < HISTORY_REPLY_BUDGET);

  const users = (await f.reader.read(f.session, { operation: "user-messages", options: {} })).data as UserMessagesPage;
  assert.deepEqual(users.messages.map((item) => item.id), [before.id]);
  const search = (await f.reader.read(f.session, { operation: "search", options: { q: "following-public-message" } })).data as HistoryPage;
  assert.deepEqual(search.events.map((item) => item.event.id), [after.id]);
  const detail = (await f.reader.read(f.session, { operation: "event", eventId: after.id })).data as StoredEvent;
  assert.equal(detail.event.data.content, after.data.content);
  const toolEvent = (await f.reader.read(f.session, { operation: "event", eventId: completeId })).data as StoredEvent;
  assert.equal(toolEvent.event.data.result, undefined);
  assert.equal(toolEvent.event.data.output, undefined);
  const sync = (await f.reader.read(f.session, { operation: "sync", options: { after: 0, usersAfter: 0, q: "following-public-message" } })).data as SyncPage;
  assert.deepEqual(sync.events.events.map((item) => item.event.id), ids);
  assert.equal(sync.users.messages.length, 1);
  assert.equal(sync.search?.events.length, 1);
  const disabled = (await f.reader.read(f.session, { operation: "tool-details", toolCallId: "large-call" })).data as HistoryToolResult;
  assert.equal(disabled.tool?.detailsCaptured, false);
  assert.equal(disabled.tool?.arguments, undefined);
  assert.equal(disabled.tool?.output, undefined);
  f.enableDetails();
  const enabled = (await f.reader.read(f.session, { operation: "tool-details", toolCallId: "large-call" })).data as HistoryToolResult;
  assert.equal(enabled.status, "found");
  assert.equal(enabled.tool?.output?.length, 16384);
  assert.ok((enabled.tool?.arguments?.length ?? 0) <= 16384);
  assert.equal(enabled.tool?.detailsTruncated, true);
  assert.doesNotMatch(JSON.stringify(enabled), /never-display-binary/);
  assert.ok(f.reader.stats().streamedRecords >= 2);
  assert.ok(f.reader.stats().maxBufferedRecordBytes <= NATIVE_JSON_BUFFER_BYTES);
  assert.ok(f.reader.stats().maxRetainedRecordChars < 512 * 1024);
  assert.equal((await stat(f.path)).mtimeMs, original.mtimeMs);
  assert.deepEqual(await readdir(f.directory), ["events.jsonl"]);
  assert.deepEqual(await readdir(f.home), ["session-state"]);
});

test("oversized uncommitted tails are deferred, retain exact byte cursors and never enter the committed digest", async (context) => {
  const f = await fixture(context);
  const first = event("user.message", { content: "Committed prefix" });
  const firstBytes = await appendParts(f.path, [JSON.stringify(first) + "\r\n"]);
  const pendingId = randomUUID();
  await appendParts(f.path, ['{"data":{"content":"', { unit: "p", repeat: 10 * MiB }]);
  const initial = await f.reader.read(f.session, { operation: "history", options: {} });
  assert.deepEqual((initial.data as HistoryPage).events.map((item) => item.event.id), [first.id]);
  await appendParts(f.path, ['"}', headers(pendingId, "assistant.message")]);
  const next = await f.reader.read(f.session, { operation: "history", historyEpoch: initial.historyEpoch, options: { after: 1 } });
  assert.equal(next.historyEpoch, initial.historyEpoch);
  const page = next.data as HistoryPage;
  assert.equal(page.events.length, 1);
  assert.equal(page.events[0]?.sequence, firstBytes + 1);
  assert.equal(page.events[0]?.event.id, pendingId);
  assert.equal(String(page.events[0]?.event.data.content).length, 65536);
  assert.equal(page.events[0]?.event.data.fullContentLength, 10 * MiB);
  assert.equal(page.events[0]?.event.data.contentTruncated, true);
  assert.ok(f.reader.stats().maxBufferedRecordBytes <= NATIVE_JSON_BUFFER_BYTES);
});

test("late discriminators, huge keys and repeated content blocks retain canonical text/attachment semantics", async (context) => {
  const f = await fixture(context);
  const id = randomUUID();
  await appendParts(f.path, [
    '{"', { unit: "unknown-key", repeat: MiB }, '":0,"internal":', "[".repeat(128), "0", "]".repeat(128),
    ',"data":{"content":[', { unit: '{"data":"ignored-image","type":"image"},', repeat: 5000 },
    { unit: '{"text":"ab","type":"text"},', repeat: 5000 },
    '{"text":"late-visible","type":"output_text"},{"text":"never-display-reasoning","type":"thinking"}]}',
    headers(id, "user.message"),
  ]);
  const reply = await f.reader.read(f.session, { operation: "event", eventId: id });
  const data = (reply.data as StoredEvent).event.data;
  assert.equal(data.content, "ab".repeat(5000) + "late-visible");
  assert.equal(data.attachmentCount, 5000);
  assert.equal(data.contentTruncated, undefined);
  assert.doesNotMatch(JSON.stringify(reply), /ignored-image|never-display-reasoning|unknown-key/);
  assert.ok(f.reader.stats().maxRetainedRecordChars < 256 * 1024);

  const hiddenId = randomUUID();
  await appendParts(f.path, [
    '{"data":{"content":"never-display-private-phase","phase":"', { unit: "x", repeat: 9 * MiB },
    ' analysis"}', headers(hiddenId, "assistant.message"),
  ]);
  const history = (await f.reader.read(f.session, { operation: "history", options: {} })).data as HistoryPage;
  assert.deepEqual(history.events.map((item) => item.event.id), [id]);
});

test("streamed message/tool prefixes redact complete known credentials and retain true source lengths", async (context) => {
  const secret = "CREDENTIAL-" + "s".repeat(2048);
  const modelSecret = "PRIVATE-MODEL-" + "s".repeat(20000);
  const f = await fixture(context, [secret, modelSecret]);
  const messageId = randomUUID();
  const toolId = randomUUID();
  await appendParts(f.path, [
    '{"data":{"content":[{"text":"', { unit: "x", repeat: 65530 }, secret, { unit: "z", repeat: 9 * MiB },
    '","type":"text"},{"text":"never-display-thinking","type":"thinking"},{"type":"text","text":"tail"}]}',
    headers(messageId, "assistant.message"),
    '{"data":{"result":{"content":"', { unit: "y", repeat: 16380 }, secret, { unit: "z", repeat: 9 * MiB },
    '"},"toolCallId":"credential-call","success":true}', headers(toolId, "tool.execution_complete"),
  ]);
  const reply = await f.reader.read(f.session, { operation: "event", eventId: messageId });
  const data = (reply.data as StoredEvent).event.data;
  assert.equal(String(data.content).length, 65536);
  assert.equal(data.fullContentLength, 65530 + secret.length + 9 * MiB + 4);
  assert.equal(data.contentTruncated, true);
  assert.equal(data.contentRedacted, true);
  assert.doesNotMatch(String(data.content), /CRED|never-display-thinking/);
  f.enableDetails();
  const details = (await f.reader.read(f.session, { operation: "tool-details", toolCallId: "credential-call" })).data as HistoryToolResult;
  assert.ok((details.tool?.output?.length ?? 0) <= 16384);
  assert.equal(details.tool?.detailsTruncated, true);
  assert.equal(details.tool?.detailsRedacted, true);
  assert.doesNotMatch(details.tool?.output ?? "", /CRED/);
  const metadata = event("assistant.message", { content: "Metadata fixture", model: "m".repeat(508) + modelSecret });
  await appendParts(f.path, [JSON.stringify(metadata) + "\n"]);
  const model = (await f.reader.read(f.session, { operation: "event", eventId: metadata.id })).data as StoredEvent;
  assert.doesNotMatch(String(model.event.data.model), /PRIV/);
});

test("streaming preserves split UTF-8, escaped keys, surrogate pairs and normal message hydration", async () => {
  const id = randomUUID();
  const content = '雪😀 / "quoted" \n \\ path \u0001';
  const bytes = Buffer.from(`{"data":{"content":${JSON.stringify(content)}},"id":"${id}","timestamp":"${timestamp}","\\u0074ype":"assistant.message"}`);
  const decoder = new NativeRecordDecoder(1, true, false, []);
  try {
    for (const byte of bytes) await decoder.write(Buffer.from([byte]));
    const record = await decoder.finish();
    assert.ok(record);
    const projected = new NativeEventMapper("fixture", "native:fixture").map(record.event, record.message);
    assert.equal(projected?.data.content, content);
  } finally { await decoder.discard(); }

  const escaped = new NativeRecordDecoder(1, true, false, []);
  try {
    const raw = `{"data":{"content":"${"a".repeat(65535)}\\ud83d\\ude00end"},"type":"assistant.message","id":"${id}","timestamp":"${timestamp}"}`;
    for (let position = 0; position < raw.length; position += 7) await escaped.write(Buffer.from(raw.slice(position, position + 7)));
    const record = await escaped.finish();
    const projected = new NativeEventMapper("fixture", "native:fixture").map(record!.event, record!.message);
    assert.equal(String(projected?.data.content).length, 65535);
    assert.equal(projected?.data.fullContentLength, 65540);
    assert.equal(projected?.data.contentTruncated, true);
    assert.doesNotMatch(String(projected?.data.content), /[\uD800-\uDBFF]$/);
  } finally { await escaped.discard(); }
});

test("streaming numeric lexemes and duplicate keys preserve native JavaScript/public semantics", async () => {
  const numbers = [
    "0", "-0", "123.456e-2", "1e309", "1e-400", "0.1", "9007199254740993",
    "1." + "0".repeat(10000), "10e-" + "0".repeat(10000) + "1",
    "0." + "0".repeat(1500) + "123e1500",
    "1.00000000000000011102230246251565404236316680908203125" + "0".repeat(1100) + "1",
  ];
  for (const number of numbers) {
    const decoder = new NativeRecordDecoder(1, true, true, []);
    try {
      const raw = `{"data":{"arguments":{"number":${number}}},"type":"tool.execution_start","id":"${randomUUID()}","timestamp":"${timestamp}"}`;
      for (let from = 0; from < raw.length; from += 17) await decoder.write(Buffer.from(raw.slice(from, from + 17)));
      const parsed = (await decoder.finish())!.event as { data: { arguments: { number: number } } };
      assert.ok(Object.is(parsed.data.arguments.number, Number(number)), "streamed numeric value matches native JSON.parse conversion");
    } finally { await decoder.discard(); }
  }
  const decoder = new NativeRecordDecoder(1, true, false, []);
  try {
    const raw = `{"data":{"content":"old","content":[{"text":"new","type":"text"}]},"type":"assistant.message","id":"${randomUUID()}","timestamp":"${timestamp}"}`;
    await decoder.write(Buffer.from(raw));
    const record = (await decoder.finish())!;
    const projected = new NativeEventMapper("fixture", "native:fixture").map(record.event, record.message);
    assert.equal(projected?.data.content, "new");
  } finally { await decoder.discard(); }
  const duplicateArguments = new NativeRecordDecoder(1, true, true, []);
  try {
    const raw = `{"data":{"arguments":{${Array.from({ length: 100 }, (_, index) => `"command":"value-${index}"`).join(",")},"final":"retained"}}}`;
    await duplicateArguments.write(Buffer.from(raw));
    const parsed = (await duplicateArguments.finish())!;
    assert.deepEqual(JSON.parse(JSON.stringify(parsed.event)), JSON.parse(raw));
    assert.notEqual(parsed.detailsTruncated, true);
  } finally { await duplicateArguments.discard(); }
});

test("forced streaming agrees with existing public normalization across supported native event shapes", async () => {
  const cases = [
    event("session.start", { selectedModel: "native-model" }),
    event("user.message", { content: "Prompt", source: "terminal", user: { login: "fixture-user", host: "github.com" }, attachments: [{ data: "private" }] }),
    event("assistant.turn_start", { turnId: "turn", model: "turn-model" }),
    event("assistant.message", { content: ["hello", [{ type: "text", text: { value: " nested" } }]], messageId: "message", turnId: "turn", phase: "final" }),
    event("assistant.message", { content: "Still public", phase: "a".repeat(200) + "analysis" + " ".repeat(80) }),
    event("assistant.message", { content: "Not public", phase: "assistant.analysis" }),
    event("user.message", { content: "Not public", source: "skill-fixture" }),
    event("tool.execution_start", { toolCallId: "call", toolName: "bash", arguments: { command: "never public" }, mcpServerName: "server", mcpToolName: "tool" }),
    event("tool.execution_complete", { toolCallId: "call", toolDescription: { name: "bash" }, success: false, error: { message: "never public" }, result: { content: "never public" } }),
    event("permission.requested", { requestId: "request", resolvedByHook: true, permissionRequest: { kind: "shell", toolCallId: "call", toolName: "bash", fullCommandText: "never public" } }),
    event("session.model_change", { newModel: "new-model", previousModel: "native-model", source: "user" }),
    event("session.error", { errorType: "fixture", errorCode: "code", statusCode: 400, message: "Public error" }),
    event("session.title_changed", { title: "Native title" }),
    event("session.shutdown", { shutdownType: "exit", errorReason: "Public shutdown reason" }),
    event("user_input.requested", { requestId: "input" }),
    event("subagent.started", { toolCallId: "launch", agentName: "worker", agentDisplayName: "Reviewer", parentId: "parent", model: "child-model", resumable: false, prompt: "never public" }),
    event("subagent.configured", { model: "configured", multiTurn: true, contextTier: "long", reasoningEffort: "high" }),
    event("subagent.completed", { toolCallId: "launch", cancelled: true, durationMs: 12 }),
    event("subagent.failed", { toolCallId: "launch", error: "Public failure" }),
    event("subagent.selected", { agentDisplayName: "Selected worker" }),
    event("subagent.deselected", {}),
    event("assistant.turn_end", { turnId: "turn" }),
    event("session.idle", { aborted: false }),
  ];
  const original = new NativeEventMapper("fixture", "native:fixture");
  const streaming = new NativeEventMapper("fixture", "native:fixture");
  for (const item of cases) {
    const decoder = new NativeRecordDecoder(1, true, false, []);
    try {
      const raw = Buffer.from(JSON.stringify(item));
      for (let index = 0; index < raw.length; index++) await decoder.write(raw.subarray(index, index + 1));
      const parsed = (await decoder.finish())!;
      assert.deepEqual(streaming.map(parsed.event, parsed.message), original.map(item), item.type);
    } finally { await decoder.discard(); }
  }
});

test("streamed malformed identities cannot become root events, and invalid UTF-8 waits for commitment", async (context) => {
  const f = await fixture(context);
  const strict = new NativeHistoryReader({ copilotHome: f.home, maxRecordBytes: 1 });
  context.after(() => strict.close());
  await writeFile(f.path, JSON.stringify({ ...event("assistant.message", { content: "must-not-be-root" }), agentId: {} }) + "\n", { mode: 0o600 });
  await assert.rejects(strict.read(f.session, { operation: "history", options: {} }), (error) =>
    error instanceof HistorySourceError && error.code === "history_unavailable");
  const before = event("user.message", { content: "Valid committed record" });
  await writeFile(f.path, JSON.stringify(before) + "\n");
  await appendParts(f.path, ['{"data":{"content":"']);
  const file = await open(f.path, "a");
  try { await file.writeFile(Buffer.from([0xff])); } finally { await file.close(); }
  const partial = (await strict.read(f.session, { operation: "history", options: {} })).data as HistoryPage;
  assert.deepEqual(partial.events.map((item) => item.event.id), [before.id]);
  await appendParts(f.path, ['"}', headers(randomUUID(), "assistant.message")]);
  await assert.rejects(strict.read(f.session, { operation: "history", options: {} }), (error) => {
    assert.ok(error instanceof HistorySourceError);
    assert.equal(error.code, "history_unavailable");
    assert.doesNotMatch(error.message, /must-not-be-root/);
    return true;
  });
});

test("private late tool roles, malformed streamed JSON and structural limits fail safely without body errors", async (context) => {
  const f = await fixture(context);
  await appendParts(f.path, [
    '{"data":{"arguments":{"messages":[',
    { unit: '{"content":"' + "private".repeat(3000) + '","role":"developer"},', repeat: 20 },
    '{"content":"', { unit: "private-instruction ", repeat: 600000 },
    '","role":"developer"}],"visible":"safe","', { unit: "k", repeat: 9 * MiB },
    'token":"never-display-keyed-secret"},"toolCallId":"private-role","toolName":"fixture"}',
    headers(randomUUID(), "tool.execution_start"),
  ]);
  f.enableDetails();
  const detail = (await f.reader.read(f.session, { operation: "tool-details", toolCallId: "private-role" })).data as HistoryToolResult;
  assert.equal(detail.status, "found");
  assert.doesNotMatch(detail.tool?.arguments ?? "", /private-instruction|never-display-keyed-secret/);
  assert.match(detail.tool?.arguments ?? "", /safe/);
  assert.equal(detail.tool?.detailsRedacted, true);
  await appendParts(f.path, ['{"unknown":"', { unit: "m", repeat: 9 * MiB }, '",invalid}\n']);
  await assert.rejects(f.reader.read(f.session, { operation: "history", options: { tail: true } }), (error) => {
    assert.ok(error instanceof HistorySourceError);
    assert.equal(error.code, "history_unavailable");
    assert.doesNotMatch(error.message, /private-instruction|",invalid/);
    return true;
  });
  await writeFile(f.path, '{"unknown":' + "[".repeat(NATIVE_JSON_MAX_DEPTH + 1) + "0" + "]".repeat(NATIVE_JSON_MAX_DEPTH + 1) + "}\n");
  await assert.rejects(f.reader.read(f.session, { operation: "history", options: {} }), /nesting limit/);
  const streamed = new NativeHistoryReader({ copilotHome: f.home, maxRecordBytes: 1 });
  context.after(() => streamed.close());
  await assert.rejects(streamed.read(f.session, { operation: "history", options: {} }), /nesting limit/);
});

test("oversized whitespace prefixes remain explicit truncated records instead of empty successful history", async (context) => {
  const f = await fixture(context);
  const id = randomUUID();
  await appendParts(f.path, ['{"data":{"content":"', { unit: " ", repeat: 9 * MiB }, 'late text"}', headers(id, "user.message")]);
  const page = (await f.reader.read(f.session, { operation: "history", options: { visible: true } })).data as HistoryPage;
  assert.equal(page.events.length, 1);
  assert.equal(page.events[0]?.event.data.contentTruncated, true);
  assert.equal(page.events[0]?.event.data.fullContentLength, 9 * MiB + 9);
  const users = (await f.reader.read(f.session, { operation: "user-messages", options: {} })).data as UserMessagesPage;
  assert.equal(users.messages[0]?.id, id);
  assert.equal(users.messages[0]?.preview, "[Truncated message]");
});

test("four readers stream 24MiB values under a constrained heap without full-record buffers", { timeout: 30000 }, async (context) => {
  const f = await fixture(context);
  const id = randomUUID();
  await appendParts(f.path, [
    '{"data":{"result":{"binaryResultsForLlm":[{"data":"', { unit: "b", repeat: 24 * MiB },
    '"}],"content":"bounded tool output"},"toolCallId":"memory-call","toolName":"fixture-tool","success":true}',
    headers(id, "tool.execution_complete"),
  ]);
  const child = spawn(process.execPath, ["--max-old-space-size=48", "--expose-gc", "--input-type=module", "--eval", `
    import {NativeHistoryReader} from ${JSON.stringify(new URL("../../dist/history/native-history.js", import.meta.url).href)};
    const reader = new NativeHistoryReader({copilotHome:process.argv[1]});
    const session = JSON.parse(process.argv[2]);
    global.gc();
    const baseline = process.memoryUsage();
    let peakHeap = baseline.heapUsed, peakExternal = baseline.external, peakRss = baseline.rss;
    const timer = setInterval(() => {
      const current = process.memoryUsage();
      peakHeap = Math.max(peakHeap,current.heapUsed);
      peakExternal = Math.max(peakExternal,current.external);
      peakRss = Math.max(peakRss,current.rss);
    }, 5);
    try {
      const queries = Array.from({length:4},() => reader.read(session,{operation:"history",options:{compact:true}}));
      let busy = false;
      try { await reader.read(session,{operation:"history",options:{}}); }
      catch(error) { busy = error.code === "history_busy"; }
      const replies = await Promise.all(queries);
      console.log(JSON.stringify({counts:replies.map(reply=>reply.data.events.length),busy,peakHeap,externalGrowth:peakExternal-baseline.external,rssGrowth:peakRss-baseline.rss,stats:reader.stats()}));
    } finally { clearInterval(timer); reader.close(); }
  `, f.home, JSON.stringify(f.session)], { stdio: ["ignore", "pipe", "pipe"] });
  context.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM"); });
  let output = "";
  let diagnostics = "";
  child.stdout.on("data", (chunk: Buffer) => { output += chunk.toString(); });
  child.stderr.on("data", (chunk: Buffer) => { diagnostics = (diagnostics + chunk.toString()).slice(-4096); });
  await new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => code === 0 ? resolve() : reject(new Error(`Constrained native fixture failed: ${diagnostics}`)));
  });
  const measured = JSON.parse(output) as {
    counts: number[]; busy: boolean; peakHeap: number; externalGrowth: number; rssGrowth: number;
    stats: { maxBufferedRecordBytes: number; maxRetainedRecordChars: number; streamedRecords: number };
  };
  assert.deepEqual(measured.counts, [1, 1, 1, 1]);
  assert.equal(measured.busy, true);
  assert.ok(measured.peakHeap < 64 * MiB);
  assert.ok(measured.externalGrowth < 16 * MiB);
  assert.ok(measured.rssGrowth < 96 * MiB);
  assert.ok(measured.stats.maxBufferedRecordBytes <= NATIVE_JSON_BUFFER_BYTES);
  assert.ok(measured.stats.maxRetainedRecordChars < 256 * 1024);
  assert.equal(measured.stats.streamedRecords, 4);
  context.diagnostic(`Streaming footprint: heap=${Math.ceil(measured.peakHeap / MiB)}MiB, external growth=${Math.ceil(measured.externalGrowth / MiB)}MiB, RSS growth=${Math.ceil(measured.rssGrowth / MiB)}MiB`);
  assert.deepEqual(await readdir(f.directory), ["events.jsonl"]);
});
