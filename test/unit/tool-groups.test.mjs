import test from "node:test";
import assert from "node:assert/strict";
import { currentTurnToolProgress, presentTimeline, projectTimeline, subagentTurnProgress } from "../../web/src/domain/model.ts";
import { groupReplyActivity, groupToolActivities, replyUsage, toolActivityLabel } from "../../web/src/domain/tool-groups.ts";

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

test("completed reply activity folds public progress without hiding the answer or hydrating hidden previews", () => {
  const events = [
    makeEvent(1, "user.message", { content: "Check" }),
    makeEvent(2, "assistant.message", { phase: "commentary", content: "Checking", contentTruncated: true }),
    makeEvent(3, "tool.execution_start", { toolCallId: "check", toolName: "bash" }),
    makeEvent(4, "tool.execution_complete", { toolCallId: "check", success: false }),
    makeEvent(5, "assistant.message", { phase: "reasoning", content: "excluded" }),
    makeEvent(6, "assistant.message", { phase: "final_answer", content: "Result" }, 68),
  ];
  const rows = (entries, open = new Set()) => presentTimeline(groupReplyActivity(projectTimeline(entries), open));
  const closed = rows(events);
  assert.deepEqual(closed.map(row => row.sequence), [1, 2, 2, 6]);
  assert.ok(closed[1].speakerHeader && !closed[1].messageLoading);
  assert.deepEqual(closed[2].replyGroup, { expanded: false, failed: 1, durationMs: 67000 });
  assert.deepEqual(closed[2].sequences, [2, 3, 4]);
  const opened = rows([...events, makeEvent(7, "session.idle")], new Set([closed[2].key]));
  assert.equal(opened[2].replyGroup.expanded, true);
  assert.ok(opened[1].messageLoading);
  assert.deepEqual(opened.filter(row => row.messageText).map(row => row.messageText), ["Check", "Checking", "Result"]);
  assert.equal(opened.filter(row => row.showAssistantHeader).length, 1);
  assert.equal(opened.at(-1).key, closed.at(-1).key);
});

test("folding requires a matching completed root turn, not a child, interruption or partial window", () => {
  const prompt = makeEvent(1, "user.message", { content: "Check" });
  const progress = makeEvent(2, "assistant.message", { phase: "progress", content: "Looking" });
  const answer = makeEvent(4, "assistant.message", { content: "Answer" });
  const idle = makeEvent(5, "session.idle");
  const folded = (...events) => groupReplyActivity(projectTimeline(events), new Set()).some(row => row.replyGroup);
  assert.equal(folded(prompt, progress, answer), false);
  assert.equal(folded(prompt, progress, answer, idle), true);
  assert.equal(folded(progress, answer, idle), false);
  assert.equal(folded(prompt, answer, idle), false);
  assert.equal(folded(prompt, progress, answer, makeEvent(5, "session.idle", { aborted: true })), false);
  assert.equal(folded(prompt, progress, makeEvent(3, "session.idle"), answer, idle), false);
  assert.equal(folded(prompt, progress, makeEvent(3, "user.message", { content: "New prompt" }), answer, idle), false);
  assert.equal(folded(prompt, progress, makeEvent(3, "assistant.message", { content: "Child", phase: "final", agentId: "child" })), false);
  assert.equal(folded(prompt, progress, makeEvent(3, "session.error"), answer, idle), false);
  assert.equal(folded(prompt, progress, makeEvent(3, "tool.execution_start", { toolCallId: "busy" }), answer, idle), false);
});

test("folded tools feed live progress without leaving settled rows or swallowing the reply speaker", () => {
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
      lastToolDescription: "Fix the retry logic",
      inputTokens: 400,
      outputTokens: 60,
    }, 11),
  ];

  const rows = projectTimeline(entries);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].isUserMessage, true);
  assert.equal(rows[1].showAssistantHeader, true);
  assert.equal(rows[1].event.type, "assistant.message");
  assert.deepEqual(currentTurnToolProgress(entries), { inputTokens: 1900, outputTokens: 260 });
  assert.equal(currentTurnToolProgress([...entries, makeEvent(6, "user.message", { content: "Next turn" })]), undefined);
});

test("reply usage includes later steps after a cumulative reading and never adds overlapping live totals", () => {
  const user = makeEvent(1, "user.message", { content: "begin" });
  const step = makeEvent(4, "tool.execution_start", { usageInputTokens: 25, usageOutputTokens: 3 });
  const history = currentTurnToolProgress([user,
    makeEvent(2, "assistant.message", { turnInputTokens: 100, turnOutputTokens: 15 }),
    makeEvent(3, "user.message", { isAutopilotContinuation: true }), step]);
  assert.deepEqual(history, { inputTokens: 125, outputTokens: 18 });
  assert.equal(currentTurnToolProgress([step]), undefined, "A single step in a clipped window is not the whole reply");
  const start = user.event.timestamp;
  const live = { startedAt: start, reportedAt: step.event.timestamp, inputTokens: 100, outputTokens: 20 };
  const turn = { startedAt: start, progress: history };
  assert.deepEqual(replyUsage(turn, live), { inputTokens: 125, outputTokens: 20 });
  assert.equal(replyUsage(turn, { ...live, startedAt: step.event.timestamp }), history);
  assert.equal(replyUsage({ startedAt: step.event.timestamp }, live), undefined, "Late metadata belongs to the previous prompt");
  assert.deepEqual(replyUsage({ startedAt: step.event.timestamp, clippedStart: true }, live), { inputTokens: 100, outputTokens: 20 });
});

