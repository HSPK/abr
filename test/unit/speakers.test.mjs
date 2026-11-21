import test from "node:test";
import assert from "node:assert/strict";
import { projectTimeline, presentTimeline, messageSpeaker, currentModelName } from "../../web/src/domain/model.ts";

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
  assert.equal(rows[1].speaker.name, "Copilot");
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

test("model changes and missing historical models do not label or split sender groups", () => {
  const rows = presentTimeline(projectTimeline([
    entry(1, "tool.execution_start", { toolCallId: "call", toolName: "view", model: "old-model" }),
    entry(2, "assistant.message", { content: "New model reply.", model: "new-model" }),
  ]), { model: "new-model", modelName: "New model" });
  assert.equal(rows[0].speaker.name, "Copilot");
  assert.equal(rows[2].showAssistantHeader, false);
  assert.equal(rows[1].event.data.model, "old-model");
  assert.equal(rows[2].event.data.model, "new-model");
  const missing = messageSpeaker(entry(3, "assistant.message", { content: "Old uncaptured reply" }), { model: "current-model" });
  assert.equal(missing.name, "Copilot");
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
