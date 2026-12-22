import test from "node:test";
import assert from "node:assert/strict";
import { AgentDirectory, projectTimeline, projectSubagentTimeline, presentTimeline } from "../../web/src/domain/model.ts";
import { TimelinePublication } from "../../web/src/features/timeline/publication.ts";

const entry = (sequence, type, data) => ({
  sequence, event: { id: `agent-event-${sequence}`, sessionId: "session", generation: "g", type, timestamp: new Date(sequence * 1000).toISOString(), data },
});

test("a hidden agent panel observes unlinked activity without losing visible rows or late launch tools", () => {
  const publication = new TimelinePublication(() => {});
  const options = { agents: new AgentDirectory(), mergeConnectionGenerations: true, sessionIdle: false };
  const events = [
    entry(1, "subagent.started", { agentId: "child", agentDisplayName: "Reviewer" }),
    entry(2, "assistant.message", { agentId: "child", content: "Reviewing" }),
  ];
  assert.deepEqual(publication.project(events, options, true), []);
  assert.equal([...options.agents.records.values()][0].currentActivity, "Reviewing");
  assert.equal(publication.project(events, options).find(item => item.agentTask).agentTask.label, "Reviewer");
  const linked = publication.project([...events,
    entry(3, "tool.execution_start", { toolCallId: "launch", toolName: "task" }),
    entry(4, "subagent.started", { agentId: "other", toolCallId: "launch" }),
  ], options, true);
  assert.equal(linked.find(item => item.agentTask?.id === "other").launchTool.tool.toolCallId, "launch");
});

test("subagent lifecycle metadata is distinct from launch receipts and parent idle state", () => {
  const events = [
    entry(1, "tool.execution_start", { toolCallId: "launch", toolName: "task" }),
    entry(2, "subagent.started", { agentId: "child", toolCallId: "launch", agentName: "worker", agentDisplayName: "API reviewer", agentDescription: "Review data access" }),
    entry(3, "tool.execution_complete", { toolCallId: "launch", success: true }),
    entry(4, "assistant.message", { agentId: "child", content: "Still working" }),
    entry(5, "session.idle", {}),
  ];
  const collapsed = projectTimeline(events, { sessionIdle: true });
  const task = collapsed.find((item) => item.agentTask);
  assert.equal(task.agentTask.label, "API reviewer");
  assert.equal(task.agentTask.state, "Working");
  assert.equal(task.agentTask.currentActivity, "Still working");
  assert.equal(task.launchTool.tool.toolCallId, "launch");
  assert.equal(task.launchTool.tool.status, "Completed");
  assert.equal(collapsed.some((item) => item.event.type === "assistant.message" && item.event.data.agentId === "child"), false);

  const expanded = projectTimeline(events, { sessionIdle: true, collapseSubagentChildren: false });
  const reply = expanded.find((item) => item.event.type === "assistant.message");
  assert.equal(reply.ownerAgent.label, "API reviewer");
  assert.equal(reply.messagePhase, "progress");

  const done = projectTimeline([...events, entry(6, "subagent.completed", { agentId: "child", toolCallId: "launch", durationMs: 4000 })]);
  assert.equal(done.filter((item) => item.agentTask).length, 1);
  assert.equal(done.find((item) => item.agentTask).agentTask.state, "Completed");
  assert.deepEqual(done.find((item) => item.agentTask).sequences, [2, 6]);
  assert.deepEqual(done.find((item) => item.tool).sequences, [1, 3]);
});

test("older metadata fills gaps without overwriting a newer lifecycle state", () => {
  const agents = new AgentDirectory();
  agents.observe([entry(3, "subagent.completed", { agentId: "child", toolCallId: "launch", agentDisplayName: "New name" })]);
  agents.observe([entry(1, "subagent.started", { agentId: "child", toolCallId: "launch", agentDisplayName: "Old name", agentDescription: "Known task" })]);
  const record = [...agents.records.values()][0];
  assert.equal(record.state, "Completed");
  assert.equal(record.label, "New name");
  assert.equal(record.description, "Known task");
  assert.equal(record.startedAt, new Date(1000).toISOString());
  agents.observe([entry(4, "subagent.selected", { agentId: "child", agentDisplayName: "Selected name" })]);
  assert.equal(record.state, "Completed");
  assert.equal(record.label, "Selected name");
});