test("subagentTurnProgress computes subagent-scoped tool and token progress from both raw tools and group summaries", () => {
  const rawEntries = [
    makeEvent(1, "tool.execution_start", { toolCallId: "root-1", toolName: "bash", turnInputTokens: 99999, turnOutputTokens: 9999 }),
    makeEvent(2, "tool.execution_start", { agentId: "worker-1", toolCallId: "sub-1", toolName: "view", usageInputTokens: 800, usageOutputTokens: 100, turnInputTokens: 800, turnOutputTokens: 100 }),
    makeEvent(3, "tool.execution_complete", { agentId: "worker-1", toolCallId: "sub-1", toolName: "view", success: true }),
    makeEvent(4, "tool.execution_start", { agentId: "worker-1", toolCallId: "sub-2", toolName: "bash", toolDescription: "Run checks", usageInputTokens: 400, usageOutputTokens: 50, turnInputTokens: 1200, turnOutputTokens: 150 }),
  ];

  const activeProgress = subagentTurnProgress(rawEntries, { id: "worker-1" });
  assert.deepEqual(activeProgress, {
    inputTokens: 1200,
    outputTokens: 150,
  });

  // Unrelated subagent never inherits root or other subagent progress.
  assert.equal(subagentTurnProgress(rawEntries, { id: "worker-2" }), undefined);

  // Summary-based subagent entries compute identical progress.
  const summaryEntries = [
    makeEvent(1, "tool.group_summary", {
      agentId: "worker-1",
      startedAt: "2026-04-20T10:00:01.000Z",
      endedAt: "2026-04-20T10:00:05.000Z",
      durationMs: 4000,
      toolCount: 3,
      completedCount: 2,
      lastToolName: "grep",
      lastToolDescription: "Find references",
      inputTokens: 1600,
      outputTokens: 210,
      turnInputTokens: 1600,
      turnOutputTokens: 210,
    }),
  ];
  assert.deepEqual(subagentTurnProgress(summaryEntries, { id: "worker-1" }), {
    inputTokens: 1600,
    outputTokens: 210,
  });

});

test("legacy tool descriptions display actions, not raw queries or path boilerplate", () => {
  const pattern = String.raw`toolActivityLabel|toolGroup\.label|toolGroup\?\.label`;
  assert.equal(toolActivityLabel(pattern, "rg"), "Search files");
  assert.equal(toolActivityLabel("**/*.{tsx,ts}", "glob"), "Find files");
  assert.equal(toolActivityLabel("view the file at /private/project/tool-groups.ts.", "functions.view"), "View tool-groups.ts");
  assert.equal(toolActivityLabel("Edit C:\\work\\file with spaces.ts", "edit"), "Edit file with spaces.ts");
  assert.equal(toolActivityLabel("View https://example.test/private/file.ts", "view"), "View file");
  assert.equal(toolActivityLabel("Check types", "bash"), "Check types");
  const rows = ["rg", "rg", "view", "view", "view", "view"].map((toolName, n) => ({
    ...makeEvent(n, "tool.execution_start"), key: `${n}`, tool: { toolName, toolDescription: pattern, status: "Completed" },
  }));
  assert.equal(groupToolActivities(rows)[0].toolGroup.label, "2 searches · 4 file reads");
});

test("folded calls show the latest start until all finish, without crossing prose or agent rows", () => {
  const tool = (n, toolName, toolDescription, status) => ({
    ...makeEvent(n, "tool.execution_start"), key: `call-${n}`, tool: { toolName, toolDescription, status },
  });
  const first = tool(1, "view", "View package.json", "Completed"), second = tool(2, "bash", "Check build", "Running");
  const [live] = groupToolActivities([first, second]);
  assert.deepEqual(live.toolGroup, { count: 2, label: "Check build", expanded: false, running: true, failed: 0 });
  const memberKeys = rows => rows.map(row => {
    assert.equal(row.toolGroupMember, true);
    return row.key;
  });
  assert.deepEqual(memberKeys(groupToolActivities([first, second], new Set([live.key])).slice(1)), [first.key, second.key]);
  second.tool.status = "Failed";
  const prose = { ...makeEvent(3, "assistant.message", { content: "Try again." }), key: "comment" };
  const agent = { ...makeEvent(4, "subagent.started"), key: "agent", agentTask: {} };
  const single = tool(5, "view", "View config.ts", "Completed");
  const [group, ...rest] = groupToolActivities([first, second, prose, single, agent, first], new Set([live.key]));
  assert.deepEqual(rest, [prose, single, agent, first]);
  assert.deepEqual(group.toolGroup, { count: 2, label: "1 file read · 1 command", expanded: false, running: false, failed: 1 });
  assert.deepEqual(group.sequences, [1, 2]);
  const preceding = tool(0, "edit", "Edit config.ts", "Completed");
  const [expanded, ...members] = groupToolActivities([preceding, first, second], new Set([group.key]));
  assert.equal(expanded.key, group.key);
  assert.equal(expanded.toolGroup.expanded, true);
  assert.deepEqual(memberKeys(members), [preceding.key, first.key, second.key]);
  const older = tool(-1, "view", "View earlier.ts", "Completed");
  const partial = { ...preceding, tool: { ...preceding.tool, status: "Running" } };
  const [history, ...earlierMembers] = groupToolActivities([older, partial], new Set([group.key]), [expanded, ...members]);
  assert.equal(history.key, group.key);
  assert.equal(history.toolGroup.expanded, true, "clipping both the original key and the last completion is not live completion");
  assert.deepEqual(memberKeys(earlierMembers), [older.key, partial.key]);
});
