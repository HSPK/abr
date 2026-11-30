import { isUserMessage } from "../../../extensions/copilot/message-content.mjs";
import type { AgentRecord, BridgeEvent, TimelineEntry, TimelineItem, ToolGroupSummary, TurnProgress } from "./types.ts";

const publicId = (value: unknown) => typeof value === "string" && value.trim().length > 0 && value.length <= 256 ? value : undefined;

const nonNegInt = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

const cleanName = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim().length > 0 ? value.trim().slice(0, 128) : undefined;

const parseTime = (value: unknown): number => {
  if (typeof value !== "string" || !value) return Number.NaN;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : Number.NaN;
};

export function toolGroupSummaryFromEvent(event: BridgeEvent): ToolGroupSummary {
  const data = event.data;
  const startedAt = typeof data.startedAt === "string" && data.startedAt ? data.startedAt : event.timestamp;
  const endedAt = typeof data.endedAt === "string" && data.endedAt ? data.endedAt : startedAt;
  const startMs = parseTime(startedAt);
  const endMs = parseTime(endedAt);
  const rawDuration = nonNegInt(data.durationMs);
  const durationMs = rawDuration !== undefined
    ? rawDuration
    : Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs ? endMs - startMs : 0;
  const toolCount = nonNegInt(data.toolCount) ?? 0;
  const completedCount = nonNegInt(data.completedCount) ?? 0;
  const lastToolName = cleanName(data.lastToolName);
  const inputTokens = nonNegInt(data.inputTokens);
  const outputTokens = nonNegInt(data.outputTokens);
  return {
    startedAt,
    endedAt,
    durationMs,
    toolCount,
    completedCount,
    ...(lastToolName ? { lastToolName } : {}),
    ...(inputTokens && inputTokens > 0 ? { inputTokens } : {}),
    ...(outputTokens && outputTokens > 0 ? { outputTokens } : {}),
  };
}

function itemToolGroup(item: TimelineItem): ToolGroupSummary | null {
  if (item.toolGroup) return item.toolGroup;
  if (!item.tool || item.agentTask) return null;
  const startedAt = item.tool.startedAt ?? item.event.timestamp;
  const endedAt = item.tool.endedAt ?? startedAt;
  const startMs = parseTime(startedAt);
  const endMs = parseTime(endedAt);
  const durationMs = typeof item.tool.durationMs === "number" && Number.isFinite(item.tool.durationMs) && item.tool.durationMs >= 0
    ? item.tool.durationMs
    : Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs ? endMs - startMs : 0;
  const lastToolName = cleanName(item.tool.mcpToolName) ?? cleanName(item.tool.toolName);
  const inputTokens = nonNegInt(item.tool.usageInputTokens);
  const outputTokens = nonNegInt(item.tool.usageOutputTokens);
  return {
    startedAt,
    endedAt,
    durationMs,
    toolCount: item.start || !item.completion ? 1 : 0,
    completedCount: item.completion ? 1 : 0,
    ...(lastToolName ? { lastToolName } : {}),
    ...(inputTokens && inputTokens > 0 ? { inputTokens } : {}),
    ...(outputTokens && outputTokens > 0 ? { outputTokens } : {}),
  };
}

