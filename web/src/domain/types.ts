import type { Session as ProtocolSession, Machine as ProtocolMachine } from "../../../src/protocol.ts";
import type { ModelProvider } from "./model-identity.ts";
import type { SessionAge } from "./session-recency.ts";
export type { ModelProvider };

export type Session = ProtocolSession & {
  restarting?: boolean;
  nativeTitle?: string;
  tags?: string[];
  machineName?: string;
  projectAlias?: string;
  annotationRevision?: number;
  unread?: boolean;
  manualUnread?: boolean;
  starred?: boolean;
};
export type Machine = ProtocolMachine & { alias?: string };
export type MachineGroup = Machine & { sessions: number; connectedSessions: number };
export interface SessionFilters {
  age?: SessionAge;
  starredOnly?: boolean;
  query?: string;
  status?: string;
  source?: string;
  machine?: string;
  tag?: string;
}
export interface SessionIndicatorInput {
  draftState?: string;
  statusTone: string;
  status: string;
}
export interface ProjectSession { id?: string; cwd: string; machineId: string; machineName?: string; projectAlias?: string; starred?: boolean }
export interface ProjectGroup<T extends ProjectSession> {
  id: string;
  path: string;
  label: string;
  machine: string | undefined;
  machineId: string;
  sessions: T[];
}

export interface EventData extends Record<string, unknown> {
  activity?: { through: number; count: number; answerId: string; failed: number; startedAt: string; endedAt: string };
  agentId?: string;
  agentName?: string;
  agentDisplayName?: string;
  agentDescription?: string;
  parentId?: string;
  parentToolCallId?: string;
  toolCallId?: string;
  toolName?: string;
  toolDescription?: string;
  mcpToolName?: string;
  model?: string;
  modelName?: string;
  newModel?: string;
  agentType?: string;
  executionMode?: string;
  contextTier?: string;
  reasoningEffort?: string;
  phase?: string;
  startedAt?: string;
  endedAt?: string;
  durationMs?: number;
  success?: boolean;
  error?: string;
  errorPreview?: string;
  output?: string;
  outputPreview?: string;
  arguments?: string;
  argumentsPreview?: string;
  hasError?: boolean;
  status?: string;
  contentTruncated?: boolean;
  imageNotice?: string;
  contentOffset?: number;
  nextContentOffset?: number;
  previousContentOffset?: number;
  fullContentLength?: number;
  truncated?: boolean;
  detailsCaptured?: boolean;
  detailsTruncated?: boolean;
  detailsRedacted?: boolean;
  toolCount?: number;
  completedCount?: number;
  lastToolName?: string;
  inputTokens?: number;
  outputTokens?: number;
  usageInputTokens?: number;
  usageOutputTokens?: number;
  turnInputTokens?: number;
  turnOutputTokens?: number;
  user?: Session["user"];
}
export interface BridgeEvent {
  id: string;
  sessionId: string;
  generation: string;
  type: string;
  timestamp: string;
  data: EventData;
}
export interface TimelineEntry {
  sequence: number;
  event: BridgeEvent;
}
export interface Speaker {
  name: string;
  kind: "user" | "copilot";
  avatar?: string;
  agentId?: string;
  model?: string;
  modelName?: string;
  provider?: ModelProvider;
}
export interface AgentRecord {
  key: string;
  scope: string;
  id?: string;
  state: string;
  version: number;
  fields: Record<string, number>;
  stateSequence: number;
  startSequence?: number;
  signature?: string;
  label: string;
  name?: string;
  displayName?: string;
  description?: string;
  parentId?: string;
  toolCallId?: string;
  model?: string;
  agentType?: string;
  executionMode?: string;
  contextTier?: string;
  reasoningEffort?: string;
  multiTurn?: boolean;
  resumable?: boolean;
  startedAt?: string;
  endedAt?: string;
  durationMs?: number;
  error?: string;
  currentActivity?: string;
  activitySequence?: number;
  activeToolCallId?: string;
}
export interface ToolView extends EventData {
  status?: string;
  detailError?: string;
  detailLoading?: boolean;
}
export interface TurnProgress {
  inputTokens?: number;
  outputTokens?: number;
}
export interface TimelineItem extends TimelineEntry {
  localStatus?: "Sending" | "Pending";
  localDeliveryUnconfirmed?: boolean;
  localDeliveryState?: "confirming" | "unconfirmed" | "rejected";
  localDeliveryError?: string;
  localCommandId?: string;
  key: string;
  revision: string;
  sequences?: number[];
  tool?: ToolView;
  toolGroup?: { count: number; label: string; expanded: boolean; running: boolean; failed: number };
  toolGroupMember?: boolean;
  replyGroup?: { expanded: boolean; durationMs: number; failed: number };
  activityLoading?: boolean;
  replyTo?: string;
  start?: TimelineEntry | null;
  completion?: TimelineEntry | null;
  agentTask?: AgentRecord;
  ownerAgent?: AgentRecord;
  spawnedAgents?: AgentRecord[];
  launchTool?: TimelineItem;
  speaker?: Speaker;
  speakerModel?: string;
  speakerHeader?: boolean;
  showAssistantHeader?: boolean;
  isUserMessage?: boolean;
  messageText?: string;
  messagePhase?: string;
  messageDetailLoaded?: boolean;
  messageLoading?: string;
  detailError?: string;
  toolRevision?: string;
  sourceRevision?: string;
  highlightRevision?: string;
  activeAnchor?: boolean;
  waitingForReply?: boolean;
  runProgress?: {
    ownerKey: string;
    startedAt: string;
    clippedStart?: true;
    subagent?: boolean;
    progress?: TurnProgress;
  };
}
export interface ConversationItem {
  isUserMessage?: boolean;
  tool?: unknown;
  replyGroup?: unknown;
  agentTask?: unknown;
  speakerHeader?: boolean;
  runProgress?: unknown;
  showAssistantHeader?: boolean;
  event?: { type: string };
}
export interface UserMessage {
  id: string;
  sessionId: string;
  sequence: number;
  preview: string;
  imageIndices?: number[];
  timestamp?: string;
  generation?: string;
}
export interface UserMessageItem extends UserMessage {
  key: string;
  revision: string;
}
export interface TimelineAgentsSnapshot {
  sessionId: string;
  generation: string;
  historyEpoch: string | null;
  liveCursor: number;
  session: Session | null;
  mergeConnectionGenerations: boolean;
  sessionIdle: boolean;
  agents: AgentRecord[];
  launchTools: Map<string, TimelineItem>;
  entries: readonly TimelineEntry[];
  revision: number;
}