test("reprojecting a swarm reuses lifecycle metadata but respects eviction and generation scope", () => {
  const agents = new AgentDirectory(30);
  let reads = 0;
  const events = Array.from({ length: 30 }, (_, i) => entry(i + 1, "subagent.started", {
    agentId: `worker-${i}`, get agentDescription() { reads++; return `Task ${i}`; },
  }));
  agents.observe(events, true);
  reads = 0;
  const rows = projectTimeline(events, { agents, mergeConnectionGenerations: true });
  assert.equal(rows.length, 30);
  assert.equal(reads, 0);
  agents.observe([events[0]], true);
  agents.observe([entry(31, "subagent.completed", { agentId: "extra" })], true);
  assert.ok(agents.lifecycle(events[0].event, true));
  assert.equal(agents.lifecycle(events[1].event, true), undefined);
  agents.observe([events[1]], true);
  assert.equal(agents.lifecycle(events[1].event, true).description, "Task 1");
  agents.observe([events[1]], false);
  assert.notEqual(agents.lifecycle(events[1].event, false), agents.lifecycle(events[1].event, true));
  agents.clear();
  agents.observe([events[1]], false);
  assert.equal(agents.lifecycle(events[1].event, false).state, "Working");
});

test("replaying old starts skips consumed metadata but fills it after eviction", () => {
  const agents = new AgentDirectory(1);
  let reads = 0;
  const start = entry(1, "subagent.started", { agentId: "child", get agentDescription() { reads++; return "Review"; } });
  const end = entry(2, "subagent.completed", { agentId: "child" });
  agents.observe([start, end]);
  reads = 0;
  agents.observe([start, end]);
  assert.equal(reads, 0);
  agents.observe([entry(3, "subagent.started", { agentId: "other" }), end, start]);
  const restored = agents.lifecycle(start.event);
  assert.equal(restored.description, "Review");
  assert.equal(restored.state, "Completed");
});

test("a child named main stays distinct from the foreground across user turns", () => {
  const items = projectTimeline([
    entry(1, "user.message", { content: "First turn" }),
    entry(2, "assistant.message", { content: "First foreground reply" }),
    entry(3, "assistant.message", { agentId: "main", content: "Background update" }),
    entry(4, "session.idle", {}),
    entry(5, "user.message", { content: "Next turn" }),
    entry(6, "assistant.message", { content: "Next foreground update" }),
  ]);
  const messages = items.filter(item => item.event.type === "assistant.message");
  assert.deepEqual(messages.map(item => item.messagePhase), ["response", "progress", "progress"]);
});

test("parent agent disambiguates duplicate launch call IDs; missing ancestry is not guessed", () => {
  const calls = [
    entry(1, "tool.execution_start", { agentId: "parent-a", toolCallId: "same", toolName: "task" }),
    entry(2, "tool.execution_start", { agentId: "parent-b", toolCallId: "same", toolName: "task" }),
  ];
  const known = projectTimeline([...calls, entry(3, "subagent.started", { agentId: "child", toolCallId: "same", parentId: "parent-a", agentDisplayName: "Child" })]);
  assert.equal(known.find((item) => item.agentTask).launchTool.tool.agentId, "parent-a");
  const missing = projectTimeline([...calls, entry(3, "subagent.started", { agentId: "child", toolCallId: "same" })]);
  assert.equal(missing.find((item) => item.agentTask).launchTool, undefined);
});

test("names are retained without fabricating a state when lifecycle events are absent", () => {
  const items = projectTimeline([entry(1, "assistant.message", { agentId: "child", agentDisplayName: "Reviewer", content: "An update" })]);
  assert.equal(items[0].ownerAgent.label, "Reviewer");
  assert.equal(items[0].ownerAgent.state, "Unknown");
  assert.equal(items.some((item) => item.agentTask), false);
  assert.equal(projectTimeline([entry(1, "subagent.selected", { agentName: "root-configured-agent" })]).length, 0);
});

