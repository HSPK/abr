import { isUserMessage } from "../../../extensions/copilot/message-content.mjs";
import type { AgentRecord, TimelineEntry, TimelineItem, TurnProgress, UserMessageItem } from "./types.ts";

const publicId = (value: unknown) => typeof value === "string" && value.trim().length > 0 && value.length <= 256 ? value : undefined;

const nonNegInt = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

const actions = new Map<string, [string, string, string]>([
  ["bash", ["Run shell command", "command", "commands"]], ["powershell", ["Run PowerShell command", "command", "commands"]],
  ["view", ["View file", "file read", "file reads"]], ["edit", ["Edit file", "edit", "edits"]],
  ["create", ["Create file", "file creation", "file creations"]], ["apply_patch", ["Apply patch", "patch", "patches"]],
  ["rg", ["Search files", "search", "searches"]], ["grep", ["Search files", "search", "searches"]],
  ["glob", ["Find files", "search", "searches"]], ["web_search", ["Search the web", "search", "searches"]],
  ["web_fetch", ["Read webpage", "web request", "web requests"]],
]);

const toolKey = (name: unknown) => typeof name === "string" ? name.trim().replace(/^functions\./, "") : "";

export function toolActivityLabel(description: unknown, name: unknown) {
  const tool = toolKey(name), action = actions.get(tool);
  const fallback = action?.[0] ?? (tool || "Tool call");
  if (action?.[1] === "search") return fallback;
  const label = typeof description === "string" ? description.trim().replace(/\s+/g, " ") : "";
  if (tool === "view" || tool === "edit" || tool === "create") {
    // Older daemons recorded the SDK's generated sentence rather than a basename.
    const target = /^(?:view|read|edit|create|write)\s+(?:(?:the\s+)?file\s+(?:at\s+)?)?(.+)$/i.exec(label)?.[1];
    if (target && /[/\\]/.test(target)) {
      const leaf = target.replace(/[.'`"]+$/, "").split(/[/\\]/).at(-1)?.trim();
      return leaf && leaf.length <= 72 && !/[?!#|<>]/.test(leaf) && !target.includes("://")
        ? `${fallback.split(" ")[0]} ${leaf}` : fallback;
    }
  }
  const short = label.length <= 72 ? label : label.split(/[,;:]|\s+(?:and|then|to verify)\s+/i, 1)[0].trim();
  return short && short.length <= 72 && !/[/\\|`{}]|(?:&&|\$\()/.test(short) ? short : fallback;
}

function finishedLabel(items: readonly TimelineItem[], start: number, end: number) {
  const counts = new Map<string, { count: number; plural: string }>();
  for (let i = start; i < end; i++) {
    const action = actions.get(toolKey(items[i].tool!.toolName));
    const noun = action?.[1] ?? "action", previous = counts.get(noun);
    if (previous) previous.count++;
    else counts.set(noun, { count: 1, plural: action?.[2] ?? "actions" });
  }
  const parts: string[] = [];
  let rest = 0;
  for (const [noun, { count, plural }] of counts) {
    if (parts.length === 2) rest += count;
    else parts.push(`${count} ${count === 1 ? noun : plural}`);
  }
  if (rest) parts.push(`+${rest} more`);
  return parts.join(" · ");
}

// Fold only a complete prompt-to-answer span. Unlabelled prose can be part of the
// answer, and independent agent rows and errors must remain reachable.
export function groupReplyActivity(items: readonly TimelineItem[], open: Set<string>, revealKey?: string, preceding?: UserMessageItem) {
  const rows: TimelineItem[] = [];
  // The user index can already cover a prompt outside the first event page.
  let start = preceding?.timestamp ? 0 : -1, failed = 0, commentary = false;
  for (const item of items) {
    const { event } = item;
    if (item.isUserMessage) {
      start = rows.length + 1;
      failed = 0;
      commentary = false;
    } else if (start >= 0) {
      const prompt = start ? rows[start - 1] : undefined;
      const origin = prompt?.event ?? preceding!;
      const first = rows[start];
      if (event.sessionId !== origin.sessionId || event.generation !== origin.generation ||
          event.data.agentId || event.data.parentToolCallId || item.agentTask || first && item.showAssistantHeader) {
        start = -1;
      } else if (item.replyGroup && first) {
        // Prepending older work should extend the same disclosure, not produce
        // a second tool list above the deferred tail.
        rows.length = start;
        rows.push({ ...item, showAssistantHeader: true, revision: `${item.revision}:prefix:${failed}`,
          replyGroup: { ...item.replyGroup, failed: item.replyGroup.failed + failed } });
        start = -1;
        continue;
      } else if (first && (prompt ? item.replyTo === prompt.key : item.messagePhase === "response")) {
        const key = `work:${item.key}`;
        const members = rows.splice(start);
        if (revealKey && members.some(row => row.key === revealKey)) open.add(key);
        const expanded = open.has(key);
        const replyGroup = { expanded, failed, durationMs: Date.parse(event.timestamp) - Date.parse(origin.timestamp ?? "") };
        rows.push({ key, revision: JSON.stringify([first.revision, replyGroup]), replyGroup,
          sequence: first.sequence, event: first.event, speakerModel: first.speakerModel, showAssistantHeader: true,
          sequences: expanded ? undefined : members.flatMap(row => row.sequences ?? [row.sequence]) });
        if (expanded) {
          // A tools-only turn needs just one disclosure. Mixed turns restore
          // their original tool batches between progress messages.
          for (const row of members) {
            if (row === first || !commentary) rows.push({ ...row, showAssistantHeader: false,
              toolGroupMember: !commentary, revision: `${row.revision}:work-member:${commentary}` });
            else rows.push(row);
          }
        }
        start = -1;
      } else if (item.tool && item.tool.status !== "Running") {
        if (item.tool.status === "Failed") failed++;
      } else if (event.type === "assistant.message" && ["commentary", "progress"].includes(event.data.phase ?? "")) {
        commentary = true;
      } else start = -1;
    }
    rows.push(item);
  }
  return rows;
}

// Project disclosure and members as separate virtual rows: expanding even a very large burst
// must not mount all its buttons or request any tool payloads.
export function groupToolActivities(items: readonly TimelineItem[], open?: ReadonlySet<string>, priorWindow?: readonly TimelineItem[]) {
  const rows: TimelineItem[] = [];
  // A sliding historical window can drop the disclosure's first call or cut off its
  // last completion. Neither is a live phase change: keep an expanded overlapping batch.
  const priorMembers = new Map<string, string>();
  if (priorWindow && open?.size) {
    for (let i = 0; i < priorWindow.length; i++) {
      const { key, toolGroup } = priorWindow[i];
      if (!toolGroup?.expanded || !open.has(key)) continue;
      for (let j = 0; j < toolGroup.count; j++) priorMembers.set(priorWindow[++i].key, key);
    }
  }
  const retained = new Set<string>();
  for (let i = 0; i < items.length;) {
    const first = items[i++];
    if (!first.tool || first.agentTask || first.toolGroupMember) { rows.push(first); continue; }
    const start = i - 1;
    let failed = Number(first.tool.status === "Failed");
    let running = first.tool.status === "Running";
    while (i < items.length) {
      const next = items[i];
      if (!next.tool || next.agentTask || next.event.sessionId !== first.event.sessionId ||
          next.event.generation !== first.event.generation || next.event.data.agentId !== first.event.data.agentId ||
          next.event.data.parentToolCallId !== first.event.data.parentToolCallId) break;
      running ||= next.tool.status === "Running";
      if (next.tool.status === "Failed") failed++;
      i++;
    }
    const count = i - start;
    if (count === 1) { rows.push(first); continue; }
    const prefix = running ? "running-group:" : "group:";
    let key = prefix + first.key;
    if (open?.size) for (let j = start; j < i; j++) {
      const member = items[j].key, previous = priorMembers.get(member);
      if (previous && !retained.has(previous)) { key = previous; break; }
      if (open.has(prefix + member) && !retained.has(prefix + member)) { key = prefix + member; break; }
    }
    const expanded = !!open?.has(key);
    if (expanded) retained.add(key);
    const latest = items[i - 1].tool!;
    const toolGroup = { label: running ? toolActivityLabel(latest.toolDescription, latest.toolName)
      : finishedLabel(items, start, i), expanded, running, count, failed };
    const runProgress = expanded ? undefined : items[i - 1].runProgress;
    rows.push({ ...first, key, revision: JSON.stringify([toolGroup, runProgress]), toolGroup, runProgress,
      sequences: expanded ? undefined : items.slice(start, i).flatMap(item => item.sequences ?? [item.sequence]) });
    if (expanded) for (let j = start; j < i; j++) {
      const item = items[j];
      rows.push({ ...item, toolGroupMember: true, revision: `${item.revision}:group-member` });
    }
  }
  return rows;
}

function accumulateProgress(entries: readonly TimelineEntry[], startIndex: number, knownStart = true): TurnProgress | undefined {
  let input: number | undefined = knownStart ? 0 : undefined;
  let output: number | undefined = knownStart ? 0 : undefined;
  const advance = (previous: number | undefined, cumulative: unknown, delta: unknown) => {
    const total = nonNegInt(cumulative);
    if (total !== undefined) return Math.max(previous ?? 0, total);
    return previous === undefined ? undefined : Math.min(Number.MAX_SAFE_INTEGER, previous + (nonNegInt(delta) ?? 0));
  };
  for (let index = startIndex; index < entries.length; index++) {
    const { event } = entries[index];
    const data = event.data, start = event.type === "tool.execution_start", group = event.type === "tool.group_summary";
    input = advance(input, data.turnInputTokens, start ? data.usageInputTokens : group ? data.inputTokens : undefined);
    output = advance(output, data.turnOutputTokens, start ? data.usageOutputTokens : group ? data.outputTokens : undefined);
  }
  return input || output ? { ...(input ? { inputTokens: input } : {}), ...(output ? { outputTokens: output } : {}) } : undefined;
}

export function replyUsage(turn: { startedAt: string; clippedStart?: true; progress?: TurnProgress },
  live?: TurnProgress & { startedAt: string; reportedAt: string }): TurnProgress | undefined {
  const start = Date.parse(turn.startedAt), history = turn.progress;
  if (!live || (turn.clippedStart ? Date.parse(live.startedAt) > start : Date.parse(live.startedAt) !== start) ||
      Date.parse(live.reportedAt) < start) return history;
  // Both sources describe the same reply; an older/partial observation must not replace a larger total.
  return { inputTokens: Math.max(live.inputTokens ?? 0, history?.inputTokens ?? 0),
    outputTokens: Math.max(live.outputTokens ?? 0, history?.outputTokens ?? 0) };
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
  return accumulateProgress(rootEntries, startIndex, startIndex > 0);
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
