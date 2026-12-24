import { messageText, isUserMessage } from "../../../extensions/copilot/message-content.mjs";
import { isListedSession, isNativeAdapter } from "../../../src/sessions/session-visibility.ts";
export { isNativeAdapter };
import { matchesHistoryAge, weekMs } from "./session-recency.ts";
import { shortId } from "../shared/short-id.ts";
import { resolveModelProvider, resolveModelDisplayName, type ModelProvider } from "./model-identity.ts";
import { currentTurnToolProgress, subagentTurnProgress } from "./tool-groups.ts";
import type {
  Session, Machine, MachineGroup, SessionFilters, SessionIndicatorInput,
  BridgeEvent, TimelineEntry, TimelineItem, ToolView, ConversationItem, Speaker, AgentRecord,
} from "./types.ts";
export type * from "./types.ts";
export type SessionRecord = Session;
export { messageText, isUserMessage, resolveModelProvider, resolveModelDisplayName, currentTurnToolProgress, subagentTurnProgress };
export type { ModelProvider };
export { compareNames, groupSessionProjects, reorderProjectIds, moveProjectId, reorderSessionIds, moveSessionId } from "./project-groups.ts";

export const SESSION_PAGE_SIZE = 100;
export const activityLabels = {
  idle: "Idle", running: "Working", waiting: "Waiting", waiting_input: "Input required",
  waiting_permission: "Approval required", unknown: "Unknown",
};
export const sourceLabels = { extension: "Copilot SDK", claude: "Claude Code", codex: "Codex", tmux: "tmux", herdr: "herdr", process: "Process" };

export function sessionUserLabel(user?: Session["user"]) {
  return user ? user.host && user.host !== "github.com" ? `${user.login} (${user.host})` : user.login : "Not reported";
}

export function needsAttention(session: Session) {
  return session.connected && (Boolean(session.pendingInteractions) || ["waiting_input", "waiting_permission"].includes(session.activity));
}

export function sessionStatus(session: Session) {
  if (session.restarting) return { label: "Restarting", tone: "restarting" };
  if (!session.connected) return { label: "Offline", tone: "offline" };
  if (session.pendingInteractions) return { label: session.activity === "waiting_permission" ? "Approval required" : "Input required", tone: "warn" };
  if (session.unread && (session.lastResponse?.completed || session.manualUnread) && ["idle", "unknown"].includes(session.activity)) {
    return { label: session.lastResponse?.completed ? "Completed (unread)" : "Unread", tone: "unread" };
  }
  if (session.activity === "unknown") return { label: activityLabels.idle, tone: "idle" };
  return { label: activityLabels[session.activity], tone: needsAttention(session) ? "warn" :
    session.activity === "running" ? "active" : session.activity === "waiting" ? "waiting" : "idle" };
}

export function sessionIndicator(session: SessionIndicatorInput) {
  const tone = session.statusTone;
  if (tone === "restarting") return { state: "restarting", label: session.status };
  if (tone === "warn") return { state: "attention", label: session.status };
  if (tone === "unread") return { state: "unread", label: session.status };
  if (session.draftState) return { state: "draft", label: "Draft" };
  if (tone === "active") return { state: "working", label: session.status };
  if (tone === "waiting") return { state: "waiting", label: session.status };
  if (tone === "idle") return { state: "idle", label: session.status };
  if (tone === "offline") return { state: "offline", label: session.status };
  return { state: "unknown", label: session.status };
}

export function summarize(sessions: readonly Session[]) {
  let connected = 0, working = 0, attention = 0, readOnly = 0;
  const machines = new Set<string>();
  for (const session of sessions) {
    if (!session.connected) continue;
    connected++;
    working += Number(session.activity === "running" || session.activity === "waiting");
    attention += Number(needsAttention(session));
    readOnly += Number(!session.capabilities.prompt);
    machines.add(session.machineId);
  }
  return {
    total: sessions.length, connected, working, attention,
    offline: sessions.length - connected, machines: machines.size, readonly: readOnly,
  };
}

const visibleDuringRestart = (session: Session) => session.restarting || isListedSession(session);

export function primarySessions<T extends Session>(sessions: readonly T[]) {
  const rank = { extension: 0, claude: 0, codex: 0, herdr: 1, tmux: 2, process: 3 };
  const primary = new Map<string, { rank: number; sessions: T[] }>();
  const separate: T[] = [];
  for (const session of sessions.filter(visibleDuringRestart)) {
    if (!session.connected || !Number.isSafeInteger(session.pid) || session.pid! <= 0) {
      separate.push(session);
      continue;
    }
    const key = `${session.machineId}\0${session.pid}`;
    const current = primary.get(key);
    if (!current || rank[session.adapter] < current.rank) {
      primary.set(key, { rank: rank[session.adapter], sessions: [session] });
    } else if (rank[session.adapter] === current.rank) {
      // One runtime may host distinct logical sessions; only suppress lower-level observations.
      current.sessions.push(session);
    }
  }
  return [...primary.values()].flatMap((group) => group.sessions).concat(separate);
}

