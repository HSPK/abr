import test from "node:test";
import assert from "node:assert/strict";
import { AgentDirectory, projectTimeline } from "../../web/src/domain/model.ts";

const entry = (sequence, type, data) => ({
  sequence, event: { id: `agent-event-${sequence}`, sessionId: "session", generation: "g", type, timestamp: new Date(sequence * 1000).toISOString(), data },
});

test("subagent lifecycle metadata is distinct from launch receipts and parent idle state", () => {
  const events = [
    entry(1, "tool.execution_start", { toolCallId: "launch", toolName: "task" }),
    entry(2, "subagent.started", { agentId: "child", toolCallId: "launch", agentName: "worker", agentDisplayName: "API reviewer", agentDescription: "Review data access" }),
    entry(3, "tool.execution_complete", { toolCallId: "launch", success: true }),
    entry(4, "assistant.message", { agentId: "child", content: "Still working" }),
    entry(5, "session.idle", {}),
  ];
  const items = projectTimeline(events, { sessionIdle: true });
  const task = items.find((item) => item.agentTask);
  assert.equal(task.agentTask.label, "API reviewer");
  assert.equal(task.agentTask.state, "Working");
  assert.equal(task.launchTool.tool.toolCallId, "launch");
  assert.equal(task.launchTool.tool.status, "Completed");
  const reply = items.find((item) => item.event.type === "assistant.message");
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
