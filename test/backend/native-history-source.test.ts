import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { appendFile, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { NativeHistoryReader, type NativeHistoryReaderOptions } from "../../dist/history/native-history.js";
import { NativePageEvent } from "../../dist/history/event-public.js";
import { deferReplyActivity } from "../../dist/history/reply-activity.js";
import { HISTORY_REPLY_BUDGET, HistorySourceError, type HistoryToolResult } from "../../dist/history/history-source.js";
import { historyQuerySchema, sessionKey, type Session } from "../../dist/protocol.js";
import type { HistoryPage, StoredEvent, SyncPage, UserMessagesPage } from "../../dist/storage/store.js";

function event(type: string, data: Record<string, unknown> = {}, agentId?: string) {
  return {
    id: randomUUID(), parentId: randomUUID(), type, timestamp: "2026-09-15T12:00:00.000Z", data,
    ...(agentId === undefined ? {} : { agentId }),
  };
}

async function fixture(context: TestContext, options: NativeHistoryReaderOptions = {}) {
  const home = await mkdtemp(join(process.cwd(), ".abr-native-source-"));
  const nativeSessionId = randomUUID();
  const directory = join(home, "session-state", nativeSessionId);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, "events.jsonl");
  const session: Session = {
    id: sessionKey("fixture-machine", "extension", nativeSessionId), machineId: "fixture-machine",
    adapter: "extension", nativeSessionId, generation: randomUUID(), title: "Current fixture title",
    cwd: process.cwd(), updatedAt: "2026-09-15T12:00:00.000Z", connected: true, activity: "idle",
    capabilities: { read: true, prompt: true, interrupt: true, terminal: false },
    user: { login: "current-user" }, model: "current-model",
  };
  const reader = new NativeHistoryReader({ copilotHome: home, ...options });
  context.after(async () => { reader.close(); await rm(home, { recursive: true, force: true }); });
  const write = async (events: readonly ReturnType<typeof event>[]) =>
    writeFile(path, events.map((item) => JSON.stringify(item) + "\n").join(""), { mode: 0o600 });
  return { home, path, directory, reader, session, write };
}

function sourceError(status: number, code = "history_unavailable") {
  return (error: unknown) => error instanceof HistorySourceError && error.httpStatus === status && error.code === code;
}

test("deferred reply activity recovers its exact native byte range without changing the cached source", async context => {
  const f = await fixture(context);
  const prompt = event("user.message", { content: "Review" });
  const progress = event("assistant.message", { phase: "commentary", content: "Reviewing sources" });
  const start = event("tool.execution_start", { toolCallId: "search", toolName: "rg" });
  const end = event("tool.execution_complete", { toolCallId: "search", success: false });
  const answer = event("assistant.message", { phase: "final_answer", content: "Finished" });
  await f.write([prompt, progress, start, end, answer, event("session.idle")]);
  const source = await f.reader.read(f.session, { operation: "sync", options: {
    after: 0, usersAfter: 0, limit: 80, tail: true, excludeSubagents: true,
  } });
  const data = source.data as SyncPage;
  const folded = deferReplyActivity(data.events, data.users.messages);
  assert.deepEqual(folded.events.map(row => row.event.type), ["user.message", "assistant.activity", "assistant.message", "session.idle"]);
  const row = folded.events[1]!;
  const activity = row.event.data.activity as { through: number; count: number; failed: number };
  assert.equal(activity.failed, 1);
  assert.equal(folded.cursor, data.events.cursor);
  assert.doesNotMatch(JSON.stringify(folded), /Reviewing sources|search/);
  const recovered = await f.reader.read(f.session, { operation: "history", historyEpoch: source.historyEpoch, options: {
    after: row.sequence - 1, snapshot: activity.through, limit: activity.count, compact: true, visible: true, excludeSubagents: true,
  } });
  assert.deepEqual((recovered.data as HistoryPage).events, data.events.events.slice(1, 4));
  const incomplete = { ...data.events, events: data.events.events.filter(entry => entry.event.id !== end.id) };
  assert.deepEqual(deferReplyActivity(incomplete), incomplete);
});

test("task completion summaries become assistant replies without tool details or duplicate capsules", async context => {
  const f = await fixture(context, { secrets: ["fixture-secret"] });
  const start = event("tool.execution_start", { toolCallId: "done", toolName: "task_complete",
    arguments: { summary: "PRIVATE_ARGUMENT_COPY" } });
  const summary = event("session.task_complete", { summary: "## Finished\n\nPublic answer fixture-secret", success: true,
    blockedActions: [{ toolCallId: "PRIVATE_BLOCKER" }] });
  const complete = event("tool.execution_complete", { toolCallId: "done", success: true, result: { content: "PRIVATE_TOOL_OUTPUT" } });
  const child = event("session.task_complete", { summary: "Child answer", success: true, parentToolCallId: "agent-launch" }, "child-agent");
  await f.write([start, summary, complete, child]);
  const page = (await f.reader.read(f.session, { operation: "history", options: {} })).data as HistoryPage;
  assert.deepEqual(page.events.map(item => item.event.type), ["assistant.message", "assistant.message"]);
  assert.deepEqual(page.events.map(item => item.event.id), [summary.id, child.id]);
  assert.equal(page.events[0]?.event.data.content, "## Finished\n\nPublic answer [redacted]");
  assert.equal(page.events[0]?.event.data.phase, "final_answer");
  assert.equal(page.events[1]?.event.data.agentId, "child-agent");
  assert.equal(page.events[1]?.event.data.parentToolCallId, "agent-launch");
  assert.doesNotMatch(JSON.stringify(page), /PRIVATE_|fixture-secret/);
  const search = (await f.reader.read(f.session, { operation: "search", options: { q: "Public answer" } })).data as HistoryPage;
  assert.deepEqual(search.events.map(item => item.event.id), [summary.id]);
  const detail = (await f.reader.read(f.session, { operation: "event", eventId: summary.id })).data as StoredEvent;
  assert.equal(detail.event.type, "assistant.message");
  assert.equal(detail.event.data.content, page.events[0]?.event.data.content);
});

test("task completion failures and same-named MCP tools are not hidden as successful control calls", async context => {
  const f = await fixture(context);
  await f.write([
    event("tool.execution_start", { toolCallId: "failed", toolName: "task_complete" }),
    event("session.task_complete", { summary: "Work remains blocked", success: false }),
    event("tool.execution_complete", { toolCallId: "failed", success: false, error: { message: "Incomplete" } }),
    event("tool.execution_start", { toolCallId: "mcp", toolName: "task_complete", mcpServerName: "external", mcpToolName: "task_complete" }),
    event("tool.execution_complete", { toolCallId: "mcp", success: true }),
    event("session.task_complete", { summary: { text: "Not a public string" }, success: true }),
  ]);
  const page = (await f.reader.read(f.session, { operation: "history", options: {} })).data as HistoryPage;
  assert.deepEqual(page.events.map(item => item.event.type), ["assistant.message", "tool.execution_complete", "tool.execution_start", "tool.execution_complete"]);
  assert.equal(page.events[0]?.event.data.phase, "commentary");
  assert.equal(page.events[1]?.event.data.success, false);
});

test("initial tail sync shares one projection and reuses bounded defensive pages only for the same source", async context => {
  const f = await fixture(context);
  const events = Array.from({ length: 12 }, (_, index) => event(index % 2 ? "assistant.message" : "user.message", { content: `Entry ${index}` }));
  await f.write(events);
  const query = { operation: "sync" as const, options: { after: 0, usersAfter: 0, tail: true, limit: 3 } };
  const first = await f.reader.read(f.session, query);
  const data = first.data as SyncPage;
  assert.deepEqual(data.events.events.map(item => item.event.id), events.slice(-3).map(item => item.id));
  assert.deepEqual(data.users.messages.map(item => item.id), [events[6]!.id, events[8]!.id, events[10]!.id]);
  assert.equal(data.events.hasEarlier, true);
  assert.equal(data.users.hasEarlier, true);
  assert.equal(data.events.hasMore, false);
  assert.equal(f.reader.stats().projectionScans, 1);
  const expected = structuredClone(first);
  data.events.events[0]!.event.data.content = "Caller mutation";
  assert.deepEqual(await f.reader.read({ ...f.session, generation: "reconnected" }, query), expected);
  assert.equal(f.reader.stats().projectionScans, 1);
  assert.equal(f.reader.stats().bootstrapCacheHits, 1);

  const appended = event("assistant.message", { content: "Committed append" });
  await appendFile(f.path, JSON.stringify(appended));
  const partial = await f.reader.read(f.session, query);
  assert.deepEqual(partial, expected);
  await appendFile(f.path, "\n");
  const next = await f.reader.read(f.session, query);
  assert.equal(next.historyEpoch, first.historyEpoch);
  assert.equal((next.data as SyncPage).events.events.at(-1)?.event.id, appended.id);
  await f.write([event("assistant.message", { content: "Rewritten journal" })]);
  await assert.rejects(f.reader.read(f.session, { ...query, historyEpoch: next.historyEpoch }), sourceError(409, "history_changed"));
  const rewritten = await f.reader.read(f.session, query);
  assert.equal((rewritten.data as SyncPage).events.events[0]?.event.data.content, "Rewritten journal");
  await writeFile(f.path, '{"private":"never disclose",invalid}\n');
  await assert.rejects(f.reader.read(f.session, query), error =>
    error instanceof HistorySourceError && error.code === "history_unavailable" && !error.message.includes("never disclose"));
});