test("a launch call can correlate unknown-subject lifecycle events but is never used as an agent ID", () => {
  const items = projectTimeline([
    entry(1, "subagent.started", { toolCallId: "launch", agentDisplayName: "Observed task" }),
    entry(2, "subagent.completed", { toolCallId: "launch", agentDisplayName: "Observed task" }),
    entry(3, "assistant.message", { agentId: "launch", content: "A different child identity" }),
    entry(4, "assistant.message", { agentId: "call:launch", content: "Another distinct child identity" }),
  ]);
  const task = items.find((item) => item.agentTask).agentTask;
  assert.equal(task.id, undefined);
  assert.equal(task.toolCallId, "launch");
  assert.equal(task.state, "Completed");
  for (const item of items.filter((item) => item.event.type === "assistant.message")) {
    assert.notEqual(item.ownerAgent.label, "Observed task");
    assert.equal(item.ownerAgent.id, item.event.data.agentId);
  }
});

test("public metadata bounds preserve descriptions and errors without truncating identifiers", () => {
  const agents = new AgentDirectory(1);
  agents.observe([entry(1, "subagent.failed", {
    agentId: "child", agentDescription: "d".repeat(4096), error: "e".repeat(4096),
    parentId: " ", toolCallId: "x".repeat(257), multiTurn: false, resumable: true,
  })]);
  const record = [...agents.records.values()][0];
  assert.equal(record.description.length, 4096);
  assert.equal(record.error.length, 4096);
  assert.equal(record.parentId, undefined);
  assert.equal(record.toolCallId, undefined);
  assert.equal(record.multiTurn, false);
  assert.equal(record.resumable, true);
  agents.observe([entry(2, "assistant.message", { agentId: " ", agentDisplayName: "Not an identity" })]);
  assert.equal([...agents.records.values()][0], record);
  agents.observe([entry(3, "subagent.started", { agentId: "other" })]);
  agents.observe([entry(4, "subagent.started", { agentId: "child" })]);
  const replacement = [...agents.records.values()][0];
  assert.ok(replacement.version > record.version);
  assert.equal(replacement.state, "Working");
  assert.equal(replacement.error, undefined);
});

test("AgentDirectory tracks live subagent currentActivity across tools and visible messages without leaking reasoning", () => {
  const agents = new AgentDirectory();
  agents.observe([
    entry(1, "subagent.started", { agentId: "worker", toolCallId: "launch", agentDisplayName: "Worker", agentDescription: "Audit files" }),
  ]);
  const record = [...agents.records.values()][0];
  const initialVersion = record.version;
  assert.equal(record.currentActivity, undefined);

  agents.observe([
    entry(2, "tool.execution_start", { agentId: "worker", toolCallId: "t1", toolName: "grep" }),
  ]);
  assert.equal(record.currentActivity, "grep");
  assert.equal(record.activeToolCallId, "t1");
  assert.ok(record.version > initialVersion);

  const afterToolStartVersion = record.version;
  agents.observe([
    entry(3, "tool.execution_complete", { agentId: "worker", toolCallId: "t1", success: true }),
  ]);
  assert.equal(record.currentActivity, undefined);
  assert.equal(record.activeToolCallId, undefined);
  assert.ok(record.version > afterToolStartVersion);

  agents.observe([
    entry(4, "assistant.message", { agentId: "worker", phase: "reasoning", content: "Private chain of thought" }),
  ]);
  assert.equal(record.currentActivity, undefined);

  agents.observe([
    entry(5, "assistant.message", { agentId: "worker", content: "\n  Found 3 matching files  \nSecond line details" }),
  ]);
  assert.equal(record.currentActivity, "Found 3 matching files");
  assert.equal(record.activeToolCallId, undefined);

  // Older history events must not overwrite newer activity.
  agents.observe([
    entry(1, "tool.execution_start", { agentId: "worker", toolCallId: "stale", toolName: "old_tool" }),
  ]);
  assert.equal(record.currentActivity, "Found 3 matching files");
});

