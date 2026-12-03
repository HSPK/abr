import test from "node:test";
import assert from "node:assert/strict";
import {
  projectTimeline,
  presentTimeline,
  messageSpeaker,
  currentModelName,
  resolveModelProvider,
  resolveModelDisplayName,
  activeTurnStart,
} from "../../web/src/domain/model.ts";
import { formatElapsedHMS } from "../../web/src/shared/format.ts";

const entry = (sequence, type, data) => ({
  sequence, event: { id: `event-${sequence}`, sessionId: "s", generation: "g", timestamp: new Date(sequence * 1000).toISOString(), type, data },
});

test("tool-first assistant turns have one sender header before their capsules", () => {
  const session = { id: "s", user: { login: "alice", displayName: "Alice", host: "github.com" } };
  const rows = presentTimeline(projectTimeline([
    entry(1, "user.message", { content: "Inspect the code." }),
    entry(2, "tool.execution_start", { toolCallId: "call", toolName: "view", model: "model-a" }),
    entry(3, "tool.execution_complete", { toolCallId: "call", success: true }),
    entry(4, "assistant.message", { content: "Done.", model: "model-a" }),
  ]), session);
  assert.deepEqual(rows.map((row) => row.speakerHeader ? "header" : row.tool ? "tool" : row.event.type), ["user.message", "header", "tool", "assistant.message"]);
  assert.equal(rows[0].speaker.name, "Alice");
  assert.equal(rows[0].speaker.avatar, "/api/sessions/s/avatar?login=alice");
  assert.equal(rows[1].speaker.name, "model-a");
  assert.equal(rows[1].speaker.model, "model-a");
  assert.equal(rows[1].speaker.provider, "copilot");
  assert.equal(rows[3].showAssistantHeader, false);
});

test("pending full messages share their sender timestamp row without adding rows or mutating projections", () => {
  const projected = projectTimeline([
    entry(1, "user.message", { content: "Partial input", contentTruncated: true }),
    entry(2, "tool.execution_start", { toolCallId: "call", toolName: "view" }),
    entry(3, "assistant.message", { content: "First partial reply", contentTruncated: true }),
    entry(4, "assistant.message", { content: "Second partial reply", contentTruncated: true }),
    entry(5, "assistant.message", { agentId: "child", content: "Child reply" }),
  ]);
  const loading = presentTimeline(projected);
  assert.deepEqual(loading.filter(row => row.messageLoading).map(row => [row.sequence, Boolean(row.speakerHeader)]), [[1, false], [2, true]]);
  assert.ok(loading.filter(row => row.messageLoading).every(row => row.speaker && row.messageLoading === "Loading full message\u2026"));
  assert.ok(projected.every(row => !row.messageLoading));
  const partial = presentTimeline(projected.map(row => row.sequence === 3 ? { ...row, messageDetailLoaded: true } : row));
  assert.ok(partial.find(row => row.speakerHeader).messageLoading);
  const loaded = presentTimeline(projected.map(row => ({ ...row, messageDetailLoaded: true })));
  assert.deepEqual(loaded.map(row => row.key), loading.map(row => row.key));
  assert.ok(loaded.every(row => !row.messageLoading));
  assert.notEqual(loaded[1].revision, loading[1].revision);
  const failed = presentTimeline(projected.map(row => ({ ...row, detailError: "Retry this read" })));
  assert.ok(failed.every(row => !row.messageLoading));
});

test("model changes split sender groups and label speakers while missing historical models fall back to Copilot", () => {
  const rows = presentTimeline(projectTimeline([
    entry(1, "tool.execution_start", { toolCallId: "call", toolName: "view", model: "old-model" }),
    entry(2, "assistant.message", { content: "New model reply.", model: "new-model" }),
  ]), { model: "new-model", modelName: "New model" });
  assert.deepEqual(rows.map((row) => row.speakerHeader ? "header" : row.tool ? "tool" : row.event.type), ["header", "tool", "assistant.message"]);
  assert.equal(rows[0].speaker.name, "old-model");
  assert.equal(rows[0].speaker.model, "old-model");
  assert.equal(rows[2].showAssistantHeader, true);
  assert.equal(rows[2].speaker.name, "New model");
  assert.equal(rows[2].speaker.model, "new-model");
  assert.equal(rows[1].event.data.model, "old-model");
  assert.equal(rows[2].event.data.model, "new-model");
  const missing = messageSpeaker(entry(3, "assistant.message", { content: "Old uncaptured reply" }), { model: "current-model" });
  assert.equal(missing.name, "Copilot");
  assert.equal(missing.provider, "copilot");
  assert.equal(missing.model, undefined);
});