test("compact tail work follows the selected rows without dropping the separate user frontier", async context => {
  const f = await fixture(context);
  const question = event("user.message", { content: "Original question" });
  const replies = Array.from({ length: 200 }, (_, i) => event("assistant.message", { content: `Reply ${i}` }));
  const child = event("assistant.message", { content: "Child only" }, "worker");
  await f.write([question, ...replies, child]);
  const compact = context.mock.method(NativePageEvent.prototype, "compact");
  const result = await f.reader.read(f.session, { operation: "sync",
    options: { after: 0, usersAfter: 0, tail: true, limit: 10, excludeSubagents: true } });
  const { events, users, highWatermark } = result.data as SyncPage;
  assert.deepEqual(events.events.map(row => row.event.id), replies.slice(-10).map(row => row.id));
  assert.equal(compact.mock.callCount(), events.events.length);
  assert.equal(events.hasEarlier, true);
  assert.deepEqual(users.messages.map(row => row.id), [question.id]);
  assert.ok(highWatermark > events.cursor);
});

test("caught-up sync resumes both frontiers and mapper context, but never trusts a changed prefix", async context => {
  const f = await fixture(context);
  const prefix = [
    event("assistant.turn_start", { model: "recorded", turnId: "turn" }),
    event("user.message", { content: "a".repeat(8192) }),
    event("tool.execution_start", { toolCallId: "in-flight", toolName: "view" }),
    event("assistant.message", { content: "b".repeat(8192) }, "child"),
  ];
  await f.write(prefix);
  const first = await f.reader.read(f.session, { operation: "sync", options: { after: 0, usersAfter: 0, tail: true, limit: 1, excludeSubagents: true } });
  const cursor = (first.data as SyncPage).highWatermark;
  const query = { operation: "sync" as const, historyEpoch: first.historyEpoch,
    options: { after: cursor, usersAfter: cursor, limit: 1, excludeSubagents: true } };
  const additions = [event("tool.execution_complete", { success: true, toolCallId: "in-flight" }),
    event("user.message", { content: "next" }), event("assistant.message", { content: "later" })];
  await appendFile(f.path, additions.map(item => JSON.stringify(item) + "\n").join(""));
  const reference = new NativeHistoryReader({ copilotHome: f.home });
  context.after(() => reference.close());
  const delta = await f.reader.read(f.session, query);
  assert.deepEqual(delta, await reference.read(f.session, query));
  const data = delta.data as SyncPage;
  assert.equal(data.events.events[0]?.event.data.toolName, "view");
  assert.equal(data.events.events[0]?.event.data.model, "recorded");
  assert.equal(data.events.hasMore, true);
  assert.equal(data.users.hasMore, false);
  const lagging = { ...query, options: { ...query.options, after: data.events.cursor, usersAfter: 0 } };
  assert.deepEqual(await f.reader.read(f.session, lagging), await reference.read(f.session, lagging));

  // Preserve the first/last guards and grow the journal: size and guard checks alone look like an append.
  prefix[2]!.data.toolName = "bash";
  await f.write([...prefix, ...additions, event("user.message", { content: "more" })]);
  await assert.rejects(f.reader.read(f.session, { ...query, options: { ...query.options,
    after: data.highWatermark, usersAfter: data.highWatermark } }), sourceError(409, "history_changed"));
});

test("bootstrap page memory is bounded and invalid cursor combinations are rejected", async context => {
  const f = await fixture(context);
  for (let index = 0; index < 10; index++) {
    const nativeSessionId = randomUUID();
    const directory = join(f.home, "session-state", nativeSessionId);
    await mkdir(directory, { mode: 0o700 });
    await writeFile(join(directory, "events.jsonl"), JSON.stringify(event("assistant.message", { content: `Session ${index}` })) + "\n", { mode: 0o600 });
    await f.reader.read({ ...f.session, nativeSessionId, id: sessionKey(f.session.machineId, "extension", nativeSessionId) },
      { operation: "sync", options: { after: 0, usersAfter: 0, tail: true, limit: 80 } });
  }
  assert.equal(f.reader.stats().cachedBootstrapPages, 8);
  for (const extra of [{ after: 1 }, { usersAfter: 1 }, { searchAfter: 0 }, { q: "search" }]) {
    assert.equal(historyQuerySchema.safeParse({ operation: "sync", options: { after: 0, usersAfter: 0, tail: true, ...extra } }).success, false);
  }
  f.reader.close();
  assert.equal(f.reader.stats().cachedBootstrapPages, 0);
});

test("filtered reads still reject malformed native identities even when no compact row is requested", async context => {
  const f = await fixture(context);
  const tool = event("tool.execution_complete", { toolCallId: "x".repeat(257), success: true }, "child");
  await f.write([tool]);
  await assert.rejects(f.reader.read(f.session, { operation: "history", options: { excludeSubagents: true } }), sourceError(502));
  tool.data.toolCallId = "valid";
  await writeFile(f.path, JSON.stringify({ ...tool, id: "invalid" }) + "\n");
  await assert.rejects(f.reader.read(f.session, { operation: "user-messages", options: {} }), sourceError(502));
});

test("native pages retain original IDs, byte cursors, scope, snapshots and search semantics", async (context) => {
  const f = await fixture(context);
  const events = [
    event("user.message", { content: "First 雪 prompt" }),
    event("assistant.message", { content: "First response" }),
    event("user.message", { content: "Second prompt" }),
    event("tool.execution_start", { toolCallId: "tool", toolName: "fixture-view", arguments: "private-args" }),
    event("assistant.message", { content: `${"visible ".repeat(500)}Needle beyond compact preview` }),
  ];
  await f.write(events);
  const offsets: number[] = [];
  let position = 1;
  for (const item of events) { offsets.push(position); position += Buffer.byteLength(JSON.stringify(item) + "\n"); }
  const first = await f.reader.read(f.session, { operation: "history", options: { limit: 2 } });
  const page = first.data as HistoryPage;
  assert.deepEqual(page.events.map((item) => item.sequence), offsets.slice(0, 2));
  assert.deepEqual(page.events.map((item) => item.event.id), events.slice(0, 2).map((item) => item.id));
  assert.equal(page.cursor, offsets[1]);
  assert.equal(page.oldestCursor, 1);
  assert.equal(page.hasMore, true);
  assert.equal(page.hasEarlier, false);
  assert.equal(page.highWatermark, offsets[4]);
  for (const { event: item } of page.events) {
    assert.equal(item.generation, `native:${first.historyEpoch}`);
    assert.notEqual(item.generation, f.session.generation);
    assert.equal(item.data.model, undefined);
    assert.equal(item.data.user, undefined);
    assert.equal(item.sessionId, f.session.id);
  }
  const next = (await f.reader.read(f.session, {
    operation: "history", historyEpoch: first.historyEpoch, options: { after: page.cursor, limit: 2, snapshot: page.highWatermark },
  })).data as HistoryPage;
  assert.deepEqual(next.events.map((item) => item.sequence), offsets.slice(2, 4));
  assert.equal(next.hasEarlier, true);
  assert.equal(next.hasMore, true);
  const tail = (await f.reader.read(f.session, { operation: "history", options: { tail: true, limit: 2 } })).data as HistoryPage;
  assert.deepEqual(tail.events.map((item) => item.sequence), offsets.slice(3));
  assert.equal(tail.hasEarlier, true);
  assert.equal(tail.hasMore, false);
  const earlier = (await f.reader.read(f.session, { operation: "history", options: { before: tail.oldestCursor!, limit: 2 } })).data as HistoryPage;
  assert.deepEqual(earlier.events.map((item) => item.sequence), offsets.slice(1, 3));
  const users = (await f.reader.read(f.session, { operation: "user-messages", options: { tail: true } })).data as UserMessagesPage;
  assert.deepEqual(users.messages.map((item) => item.sequence), [offsets[0], offsets[2]]);
  assert.equal(users.messages[0]?.preview, "First 雪 prompt");
  const search = (await f.reader.read(f.session, { operation: "search", options: { q: "needle" } })).data as HistoryPage;
  assert.equal(search.events[0]?.event.id, events[4]!.id);
  assert.match(String(search.events[0]?.event.data.searchPreview), /Needle/);
  const details = (await f.reader.read(f.session, { operation: "event", eventId: events[4]!.id })).data as StoredEvent;
  assert.match(String(details.event.data.content), /Needle/);
  assert.equal(details.event.data.contentTruncated, undefined);
  await assert.rejects(f.reader.read(f.session, { operation: "event", eventId: randomUUID() }), sourceError(404));
  await assert.rejects(f.reader.read(f.session, { operation: "history", options: { generation: f.session.generation } }), sourceError(409, "history_changed"));
  const nativeGeneration = await f.reader.read(f.session, {
    operation: "history", options: { generation: `native:${first.historyEpoch}` },
  });
  assert.equal((nativeGeneration.data as HistoryPage).events.length, events.length);
});

