import type { BridgeEvent } from "../protocol.js";
import type { StoredEvent } from "../storage/store.js";
import { isToolExecutionEvent } from "./event-public.js";

const nonNegInt = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

const nonEmptyText = (value: unknown, limit = 256): string | undefined => {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= limit ? trimmed : undefined;
};

interface PendingGroup {
  scopeKey: string;
  firstSequence: number;
  lastSequence: number;
  firstEvent: BridgeEvent;
  startedAt: string;
  endedAt: string;
  toolCount: number;
  completedCount: number;
  inputTokens: number;
  outputTokens: number;
  turnInputTokens: number;
  turnOutputTokens: number;
  lastToolName?: string;
  lastToolDescription: string | undefined;
  model?: string;
  modelName?: string;
  agentId?: string;
  parentToolCallId?: string;
  callIds: Set<string>;
}

function scopeOf(event: BridgeEvent): string {
  const agentId = nonEmptyText(event.data.agentId);
  if (agentId) return `agent:${agentId}`;
  const parentToolCallId = nonEmptyText(event.data.parentToolCallId);
  if (parentToolCallId) return `parent:${parentToolCallId}`;
  return "root";
}

function minIso(a: string, b: string): string {
  const aMs = Date.parse(a);
  const bMs = Date.parse(b);
  if (!Number.isFinite(aMs)) return b;
  if (!Number.isFinite(bMs)) return a;
  return aMs <= bMs ? a : b;
}

function maxIso(a: string, b: string): string {
  const aMs = Date.parse(a);
  const bMs = Date.parse(b);
  if (!Number.isFinite(aMs)) return b;
  if (!Number.isFinite(bMs)) return a;
  return aMs >= bMs ? a : b;
}

export interface FoldedToolEvent {
  stored: StoredEvent;
  endSequence: number;
}

/** Folds contiguous tool execution events into a single compact `tool.group_summary` record per
 * scope so `excludeTools=true` skips individual tool payloads while retaining group timing,
 * tool counts, and token totals. */
export class ToolGroupFolder {
  private pending: PendingGroup | null = null;
  private readonly flushedCallIds = new Set<string>();

  observeTool(stored: StoredEvent): FoldedToolEvent[] {
    const { event, sequence } = stored;
    const scopeKey = scopeOf(event);
    const callId = nonEmptyText(event.data.toolCallId);
    const isStart = event.type === "tool.execution_start";
    const isComplete = event.type === "tool.execution_complete";

    // A completion for a tool already counted in a previously flushed group (e.g. a `task`
    // launcher interrupted by `subagent.started`) must not create a phantom trailing group.
    if (isComplete && callId && this.flushedCallIds.has(`${scopeKey}\0${callId}`) && !this.pending?.callIds.has(callId)) {
      return [];
    }

    const emitted: FoldedToolEvent[] = [];
    if (this.pending && this.pending.scopeKey !== scopeKey) {
      emitted.push(this.finalize(this.pending));
      this.pending = null;
    }

    const startedAt = typeof event.data.startedAt === "string" && Number.isFinite(Date.parse(event.data.startedAt))
      ? event.data.startedAt : event.timestamp;
    const endedAt = typeof event.data.endedAt === "string" && Number.isFinite(Date.parse(event.data.endedAt))
      ? event.data.endedAt : event.timestamp;
    const toolName = nonEmptyText(event.data.mcpToolName, 128) ?? nonEmptyText(event.data.toolName, 128);
    const model = nonEmptyText(event.data.model, 512);
    const modelName = nonEmptyText(event.data.modelName, 512);
    const agentId = nonEmptyText(event.data.agentId);
    const parentToolCallId = nonEmptyText(event.data.parentToolCallId);
    const usageIn = nonNegInt(event.data.usageInputTokens) ?? 0;
    const usageOut = nonNegInt(event.data.usageOutputTokens) ?? 0;
    const turnIn = nonNegInt(event.data.turnInputTokens) ?? 0;
    const turnOut = nonNegInt(event.data.turnOutputTokens) ?? 0;

    if (!this.pending) {
      this.pending = {
        scopeKey,
        firstSequence: sequence,
        lastSequence: sequence,
        firstEvent: event,
        startedAt,
        endedAt: maxIso(startedAt, endedAt),
        toolCount: 0,
        lastToolDescription: undefined,
        completedCount: 0,
        inputTokens: 0,
        outputTokens: 0,
        turnInputTokens: 0,
        turnOutputTokens: 0,
        ...(toolName ? { lastToolName: toolName } : {}),
        ...(model ? { model } : {}),
        ...(modelName ? { modelName } : {}),
        ...(agentId ? { agentId } : {}),
        ...(parentToolCallId ? { parentToolCallId } : {}),
        callIds: new Set(),
      };
    }

    const group = this.pending;
    group.lastSequence = Math.max(group.lastSequence, sequence);
    group.startedAt = minIso(group.startedAt, startedAt);
    group.endedAt = maxIso(group.endedAt, endedAt);
    if (isStart) {
      group.toolCount++;
      group.lastToolDescription = nonEmptyText(event.data.toolDescription, 240);
      if (toolName) group.lastToolName = toolName;
    } else if (isComplete) {
      group.completedCount++;
    }
    if (callId) group.callIds.add(callId);
    group.inputTokens = Math.min(Number.MAX_SAFE_INTEGER, group.inputTokens + usageIn);
    group.outputTokens = Math.min(Number.MAX_SAFE_INTEGER, group.outputTokens + usageOut);
    if (turnIn > group.turnInputTokens) group.turnInputTokens = turnIn;
    if (turnOut > group.turnOutputTokens) group.turnOutputTokens = turnOut;
    if (!group.model && model) group.model = model;
    if (!group.modelName && modelName) group.modelName = modelName;

    return emitted;
  }