test("projectSubagentTimeline returns a subagent's child tools and messages without lifecycle rows", () => {
  const events = [
    entry(1, "user.message", { content: "Run audit" }),
    entry(2, "tool.execution_start", { toolCallId: "launch", toolName: "task", model: "gpt-5.3-codex" }),
    entry(3, "subagent.started", { agentId: "review-worker", toolCallId: "launch", agentDisplayName: "API reviewer", model: "claude-sonnet-4" }),
    entry(4, "tool.execution_start", { agentId: "review-worker", toolCallId: "child-view", toolName: "view" }),
    entry(5, "tool.execution_complete", { agentId: "review-worker", toolCallId: "child-view", success: true }),
    entry(6, "assistant.message", { agentId: "review-worker", content: "Checked routes." }),
    entry(7, "tool.execution_start", { parentToolCallId: "launch", toolCallId: "parent-bound", toolName: "grep" }),
    entry(8, "subagent.completed", { agentId: "review-worker", toolCallId: "launch", durationMs: 2500 }),
    entry(9, "assistant.message", { content: "All done.", model: "gpt-5.3-codex" }),
  ];
  const agents = new AgentDirectory();
  const main = projectTimeline(events, { agents });
  assert.equal(main.filter((item) => item.agentTask).length, 1);
  assert.equal(main.some((item) => item.tool?.toolCallId === "child-view"), false);
  assert.equal(main.some((item) => item.tool?.toolCallId === "parent-bound"), false);
  assert.equal(main.some((item) => item.event.data.agentId === "review-worker" && item.event.type === "assistant.message"), false);
  assert.equal(main.find((item) => item.sequence === 9).showAssistantHeader, false);

  const subagentItems = projectSubagentTimeline(events, { id: "review-worker", toolCallId: "launch" }, { agents });
  assert.deepEqual(subagentItems.map((item) => item.tool ? `tool:${item.tool.toolCallId}` : item.event.type), [
    "tool:child-view",
    "assistant.message",
    "tool:parent-bound",
  ]);
  assert.equal(subagentItems[0].ownerAgent.label, "API reviewer");
  assert.equal(subagentItems[1].messageText, "Checked routes.");

  const presented = presentTimeline(
    subagentItems,
    { id: "s", models: [{ id: "claude-sonnet-4", name: "Claude Sonnet 4" }] },
    { preferModelSpeaker: true },
  );
  assert.deepEqual(presented.map((item) => item.speakerHeader ? "header" : item.tool ? `tool:${item.tool.toolCallId}` : item.event.type), [
    "header",
    "tool:child-view",
    "assistant.message",
    "tool:parent-bound",
  ]);
  assert.equal(presented[0].speaker.name, "Claude Sonnet 4");
  assert.equal(presented[0].speaker.provider, "claude");
  assert.equal(presented[2].showAssistantHeader, false);
});

test("projectSubagentTimeline includes nested child subagent rows without including the agent's own lifecycle", () => {
  const events = [
    entry(1, "subagent.started", { agentId: "parent-worker", toolCallId: "launch-parent", agentDisplayName: "Coordinator", model: "gpt-5.3-codex" }),
    entry(2, "tool.execution_start", { agentId: "parent-worker", toolCallId: "launch-nested", toolName: "task" }),
    entry(3, "subagent.started", { agentId: "nested-worker", parentId: "parent-worker", toolCallId: "launch-nested", agentDisplayName: "Nested worker" }),
    entry(4, "tool.execution_start", { agentId: "nested-worker", toolCallId: "grandchild-view", toolName: "view" }),
  ];
  const agents = new AgentDirectory();
  agents.observe(events);
  const subagentItems = projectSubagentTimeline(events, { id: "parent-worker", toolCallId: "launch-parent" }, { agents });
  assert.deepEqual(subagentItems.map((item) => item.agentTask ? `agent:${item.agentTask.id}` : item.tool ? `tool:${item.tool.toolCallId}` : item.event.type), [
    "tool:launch-nested",
    "agent:nested-worker",
  ]);
});