function mergeGroupSummaries(left: ToolGroupSummary, right: ToolGroupSummary): ToolGroupSummary {
  const leftStart = parseTime(left.startedAt);
  const rightStart = parseTime(right.startedAt);
  const startedAt = Number.isFinite(leftStart) && (!Number.isFinite(rightStart) || leftStart <= rightStart)
    ? left.startedAt : right.startedAt;
  const leftEnd = parseTime(left.endedAt);
  const rightEnd = parseTime(right.endedAt);
  const endedAt = Number.isFinite(rightEnd) && (!Number.isFinite(leftEnd) || rightEnd >= leftEnd)
    ? right.endedAt : left.endedAt;
  const startMs = parseTime(startedAt);
  const endMs = parseTime(endedAt);
  const durationMs = Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs
    ? endMs - startMs
    : left.durationMs + right.durationMs;
  const inputTokens = (left.inputTokens ?? 0) + (right.inputTokens ?? 0);
  const outputTokens = (left.outputTokens ?? 0) + (right.outputTokens ?? 0);
  const lastToolName = right.lastToolName ?? left.lastToolName;
  return {
    startedAt,
    endedAt,
    durationMs,
    toolCount: left.toolCount + right.toolCount,
    completedCount: left.completedCount + right.completedCount,
    ...(lastToolName ? { lastToolName } : {}),
    ...(inputTokens > 0 ? { inputTokens } : {}),
    ...(outputTokens > 0 ? { outputTokens } : {}),
  };
}

function groupScopeKey(item: TimelineItem): string {
  return item.ownerAgent?.key ?? publicId(item.event.data.agentId) ?? publicId(item.event.data.parentToolCallId) ?? "";
}

/**
 * Collapses contiguous tool calls and `tool.group_summary` items into single
 * summary rows for `hideToolCalls` mode.
 */
export function collapseHiddenTools(items: readonly TimelineItem[]): TimelineItem[] {
  const result: TimelineItem[] = [];
  let pending: { base: TimelineItem; scope: string; summary: ToolGroupSummary; sequences: number[] } | null = null;

  const flush = () => {
    if (!pending) return;
    const { base, summary, sequences } = pending;
    pending = null;
    if (summary.toolCount === 0 && summary.completedCount === 0) return;
    const rev = `tg:${base.event.id}:${summary.toolCount}:${summary.completedCount}:${summary.durationMs}:${summary.inputTokens ?? 0}:${summary.outputTokens ?? 0}:${Boolean(base.showAssistantHeader)}`;
    result.push({
      key: `tool-group:${base.sequence}:${base.event.id}`,
      sequence: base.sequence,
      sequences,
      event: base.event,
      revision: rev,
      toolGroup: summary,
      ownerAgent: base.ownerAgent,
      speakerModel: base.speakerModel,
      showAssistantHeader: base.showAssistantHeader,
    });
  };

  for (const item of items) {
    const summary = itemToolGroup(item);
    if (!summary) {
      flush();
      result.push(item);
      continue;
    }
    const scope = groupScopeKey(item);
    const seqs = item.sequences?.length ? item.sequences : [item.sequence];
    if (pending && pending.scope === scope) {
      pending.summary = mergeGroupSummaries(pending.summary, summary);
      pending.sequences.push(...seqs);
    } else {
      flush();
      pending = { base: item, scope, summary, sequences: [...seqs] };
    }
  }
  flush();

  return result;
}