test("native normalization excludes private phases, instructions, binary data and tool bodies", async (context) => {
  const secret = "fixture-sensitive-key-123456789";
  const f = await fixture(context, { secrets: [secret], canReadToolDetails: async () => true });
  await f.write([
    event("session.start", { selectedModel: "historical-model" }),
    event("assistant.message", { content: "not-public-analysis", phase: "assistant.analysis" }),
    event("assistant.message", { content: "", toolRequests: [{ arguments: "not-public-envelope" }] }),
    event("user.message", { content: "not-public-skill", source: "skill-private" }),
    event("system.message", { content: "not-public-system" }),
    event("assistant.reasoning", { content: "not-public-reasoning" }),
    event("user.message", {
      content: [{ type: "text", text: "Visible request" }, { type: "reasoning", text: "not-public-block" }],
      transformedContent: "not-public-transform", user: { login: "historical-user" },
    }),
    event("subagent.started", { agentName: "historical-worker", toolCallId: "spawn", model: "worker-model", prompt: "not-public-agent-prompt", parentId: "parent" }, "worker"),
    event("assistant.message", { content: `Visible ${secret}`, reasoningText: "not-public-hidden" }, "worker"),
    event("tool.execution_start", { toolCallId: "private-tool", toolName: "view", arguments: "not-public-tool-args" }),
    event("tool.execution_complete", { toolCallId: "private-tool", success: false, result: { content: "not-public-tool-output" }, error: { message: "not-public-tool-error" } }),
    event("user.message", { content: "", attachments: [{ type: "image", data: "not-public-binary" }] }),
    event("session.title_changed", { title: "Historical title" }),
    event("session.shutdown", { shutdownType: "exit", errorReason: "Public shutdown reason" }),
  ]);
  const reply = await f.reader.read(f.session, { operation: "history", options: { compact: false } });
  const page = reply.data as HistoryPage;
  const serialized = JSON.stringify(reply);
  assert.doesNotMatch(serialized, /not-public-|fixture-sensitive-key|current-user|current-model/);
  assert.equal(page.events.length, 8);
  const user = page.events.find((item) => item.event.type === "user.message")!.event;
  assert.equal(user.data.model, "historical-model");
  assert.deepEqual(user.data.user, { login: "historical-user" });
  const worker = page.events.find((item) => item.event.type === "assistant.message")!.event;
  assert.equal(worker.data.agentId, "worker");
  assert.equal(worker.data.agentName, "historical-worker");
  assert.equal(worker.data.parentToolCallId, "spawn");
  assert.equal(worker.data.model, "worker-model");
  assert.match(String(worker.data.content), /\[redacted\]/);
  const tools = page.events.filter((item) => item.event.type.startsWith("tool."));
  for (const item of tools) for (const field of ["arguments", "output", "error", "result"]) assert.equal(item.event.data[field], undefined);
  const search = await f.reader.read(f.session, { operation: "search", options: { q: "not-public-tool-output" } });
  assert.equal((search.data as HistoryPage).events.length, 0);
});

test("native message details preserve 32-64Ki characters and explicit lengths above the message cap", async (context) => {
  const f = await fixture(context, { canReadToolDetails: async () => true });
  const prompt = "P".repeat(32768);
  const reply = `${"R".repeat(65536 - 12)}late-needle!`;
  const overLimit = "O".repeat(70000);
  const events = [
    event("user.message", { content: prompt }),
    event("assistant.message", { content: reply }),
    event("assistant.message", { content: overLimit }),
    event("assistant.message", { content: "\u0001".repeat(65536) }),
    event("tool.execution_complete", { toolCallId: "bounded-tool", success: true, result: { content: "T".repeat(65536) } }),
  ];
  await f.write(events);
  for (const [index, expected] of [[0, prompt], [1, reply], [3, "\u0001".repeat(65536)]] as const) {
    const result = await f.reader.read(f.session, { operation: "event", eventId: events[index]!.id });
    const data = (result.data as StoredEvent).event.data;
    assert.equal(data.content, expected);
    assert.equal(data.contentTruncated, undefined);
    assert.equal(data.fullContentLength, undefined);
    assert.ok(Buffer.byteLength(JSON.stringify(result)) <= HISTORY_REPLY_BUDGET);
  }
  const truncated = (await f.reader.read(f.session, { operation: "event", eventId: events[2]!.id })).data as StoredEvent;
  assert.equal(truncated.event.data.content, overLimit.slice(0, 65536));
  assert.equal(truncated.event.data.contentTruncated, true);
  assert.equal(truncated.event.data.fullContentLength, overLimit.length);
  const compact = (await f.reader.read(f.session, { operation: "history", options: { compact: true } })).data as HistoryPage;
  assert.equal(String(compact.events[0]!.event.data.content).length, 2048);
  assert.equal(compact.events[0]!.event.data.fullContentLength, prompt.length);
  assert.equal(compact.events[1]!.event.data.fullContentLength, reply.length);
  assert.equal(compact.events[2]!.event.data.fullContentLength, overLimit.length);
  assert.equal(compact.events[2]!.event.data.contentTruncated, true);
  const search = (await f.reader.read(f.session, { operation: "search", options: { q: "late-needle" } })).data as HistoryPage;
  assert.equal(search.events[0]?.event.id, events[1]!.id);
  const tool = (await f.reader.read(f.session, { operation: "tool-details", toolCallId: "bounded-tool" })).data as HistoryToolResult;
  assert.equal(tool.tool?.output?.length, 16384);
  assert.equal(tool.tool?.detailsTruncated, true);
});

test("long native messages redact secrets across old detail-sized and final message boundaries", async (context) => {
  const secret = "fixture-long-message-secret-123456";
  const f = await fixture(context, { secrets: [secret] });
  const contents = [
    `${"x".repeat(16380)}${secret}${"y".repeat(20000)}`,
    `${"x".repeat(65530)}${secret} ending`,
    `${"x".repeat(16370)} Bearer private-credential ${"y".repeat(20000)}`,
    `${"x".repeat(16370)} token="${"private ".repeat(10000)}"`,
  ];
  const events = contents.map((content) => event("assistant.message", { content }));
  await f.write(events);
  for (const item of events) {
    const result = await f.reader.read(f.session, { operation: "event", eventId: item.id });
    const data = (result.data as StoredEvent).event.data;
    assert.doesNotMatch(String(data.content), /fixture-long-message-secret|private/);
    assert.equal(data.contentRedacted, true);
    assert.ok(String(data.content).length <= 65536);
  }
});

test("tool details are explicit, dynamically gated, redacted and never cached in another journal", async (context) => {
  let allowed = false;
  const secret = "fixture-tool-secret-value-123456";
  const f = await fixture(context, { canReadToolDetails: async () => allowed, secrets: [secret] });
  await f.write([
    event("tool.execution_start", { toolCallId: "call", toolName: "view", arguments: {
      path: "fixture-path", token: secret, reasoning: "forbidden-reasoning",
      messages: [{ role: "developer", content: "forbidden-instructions" }, { type: "thinking", text: "forbidden-private-block" }],
    } }, "worker"),
    event("tool.execution_complete", { toolCallId: "call", result: { content: "short", detailedContent: `Long ${secret}`, binaryResultsForLlm: ["forbidden-image"] }, success: false, error: { message: "fixture failure", stack: "forbidden-stack" } }, "worker"),
  ]);
  const original = await readFile(f.path);
  const request = { operation: "tool-details", toolCallId: "call", agentId: "worker" } as const;
  const disabled = (await f.reader.read(f.session, request)).data as HistoryToolResult;
  assert.equal(disabled.status, "found");
  assert.equal(disabled.tool?.detailsCaptured, false);
  assert.equal(disabled.tool?.toolName, "view");
  assert.equal(disabled.tool?.arguments, undefined);
  allowed = true;
  const enabled = (await f.reader.read(f.session, request)).data as HistoryToolResult;
  assert.equal(enabled.tool?.detailsCaptured, true);
  assert.match(enabled.tool?.arguments ?? "", /fixture-path/);
  assert.equal(enabled.tool?.output, "Long [redacted]");
  assert.equal(enabled.tool?.error, "fixture failure");
  assert.doesNotMatch(JSON.stringify(enabled), /forbidden-|fixture-tool-secret/);
  allowed = false;
  assert.equal(((await f.reader.read(f.session, request)).data as HistoryToolResult).tool?.output, undefined);
  assert.deepEqual(await readFile(f.path), original);
  assert.deepEqual(await readdir(f.directory), ["events.jsonl"]);
  assert.deepEqual(await readdir(f.home), ["session-state"]);
  const legacy = await f.reader.toolDetails(f.session.nativeSessionId, "call", "worker");
  assert.equal(legacy.status, "found");
  if (legacy.status === "found") assert.equal(legacy.details.output, undefined);
});