function groupPrimaryMachines(sessions: readonly Session[], registry: readonly Machine[]) {
  const machines = new Map<string, MachineGroup>(registry.map((machine) => [machine.id, { ...machine, sessions: 0, connectedSessions: 0 }]));
  for (const session of sessions) {
    let machine = machines.get(session.machineId);
    if (!machine) {
      machine = { id: session.machineId, sessions: 0, connectedSessions: 0, connected: false };
      machines.set(machine.id, machine);
    }
    machine.sessions++;
    machine.connectedSessions += Number(session.connected);
  }
  return [...machines.values()].sort((left, right) => Number(right.connected) - Number(left.connected) ||
    (left.alias || left.hostname || left.id).localeCompare(right.alias || right.hostname || right.id) || left.id.localeCompare(right.id));
}

export function filterMachines<T extends Machine>(machines: readonly T[], { query = "", status = "all" }: Pick<SessionFilters, "query" | "status"> = {}) {
  if (!["all", "online", "offline"].includes(status)) throw new TypeError("Unsupported machine status filter");
  const term = query.trim().toLowerCase();
  return machines.filter((machine) =>
    (status === "all" || (status === "online" ? machine.connected : !machine.connected)) &&
    (!term || `${machine.alias ?? ""}\0${machine.hostname ?? ""}\0${machine.id}`.toLowerCase().includes(term)));
}

function sessionSearchText(session: Session, hostname = "") {
  return [session.title, session.nativeTitle, ...(session.tags ?? []), session.projectAlias, session.machineName, session.cwd, session.id, session.nativeSessionId, session.machineId, hostname, session.pid, session.adapter].join(" ").toLowerCase();
}

function sessionFilter({ query = "", status = "all", source = "all", machine = "all", tag = "", starredOnly = false, age = "all" }: SessionFilters = {}, searchText: (session: Session) => string = sessionSearchText) {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const token = /^[\w-]{8}$/.test(query.trim()) ? query.trim() : undefined;
  const cutoff = Date.now() - weekMs;
  return (session: Session) => {
    if (!matchesHistoryAge(session, age, cutoff)) return false;
    if (starredOnly && !session.starred) return false;
    if (source !== "all" && session.adapter !== source) return false;
    if (machine !== "all" && session.machineId !== machine) return false;
    if (tag && !session.tags?.includes(tag)) return false;
    if (status === "working" && (!session.connected || !["running", "waiting"].includes(session.activity))) return false;
    if (status === "attention" && !needsAttention(session)) return false;
    if (status === "offline" && session.connected) return false;
    if (!terms.length || token && shortId(session.id) === token) return true;
    const searchable = searchText(session);
    for (let i = 0; i < terms.length; i++) {
      if (!searchable.includes(terms[i]!)) return false;
    }
    return true;
  };
}