function accumulateProgress(entries: readonly TimelineEntry[], startIndex: number): TurnProgress | undefined {
  let toolCount = 0;
  const active = new Map<string, { index: number; name?: string }>();
  let summaryActiveCount = 0;
  let summaryActiveIndex: number | undefined;
  let summaryActiveName: string | undefined;
  let turnInputTokens = 0;
  let turnOutputTokens = 0;
  let summedInputTokens = 0;
  let summedOutputTokens = 0;

  for (let index = startIndex; index < entries.length; index++) {
    const { event } = entries[index];
    const data = event.data;
    const tIn = nonNegInt(data.turnInputTokens);
    const tOut = nonNegInt(data.turnOutputTokens);
    if (tIn !== undefined && tIn > turnInputTokens) turnInputTokens = tIn;
    if (tOut !== undefined && tOut > turnOutputTokens) turnOutputTokens = tOut;

    if (event.type === "tool.execution_start") {
      toolCount++;
      const callId = publicId(data.toolCallId) ?? `tool-${toolCount}`;
      const name = cleanName(data.mcpToolName) ?? cleanName(data.toolName);
      active.set(callId, { index: toolCount, ...(name ? { name } : {}) });
      summedInputTokens += nonNegInt(data.usageInputTokens) ?? 0;
      summedOutputTokens += nonNegInt(data.usageOutputTokens) ?? 0;
    } else if (event.type === "tool.execution_complete") {
      const callId = publicId(data.toolCallId);
      if (callId) active.delete(callId);
    } else if (event.type === "tool.group_summary") {
      const count = nonNegInt(data.toolCount) ?? 0;
      const completed = nonNegInt(data.completedCount) ?? 0;
      const effective = Math.max(count, completed);
      toolCount += effective;
      summedInputTokens += nonNegInt(data.inputTokens) ?? 0;
      summedOutputTokens += nonNegInt(data.outputTokens) ?? 0;
      if (count > completed) {
        summaryActiveCount = count - completed;
        summaryActiveIndex = toolCount;
        summaryActiveName = cleanName(data.lastToolName);
      } else if (effective > 0) {
        summaryActiveCount = 0;
        summaryActiveIndex = undefined;
        summaryActiveName = undefined;
      }
    } else if (event.type === "assistant.message") {
      summaryActiveCount = 0;
      summaryActiveIndex = undefined;
      summaryActiveName = undefined;
    }
  }

  const inputTokens = turnInputTokens || summedInputTokens;
  const outputTokens = turnOutputTokens || summedOutputTokens;
  if (toolCount === 0 && inputTokens === 0 && outputTokens === 0) return undefined;

  const latest = active.size ? [...active.values()].at(-1) : undefined;
  const activeToolCount = active.size || summaryActiveCount;
  const currentToolIndex = latest?.index ?? (activeToolCount > 0 ? summaryActiveIndex : undefined);
  const currentToolName = latest?.name ?? (activeToolCount > 0 ? summaryActiveName : undefined);

  return {
    toolCount,
    activeToolCount,
    ...(currentToolIndex !== undefined ? { currentToolIndex } : {}),
    ...(currentToolName ? { currentToolName } : {}),
    ...(inputTokens > 0 ? { inputTokens } : {}),
    ...(outputTokens > 0 ? { outputTokens } : {}),
  };
}

export function currentTurnToolProgress(entries: readonly TimelineEntry[]): TurnProgress | undefined {
  const rootEntries = entries.filter(({ event }) => !publicId(event.data.agentId) && !publicId(event.data.parentToolCallId));
  let startIndex = 0;
  for (let index = rootEntries.length - 1; index >= 0; index--) {
    const { event } = rootEntries[index];
    if ((event.type === "user.message" && isUserMessage(event)) || event.type === "session.idle") {
      startIndex = index + 1;
      break;
    }
  }
  return accumulateProgress(rootEntries, startIndex);
}

export function subagentTurnProgress(
  entries: readonly TimelineEntry[],
  agent: Pick<AgentRecord, "id" | "toolCallId">,
): TurnProgress | undefined {
  const agentId = publicId(agent.id);
  const toolCallId = publicId(agent.toolCallId);
  if (!agentId && !toolCallId) return undefined;
  const scoped = entries.filter(({ event }) => {
    const eventAgentId = publicId(event.data.agentId);
    if (agentId && eventAgentId === agentId) return true;
    return !eventAgentId && Boolean(toolCallId) && publicId(event.data.parentToolCallId) === toolCallId;
  });
  let startIndex = 0;
  for (let index = scoped.length - 1; index >= 0; index--) {
    const { event } = scoped[index];
    if (event.type === "session.idle") {
      startIndex = index + 1;
      break;
    }
    if (event.type === "user.message" && event.data?.isAutopilotContinuation !== true) {
      const source = event.data?.source;
      if (typeof source !== "string" || !source.startsWith("skill-")) {
        startIndex = index + 1;
        break;
      }
    }
  }
  return accumulateProgress(scoped, startIndex);
}