test("native public turn and tool provenance survives model changes without current registration fallback", async (context) => {
  const f = await fixture(context);
  await f.write([
    event("session.model_change", { newModel: "first-root-model" }),
    event("assistant.turn_start", { turnId: "root-turn", model: "root-turn-model" }),
    event("tool.execution_start", { toolCallId: "root-tool", toolName: "view" }),
    event("session.model_change", { newModel: "next-root-model" }),
    event("assistant.turn_end", { turnId: "root-turn" }),
    event("tool.execution_complete", { toolCallId: "root-tool", result: { content: "Private tool output" }, success: true }),
    event("subagent.started", { toolCallId: "spawn", model: "first-child-model" }, "child"),
    event("assistant.turn_start", { turnId: "child-turn", model: "child-turn-model" }, "child"),
    event("subagent.configured", { model: "next-child-model" }, "child"),
    event("assistant.message", { content: "Still in the first turn" }, "child"),
    event("assistant.turn_end", { turnId: "child-turn" }, "child"),
    event("assistant.message", { content: "After first turn" }, "child"),
    event("assistant.message", { content: "Unattributed legacy child", parentToolCallId: "legacy-spawn" }),
    event("assistant.message", { content: "Unknown child" }, "unknown"),
  ]);
  const page = (await f.reader.read(f.session, { operation: "history", options: {} })).data as HistoryPage;
  const completed = page.events.find((item) => item.event.type === "tool.execution_complete")!.event;
  assert.equal(completed.data.model, "root-turn-model");
  assert.equal(completed.data.toolName, "view");
  const messages = page.events.filter((item) => item.event.type === "assistant.message").map((item) => item.event);
  assert.deepEqual(messages.map((item) => item.data.model), ["child-turn-model", "next-child-model", undefined, undefined]);
  assert.ok(messages.every((item) => item.data.user === undefined));
});

test("native tool recovery never merges different legacy parent scopes or malformed child IDs", async (context) => {
  const f = await fixture(context, { canReadToolDetails: async () => true });
  await f.write([
    event("tool.execution_start", { toolCallId: "collision", parentToolCallId: "parent-a", arguments: "first child" }),
    event("tool.execution_complete", { toolCallId: "collision", parentToolCallId: "parent-b", result: { content: "other child" } }),
  ]);
  const ambiguous = (await f.reader.read(f.session, { operation: "tool-details", toolCallId: "collision" })).data as HistoryToolResult;
  assert.equal(ambiguous.status, "unavailable");
  assert.equal(ambiguous.tool, null);
  await f.write([event("tool.execution_complete", { toolCallId: "collision", agentId: "", result: "private output" })]);
  await assert.rejects(f.reader.read(f.session, { operation: "tool-details", toolCallId: "collision" }), sourceError(502));
  await assert.rejects(f.reader.read(f.session, { operation: "history", options: {} }), sourceError(502));
});

test("native tool result text blocks are projected without image and private reasoning blocks", async (context) => {
  const f = await fixture(context, { canReadToolDetails: async () => true });
  await f.write([event("tool.execution_complete", {
    toolCallId: "blocks", success: true, result: { content: [
      { type: "text", text: "Public block" }, { type: "reasoning", text: "forbidden-reasoning" },
      { type: "image", data: "forbidden-image" },
    ] },
  })]);
  const result = (await f.reader.read(f.session, { operation: "tool-details", toolCallId: "blocks" })).data as HistoryToolResult;
  assert.equal(result.tool?.output, "Public block");
  assert.doesNotMatch(JSON.stringify(result), /forbidden-/);
});

test("complete 5MiB tool records stream without losing surrounding history or honoring an obsolete size ceiling", async (context) => {
  const f = await fixture(context, { canReadToolDetails: async () => true });
  const large = event("tool.execution_complete", {
    toolCallId: "large-native-tool", toolName: "view", success: true,
    result: { content: "Explicit bounded tool text", binaryResultsForLlm: [{ data: "forbidden-binary-" + "b".repeat(5 * 1024 * 1024) }] },
  });
  const lineBytes = Buffer.byteLength(JSON.stringify(large));
  assert.ok(lineBytes > 2 * 1024 * 1024 && lineBytes < 8 * 1024 * 1024);
  const events = [
    event("user.message", { content: "Before the large record" }),
    large,
    event("assistant.message", { content: "After the large record" }),
  ];
  await f.write(events);
  const reply = await f.reader.read(f.session, { operation: "history", options: {} });
  const page = reply.data as HistoryPage;
  assert.deepEqual(page.events.map((item) => item.event.id), events.map((item) => item.id));
  assert.equal(page.events[1]?.event.data.toolName, "view");
  assert.equal(page.events[1]?.event.data.result, undefined);
  assert.ok(page.events[2]!.sequence > lineBytes);
  assert.equal(page.highWatermark, page.events[2]?.sequence);
  assert.equal(page.hasMore, false);
  assert.ok(Buffer.byteLength(JSON.stringify(reply)) <= HISTORY_REPLY_BUDGET);
  assert.doesNotMatch(JSON.stringify(reply), /forbidden-binary|Explicit bounded tool text/);
  const detail = (await f.reader.read(f.session, { operation: "tool-details", toolCallId: "large-native-tool" })).data as HistoryToolResult;
  assert.equal(detail.tool?.output, "Explicit bounded tool text");
  assert.doesNotMatch(JSON.stringify(detail), /forbidden-binary/);
  const smaller = new NativeHistoryReader({ copilotHome: f.home, maxRecordBytes: 2 * 1024 * 1024 });
  context.after(() => smaller.close());
  const streamed = (await smaller.read(f.session, { operation: "history", options: {} })).data as HistoryPage;
  assert.deepEqual(streamed.events.map((item) => item.event.id), events.map((item) => item.id));
  assert.ok(smaller.stats().maxBufferedRecordBytes <= 256 * 1024);
});

test("concurrent appends preserve the complete-prefix snapshot and epoch and defer later records", async (context) => {
  const f = await fixture(context);
  await f.write([
    event("user.message", { content: "Original visible message" }),
    event("tool.execution_complete", {
      toolCallId: "append-scan", toolName: "view", result: { content: "Metadata only", binaryResultsForLlm: [{ data: "b".repeat(5 * 1024 * 1024) }] },
    }),
  ]);
  const initial = await f.reader.read(f.session, { operation: "history", options: {} });
  const firstAppend = event("assistant.message", { content: "First appended event must not be lost" });
  await appendFile(f.path, JSON.stringify(firstAppend) + "\n");
  const appended = Array.from({ length: 40 }, (_, index) => event("assistant.message", { content: `Concurrent append ${index}` }));
  const [snapshot] = await Promise.all([
    f.reader.read(f.session, { operation: "history", historyEpoch: initial.historyEpoch, options: {} }),
    (async () => {
      for (const item of appended) {
        await delay(1);
        await appendFile(f.path, JSON.stringify(item) + "\n");
      }
    })(),
  ]);
  assert.equal(snapshot.historyEpoch, initial.historyEpoch);
  const page = snapshot.data as HistoryPage;
  assert.ok(page.events.some((item) => item.event.id === firstAppend.id));
  const final = await f.reader.read(f.session, { operation: "history", historyEpoch: initial.historyEpoch, options: {} });
  assert.equal(final.historyEpoch, initial.historyEpoch);
  const finalPage = final.data as HistoryPage;
  assert.ok(page.highWatermark < finalPage.highWatermark);
  assert.deepEqual(finalPage.events.slice(3).map((item) => item.event.id), appended.map((item) => item.id));
  const next = (await f.reader.read(f.session, {
    operation: "history", historyEpoch: snapshot.historyEpoch, options: { after: page.cursor },
  })).data as HistoryPage;
  assert.deepEqual([...page.events, ...next.events].map((item) => item.event.id), finalPage.events.map((item) => item.event.id));
});