  flush(): FoldedToolEvent | null {
    if (!this.pending) return null;
    const result = this.finalize(this.pending);
    this.pending = null;
    return result;
  }

  private finalize(group: PendingGroup): FoldedToolEvent {
    for (const callId of group.callIds) {
      if (this.flushedCallIds.size >= 4096) this.flushedCallIds.delete(this.flushedCallIds.values().next().value!);
      this.flushedCallIds.add(`${group.scopeKey}\0${callId}`);
    }
    const startMs = Date.parse(group.startedAt);
    const endMs = Date.parse(group.endedAt);
    const durationMs = Number.isFinite(startMs) && Number.isFinite(endMs) ? Math.max(0, endMs - startMs) : 0;
    const data: Record<string, unknown> = {
      startedAt: group.startedAt,
      endedAt: group.endedAt,
      durationMs,
      toolCount: group.toolCount,
      completedCount: group.completedCount,
      ...(group.lastToolName ? { lastToolName: group.lastToolName } : {}),
      ...(group.lastToolDescription ? { lastToolDescription: group.lastToolDescription } : {}),
      ...(group.inputTokens > 0 ? { inputTokens: group.inputTokens } : {}),
      ...(group.outputTokens > 0 ? { outputTokens: group.outputTokens } : {}),
      ...(group.turnInputTokens > 0 ? { turnInputTokens: group.turnInputTokens } : {}),
      ...(group.turnOutputTokens > 0 ? { turnOutputTokens: group.turnOutputTokens } : {}),
      ...(group.model ? { model: group.model } : {}),
      ...(group.modelName ? { modelName: group.modelName } : {}),
      ...(group.agentId ? { agentId: group.agentId } : {}),
      ...(group.parentToolCallId ? { parentToolCallId: group.parentToolCallId } : {}),
    };
    const summary: BridgeEvent = {
      id: `tg:${group.firstEvent.id}`.slice(0, 128),
      sessionId: group.firstEvent.sessionId,
      generation: group.firstEvent.generation,
      type: "tool.group_summary",
      timestamp: group.startedAt,
      data,
    };
    return {
      stored: { sequence: group.firstSequence, event: summary },
      endSequence: group.lastSequence,
    };
  }
}

/** Folds an ordered slice of events when `excludeTools` is requested on SQLite-backed history. */
export function foldExcludedToolEvents(events: readonly StoredEvent[]): FoldedToolEvent[] {
  const folder = new ToolGroupFolder();
  const result: FoldedToolEvent[] = [];
  for (const stored of events) {
    if (isToolExecutionEvent(stored.event)) {
      result.push(...folder.observeTool(stored));
      continue;
    }
    const flushed = folder.flush();
    if (flushed) result.push(flushed);
    result.push({ stored, endSequence: stored.sequence });
  }
  const trailing = folder.flush();
  if (trailing) result.push(trailing);
  return result;
}