test("hidden agent instructions still provide identity for tools and replies", () => {
  const agent = { agentId: "child", agentName: "worker", agentDisplayName: "Reviewer" };
  const rows = presentTimeline(projectTimeline([
    entry(1, "user.message", { ...agent, content: "Review this code." }),
    entry(2, "tool.execution_start", { agentId: agent.agentId, toolCallId: "inspect", toolName: "view" }),
    entry(3, "assistant.message", { agentId: agent.agentId, content: "Inspecting." }),
    entry(4, "assistant.message", { content: "Root update." }),
    entry(5, "assistant.message", { agentId: agent.agentId, content: "Review complete." }),
    entry(6, "user.message", { source: "agent-root", content: "Continue." }),
  ]));
  assert.deepEqual(rows.filter((row) => row.speaker).map((row) => row.speaker.name),
    ["Reviewer", "Copilot", "Reviewer"]);
  assert.ok(rows.every((row) => row.event.type !== "user.message"));
  assert.equal(rows.find((row) => row.sequence === 3).showAssistantHeader, false);
  assert.ok(rows.filter((row) => row.speaker).every((row) => row.speaker.kind === "copilot"));
});

test("unnamed subagent instructions do not create a speaker row before an actual response", () => {
  const rows = presentTimeline(projectTimeline([
    entry(1, "user.message", { agentId: "abcdefgh-123", content: "Instructions." }),
    entry(2, "assistant.message", { agentId: "abcdefgh-123", content: "Reply." }),
  ]));
  assert.deepEqual(rows.map((row) => row.speaker.name), ["Subagent abcdefgh"]);
  assert.equal(rows[0].event.type, "assistant.message");
  assert.deepEqual(presentTimeline(projectTimeline([entry(1, "user.message", { agentId: "abcdefgh-123", content: "Instructions." })])), []);
});

test("internal inputs are identified by metadata, not by the words the user types", () => {
  const entries = [
    entry(1, "user.message", { content: "Take over FINAL" }),
    entry(2, "assistant.message", { content: "Working." }),
    entry(3, "user.message", { agentId: "child", content: "Take over FINAL" }),
    entry(4, "user.message", { source: "agent-worker", content: "Inter-agent handoff" }),
    entry(5, "user.message", { source: "skill-test", content: "Skill instructions" }),
    entry(6, "user.message", { isAutopilotContinuation: true, content: "Continue autonomously" }),
    entry(7, "assistant.message", { content: "Done." }),
    entry(8, "user.message", { source: "api", content: "A real API user message" }),
    entry(9, "user.message", { attachmentCount: 1 }),
  ];
  const rows = projectTimeline(entries);
  assert.deepEqual(rows.map((row) => row.sequence), [1, 2, 7, 8, 9]);
  assert.equal(rows.find((row) => row.sequence === 7).showAssistantHeader, false);
  assert.equal(entries.length, 9);
  assert.equal(entries[2].event.data.content, "Take over FINAL");
});

test("nested task headers name their launching agent rather than the spawned agent", () => {
  const rows = presentTimeline(projectTimeline([
    entry(1, "tool.execution_start", { agentId: "parent", agentDisplayName: "Coordinator", toolCallId: "launch", toolName: "task" }),
    entry(2, "assistant.message", { content: "Root update." }),
    entry(3, "subagent.started", { agentId: "child", agentDisplayName: "Reviewer", parentId: "parent", toolCallId: "launch" }),
  ]));
  const task = rows.findIndex((row) => row.agentTask);
  assert.equal(rows[task].agentTask.label, "Reviewer");
  assert.equal(rows[task - 1].speakerHeader, true);
  assert.equal(rows[task - 1].speaker.name, "Coordinator");
  assert.equal(rows[task - 1].speaker.agentId, "parent");
});

test("the composer model uses only the selected SDK session and omits unavailable metadata", () => {
  assert.equal(currentModelName({ adapter: "extension", model: "model-a", modelName: "Model A" }), "Model A");
  assert.equal(currentModelName({ adapter: "extension", model: "model-a" }), "model-a");
  for (const session of [undefined, { adapter: "extension" }, { adapter: "extension", model: " " },
    { adapter: "extension", modelName: "Orphan name" }, { adapter: "tmux", model: "not-an-sdk-model" }]) {
    assert.equal(currentModelName(session), "");
  }
});

test("recorded user identity wins and non-public GitHub hosts do not produce avatar requests", () => {
  const item = { ...entry(1, "user.message", { content: "Message", user: { login: "historical", displayName: "Historical user", host: "enterprise.example" } }), isUserMessage: true };
  const speaker = messageSpeaker(item, { id: "s", user: { login: "current", host: "github.com" } });
  assert.equal(speaker.name, "Historical user");
  assert.equal(speaker.avatar, undefined);
});