test("source timestamp changes alone do not invalidate an unchanged complete prefix", async (context) => {
  const f = await fixture(context);
  const item = event("user.message", { content: "Unchanged native fixture" });
  await f.write([item]);
  const initial = await f.reader.read(f.session, { operation: "history", options: {} });
  await utimes(f.path, new Date(0), new Date("2030-01-01T00:00:00.000Z"));
  const current = await f.reader.read(f.session, { operation: "history", historyEpoch: initial.historyEpoch, options: {} });
  assert.equal(current.historyEpoch, initial.historyEpoch);
  assert.equal((current.data as HistoryPage).events[0]?.event.id, item.id);
});

test("short-source appends keep epoch and the first appended line; partial records wait for newline", async (context) => {
  const f = await fixture(context);
  await writeFile(f.path, "", { mode: 0o600 });
  const empty = await f.reader.read(f.session, { operation: "history", options: {} });
  const first = event("user.message", { content: "one" });
  const second = event("assistant.message", { content: "two" });
  await appendFile(f.path, JSON.stringify(first));
  const partial = await f.reader.read(f.session, { operation: "history", historyEpoch: empty.historyEpoch, options: {} });
  assert.equal((partial.data as HistoryPage).events.length, 0);
  await appendFile(f.path, "\n");
  const initial = await f.reader.read(f.session, { operation: "history", historyEpoch: empty.historyEpoch, options: {} });
  assert.equal((initial.data as HistoryPage).events[0]?.event.id, first.id);
  assert.equal(initial.historyEpoch, empty.historyEpoch);
  await appendFile(f.path, JSON.stringify(second) + "\n");
  const sync = await f.reader.read(f.session, {
    operation: "sync", historyEpoch: initial.historyEpoch, options: { after: 1, usersAfter: 1 },
  });
  assert.equal(sync.historyEpoch, initial.historyEpoch);
  assert.deepEqual((sync.data as SyncPage).events.events.map((item) => item.event.id), [second.id]);
  const stable = await f.reader.read(f.session, { operation: "history", options: { snapshot: 1 } });
  assert.equal((stable.data as HistoryPage).events.length, 1);
  assert.equal((stable.data as HistoryPage).highWatermark, 1);
});

test("same-inode middle rewrites, truncation and replacement change epoch and invalidate stale cursors", async (context) => {
  const f = await fixture(context);
  const unchanged = event("user.message", { content: "Stable prefix ".repeat(100) });
  const changed = event("assistant.message", { content: "old answer" });
  await f.write([unchanged, changed]);
  let reply = await f.reader.read(f.session, { operation: "history", options: {} });
  const old = reply.historyEpoch;
  changed.data.content = "new answer";
  await f.write([unchanged, changed]);
  await assert.rejects(f.reader.read(f.session, { operation: "history", historyEpoch: old, options: {} }), sourceError(409, "history_changed"));
  reply = await f.reader.read(f.session, { operation: "history", options: {} });
  assert.notEqual(reply.historyEpoch, old);
  const rewritten = reply.historyEpoch;
  await f.write([unchanged]);
  await assert.rejects(f.reader.read(f.session, { operation: "history", historyEpoch: rewritten, options: {} }), sourceError(409, "history_changed"));
  reply = await f.reader.read(f.session, { operation: "history", options: {} });
  const replacement = join(f.directory, "replacement.jsonl");
  await writeFile(replacement, JSON.stringify(unchanged) + "\n");
  await rename(replacement, f.path);
  await assert.rejects(f.reader.read(f.session, { operation: "history", historyEpoch: reply.historyEpoch, options: {} }), sourceError(409, "history_changed"));
});

test("truncating only the incomplete tail invalidates the native incarnation", async (context) => {
  const f = await fixture(context);
  const first = event("user.message", { content: "Committed fixture" });
  await f.write([first]);
  await appendFile(f.path, '{"incomplete":"long unfinished value"');
  const before = await f.reader.read(f.session, { operation: "history", options: {} });
  await f.write([first]);
  await assert.rejects(f.reader.read(f.session, { operation: "history", historyEpoch: before.historyEpoch, options: {} }), sourceError(409, "history_changed"));
});

test("bounded streaming pages cover histories beyond index and response budgets without dropping records", async (context) => {
  const f = await fixture(context, { maxIndexRecords: 2 });
  const events = Array.from({ length: 90 }, (_, index) => event(index % 2 ? "assistant.message" : "user.message", {
    content: `${index}: ${"\u0001".repeat(12000)} boundary-search`,
  }));
  await f.write(events);
  let cursor = 0;
  const found: string[] = [];
  for (;;) {
    const reply = await f.reader.read(f.session, { operation: "history", options: { after: cursor, limit: 500 } });
    assert.ok(Buffer.byteLength(JSON.stringify(reply)) <= HISTORY_REPLY_BUDGET);
    const page = reply.data as HistoryPage;
    found.push(...page.events.map((item) => item.event.id));
    if (!page.hasMore) break;
    assert.ok(page.cursor > cursor);
    cursor = page.cursor;
  }
  assert.deepEqual(found, events.map((item) => item.id));
  const tail = (await f.reader.read(f.session, { operation: "history", options: { tail: true, limit: 500 } })).data as HistoryPage;
  assert.equal(tail.events.at(-1)?.event.id, events.at(-1)?.id);
  assert.equal(tail.hasEarlier, true);
  const previous = (await f.reader.read(f.session, { operation: "history", options: { before: tail.oldestCursor!, limit: 500 } })).data as HistoryPage;
  assert.equal(previous.events.at(-1)?.sequence! < tail.oldestCursor!, true);
  const sync = await f.reader.read(f.session, { operation: "sync", options: { after: 0, usersAfter: 0, q: "boundary-search", limit: 500 } });
  assert.ok(Buffer.byteLength(JSON.stringify(sync)) <= HISTORY_REPLY_BUDGET);
  assert.ok((sync.data as SyncPage).events.hasMore);
  assert.ok((sync.data as SyncPage).search?.hasMore);
});

test("source failures are not empty history, ownership is exact, and errors contain no journal body", async (context) => {
  const f = await fixture(context);
  await assert.rejects(f.reader.read(f.session, { operation: "history", options: {} }), sourceError(502, "history_missing"));
  const freshId = randomUUID();
  const freshSession = { ...f.session, id: sessionKey(f.session.machineId, f.session.adapter, freshId), nativeSessionId: freshId };
  await assert.rejects(f.reader.read(freshSession, { operation: "history", options: {} }), sourceError(502, "history_missing"));
  await f.write([event("user.message", { content: "Fixture" })]);
  await assert.rejects(f.reader.read({ ...f.session, id: "foreign:extension:session" }, { operation: "history", options: {} }), sourceError(403));
  await assert.rejects(f.reader.read({ ...f.session, nativeSessionId: "../../outside" }, { operation: "history", options: {} }), sourceError(403));
  await rename(f.path, join(f.directory, "actual.jsonl"));
  await symlink(join(f.directory, "actual.jsonl"), f.path);
  await assert.rejects(f.reader.read(f.session, { operation: "history", options: {} }), sourceError(502));
  await rm(f.path);
  await writeFile(f.path, '{"content":"never-echo-malformed-body",invalid}\n');
  await assert.rejects(f.reader.read(f.session, { operation: "history", options: {} }), (error) => {
    assert.ok(sourceError(502)(error));
    assert.doesNotMatch(String(error), /never-echo-malformed-body/);
    return true;
  });
});

test("linked Copilot homes support history, tool details, directory state and live appends", async context => {
  const f = await fixture(context);
  const linked = join(f.home, "linked-home"), home = join(f.home, "linked-chain");
  await symlink(".", linked, "dir");
  await symlink("linked-home", home, "dir");
  const changes: string[] = [];
  const reader = new NativeHistoryReader({ copilotHome: home, canReadToolDetails: async () => true,
    watchIntervalMs: 20, onChange: id => changes.push(id) });
  context.after(() => reader.close());
  const first = event("user.message", { content: "Through linked home" });
  await f.write([first, event("tool.execution_complete", { toolCallId: "linked-tool", success: true, result: { content: "Linked output" } })]);
  assert.equal(await reader.directoryState(f.session.nativeSessionId), "present");
  assert.equal(await reader.directoryState(randomUUID()), "missing");
  const initial = await reader.read(f.session, { operation: "history", options: {} });
  assert.equal((initial.data as HistoryPage).events[0]?.event.id, first.id);
  const details = await reader.toolDetails(f.session.nativeSessionId, "linked-tool");
  assert.equal(details.status, "found");
  assert.equal(details.details.output, "Linked output");
  await delay(50); changes.length = 0;
  const next = event("assistant.message", { content: "Appended through real home" });
  await appendFile(f.path, JSON.stringify(next) + "\n");
  for (let count = 0; changes.length === 0 && count < 100; count++) await delay(20);
  assert.ok(changes.includes(f.session.nativeSessionId));
  const refreshed = await reader.read(f.session, { operation: "history", historyEpoch: initial.historyEpoch, options: {} });
  assert.equal(refreshed.historyEpoch, initial.historyEpoch);
  assert.equal((refreshed.data as HistoryPage).events.at(-1)?.event.id, next.id);
});