export function filterSessions<T extends Session>(sessions: readonly T[], options?: SessionFilters) {
  return sessions.filter(sessionFilter(options))
    .sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

export class SessionInventory<T extends Session = Session> {
  all: { sessions: T[]; counts: ReturnType<typeof summarize> };
  primary: { sessions: T[]; counts: ReturnType<typeof summarize> };
  machineGroups: MachineGroup[];
  onlineMachines: number;
  sessionMachineCount: number;
  machineById: Map<string, MachineGroup>;
  machines: string[];
  private searchText = new Map<Session, string>();
  constructor(sessions: readonly T[] = [], registry: readonly Machine[] = []) {
    const sorted = filterSessions(sessions.filter(visibleDuringRestart));
    const primary = sorted.some(session => !isNativeAdapter(session.adapter))
      ? new Set(primarySessions(sessions)) : undefined;
    const primarySorted = !primary || primary.size === sorted.length ? sorted : sorted.filter(session => primary.has(session));
    this.all = { sessions: sorted, counts: summarize(sorted) };
    this.primary = primarySorted === sorted ? this.all : { sessions: primarySorted, counts: summarize(primarySorted) };
    this.machineGroups = groupPrimaryMachines(primarySorted, registry);
    this.onlineMachines = this.machineGroups.filter((machine) => machine.connected).length;
    this.sessionMachineCount = this.machineGroups.filter((machine) => machine.sessions > 0).length;
    this.machineById = new Map(this.machineGroups.map((machine) => [machine.id, machine]));
    this.machines = [...this.machineById.keys()].sort();
  }

  view(showSecondary = false) { return showSecondary ? this.all : this.primary; }

  filter(options?: SessionFilters, showSecondary = false) {
    return this.view(showSecondary).sessions.filter(sessionFilter(options, session => {
      let text = this.searchText.get(session);
      if (text === undefined) {
        text = sessionSearchText(session, this.machineById.get(session.machineId)?.hostname);
        this.searchText.set(session, text);
      }
      return text;
    }));
  }
}

export function eventCategory(event: Pick<BridgeEvent, "type">) {
  if (event.type === "assistant.message" || event.type === "user.message") return "conversation";
  return "activity";
}

export function findLiteralMatches(text: string, query: string) {
  if (!query) return [];
  const literal = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return Array.from(text.matchAll(new RegExp(literal, "giu")), (match) => ({
    start: match.index, end: match.index + match[0].length,
  }));
}

export function toolFieldFilename(toolCallId: string, field: string) {
  if (typeof toolCallId !== "string" || !toolCallId) throw new TypeError("A tool call ID is required");
  if (!["arguments", "output", "error"].includes(field)) throw new TypeError("Unsupported tool field");
  const id = toolCallId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
  return `erga-${id}-${field}.txt`;
}

export function mergeToolView(tool: ToolView, details?: ToolView): ToolView {
  const merged = { ...tool, ...details };
  if (typeof merged.endedAt === "string") {
    merged.status = merged.success === true ? "Completed"
      : merged.success === false || merged.error || merged.errorPreview ? "Failed" : "Finished";
    const elapsed = Date.parse(merged.endedAt) - Date.parse(merged.startedAt ?? "");
    if (Number.isFinite(elapsed) && elapsed >= 0) merged.durationMs = elapsed;
  }
  return merged;
}

export const USER_MESSAGE_GAP = 12;
const TOOL_TEXT_GAP = 8;

export function conversationGap(item: ConversationItem, previous?: ConversationItem) {
  if (item.isUserMessage) return USER_MESSAGE_GAP;
  if (!(item.tool || item.agentTask || item.replyGroup)) return 0;
  if (previous?.speakerHeader && !previous.runProgress) return TOOL_TEXT_GAP;
  return previous?.tool || previous?.agentTask || previous?.speakerHeader || previous?.replyGroup ? 2 : 0;
}

export function conversationAfter(item: ConversationItem, next?: ConversationItem) {
  if (!(item.tool || item.agentTask || item.replyGroup)) return 0;
  if (!next) return 4;
  if (next.tool || next.agentTask) return 0;
  const continuation = !next.speakerHeader && next.event?.type === "assistant.message" && next.showAssistantHeader === false;
  return continuation ? TOOL_TEXT_GAP : 0;
}

export function messageReadState(entry: TimelineItem, displayedLength: number) {
  const data = entry.event.data;
  if (data.contentTruncated && !entry.messageDetailLoaded) {
    return entry.detailError
      ? { state: "error", message: entry.detailError, retry: true }
      : { state: "loading", message: "Loading full message\u2026", retry: false };
  }
  if (!data.contentTruncated && !data.truncated) return null;
  const total = Number.isSafeInteger(data.fullContentLength) && data.fullContentLength! > displayedLength
    ? ` of ${data.fullContentLength!.toLocaleString()}` : "";
  return { state: "truncated", message: `Message truncated. Loaded ${displayedLength.toLocaleString()}${total} characters.`, retry: false };
}

const senderText = (value: unknown) => typeof value === "string" && value.trim() ? value.slice(0, 512) : undefined;

export function currentModelName(session?: Session | null) {
  const model = session && isNativeAdapter(session.adapter) ? senderText(session.model) : undefined;
  return model ? senderText(session?.modelName) || model : "";
}

export function lifecycleEvent(event: BridgeEvent) {
  const data = event.data ?? {};
  const subject = data.agentId || data.parentToolCallId ? "Subagent" : "Copilot session";
  if (event.type === "bridge.detached" || (event.type === "session.shutdown" && data.shutdownType === "extension_stop")) {
    return { label: "Extension disconnected", detail: "The erga extension stopped or reloaded. Copilot may still be running.", quiet: true };
  }
  switch (event.type) {
    case "permission.requested": return { label: "Permission requested", quiet: true };
    case "permission.completed": return { label: "Permission resolved", quiet: true };
    case "user_input.requested":
    case "elicitation.requested": return { label: "Input requested", quiet: true };
    case "user_input.completed":
    case "elicitation.completed": return { label: "Input resolved", quiet: true };
    case "session.shutdown": {
      const error = data.shutdownType === "error" || Boolean(senderText(data.errorReason));
      return { label: `${subject} ${error ? "ended unexpectedly" : "ended"}`, detail: senderText(data.errorReason), quiet: !error };
    }
    case "session.idle": return { label: data.aborted === true ? "Turn interrupted" : "Turn finished", quiet: true };
    case "session.title_changed": return { label: "Session renamed", detail: senderText(data.title), quiet: true };
    case "session.model_change": return { label: "Model changed", detail: senderText(data.modelName ?? data.newModel ?? data.model), quiet: true };
    case "session.error": return { label: `${subject} error`, detail: senderText(data.message ?? data.errorType), quiet: false };
    default: return undefined;
  }
}

export function messageSpeaker(item: TimelineItem, session?: Session | null, options: { preferModelSpeaker?: boolean } = {}): Speaker {
  if (item.isUserMessage === true) {
    if (publicId(item.event.data.agentId)) {
      return { name: "Prompt", kind: "user", avatar: undefined, agentId: item.event.data.agentId };
    }
    const user = item.event.data.user ?? session?.user;
    const name = senderText(user?.displayName) || senderText(user?.login) ||
      (session?.adapter === "claude" || session?.adapter === "codex" ? "You" : "Unknown user");
    const avatar = user?.host === "github.com" && typeof user.login === "string" &&
      /^[a-z\d](?:[a-z\d-]{0,38})$/i.test(user.login) && session?.user?.login === user.login
      ? `/api/sessions/${encodeURIComponent(session.id)}/avatar?login=${encodeURIComponent(user.login)}` : undefined;
    return { name, kind: "user", avatar, agentId: item.event.data.agentId };
  }
  const source = item.agentTask ? item.launchTool : item;
  const data = source?.event.data ?? {};
  const owner = source?.ownerAgent;
  const model = owner ? senderText(data.model) ?? senderText(owner.model) : senderText(data.model) ?? senderText(item.speakerModel);
  const explicitModelName = senderText(data.modelName);
  const resolvedName = resolveModelDisplayName(model, explicitModelName, session?.models);
  const sessionModelName = model && senderText(session?.model) === model ? senderText(session?.modelName) : undefined;
  const modelName = explicitModelName ? resolvedName
    : resolvedName && resolvedName !== model ? resolvedName
    : sessionModelName ?? resolvedName;
  const fallback = session?.adapter === "claude" || session?.adapter === "codex" ? sourceLabels[session.adapter] : "Copilot";
  const provider = resolveModelProvider(model, modelName ?? fallback);
  const name = owner ? (options.preferModelSpeaker && modelName ? modelName : owner.label) : modelName || fallback;
  return {
    name,
    kind: "copilot",
    avatar: undefined,
    agentId: data.agentId,
    ...(model ? { model } : {}),
    ...(modelName ? { modelName } : {}),
    provider,
  };
}

export function assistantSpeakerHeader(item: TimelineItem, session?: Session | null, options: { preferModelSpeaker?: boolean } = {}): TimelineItem {
  const speaker = messageSpeaker(item.isUserMessage ? { ...item, isUserMessage: false, speakerModel: session?.model } : item, session, options);
  return { key: `speaker:${item.key}`, revision: `${item.revision}:${JSON.stringify(speaker)}`,
    sequence: item.sequence, event: item.event, speaker, speakerHeader: true };
}

export function presentTimeline(items: readonly TimelineItem[], session?: Session | null, options: { preferModelSpeaker?: boolean } = {}): TimelineItem[] {
  const rows: TimelineItem[] = [];
  let header: TimelineItem | undefined;
  for (const item of items) {
    if (item.showAssistantHeader && (item.tool || item.agentTask || item.replyGroup)) {
      header = assistantSpeakerHeader(item, session, options);
      rows.push(header);
    }
    if (item.replyGroup) { rows.push(item); continue; }
    if (item.event.type === "user.message" || (item.event.type === "assistant.message" && item.showAssistantHeader)) {
      const speaker = messageSpeaker(item, session, options);
      header = { ...item, speaker, revision: `${item.revision}:${JSON.stringify(speaker)}` };
      rows.push(header);
    } else rows.push(item);
    if (header && !header.messageLoading && ["user.message", "assistant.message"].includes(item.event.type)) {
      const readState = messageReadState(item, (item.messageText ?? messageText(item.event.data)).length);
      if (readState?.state === "loading") {
        header.messageLoading = readState.message;
        header.revision += ":message-loading";
      }
    }
  }
  return rows;
}

export function attachRunProgress(items: TimelineItem[], progress: Omit<NonNullable<TimelineItem["runProgress"]>, "ownerKey">, fallbackHeader: () => TimelineItem, agentId?: string, afterSequence = -1) {
  let owner = items.findLast(item => item.isUserMessage || item.speakerHeader || item.event.type === "assistant.message");
  const ownerId = owner?.speaker ? owner.speaker.agentId : owner?.ownerAgent?.id ?? owner?.event.data.agentId;
  if (!owner || owner.isUserMessage || owner.sequence <= afterSequence || ownerId !== agentId) {
    owner = fallbackHeader();
    items.push(owner);
  }
  const tail = items[items.length - 1];
  const runProgress = { ...progress, ownerKey: owner.key };
  items[items.length - 1] = { ...tail, runProgress, revision: `${tail.revision}:run:${JSON.stringify(runProgress)}` };
  return owner.key;
}

const agentLifecycle = new Set(["subagent.started", "subagent.completed", "subagent.failed"]);
const agentMetadataFields = [
  ["name", "agentName"], ["displayName", "agentDisplayName"], ["description", "agentDescription"],
  ["parentId", "parentId"], ["model", "model"], ["agentType", "agentType"], ["executionMode", "executionMode"],
  ["contextTier", "contextTier"], ["reasoningEffort", "reasoningEffort"], ["toolCallId", "toolCallId"],
] as const;
const agentBooleanFields = ["multiTurn", "resumable"] as const;
const publicId = (value: unknown) => typeof value === "string" && value.trim().length > 0 && value.length <= 256 ? value : undefined;
const agentScope = (event: BridgeEvent, merge = false) => JSON.stringify([event.sessionId, merge ? null : event.generation]);
const agentKey = (event: BridgeEvent, merge = false) => JSON.stringify([
  agentScope(event, merge),
  publicId(event.data.agentId) ? ["agent", event.data.agentId]
    : agentLifecycle.has(event.type) && publicId(event.data.toolCallId) ? ["launch", event.data.toolCallId] : null,
]);

export class AgentDirectory {
  private reads = new WeakMap<BridgeEvent, {
    key: string; merge: boolean; sequence: number; version: number; fields: AgentRecord["fields"];
    name?: string; activeToolCallId?: string;
  }>();
  limit: number;
  version: number;
  records: Map<string, AgentRecord>;
  launches: Map<string, AgentRecord[]>;
  launchIds: Set<string>;
  constructor(limit = 4096) { this.limit = limit; this.version = 0; this.records = new Map(); this.launches = new Map(); this.launchIds = new Set(); }
  clear() { this.records.clear(); this.launches.clear(); this.launchIds.clear(); this.reads = new WeakMap(); }
  observe(entries: readonly TimelineEntry[], merge = false) {
    let changed = false;
    let previous: AgentRecord | undefined;
    for (const { event, sequence } of entries) {
      const data = event.data;
      const lifecycle = agentLifecycle.has(event.type);
      const id = publicId(data.agentId);
      if (!id && !(lifecycle && publicId(data.toolCallId))) continue;
      // The live tail and reading window replay the same immutable events.
      const read = this.reads.get(event);
      const key = read?.merge === merge ? read.key : agentKey(event, merge);
      let record = this.records.get(key);
      if (!record) {
        record = { key, scope: agentScope(event, merge), id, state: "Unknown", label: "Subagent", version: 0, fields: {}, stateSequence: -1 };
        this.records.set(key, record);
      } else if (record !== previous) {
        this.records.delete(key);
        this.records.set(key, record);
      }
      previous = record;
      // Sequence guards only advance. A display name or repeated tool name can hide
      // changes to the underlying name or call ID from the visible version.
      if (read?.merge === merge && read.sequence === sequence && read.fields === record.fields) {
        // An immutable lifecycle row already applied to this record cannot fill new
        // gaps after a newer lifecycle. Eviction creates a fresh set of field clocks.
        if (lifecycle && sequence < record.stateSequence) continue;
        if (read.version === record.version &&
            (lifecycle || read.name === record.name && read.activeToolCallId === record.activeToolCallId)) continue;
      }
      const before = record.signature;
      for (const [field, source] of agentMetadataFields) {
        if (field === "toolCallId" && !lifecycle) continue;
        const value = data[source];
        if (typeof value === "string" && value && sequence >= (record.fields[field] ?? -1)) {
          const identifier = field === "parentId" || field === "toolCallId";
          if (identifier && !publicId(value)) continue;
          record[field] = identifier ? value : value.slice(0, field === "description" ? 4096 : 512);
          record.fields[field] = sequence;
        }
      }
      for (const field of agentBooleanFields) {
        if (typeof data[field] === "boolean" && sequence >= (record.fields[field] ?? -1)) {
          record[field] = data[field];
          record.fields[field] = sequence;
        }
      }
      if (event.type === "subagent.started" && sequence >= (record.startSequence ?? -1)) {
        record.startedAt = event.timestamp;
        record.startSequence = sequence;
      }
      if (lifecycle && sequence >= record.stateSequence) {
        record.state = event.type === "subagent.started" ? "Working" : event.type === "subagent.failed" ? "Failed" : data.cancelled === true ? "Cancelled" : "Completed";
        record.stateSequence = sequence;
        if (event.type === "subagent.started") {
          delete record.endedAt; delete record.durationMs; delete record.error;
        } else {
          record.endedAt = event.timestamp;
          delete record.activeToolCallId;
        }
        if (typeof data.durationMs === "number" && Number.isFinite(data.durationMs) && data.durationMs >= 0) record.durationMs = data.durationMs;
        if (typeof data.error === "string") record.error = data.error.slice(0, 4096);
      }
      if (id) {
        if (event.type === "tool.execution_start" && sequence >= (record.activitySequence ?? -1)) {
          const toolName = senderText(data.toolName) ?? senderText(data.mcpToolName);
          if (toolName) {
            record.currentActivity = toolName;
            record.activitySequence = sequence;
            record.activeToolCallId = publicId(data.toolCallId);
          }
        } else if (event.type === "tool.execution_complete" && sequence >= (record.activitySequence ?? -1)) {
          const callId = publicId(data.toolCallId);
          if (callId && record.activeToolCallId === callId) {
            delete record.activeToolCallId;
            delete record.currentActivity;
            record.activitySequence = sequence;
          } else if (callId && !record.activeToolCallId) {
            record.activitySequence = sequence;
          }
        } else if (event.type === "assistant.message" && !["analysis", "thinking", "reasoning"].includes(data.phase ?? "") && sequence >= (record.activitySequence ?? -1)) {
          const firstLine = messageText(data).split(/\r?\n/).map(line => line.trim()).find(Boolean)?.slice(0, 120);
          if (firstLine) {
            record.currentActivity = firstLine;
            record.activitySequence = sequence;
            delete record.activeToolCallId;
          }
        }
      }
      record.label = record.displayName || record.name || (record.id ? `Subagent ${record.id.slice(0, 8)}` : "Subagent");
      record.signature = JSON.stringify([record.label, record.description, record.state, record.parentId, record.toolCallId, record.model, record.agentType, record.executionMode, record.contextTier, record.reasoningEffort, record.multiTurn, record.resumable, record.startedAt, record.endedAt, record.durationMs, record.error, record.currentActivity]);
      if (record.signature !== before) { record.version = ++this.version; changed = true; }
      this.reads.set(event, { key: record.key, merge, sequence, version: record.version, fields: record.fields,
        name: record.name, activeToolCallId: record.activeToolCallId });
      while (this.records.size > this.limit) { this.records.delete(this.records.keys().next().value!); changed = true; }
    }
    if (changed) {
      this.launches.clear();
      this.launchIds.clear();
      for (const record of this.records.values()) {
        if (!record.toolCallId) continue;
        this.launchIds.add(record.toolCallId);
        const key = JSON.stringify([record.scope, record.toolCallId]);
        const entries = this.launches.get(key) ?? [];
        entries.push(record);
        this.launches.set(key, entries);
      }
    }
    return changed;
  }
  private lookup(event: BridgeEvent, merge: boolean) {
    const read = this.reads.get(event);
    return this.records.get(read?.merge === merge ? read.key : agentKey(event, merge));
  }
  owner(event: BridgeEvent, merge = false) { return publicId(event.data.agentId) ? this.lookup(event, merge) : undefined; }
  lifecycle(event: BridgeEvent, merge = false) { return this.lookup(event, merge); }
  launchedBy(event: BridgeEvent, merge: boolean, ownerCount?: number) {
    const records = this.launches.get(JSON.stringify([agentScope(event, merge), event.data.toolCallId])) ?? [];
    return records.filter((record) => record.parentId ? record.parentId === event.data.agentId : ownerCount === 1);
  }
}

function isSubagentUserMessage(event: BridgeEvent) {
  if (event.type !== "user.message" || event.data?.isAutopilotContinuation === true) return false;
  const source = event.data?.source;
  return typeof source !== "string" || !source.startsWith("skill-");
}

export function projectTimeline(entries: readonly TimelineEntry[], { mergeConnectionGenerations = false, sessionIdle = false, agents, collapseSubagentChildren = true, defaultOwner, includeAgentUserMessages = false }: {
  mergeConnectionGenerations?: boolean; sessionIdle?: boolean; agents?: AgentDirectory; collapseSubagentChildren?: boolean; defaultOwner?: AgentRecord; includeAgentUserMessages?: boolean;
} = {}): TimelineItem[] {
  const directory = agents ?? new AgentDirectory();
  directory.observe(entries, mergeConnectionGenerations);
  const items: TimelineItem[] = [];
  const tools = new Map<string, TimelineItem>();
  const agentTasks = new Map<string, TimelineItem>();
  for (const entry of entries) {
    const { event } = entry;
    if (event.type === "terminal.snapshot") continue;
    if (event.type.startsWith("subagent.")) {
      const agentTask = agentLifecycle.has(event.type) ? directory.lifecycle(event, mergeConnectionGenerations) : null;
      if (agentTask && !agentTasks.has(agentTask.key)) {
        const item = { ...entry, agentTask, sequences: [entry.sequence], key: `agent:${agentTask.key}`, revision: `${event.id}:agent-${agentTask.version}` };
        agentTasks.set(agentTask.key, item);
        items.push(item);
      } else if (agentTask) agentTasks.get(agentTask.key)!.sequences!.push(entry.sequence);
      continue;
    }
    if (event.type === "assistant.message" && ["analysis", "thinking", "reasoning"].includes(event.data.phase ?? "")) continue;
    if (event.type === "user.message" && !(includeAgentUserMessages ? isSubagentUserMessage(event) : isUserMessage(event))) continue;
    const text = event.type === "assistant.message" || event.type === "user.message" ? messageText(event.data) : undefined;
    if (text !== undefined && !text.trim()) continue;
    const toolEvent = event.type === "tool.execution_start" || event.type === "tool.execution_complete";
    if (!toolEvent || typeof event.data.toolCallId !== "string") {
      const item: TimelineItem = { ...entry, key: `event:${event.id}`, revision: event.id };
      if (text !== undefined) item.messageText = text;
      items.push(item);
      continue;
    }
    const key = `tool:${JSON.stringify([event.sessionId, mergeConnectionGenerations ? null : event.generation, event.data.agentId ?? "", event.data.toolCallId])}`;
    let item = tools.get(key);
    if (!item) {
      item = { ...entry, key, revision: "", start: null, completion: null };
      tools.set(key, item);
      items.push(item);
    }
    if (event.type === "tool.execution_start") item.start = entry;
    else item.completion = entry;
  }
  const projected: TimelineItem[] = items.map((item): TimelineItem => {
    if (!item.key.startsWith("tool:")) return item;
    const start = item.start?.event;
    const completion = item.completion?.event;
    const data = { ...start?.data, ...completion?.data };
    const startedAt = start?.timestamp ?? data.startedAt;
    const endedAt = completion?.timestamp;
    const elapsed = Date.parse(endedAt ?? "") - Date.parse(startedAt ?? "");
    return {
      key: item.key, sequence: item.start?.sequence ?? item.completion!.sequence,
      sequences: [item.start?.sequence, item.completion?.sequence].filter((sequence) => sequence !== undefined),
      event: (start ?? completion)!,
      revision: `${start?.id ?? ""}:${completion?.id ?? ""}`,
      tool: {
        ...data,
        toolName: data.toolName ?? data.mcpToolName ?? "Tool call",
        status: !completion ? "Running" : data.success === true ? "Completed" : data.success === false || data.hasError || data.error || data.errorPreview || data.status === "failed" ? "Failed" : "Finished",
        startedAt, endedAt,
        ...(Number.isFinite(elapsed) && elapsed >= 0 ? { durationMs: elapsed } : {}),
        detailsTruncated: Boolean(start?.data.detailsTruncated || completion?.data.detailsTruncated),
        detailsRedacted: Boolean(start?.data.detailsRedacted || completion?.data.detailsRedacted),
      },
    };
  }).sort((left, right) => left.sequence - right.sequence);
  const ownersByCall = new Map<string, number>();
  for (const item of projected) {
    if (!item.tool?.toolCallId || !directory.launchIds.has(item.tool.toolCallId)) continue;
    const key = JSON.stringify([agentScope(item.event, mergeConnectionGenerations), item.tool.toolCallId]);
    ownersByCall.set(key, (ownersByCall.get(key) ?? 0) + 1);
  }
  const launchTools = new Map<string, TimelineItem>();
  for (const item of projected) {
    if (item.tool) item.toolRevision = item.revision;
    item.ownerAgent = item.agentTask ? undefined : directory.owner(item.event, mergeConnectionGenerations) ?? defaultOwner;
    if (item.ownerAgent) item.revision += `:agent-${item.ownerAgent.version}`;
    if (item.tool?.toolCallId && directory.launchIds.has(item.tool.toolCallId)) {
      const key = JSON.stringify([agentScope(item.event, mergeConnectionGenerations), item.tool.toolCallId]);
      item.spawnedAgents = directory.launchedBy(item.event, mergeConnectionGenerations, ownersByCall.get(key));
      for (const agent of item.spawnedAgents) launchTools.set(agent.key, item);
    }
  }
  for (const item of projected) {
    if (!item.agentTask) continue;
    item.launchTool = launchTools.get(item.agentTask.key);
  }
  type TurnGroup = { agentId?: string; owner?: AgentRecord; prompt?: string; lastMessage: number; lastWork: number; completed: boolean; idle?: boolean };
  const groups: TurnGroup[] = [];
  const memberships: TurnGroup[] = [];
  const currentGroups = new Map<string | undefined, TurnGroup>();
  for (let index = 0; index < projected.length; index++) {
    const item = projected[index], event = item.event;
    // Every retained user message passed the root-user filter above.
    if (event.type === "user.message") {
      for (const group of currentGroups.values()) if (!group.agentId) group.completed = true;
      currentGroups.clear();
    }
    let group = currentGroups.get(event.data.agentId);
    if (!group) {
      group = { agentId: event.data.agentId, owner: item.ownerAgent ?? item.agentTask, lastMessage: -1, lastWork: -1, completed: false };
      currentGroups.set(event.data.agentId, group);
      groups.push(group);
    }
    if (event.type === "user.message") group.prompt = item.key;
    if (item.tool || event.type === "tool.group_summary") group.lastWork = index;
    if (event.type === "session.idle") {
      if (event.data.agentId) group.completed = true;
      else if (!event.data.parentToolCallId) {
        group.completed = true;
        group.idle = true;
        if (event.data.aborted) group.prompt = undefined;
        currentGroups.delete(event.data.agentId);
      }
    }
    if (event.type === "assistant.message") { group.lastMessage = index; memberships[index] = group; }
  }
  for (const group of groups) {
    if ((!group.agentId && sessionIdle) || ["Completed", "Failed", "Cancelled"].includes(group.owner?.state ?? "")) group.completed = true;
  }
  const collapsedAgentKeys = new Set<string>();
  const collapsedLaunchCalls = new Set<string>();
  if (collapseSubagentChildren) {
    for (const item of projected) {
      if (!item.agentTask) continue;
      collapsedAgentKeys.add(item.agentTask.key);
      if (item.agentTask.toolCallId) {
        collapsedLaunchCalls.add(JSON.stringify([item.agentTask.scope, item.agentTask.toolCallId]));
      }
    }
  }
  const isCollapsedChild = (item: TimelineItem) => {
    if (!collapseSubagentChildren || item.agentTask) return false;
    if (item.ownerAgent && collapsedAgentKeys.has(item.ownerAgent.key)) return true;
    const parentCallId = !publicId(item.event.data.agentId) ? publicId(item.event.data.parentToolCallId) : undefined;
    return Boolean(parentCallId && collapsedLaunchCalls.has(JSON.stringify([agentScope(item.event, mergeConnectionGenerations), parentCallId])));
  };
  let previousSpeaker: string | undefined, hasSpeaker = false;
  const result: TimelineItem[] = [];
  for (let index = 0; index < projected.length; index++) {
    const item = projected[index];
    if (isCollapsedChild(item)) continue;
    const event = item.event;
    if (event.type === "user.message") {
      hasSpeaker = false;
      item.isUserMessage = true;
      result.push(item);
      continue;
    }
    if (event.type === "tool.group_summary") continue;
    const activity = event.type === "assistant.activity" && event.data.activity;
    const work = activity || item.tool || item.agentTask || event.type === "assistant.message";
    if (work) {
      const source = item.agentTask ? item.launchTool : item;
      const ownerId = source?.event.data.agentId ?? source?.ownerAgent?.id;
      const explicitModel = senderText(source?.event.data.model);
      let speakerModel = explicitModel;
      let speaker: string;
      if (ownerId) {
        speaker = `agent:${ownerId}`;
      } else if (explicitModel) {
        speaker = `root:${explicitModel}`;
      } else if (hasSpeaker && previousSpeaker?.startsWith("root:")) {
        speaker = previousSpeaker;
        speakerModel = previousSpeaker.slice("root:".length) || undefined;
      } else {
        for (let lookahead = index + 1; lookahead < projected.length; lookahead++) {
          const candidate = projected[lookahead];
          if (isCollapsedChild(candidate)) continue;
          if (candidate.event.type === "user.message") break;
          if (!(candidate.tool || candidate.agentTask || candidate.event.type === "assistant.message")) continue;
          const candidateSource = candidate.agentTask ? candidate.launchTool : candidate;
          if (candidateSource?.event.data.agentId ?? candidateSource?.ownerAgent?.id) continue;
          const nextModel = senderText(candidateSource?.event.data.model);
          if (nextModel) { speakerModel = nextModel; break; }
        }
        speaker = `root:${speakerModel ?? ""}`;
      }
      const showAssistantHeader = !hasSpeaker || previousSpeaker !== speaker;
      previousSpeaker = speaker;
      hasSpeaker = true;
      if (activity) {
        item.key = `work:event:${activity.answerId}`;
        item.replyGroup = { expanded: false, failed: activity.failed,
          durationMs: Date.parse(activity.endedAt) - Date.parse(activity.startedAt) };
        item.revision = JSON.stringify([event.id, item.replyGroup]);
      }
      if (activity || item.tool || item.agentTask) {
        result.push({ ...item, showAssistantHeader, ...(speakerModel && !explicitModel ? { speakerModel } : {}) });
        continue;
      }
      const group = memberships[index]!;
      const explicit = event.data.phase ?? "";
      const final = ["final", "final_answer", "response"].includes(explicit);
      item.messagePhase = final ? "response"
        : ["commentary", "progress"].includes(explicit) ? "progress"
        : group.lastMessage === index && group.completed && group.lastWork < index ? "response" : "progress";
      // A queued prompt can end a display group before the previous reply finishes.
      if (item.messagePhase === "response" && (final || group.idle || sessionIdle) &&
          group.prompt && !event.data.parentToolCallId) item.replyTo = group.prompt;
      item.showAssistantHeader = showAssistantHeader;
      if (speakerModel && !explicitModel) item.speakerModel = speakerModel;
      item.revision = `${item.revision}:${showAssistantHeader}`;
      result.push(item);
      continue;
    }
    if (!lifecycleEvent(event)?.quiet) result.push(item);
  }
  return result;
}

export function projectSubagentTimeline(
  entries: readonly TimelineEntry[],
  agent: Pick<AgentRecord, "id" | "toolCallId">,
  options: { mergeConnectionGenerations?: boolean; sessionIdle?: boolean; agents?: AgentDirectory } = {},
): TimelineItem[] {
  const agentId = publicId(agent.id);
  const toolCallId = publicId(agent.toolCallId);
  if (!agentId && !toolCallId) return [];
  const filtered = entries.filter(({ event }) => {
    const eventAgentId = publicId(event.data.agentId);
    if (event.type.startsWith("subagent.")) {
      return Boolean(agentId) && publicId(event.data.parentId) === agentId && eventAgentId !== agentId;
    }
    if (agentId && eventAgentId === agentId) return true;
    return !eventAgentId && Boolean(toolCallId) && publicId(event.data.parentToolCallId) === toolCallId;
  });
  let defaultOwner: AgentRecord | undefined;
  if (options.agents) {
    for (const record of options.agents.records.values()) {
      if ((agentId && record.id === agentId) || (!agentId && toolCallId && record.toolCallId === toolCallId)) {
        defaultOwner = record;
        break;
      }
    }
  }
  return projectTimeline(filtered, { ...options, collapseSubagentChildren: false, defaultOwner, includeAgentUserMessages: true });
}

const ignoredTurnEvents = new Set(["terminal.snapshot", "session.title_changed", "session.model_change", "session.start"]);

export function activeTurnStart(entries: readonly TimelineEntry[]): { startedAt: string; clippedStart?: true } | undefined {
  let earliestWorkTimestamp: string | undefined;
  for (let index = entries.length - 1; index >= 0; index--) {
    const { event } = entries[index];
    if (ignoredTurnEvents.has(event.type)) continue;
    if (event.type === "subagent.started") {
      if (!publicId(event.data.parentId) && event.timestamp) earliestWorkTimestamp = event.timestamp;
      continue;
    }
    if (publicId(event.data.agentId) || publicId(event.data.parentToolCallId)) continue;
    if (event.type === "user.message") {
      if (isUserMessage(event) && event.timestamp) return { startedAt: event.timestamp };
      continue;
    }
    if (event.type === "session.idle") break;
    if (event.type === "assistant.message" || event.type === "tool.execution_start" || event.type === "tool.execution_complete") {
      if (event.timestamp) earliestWorkTimestamp = event.timestamp;
    } else if (event.type === "tool.group_summary") {
      const ts = typeof event.data.startedAt === "string" && event.data.startedAt ? event.data.startedAt : event.timestamp;
      if (ts) earliestWorkTimestamp = ts;
    }
  }
  return earliestWorkTimestamp ? { startedAt: earliestWorkTimestamp, clippedStart: true } : undefined;
}

export function readablePath(path: string) {
  return path.replace(/\\/g, "/").replace(/\/$/, "").split("/").filter(Boolean).slice(-2).join("/") || path || "No workspace";
}

export function cleanText(value: unknown, secret = "") {
  let result = (typeof value === "string" ? value : JSON.stringify(value) ?? "")
    .replace(/\x1b\][\s\S]*?(?:\x07|\x1b\\|$)/g, "")
    .replace(/\x1b[P^_][\s\S]*?(?:\x1b\\|$)/g, "")
    .replace(/(?:\x1b\[|\u009b)[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b[@-_]/g, "")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "");
  if (secret) {
    for (const token of new Set([secret, encodeURIComponent(secret), JSON.stringify(secret).slice(1, -1)])) result = result.split(token).join("[redacted]");
  }
  return result;
}
