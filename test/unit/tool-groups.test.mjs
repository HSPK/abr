import test from "node:test";
import assert from "node:assert/strict";
import { collapseHiddenTools, projectTimeline, subagentTurnProgress } from "../../web/src/domain/model.ts";

const makeEvent = (sequence, type, data = {}, offsetSec = sequence) => ({
  sequence,
  event: {
    id: `ev-${sequence}`,
    sessionId: "s-1",
    generation: "g-1",
    type,
    timestamp: new Date(Date.parse("2026-04-20T10:00:00.000Z") + offsetSec * 1000).toISOString(),
    data,
  },
});

test("collapseHiddenTools merges adjacent summary segments and preserves the first speaker", () => {
  const entries = [
    makeEvent(1, "user.message", { content: "Investigate" }, 0),
    makeEvent(2, "tool.group_summary", {
      startedAt: "2026-04-20T10:00:01.000Z",
      endedAt: "2026-04-20T10:00:04.000Z",
      durationMs: 3000,
      toolCount: 2,
      completedCount: 2,
      lastToolName: "grep",
      inputTokens: 1000,
      outputTokens: 120,
    }, 1),
    makeEvent(3, "tool.group_summary", {
      startedAt: "2026-04-20T10:00:05.000Z",
      endedAt: "2026-04-20T10:00:09.000Z",
      durationMs: 4000,
      toolCount: 1,
      completedCount: 1,
      lastToolName: "view",
      inputTokens: 500,
      outputTokens: 80,
    }, 5),
    makeEvent(4, "assistant.message", { content: "Found the file, editing now.", phase: "commentary" }, 10),
    makeEvent(5, "tool.group_summary", {
      startedAt: "2026-04-20T10:00:11.000Z",
      endedAt: "2026-04-20T10:00:13.000Z",
      durationMs: 2000,
      toolCount: 1,
      completedCount: 0,
      lastToolName: "edit",
      inputTokens: 400,
      outputTokens: 60,
    }, 11),
  ];

  const projected = projectTimeline(entries);

  const rows = collapseHiddenTools(projected);
  assert.equal(rows.length, 4);
  assert.equal(rows[0].isUserMessage, true);
  assert.equal(rows[1].showAssistantHeader, true);
  assert.equal(rows[1].toolGroup.toolCount, 3);
  assert.equal(rows[1].toolGroup.completedCount, 3);
  assert.equal(rows[1].toolGroup.durationMs, 8000);
  assert.equal(rows[1].toolGroup.inputTokens, 1500);
  assert.equal(rows[1].toolGroup.outputTokens, 200);
  assert.equal(rows[2].event.type, "assistant.message");
  assert.equal(rows[3].toolGroup.toolCount, 1);
  assert.equal(rows[3].toolGroup.durationMs, 2000);
  assert.equal(rows[3].toolGroup.inputTokens, 400);
  assert.equal(rows[3].toolGroup.outputTokens, 60);
});

test("subagentTurnProgress computes subagent-scoped tool and token progress from both raw tools and group summaries", () => {
  const rawEntries = [
    makeEvent(1, "tool.execution_start", { toolCallId: "root-1", toolName: "bash", turnInputTokens: 99999, turnOutputTokens: 9999 }),
    makeEvent(2, "tool.execution_start", { agentId: "worker-1", toolCallId: "sub-1", toolName: "view", usageInputTokens: 800, usageOutputTokens: 100, turnInputTokens: 800, turnOutputTokens: 100 }),
    makeEvent(3, "tool.execution_complete", { agentId: "worker-1", toolCallId: "sub-1", toolName: "view", success: true }),
    makeEvent(4, "tool.execution_start", { agentId: "worker-1", toolCallId: "sub-2", toolName: "bash", usageInputTokens: 400, usageOutputTokens: 50, turnInputTokens: 1200, turnOutputTokens: 150 }),
  ];

  const activeProgress = subagentTurnProgress(rawEntries, { id: "worker-1" });
  assert.deepEqual(activeProgress, {
    toolCount: 2,
    activeToolCount: 1,
    currentToolIndex: 2,
    currentToolName: "bash",
    inputTokens: 1200,
    outputTokens: 150,
  });

  // Unrelated subagent never inherits root or other subagent progress.
  assert.equal(subagentTurnProgress(rawEntries, { id: "worker-2" }), undefined);

  // Summary-based subagent entries (hideToolCalls=true) compute identical progress.
  const summaryEntries = [
    makeEvent(1, "tool.group_summary", {
      agentId: "worker-1",
      startedAt: "2026-04-20T10:00:01.000Z",
      endedAt: "2026-04-20T10:00:05.000Z",
      durationMs: 4000,
      toolCount: 3,
      completedCount: 2,
      lastToolName: "grep",
      inputTokens: 1600,
      outputTokens: 210,
      turnInputTokens: 1600,
      turnOutputTokens: 210,
    }),
  ];
  assert.deepEqual(subagentTurnProgress(summaryEntries, { id: "worker-1" }), {
    toolCount: 3,
    activeToolCount: 1,
    currentToolIndex: 3,
    currentToolName: "grep",
    inputTokens: 1600,
    outputTokens: 210,
  });
});