test("retargeting a linked Copilot home signals changes and rejects the previous history epoch", async context => {
  const f = await fixture(context);
  const home = join(f.home, "linked-home"), replacement = join(f.home, "replacement");
  await symlink(".", home, "dir");
  const changes: string[] = [];
  const reader = new NativeHistoryReader({ copilotHome: home, watchIntervalMs: 20, onChange: id => changes.push(id) });
  context.after(() => reader.close());
  await f.write([event("user.message", { content: "Original home" })]);
  const initial = await reader.read(f.session, { operation: "history", options: {} });
  const directory = join(replacement, "session-state", f.session.nativeSessionId);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const next = event("user.message", { content: "Replacement home" });
  await writeFile(join(directory, "events.jsonl"), JSON.stringify(next) + "\n", { mode: 0o600 });
  await delay(50); changes.length = 0;
  const newLink = join(f.home, "new-link");
  await symlink("replacement", newLink, "dir");
  await rename(newLink, home);
  for (let count = 0; changes.length === 0 && count < 100; count++) await delay(20);
  assert.ok(changes.includes(f.session.nativeSessionId));
  await assert.rejects(reader.read(f.session, { operation: "history", historyEpoch: initial.historyEpoch, options: {} }),
    sourceError(409, "history_changed"));
  const refreshed = await reader.read(f.session, { operation: "history", options: {} });
  assert.notEqual(refreshed.historyEpoch, initial.historyEpoch);
  assert.deepEqual((refreshed.data as HistoryPage).events.map(item => item.event.id), [next.id]);
});

test("linked homes still reject missing or non-directory targets and linked session paths", async context => {
  const f = await fixture(context), home = join(f.home, "linked-home");
  const reader = new NativeHistoryReader({ copilotHome: home });
  context.after(() => reader.close());
  await symlink("missing", home, "dir");
  assert.equal(await reader.directoryState(f.session.nativeSessionId), "unknown");
  await assert.rejects(reader.read(f.session, { operation: "history", options: {} }), sourceError(502));
  await rm(home);
  await f.write([event("user.message", { content: "Original" })]);
  await symlink(f.path, home);
  await assert.rejects(reader.read(f.session, { operation: "history", options: {} }), /Expected Copilot home to be a directory/);
  await rm(home); await symlink(".", home, "dir");
  for (const [path, description] of [
    [f.path, "native history journal"], [f.directory, "Copilot session directory"], [join(f.home, "session-state"), "Copilot session-state directory"],
  ] as const) {
    await rename(path, `${path}.actual`);
    await symlink(`${path}.actual`, path);
    await assert.rejects(reader.read(f.session, { operation: "history", options: {} }), new RegExp(`Refusing linked ${description}`));
    await rm(path); await rename(`${path}.actual`, path);
  }
});

test("file notifications wake a reader before polling, but partial lines stay uncommitted", async context => {
  const changes: string[] = [];
  const f = await fixture(context, { watchIntervalMs: 60000, onChange: id => changes.push(id) });
  await f.write([event("user.message", { content: "First" })]);
  const query = { operation: "history" as const, options: { tail: true } };
  const first = await f.reader.read(f.session, query);
  const next = event("assistant.message", { content: "Flushed later" });
  for (const part of [JSON.stringify(next), "\n"]) {
    changes.length = 0;
    await appendFile(f.path, part);
    for (let count = 0; !changes.length && count < 100; count++) await delay(20);
    assert.ok(changes.includes(f.session.nativeSessionId));
    const result = await f.reader.read(f.session, { ...query, historyEpoch: first.historyEpoch });
    if (part === "\n") assert.equal((result.data as HistoryPage).events.at(-1)?.event.id, next.id);
    else assert.deepEqual(result.data, first.data);
  }
});

test("stat invalidations observe delayed native flushes and remain bounded, idle and disposable", async (context) => {
  const changes: string[] = [];
  const f = await fixture(context, { maxCachedSessions: 1, watchIntervalMs: 20, onChange: (id) => changes.push(id) });
  await f.write([event("user.message", { content: "First" })]);
  const initial = await f.reader.read(f.session, { operation: "history", options: {} });
  await delay(50);
  changes.length = 0;
  const scans = f.reader.stats().completedScans;
  const next = event("assistant.message", { content: "Native flush after SDK hint" });
  await appendFile(f.path, JSON.stringify(next) + "\n");
  for (let count = 0; changes.length === 0 && count < 100; count++) await delay(20);
  assert.ok(changes.includes(f.session.nativeSessionId));
  assert.equal(f.reader.stats().completedScans, scans, "watch notifications do not hydrate history");
  const refreshed = await f.reader.read(f.session, { operation: "sync", historyEpoch: initial.historyEpoch, options: { after: 1, usersAfter: 1 } });
  assert.equal((refreshed.data as SyncPage).events.events[0]?.event.id, next.id);
  const otherId = randomUUID();
  const otherDirectory = join(f.home, "session-state", otherId);
  await mkdir(otherDirectory);
  await writeFile(join(otherDirectory, "events.jsonl"), "");
  await f.reader.read({ ...f.session, id: sessionKey(f.session.machineId, "extension", otherId), nativeSessionId: otherId }, { operation: "history", options: {} });
  assert.equal(f.reader.stats().cachedSessions, 1);
  assert.equal(f.reader.stats().watchedSessions, 1);
  await delay(50);
  changes.length = 0;
  await appendFile(f.path, JSON.stringify(event("session.idle")) + "\n");
  await delay(80);
  assert.equal(changes.length, 0, "evicted source no longer watched");
  f.reader.close();
  assert.equal(f.reader.stats().watchedSessions, 0);
  await assert.rejects(f.reader.read(f.session, { operation: "history", options: {} }), sourceError(502));
});

test("concurrent source work is bounded and reports retryable busy instead of queuing body copies", async (context) => {
  const f = await fixture(context, { maxConcurrentReads: 1 });
  await f.write([event("user.message", { content: "Fixture" })]);
  const first = f.reader.read(f.session, { operation: "history", options: {} });
  await assert.rejects(f.reader.read(f.session, { operation: "history", options: {} }), sourceError(429, "history_busy"));
  await first;
});

test("a missing source reports an error but later file creation signals recovery without another SDK event", async (context) => {
  const changes: string[] = [];
  const f = await fixture(context, { onChange: (id) => changes.push(id), watchIntervalMs: 20 });
  await assert.rejects(f.reader.read(f.session, { operation: "history", options: {} }), sourceError(502, "history_missing"));
  await delay(40);
  changes.length = 0;
  await f.write([event("user.message", { content: "First flushed native event" })]);
  for (let count = 0; changes.length === 0 && count < 100; count++) await delay(20);
  assert.ok(changes.includes(f.session.nativeSessionId));
  const page = (await f.reader.read(f.session, { operation: "history", options: {} })).data as HistoryPage;
  assert.equal(page.events.length, 1);
  assert.equal(f.reader.stats().watchedSessions, 1);
});

test("native epochs survive active cache eviction, reader reopen and subsequent append without reset", async (context) => {
  const f = await fixture(context, { maxCachedSessions: 1 });
  const first = event("user.message", { content: "Original source" });
  await f.write([first]);
  const initial = await f.reader.read(f.session, { operation: "history", options: {} });
  const otherId = randomUUID();
  const otherDirectory = join(f.home, "session-state", otherId);
  await mkdir(otherDirectory);
  await writeFile(join(otherDirectory, "events.jsonl"), "");
  await f.reader.read({ ...f.session, id: sessionKey(f.session.machineId, "extension", otherId), nativeSessionId: otherId }, { operation: "history", options: {} });
  assert.equal(f.reader.stats().cachedSessions, 1);
  await appendFile(f.path, JSON.stringify(event("assistant.message", { content: "Appended while source was evicted" })) + "\n");
  const evicted = await f.reader.read(f.session, { operation: "history", options: {} });
  assert.equal(evicted.historyEpoch, initial.historyEpoch);
  f.reader.close();
  const reopened = new NativeHistoryReader({ copilotHome: f.home });
  context.after(() => reopened.close());
  assert.equal((await reopened.read(f.session, { operation: "history", options: {} })).historyEpoch, initial.historyEpoch);
  await appendFile(f.path, JSON.stringify(event("user.message", { content: "Appended after reopen" })) + "\n");
  assert.equal((await reopened.read(f.session, { operation: "history", historyEpoch: initial.historyEpoch, options: {} })).historyEpoch, initial.historyEpoch);
  await f.write([first, event("assistant.message", { content: "Rewritten after first anchor" })]);
  await assert.rejects(reopened.read(f.session, { operation: "history", historyEpoch: initial.historyEpoch, options: {} }), sourceError(409, "history_changed"));
});