test("projectSubagentTimeline includes subagent input prompts while keeping them out of the main timeline", () => {
  const events = [
    entry(1, "user.message", { content: "Main user prompt" }),
    entry(2, "tool.execution_start", { toolCallId: "launch", toolName: "task", model: "gpt-5.3-codex" }),
    entry(3, "subagent.started", { agentId: "review-worker", toolCallId: "launch", agentDisplayName: "Reviewer", model: "claude-sonnet-4" }),
    entry(4, "user.message", { agentId: "review-worker", source: "agent-root", content: "Inspect the diff carefully." }),
    entry(5, "assistant.message", { agentId: "review-worker", content: "Found two issues." }),
  ];
  const agents = new AgentDirectory();
  const main = projectTimeline(events, { agents });
  assert.equal(main.some((item) => item.event.data?.content === "Inspect the diff carefully."), false);

  const subagentItems = projectSubagentTimeline(events, { id: "review-worker", toolCallId: "launch" }, { agents });
  assert.deepEqual(subagentItems.map((item) => item.event.type), ["user.message", "assistant.message"]);
  assert.equal(subagentItems[0].isUserMessage, true);
  assert.equal(subagentItems[0].messageText, "Inspect the diff carefully.");

  const presented = presentTimeline(
    subagentItems,
    { id: "s", models: [{ id: "claude-sonnet-4", name: "Claude Sonnet 4" }] },
    { preferModelSpeaker: true },
  );
  assert.equal(presented[0].speaker.name, "Prompt");
  assert.equal(presented[0].speaker.kind, "user");
  assert.equal(presented[1].speaker.name, "Claude Sonnet 4");
  assert.equal(presented[1].speaker.provider, "claude");
});

test("model-less root tools like read_agent inherit the active root model instead of splitting into a separate Copilot message", () => {
  const events = [
    entry(1, "user.message", { content: "Check the background agent" }),
    entry(2, "assistant.message", { content: "Launching worker.", model: "gemini-4-neon" }),
    entry(3, "tool.execution_start", { toolCallId: "launch", toolName: "task", model: "gemini-4-neon" }),
    entry(4, "subagent.started", { agentId: "worker-1", toolCallId: "launch", agentDisplayName: "Worker" }),
    entry(5, "tool.execution_complete", { toolCallId: "launch", success: true }),
    entry(6, "subagent.completed", { agentId: "worker-1", toolCallId: "launch", durationMs: 2000 }),
    entry(7, "tool.execution_start", { toolCallId: "read-1", toolName: "read_agent" }),
    entry(8, "tool.execution_complete", { toolCallId: "read-1", success: true }),
    entry(9, "assistant.message", { content: "Worker finished.", model: "gemini-4-neon" }),
  ];
  const presented = presentTimeline(projectTimeline(events), {
    id: "s",
    models: [{ id: "gemini-4-neon", name: "Gemini 4 Neon" }],
  });
  const assistantHeaders = presented.filter((row) => row.speaker && row.speaker.kind !== "user");
  assert.equal(assistantHeaders.length, 1);
  assert.equal(assistantHeaders[0].speaker.name, "Gemini 4 Neon");
  assert.equal(presented.find((row) => row.sequence === 9).showAssistantHeader, false);

  // Also works when read_agent appears at the start of a turn before the first assistant.message with a model.
  const turnStartEvents = [
    entry(1, "user.message", { content: "Read agent result" }),
    entry(2, "tool.execution_start", { toolCallId: "read-start", toolName: "read_agent" }),
    entry(3, "tool.execution_complete", { toolCallId: "read-start", success: true }),
    entry(4, "assistant.message", { content: "Here is the summary.", model: "gemini-4-neon" }),
  ];
  const presentedTurnStart = presentTimeline(projectTimeline(turnStartEvents), {
    id: "s",
    models: [{ id: "gemini-4-neon", name: "Gemini 4 Neon" }],
  });
  const turnStartHeaders = presentedTurnStart.filter((row) => row.speaker && row.speaker.kind !== "user");
  assert.equal(turnStartHeaders.length, 1);
  assert.equal(turnStartHeaders[0].speaker.name, "Gemini 4 Neon");
  assert.equal(presentedTurnStart.find((row) => row.sequence === 4).showAssistantHeader, false);
});