test("resolveModelProvider identifies known providers with model ID priority and copilot fallback", () => {
  assert.equal(resolveModelProvider("gpt-5.3-codex"), "openai");
  assert.equal(resolveModelProvider("gpt-fixture"), "openai");
  assert.equal(resolveModelProvider("o3-mini"), "openai");
  assert.equal(resolveModelProvider("o4"), "openai");
  assert.equal(resolveModelProvider("openai/chatgpt-4o"), "openai");
  assert.equal(resolveModelProvider("gemini-4-neon"), "gemini");
  assert.equal(resolveModelProvider("google/gemini-2.5-pro"), "gemini");
  assert.equal(resolveModelProvider("claude-sonnet-4"), "claude");
  assert.equal(resolveModelProvider("anthropic-sonnet"), "claude");
  assert.equal(resolveModelProvider("grok-4.6"), "grok");
  assert.equal(resolveModelProvider("xai-beta"), "grok");
  assert.equal(resolveModelProvider("custom-id", "Claude Opus"), "claude");
  assert.equal(resolveModelProvider("gemini-4-neon", "OpenAI Wrapper"), "gemini");
  assert.equal(resolveModelProvider("unknown-model"), "copilot");
  assert.equal(resolveModelProvider(undefined, undefined), "copilot");
  const speaker = messageSpeaker(entry(1, "assistant.message", { content: "Hi", model: "claude-sonnet-4" }), {
    models: [{ id: "claude-sonnet-4", name: "Claude Sonnet 4" }],
  });
  assert.equal(speaker.name, "Claude Sonnet 4");
  assert.equal(speaker.provider, "claude");
});

test("resolveModelDisplayName resolves explicit names, catalog matches, and raw IDs", () => {
  const catalog = [{ id: "gpt-5.3-codex", name: "GPT-5.3 Codex" }, { id: "blank", name: "   " }];
  assert.equal(resolveModelDisplayName("gpt-5.3-codex", "Custom Name", catalog), "Custom Name");
  assert.equal(resolveModelDisplayName("gpt-5.3-codex", undefined, catalog), "GPT-5.3 Codex");
  assert.equal(resolveModelDisplayName("blank", undefined, catalog), "blank");
  assert.equal(resolveModelDisplayName("unlisted-model", undefined, catalog), "unlisted-model");
  assert.equal(resolveModelDisplayName("  ", "  ", catalog), undefined);
});

test("formatElapsedHMS formats elapsed milliseconds as compact human durations", () => {
  assert.equal(formatElapsedHMS(0), "0s");
  assert.equal(formatElapsedHMS(999), "0s");
  assert.equal(formatElapsedHMS(32_000), "32s");
  assert.equal(formatElapsedHMS(65_000), "1m 5s");
  assert.equal(formatElapsedHMS((2 * 3600 + 15 * 60 + 30) * 1000), "2h 15m 30s");
  assert.equal(formatElapsedHMS((3 * 3600 + 32 * 60 + 32) * 1000), "3h 32m 32s");
  assert.equal(formatElapsedHMS(100 * 3600 * 1000), "100h 0m 0s");
  assert.equal(formatElapsedHMS(-1), "");
  assert.equal(formatElapsedHMS(Number.NaN), "");
  assert.equal(formatElapsedHMS(Number.POSITIVE_INFINITY), "");
  assert.equal(formatElapsedHMS(undefined), "");
});

test("activeTurnStart distinguishes the actual prompt from a clipped window of work", () => {
  assert.equal(activeTurnStart([]), undefined);
  const runningTurn = [
    entry(1, "user.message", { content: "First turn" }),
    entry(2, "assistant.message", { content: "Done first" }),
    entry(3, "session.idle", {}),
    entry(10, "user.message", { content: "Second turn" }),
    entry(11, "session.title_changed", { title: "Renamed" }),
    entry(12, "tool.execution_start", { toolCallId: "t1", toolName: "bash" }),
    entry(13, "subagent.started", { agentId: "child", toolCallId: "t1" }),
    entry(14, "assistant.message", { agentId: "child", content: "Child progress" }),
    entry(15, "session.idle", { agentId: "child" }),
    entry(16, "assistant.message", { content: "Root progress" }),
  ];
  assert.deepEqual(activeTurnStart(runningTurn), { startedAt: new Date(10_000).toISOString() });
  assert.equal(activeTurnStart([...runningTurn, entry(17, "session.idle", {}), entry(18, "session.model_change", { model: "gpt-5" })]), undefined);
  const truncatedWindow = [
    entry(5, "session.idle", {}),
    entry(12, "tool.execution_start", { toolCallId: "t1", toolName: "view" }),
    entry(15, "assistant.message", { content: "Still going" }),
  ];
  assert.deepEqual(activeTurnStart(truncatedWindow), { startedAt: new Date(12_000).toISOString(), clippedStart: true });
});