test("a cold process rejects old epochs even after a no-epoch request primes the source", async (context) => {
  const f = await fixture(context);
  const first = event("user.message", { content: "Original anchor" });
  await f.write([first]);
  const initial = await f.reader.read(f.session, { operation: "history", options: {} });
  const appended = event("assistant.message", { content: "Original appended bytes" });
  await appendFile(f.path, JSON.stringify(appended) + "\n");
  await f.reader.read(f.session, { operation: "history", historyEpoch: initial.historyEpoch, options: {} });
  f.reader.close();
  const coldRead = async (prime = false) => {
    const child = spawn(process.execPath, ["--input-type=module", "--eval", `
      import { NativeHistoryReader } from ${JSON.stringify(new URL("../../dist/history/native-history.js", import.meta.url).href)};
      const reader = new NativeHistoryReader({copilotHome: process.argv[1]});
      let primedEpoch;
      try {
        if (process.argv[4] === "prime") primedEpoch = (await reader.read(JSON.parse(process.argv[2]), {operation:"history", options:{}})).historyEpoch;
        const reply = await reader.read(JSON.parse(process.argv[2]), {operation:"history", historyEpoch:process.argv[3], options:{}});
        console.log(JSON.stringify({historyEpoch:reply.historyEpoch, count:reply.data.events.length}));
      } catch (error) {
        const fresh = await reader.read(JSON.parse(process.argv[2]), {operation:"history", options:{}});
        console.log(JSON.stringify({code:error.code, httpStatus:error.httpStatus, freshEpoch:fresh.historyEpoch, count:fresh.data.events.length, primedEpoch}));
      }
      finally { reader.close(); }
    `, f.home, JSON.stringify(f.session), initial.historyEpoch, prime ? "prime" : "cold"], { stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => { output += chunk.toString(); });
    let diagnostics = "";
    child.stderr.on("data", (chunk: Buffer) => { diagnostics += chunk.toString(); });
    await new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code) => code === 0 ? resolve() : reject(new Error(`Cold fixture failed: ${diagnostics}`)));
    });
    return JSON.parse(output) as { historyEpoch?: string; count?: number; code?: string; httpStatus?: number; freshEpoch?: string; primedEpoch?: string };
  };
  for (const prime of [false, true]) {
    const result = await coldRead(prime);
    assert.equal(result.code, "history_changed");
    assert.equal(result.httpStatus, 409);
    assert.equal(result.count, 2);
    assert.ok(result.freshEpoch);
    assert.notEqual(result.freshEpoch, initial.historyEpoch);
    if (prime) assert.equal(result.primedEpoch, result.freshEpoch);
  }
  appended.data.content = "Rewritten appended bytes";
  await f.write([first, appended]);
  const rewritten = await coldRead(true);
  assert.equal(rewritten.code, "history_changed");
  assert.equal(rewritten.httpStatus, 409);
  assert.notEqual(rewritten.freshEpoch, initial.historyEpoch);
});

test("total bounded guard eviction resets the epoch instead of adopting an old client token", async (context) => {
  const f = await fixture(context, { maxCachedSessions: 1 });
  const first = event("user.message", { content: "Unchanged initial prefix" });
  const later = event("assistant.message", { content: "Previously appended bytes" });
  await f.write([first]);
  const initial = await f.reader.read(f.session, { operation: "history", options: {} });
  await appendFile(f.path, JSON.stringify(later) + "\n");
  await f.reader.read(f.session, { operation: "history", historyEpoch: initial.historyEpoch, options: {} });
  const reader = new NativeHistoryReader({ copilotHome: f.home, maxCachedSessions: 1 });
  context.after(() => reader.close());
  for (let index = 0; index < 256; index++) {
    const nativeSessionId = randomUUID();
    const directory = join(f.home, "session-state", nativeSessionId);
    await mkdir(directory);
    await writeFile(join(directory, "events.jsonl"), "");
    await reader.read({
      ...f.session, nativeSessionId, id: sessionKey(f.session.machineId, "extension", nativeSessionId),
    }, { operation: "history", options: {} });
  }
  assert.equal(reader.stats().cachedSessions, 1);
  later.data.content = "Rewritten later bytes";
  await f.write([first, later]);
  await assert.rejects(f.reader.read(f.session, { operation: "history", historyEpoch: initial.historyEpoch, options: {} }), sourceError(409, "history_changed"));
  const scannedBeforeStaleRequest = reader.stats().completedScans;
  await assert.rejects(reader.read(f.session, { operation: "history", historyEpoch: initial.historyEpoch, options: {} }), sourceError(409, "history_changed"));
  assert.equal(reader.stats().completedScans, scannedBeforeStaleRequest, "expired epochs fail before rescanning a potentially large source");
  const fresh = await reader.read(f.session, { operation: "history", options: {} });
  assert.notEqual(fresh.historyEpoch, initial.historyEpoch);
  await assert.rejects(reader.read(f.session, { operation: "history", historyEpoch: initial.historyEpoch, options: {} }), sourceError(409, "history_changed"));
  assert.equal((fresh.data as HistoryPage).events[1]?.event.data.content, "Rewritten later bytes");
  assert.equal((await reader.read(f.session, { operation: "history", historyEpoch: fresh.historyEpoch, options: {} })).historyEpoch, fresh.historyEpoch);
});

test("subagent event filtering separates root timeline, subagent detail, nested subagents, and preserves highWatermark", async (context) => {
  const f = await fixture(context);
  const events = [
    event("user.message", { content: "Root question" }),
    event("tool.execution_start", { toolCallId: "launch-1", toolName: "task" }),
    event("tool.execution_complete", { toolCallId: "launch-1", toolName: "task", success: true }),
    event("subagent.started", { agentId: "agent-1", toolCallId: "launch-1", agentDisplayName: "Reviewer" }),
    event("user.message", { agentId: "agent-1", content: "Inspect module" }),
    event("tool.execution_start", { agentId: "agent-1", toolCallId: "child-view", toolName: "view" }),
    event("tool.execution_complete", { agentId: "agent-1", toolCallId: "child-view", toolName: "view", success: true }),
    event("assistant.message", { parentToolCallId: "launch-1", content: "Parent-tool-matched reply" }),
    event("subagent.started", { agentId: "nested-1", parentId: "agent-1", agentDisplayName: "Nested worker" }),
    event("assistant.message", { agentId: "nested-1", content: "Nested worker reply" }),
    event("user.message", { agentId: "handoff-1", content: "Handoff payload" }),
  ];
  await f.write(events);

  const unfiltered = (await f.reader.read(f.session, {
    operation: "history",
    options: { tail: true, visible: true, compact: true },
  })).data as HistoryPage;

  const root = (await f.reader.read(f.session, {
    operation: "history",
    options: { tail: true, visible: true, compact: true, excludeSubagents: true },
  })).data as HistoryPage;
  assert.deepEqual(
    root.events.map(item => item.event.id),
    [events[0]!.id, events[1]!.id, events[2]!.id, events[3]!.id, events[8]!.id],
  );
  assert.equal(root.highWatermark, unfiltered.highWatermark);

  const agentDetail = (await f.reader.read(f.session, {
    operation: "history",
    options: { tail: true, visible: true, compact: true, agentId: "agent-1", parentToolCallId: "launch-1" },
  })).data as HistoryPage;
  assert.deepEqual(
    agentDetail.events.map(item => item.event.id),
    [events[4]!.id, events[5]!.id, events[6]!.id, events[7]!.id, events[8]!.id],
  );
  assert.equal(agentDetail.highWatermark, unfiltered.highWatermark);

  const bootstrap = (await f.reader.read(f.session, {
    operation: "sync",
    options: { after: 0, usersAfter: 0, tail: true, excludeSubagents: true },
  })).data as SyncPage;
  assert.equal(bootstrap.highWatermark, unfiltered.highWatermark);
  assert.deepEqual(bootstrap.events.events.map(item => item.event.id), root.events.map(item => item.event.id));

  const trailingChild = event("assistant.message", { agentId: "agent-1", content: "Appended child message" });
  await appendFile(f.path, JSON.stringify(trailingChild) + "\n");
  const incremental = (await f.reader.read(f.session, {
    operation: "sync",
    options: { after: bootstrap.highWatermark, usersAfter: bootstrap.highWatermark, excludeSubagents: true },
  })).data as SyncPage;
  assert.equal(incremental.events.events.length, 0);
  assert.ok(incremental.highWatermark > bootstrap.highWatermark);
  assert.equal(incremental.events.highWatermark, incremental.highWatermark);

  const incrementalAgent = (await f.reader.read(f.session, {
    operation: "history",
    options: { after: agentDetail.highWatermark, visible: true, compact: true, agentId: "agent-1", parentToolCallId: "launch-1" },
  })).data as HistoryPage;
  assert.deepEqual(incrementalAgent.events.map(item => item.event.id), [trailingChild.id]);
  assert.equal(incrementalAgent.highWatermark, incremental.highWatermark);
});

test("subagent filtering works across large ranged journals and preserves highWatermark", async (context) => {
  const f = await fixture(context);
  const earlyChild = event("assistant.message", { agentId: "early-agent", content: "Early subagent finding" });
  const filler = "x".repeat(40 * 1024);
  const records = [
    event("user.message", { content: "Start" }),
    event("subagent.started", { agentId: "early-agent", agentDisplayName: "Early worker" }),
    earlyChild,
    ...Array.from({ length: 220 }, (_, index) => event("assistant.message", { content: `Root message ${index} ${filler}` })),
    event("assistant.message", { agentId: "late-agent", content: "Trailing subagent output" }),
  ];
  await f.write(records);

  const rootTail = (await f.reader.read(f.session, {
    operation: "sync",
    options: { after: 0, usersAfter: 0, tail: true, limit: 40, excludeSubagents: true },
  })).data as SyncPage;
  assert.ok(rootTail.events.scanBefore !== undefined, "large journal uses ranged reads");
  assert.ok(rootTail.events.events.every(item => item.event.data.agentId !== "late-agent"));
  const hydrated = (await f.reader.read(f.session, { operation: "event", eventId: records.at(-1)!.id })).data as StoredEvent;
  assert.equal(hydrated.event.data.content, "Trailing subagent output");
  assert.equal(hydrated.event.data.agentId, "late-agent");

  let page = (await f.reader.read(f.session, {
    operation: "history",
    options: { tail: true, visible: true, compact: true, limit: 50, agentId: "early-agent" },
  })).data as HistoryPage;
  const found: string[] = page.events.map(item => item.event.id);
  for (let step = 0; step < 16 && !found.length && page.hasEarlier && page.scanBefore !== undefined; step++) {
    page = (await f.reader.read(f.session, {
      operation: "history",
      options: { before: page.scanBefore, visible: true, compact: true, limit: 50, agentId: "early-agent" },
    })).data as HistoryPage;
    found.push(...page.events.map(item => item.event.id));
  }
  assert.deepEqual(found, [earlyChild.id]);
});

test("native history excludeTools folds contiguous tool events into tool.group_summary with usage and preserves messages, subagents, errors, and highWatermark", async (context) => {
  const f = await fixture(context);
  const t0 = Date.parse("2026-04-20T10:00:00.000Z");
  const at = (offsetMs: number) => new Date(t0 + offsetMs).toISOString();
  const records = [
    { ...event("user.message", { content: "Check files" }), timestamp: at(0) },
    { ...event("session.usage_record", { usage: { inputTokens: 1200, outputTokens: 180, cacheReadTokens: 800 } }), timestamp: at(100) },
    { ...event("tool.execution_start", { toolCallId: "tc-1", toolName: "bash", arguments: { description: "Inspect\nfiles", command: "not-a-label" } }), timestamp: at(1000) },
    { ...event("tool.execution_complete", { toolCallId: "tc-1", toolName: "bash", success: true, result: { content: "ok" } }), timestamp: at(4000) },
    { ...event("assistant.message", { content: "", toolRequests: [{ toolCallId: "tc-2", intentionSummary: "Review settings" }] }), timestamp: at(4200) },
    { ...event("tool.execution_start", { toolCallId: "tc-2", toolName: "view" }), timestamp: at(4500) },
    { ...event("tool.execution_complete", { toolCallId: "tc-2", toolName: "view", success: true, result: { content: "ok" } }), timestamp: at(6000) },
    { ...event("subagent.started", { agentId: "agent-1", toolCallId: "tc-sub", agentDisplayName: "Reviewer" }), timestamp: at(6100) },
    { ...event("session.usage_record", { usage: { inputTokens: 600, outputTokens: 90 } }), agentId: "agent-1", timestamp: at(6200) },
    { ...event("tool.execution_start", { toolCallId: "tc-sub-1", toolName: "grep" }), agentId: "agent-1", timestamp: at(6300) },
    { ...event("tool.execution_complete", { toolCallId: "tc-sub-1", toolName: "grep", success: true }), agentId: "agent-1", timestamp: at(8300) },
    { ...event("assistant.message", { content: "All checked." }), timestamp: at(9000) },
    { ...event("session.error", { message: "Transient warning" }), timestamp: at(9500) },
    { ...event("session.usage_record", { usage: { inputTokens: 500, outputTokens: 70 } }), timestamp: at(9800) },
    { ...event("tool.execution_start", { toolCallId: "tc-3", toolName: "edit" }), timestamp: at(10000) },
  ];
  await f.write(records);

  const unfiltered = (await f.reader.read(f.session, {
    operation: "history",
    options: { tail: true, visible: true, compact: true },
  })).data as HistoryPage;

  const filtered = (await f.reader.read(f.session, {
    operation: "history",
    options: { tail: true, visible: true, compact: true, excludeSubagents: true, excludeTools: true },
  })).data as HistoryPage;
  assert.equal(filtered.events.some(item => item.event.type === "tool.execution_start" || item.event.type === "tool.execution_complete"), false);
  assert.deepEqual(
    filtered.events.map(item => item.event.type),
    ["user.message", "tool.group_summary", "subagent.started", "assistant.message", "session.error", "tool.group_summary"],
  );
  const firstGroup = filtered.events[1]!.event.data;
  assert.equal(firstGroup.lastToolDescription, "Review settings");
  assert.equal(unfiltered.events.find(item => item.event.type === "tool.execution_start")?.event.data.toolDescription, "Inspect files");
  assert.doesNotMatch(JSON.stringify(filtered), /not-a-label/);
  assert.equal(firstGroup.toolCount, 2);
  assert.equal(firstGroup.completedCount, 2);
  assert.equal(firstGroup.durationMs, 5000);
  assert.equal(firstGroup.lastToolName, "view");
  assert.equal(firstGroup.inputTokens, 1200);
  assert.equal(firstGroup.outputTokens, 180);
  assert.equal(firstGroup.turnInputTokens, 1200);
  assert.equal(firstGroup.turnOutputTokens, 180);

  const trailingGroup = filtered.events[5]!.event.data;
  assert.equal(trailingGroup.toolCount, 1);
  assert.equal(trailingGroup.completedCount, 0);
  assert.equal(trailingGroup.lastToolName, "edit");
  assert.equal(trailingGroup.inputTokens, 500);
  assert.equal(trailingGroup.outputTokens, 70);
  assert.equal(trailingGroup.turnInputTokens, 1700);
  assert.equal(trailingGroup.turnOutputTokens, 250);
  assert.equal(filtered.highWatermark, unfiltered.highWatermark);

  const synced = (await f.reader.read(f.session, {
    operation: "sync",
    options: { after: 0, usersAfter: 0, tail: true, excludeSubagents: true, excludeTools: true },
  })).data as SyncPage;
  assert.deepEqual(synced.events.events.map(item => item.event.id), filtered.events.map(item => item.event.id));
  assert.equal(synced.highWatermark, unfiltered.highWatermark);

  // Subagent-scoped queries also fold tools and carry subagent usage tokens.
  const subFiltered = (await f.reader.read(f.session, {
    operation: "history",
    options: { tail: true, visible: true, compact: true, agentId: "agent-1", excludeTools: true },
  })).data as HistoryPage;
  assert.deepEqual(subFiltered.events.map(item => item.event.type), ["tool.group_summary"]);
  assert.equal(subFiltered.events[0]!.event.data.toolCount, 1);
  assert.equal(subFiltered.events[0]!.event.data.completedCount, 1);
  assert.equal(subFiltered.events[0]!.event.data.durationMs, 2000);
  assert.equal(subFiltered.events[0]!.event.data.inputTokens, 600);
  assert.equal(subFiltered.events[0]!.event.data.outputTokens, 90);
  assert.equal(subFiltered.events[0]!.event.data.turnInputTokens, 600);
  assert.equal(subFiltered.events[0]!.event.data.turnOutputTokens, 90);
});
