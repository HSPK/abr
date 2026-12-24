import { eventSchema, sessionUserSchema, toolDetailsSchema, type BridgeEvent, type ToolDetails } from "../protocol.js";
import { messageText as canonicalMessageText, isUserMessage } from "../../extensions/copilot/message-content.mjs";
import { detailSnapshot } from "../../extensions/copilot/tool-details.mjs";
import { normalizeCitations } from "../../extensions/copilot/citations.mjs";
import { messageImages } from "../../extensions/copilot/message-images.mjs";

const MESSAGE_CONTENT_LIMIT = 2048;
const PREVIEW_LIMIT = 240;
const DETAIL_LIMIT = 16384;
const SEARCH_TEXT_LIMIT = 65536;
const PRIVATE_FIELDS = new Set(["reasoningText", "reasoningOpaque", "reasoningBlocks", "encryptedContent", "reasoning"]);
const PRIVATE_PHASES = new Set(["analysis", "thinking", "reasoning"]);
const AGENT_FIELDS = ["agentId", "agentName", "agentDisplayName", "agentDescription", "parentId", "parentToolCallId"] as const;
const SENDER_FIELDS = ["user", "model", "modelName"] as const;
const USAGE_FIELDS = ["usageInputTokens", "usageOutputTokens", "turnInputTokens", "turnOutputTokens"] as const;
const SUBAGENT_FIELDS: Record<string, readonly string[]> = {
  "subagent.started": ["toolCallId", "agentType", "executionMode", "model", "resumable"],
  "subagent.configured": ["model", "multiTurn", "contextTier", "reasoningEffort"],
  "subagent.completed": ["toolCallId", "cancelled", "durationMs", "model"],
  "subagent.failed": ["toolCallId", "error", "durationMs", "model"],
  "subagent.selected": [],
  "subagent.deselected": [],
};

export interface SubagentEventFilter {
  excludeSubagents?: boolean;
  excludeTools?: boolean;
  agentId?: string;
  parentToolCallId?: string;
}

function nonEmptyAgentRef(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= 256 ? value : undefined;
}

export function isToolExecutionEvent(event: Pick<BridgeEvent, "type">): boolean {
  return event.type === "tool.execution_start" || event.type === "tool.execution_complete";
}

export function isSubagentChildEvent(event: Pick<BridgeEvent, "type" | "data">): boolean {
  if (event.type.startsWith("subagent.")) return false;
  return nonEmptyAgentRef(event.data.agentId) !== undefined || nonEmptyAgentRef(event.data.parentToolCallId) !== undefined;
}

export function matchesScopeFilter(event: Pick<BridgeEvent, "type" | "data">, filter: SubagentEventFilter): boolean {
  if (filter.excludeSubagents) return !isSubagentChildEvent(event);
  const targetAgentId = nonEmptyAgentRef(filter.agentId);
  const targetParentCallId = nonEmptyAgentRef(filter.parentToolCallId);
  if (!targetAgentId && !targetParentCallId) return true;
  const eventAgentId = nonEmptyAgentRef(event.data.agentId);
  if (event.type.startsWith("subagent.")) {
    return Boolean(targetAgentId) && nonEmptyAgentRef(event.data.parentId) === targetAgentId && eventAgentId !== targetAgentId;
  }
  if (targetAgentId && eventAgentId === targetAgentId) return true;
  return !eventAgentId && Boolean(targetParentCallId) && nonEmptyAgentRef(event.data.parentToolCallId) === targetParentCallId;
}

export function matchesSubagentFilter(event: Pick<BridgeEvent, "type" | "data">, filter: SubagentEventFilter): boolean {
  if (filter.excludeTools && isToolExecutionEvent(event)) return false;
  return matchesScopeFilter(event, filter);
}

export interface EventProjection {
  event: BridgeEvent;
  compactEvent: BridgeEvent;
  publicText: string;
  searchText: string;
  visible: boolean;
  category: "conversation" | "activity" | "terminal";
  isUserIndex: boolean;
  toolCallId: string | null;
  toolName: string | null;
  agentId: string | null;
  parentToolCallId: string | null;
  status: string | null;
  success: boolean | null;
  startedAt: string | null;
  endedAt: string | null;
  hasToolDetails: boolean;
  toolDetails: ToolDetails | null;
}

/** Narrow page projection for events already sanitized by NativeEventMapper. Tool summaries and
 * compact wire objects are only needed after visibility, scope and cursor selection. */
export class NativePageEvent {
  readonly message: string;
  readonly visible: boolean;
  readonly isUserIndex: boolean;
  readonly category: EventProjection["category"];
  private tool: ToolDetails | null | undefined;

  constructor(readonly event: BridgeEvent, unretainedText = false) {
    const message = isMessage(event);
    this.message = message && !isPrivateMessage(event) ? canonicalMessageText(event.data) : "";
    this.visible = !message || Boolean(this.message.trim()) || unretainedText && event.data.contentTruncated === true;
    this.isUserIndex = this.visible && isUserMessage(event);
    this.category = message ? "conversation" : event.type === "terminal.snapshot" ? "terminal" : "activity";
  }

  private details() {
    if (this.tool === undefined) this.tool = toolDetailsFromEvent(this.event);
    return this.tool;
  }

  get publicText() {
    if (this.category === "conversation") return this.message.trim() || !this.visible ? this.message : "[Truncated message]";
    return publicSearchText(this.event, "", this.details());
  }

  compact() {
    const compact = compactPublicEvent(this.event, this.message, this.details());
    if (this.category === "conversation" && this.event.data.contentTruncated === true) {
      compact.data.contentTruncated = true;
      compact.data.fullContentLength = this.event.data.fullContentLength;
    }
    return compact;
  }

  searchText() {
    return (this.category === "conversation" ? this.message : this.publicText).slice(0, SEARCH_TEXT_LIMIT).toLocaleLowerCase();
  }
}

export function projectEvent(event: BridgeEvent): EventProjection {
  const clean = publicEvent(event);
  const messageEvent = isMessage(clean);
  // publicEvent already removed private content from this data.
  const message = messageEvent && !isPrivateMessage(clean) ? canonicalMessageText(clean.data) : "";
  const visible = !messageEvent || message.trim().length > 0;
  const tool = toolDetailsFromEvent(clean);
  const publicText = publicSearchText(clean, message, tool);
  const compactEvent = compactPublicEvent(clean, message, tool);
  return {
    event: clean,
    compactEvent,
    publicText,
    searchText: publicText.slice(0, SEARCH_TEXT_LIMIT).toLocaleLowerCase(),
    visible,
    category: clean.type === "terminal.snapshot" ? "terminal" : messageEvent ? "conversation" : "activity",
    isUserIndex: visible && isUserMessage(clean),
    toolCallId: tool?.toolCallId ?? null,
    toolName: tool?.toolName ?? null,
    agentId: tool?.agentId ?? null,
    parentToolCallId: tool?.parentToolCallId ?? null,
    status: toolStatus(clean, tool),
    success: typeof tool?.success === "boolean" ? tool.success : null,
    startedAt: tool?.startedAt ?? null,
    endedAt: tool?.endedAt ?? null,
    hasToolDetails: Boolean(tool && (tool.arguments !== undefined || tool.output !== undefined || tool.error !== undefined || tool.detailsCaptured === true)),
    toolDetails: tool,
  };
}

export function publicEvent(event: BridgeEvent): BridgeEvent {
  validateAgentId(event.data);
  const sanitized = sanitizeEventData(event);
  return eventSchema.parse({ ...event, data: record(sanitized) ? sanitized : {} });
}

export function compactPublicEvent(event: BridgeEvent, knownMessageText?: string, knownTool?: ToolDetails | null): BridgeEvent {
  const data = record(event.data) ? event.data : {};
  validateAgentId(data);
  if (isMessage(event)) {
    const text = isPrivateMessage(event) ? "" : knownMessageText ?? messageText(data);
    const compactData = safeRecord();
    copyDefined(compactData, data, [...AGENT_FIELDS, ...SENDER_FIELDS, ...USAGE_FIELDS, "source", "phase", "messageId", "turnId", "attachmentCount", "isAutopilotContinuation", "contentRedacted"]);
    if (event.type === "user.message" && !isPrivateMessage(event)) {
      const images = messageImages(data);
      if (images.length) compactData.images = images;
      if (typeof data.imageNotice === "string") compactData.imageNotice = data.imageNotice.slice(0, 256);
    }
    if (event.type === "assistant.message" && !isPrivateMessage(event)) {
      const citations = normalizeCitations(data.citations, value => detailSnapshot(value).text);
      if (citations) compactData.citations = citations;
    }
    boundAgentMetadata(compactData);
    boundSenderMetadata(compactData);
    compactData.content = text.slice(0, MESSAGE_CONTENT_LIMIT);
    if (text.length > MESSAGE_CONTENT_LIMIT) {
      compactData.contentTruncated = true;
      compactData.fullContentLength = text.length;
    }
    return eventSchema.parse({ ...event, data: compactData });
  }
  if (event.type === "terminal.snapshot") {
    const compactData = safeRecord();
    copyDefined(compactData, data, ["agentId", "source", "cwd", "shell", "exitCode", "status"]);
    const content = terminalText(data);
    compactData.content = content.slice(0, MESSAGE_CONTENT_LIMIT);
    if (content.length > MESSAGE_CONTENT_LIMIT) {
      compactData.contentTruncated = true;
      compactData.fullContentLength = content.length;
    }
    return eventSchema.parse({ ...event, data: compactData });
  }
  const tool = knownTool === undefined ? toolDetailsFromEvent(event) : knownTool;
  if (tool) {
    const compactData = safeRecord();
    copyDefined(compactData, tool, ["toolCallId", "toolName", "agentId", "parentToolCallId", "success", "startedAt", "endedAt", "detailsCaptured", "detailsTruncated", "detailsRedacted", "recovered"]);
    copyDefined(compactData, data, [...AGENT_FIELDS, ...SENDER_FIELDS, ...USAGE_FIELDS]);
    if (typeof data.toolDescription === "string") compactData.toolDescription = preview(data.toolDescription);
    boundAgentMetadata(compactData);
    boundSenderMetadata(compactData);
    const status = toolStatus(event, tool);
    if (status) compactData.status = status;
    if (tool.arguments !== undefined) compactData.argumentsPreview = preview(tool.arguments);
    if (tool.output !== undefined) compactData.outputPreview = preview(tool.output);
    if (tool.error !== undefined) compactData.errorPreview = preview(tool.error);
    compactData.hasToolDetails = true;
    return eventSchema.parse({ ...event, data: compactData });
  }
  if (Object.hasOwn(SUBAGENT_FIELDS, event.type)) {
    return eventSchema.parse({ ...event, data: publicSubagentData(event.type, data) });
  }
  return eventSchema.parse({ ...event, data: compactGenericData(data) });
}

export function messageText(data: unknown): string {
  return canonicalMessageText(sanitizeValue(data));
}

export function preview(value: string, limit = PREVIEW_LIMIT): string {
  return value.replace(/\s+/g, " ").trim().slice(0, limit);
}

export function mergeToolDetails(current: ToolDetails | null, incoming: ToolDetails): ToolDetails {
  const merged: ToolDetails = {
    toolCallId: incoming.toolCallId || current?.toolCallId || "",
    toolName: incoming.toolName ?? current?.toolName,
    agentId: incoming.agentId ?? current?.agentId,
    parentToolCallId: incoming.parentToolCallId ?? current?.parentToolCallId,
    arguments: incoming.arguments ?? current?.arguments,
    output: incoming.output ?? current?.output,
    error: incoming.error ?? current?.error,
    success: incoming.success ?? current?.success,
    startedAt: earliest(current?.startedAt, incoming.startedAt),
    endedAt: latest(current?.endedAt, incoming.endedAt),
    detailsCaptured: current?.detailsCaptured === true || incoming.detailsCaptured === true || undefined,
    detailsTruncated: current?.detailsTruncated === true || incoming.detailsTruncated === true || undefined,
    detailsRedacted: current?.detailsRedacted === true || incoming.detailsRedacted === true || undefined,
    recovered: current?.recovered === true || incoming.recovered === true || undefined,
  };
  return toolDetailsSchema.parse(stripUndefined(merged));
}

export function hasRecordedToolContent(tool: ToolDetails): boolean {
  return Boolean(tool.arguments || tool.output || tool.error);
}

function publicSearchText(event: BridgeEvent, message: string, tool: ToolDetails | null): string {
  if (isMessage(event)) return message;
  if (event.type === "terminal.snapshot") return terminalText(event.data);
  if (!tool) return "";
  return [tool.toolName, tool.arguments, tool.output, tool.error].filter((value): value is string => typeof value === "string" && value.length > 0).join("\n");
}

function compactGenericData(data: Record<string, unknown>): Record<string, unknown> {
  const compact = safeRecord();
  copyDefined(compact, data, [...AGENT_FIELDS, ...SENDER_FIELDS, "newModel", "previousModel", "status", "success", "aborted", "errorType", "message", "source", "hasError"]);
  for (const [field, limit] of [["shutdownType", 128], ["reason", 128], ["title", 512], ["errorReason", 4096]] as const) {
    if (typeof data[field] === "string") compact[field] = detailSnapshot(data[field]).text.slice(0, limit);
  }
  boundAgentMetadata(compact);
  boundSenderMetadata(compact);
  if (typeof data.error === "string") compact.errorPreview = preview(data.error);
  return compact;
}

function isMessage(event: BridgeEvent): boolean {
  return event.type === "assistant.message" || event.type === "user.message";
}

function isPrivateMessage(event: BridgeEvent): boolean {
  const phase = record(event.data) ? event.data.phase : undefined;
  return typeof phase === "string" && PRIVATE_PHASES.has(phase.trim().toLowerCase());
}

function terminalText(data: unknown): string {
  if (!record(data)) return "";
  for (const key of ["content", "text", "output", "snapshot"]) {
    const value = data[key];
    if (typeof value === "string") return value;
  }
  return "";
}

function toolDetailsFromEvent(event: BridgeEvent): ToolDetails | null {
  if (event.type !== "tool.execution_start" && event.type !== "tool.execution_complete") return null;
  const data = record(event.data) ? event.data : {};
  const toolCallId = stringValue(data.toolCallId);
  if (!toolCallId) return null;
  const details: ToolDetails = {
    toolCallId,
    toolName: stringValue(data.toolName) ?? stringValue(data.mcpToolName),
    agentId: stringValue(data.agentId),
    parentToolCallId: stringValue(data.parentToolCallId),
    arguments: detailString(data.arguments),
    output: detailString(data.output),
    error: detailString(data.error),
    success: typeof data.success === "boolean" ? data.success : undefined,
    startedAt: dateString(data.startedAt) ?? (event.type === "tool.execution_start" ? event.timestamp : undefined),
    endedAt: event.type === "tool.execution_complete" ? event.timestamp : dateString(data.endedAt),
    detailsCaptured: typeof data.detailsCaptured === "boolean" ? data.detailsCaptured : undefined,
    detailsTruncated: typeof data.detailsTruncated === "boolean" ? data.detailsTruncated : undefined,
    detailsRedacted: typeof data.detailsRedacted === "boolean" ? data.detailsRedacted : undefined,
  };
  return toolDetailsSchema.parse(stripUndefined(truncateToolDetails(details)));
}

function truncateToolDetails(details: ToolDetails): ToolDetails {
  let truncated = details.detailsTruncated === true;
  const trim = (value: string | undefined): string | undefined => {
    if (value === undefined || value.length <= DETAIL_LIMIT) return value;
    truncated = true;
    return value.slice(0, DETAIL_LIMIT);
  };
  return {
    ...details,
    arguments: trim(details.arguments),
    output: trim(details.output),
    error: trim(details.error),
    detailsTruncated: truncated || undefined,
  };
}

function toolStatus(event: BridgeEvent, tool: ToolDetails | null): string | null {
  if (!tool) return null;
  if (event.type === "tool.execution_start" && tool.endedAt === undefined) return "running";
  if (tool.success === true) return "completed";
  if (tool.success === false || tool.error) return "failed";
  return event.type === "tool.execution_complete" ? "finished" : "running";
}

function sanitizeEventData(event: BridgeEvent): unknown {
  const sanitized = sanitizeValue(isMessage(event) ? {
    ...event.data,
    citations: event.type === "assistant.message" ? normalizeCitations(event.data.citations, value => detailSnapshot(value).text) : undefined,
  } : event.data);
  if (!record(sanitized)) return {};
  boundAgentMetadata(sanitized);
  boundSenderMetadata(sanitized);
  if (Object.hasOwn(SUBAGENT_FIELDS, event.type)) return publicSubagentData(event.type, sanitized);
  if (!isPrivateMessage({ ...event, data: sanitized })) return sanitized;
  const clean = safeRecord();
  copyDefined(clean, sanitized, [...AGENT_FIELDS, "source", "phase", "messageId", "turnId"]);
  return clean;
}

function boundAgentMetadata(data: Record<string, unknown>): void {
  for (const field of AGENT_FIELDS) {
    const value = data[field];
    if (value === undefined) continue;
    const identifier = field === "agentId" || field === "parentId" || field === "parentToolCallId";
    if (typeof value !== "string" || !value.trim() || (identifier && value.length > 256)) {
      delete data[field];
    } else if (!identifier) {
      data[field] = detailSnapshot(value).text.slice(0, field === "agentDescription" ? 4096 : 512);
    }
  }
}

function boundSenderMetadata(data: Record<string, unknown>): void {
  if (data.user !== undefined) {
    const input = record(data.user) ? data.user : {};
    const user = sessionUserSchema.safeParse({
      login: input.login,
      ...(typeof input.displayName === "string" && input.displayName.trim()
        ? { displayName: detailSnapshot(input.displayName.trim()).text.trim().slice(0, 256) } : {}),
      ...(input.host === undefined ? {} : { host: input.host }),
    });
    if (user.success) data.user = user.data;
    else delete data.user;
  }
  for (const key of ["model", "modelName", "newModel", "previousModel"]) {
    const value = data[key];
    if (typeof value === "string" && value.trim()) data[key] = detailSnapshot(value.trim()).text.trim().slice(0, 512);
    else delete data[key];
  }
  if (data.model === undefined) delete data.modelName;
}

function validateAgentId(data: Record<string, unknown>): void {
  const value = data.agentId;
  if (value !== undefined && (typeof value !== "string" || !value.trim() || value.length > 256)) {
    throw new Error("Invalid public sub-agent identifier; refusing root attribution");
  }
}

function publicSubagentData(type: string, data: Record<string, unknown>): Record<string, unknown> {
  const clean = safeRecord();
  copyDefined(clean, data, [...AGENT_FIELDS, "modelName", "nativeEventId"]);
  boundAgentMetadata(clean);
  if (typeof clean.nativeEventId !== "string" || clean.nativeEventId.length > 128) delete clean.nativeEventId;
  for (const field of SUBAGENT_FIELDS[type] ?? []) {
    const value = data[field];
    if (field === "toolCallId") {
      if (typeof value === "string" && value.length > 0 && value.length <= 256) clean[field] = value;
    } else if (field === "durationMs") {
      if (typeof value === "number" && Number.isFinite(value) && value >= 0) clean[field] = value;
    } else if (["resumable", "multiTurn", "cancelled"].includes(field)) {
      if (typeof value === "boolean") clean[field] = value;
    } else if (typeof value === "string" && value.trim()) {
      clean[field] = detailSnapshot(value).text.slice(0, field === "error" ? 4096 : 512);
    }
  }
  boundSenderMetadata(clean);
  return clean;
}

function sanitizeValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    const clean = [];
    for (const item of value) {
      const next = sanitizeValue(item);
      if (next !== undefined) clean.push(next);
    }
    return clean;
  }
  if (!record(value)) return value;
  if (isPrivateTypedBlock(value)) return undefined;
  const clean = safeRecord();
  for (const key of Object.keys(value)) {
    if (PRIVATE_FIELDS.has(key)) continue;
    const next = sanitizeValue(value[key]);
    if (next !== undefined) clean[key] = next;
  }
  return clean;
}

function isPrivateTypedBlock(value: Record<string, unknown>): boolean {
  if (typeof value.type !== "string") return false;
  const type = value.type.toLowerCase();
  return PRIVATE_PHASES.has(type) || type.includes("reasoning") || type.includes("thinking");
}

function detailString(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (value === undefined || value === null) return undefined;
  return JSON.stringify(value);
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function dateString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  return Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : undefined;
}

function copyDefined(target: Record<string, unknown>, source: Record<string, unknown> | ToolDetails, keys: readonly string[]): void {
  for (const key of keys) {
    const value = (source as Record<string, unknown>)[key];
    if (value !== undefined && value !== null) target[key] = value;
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function safeRecord(): Record<string, unknown> {
  return Object.create(null) as Record<string, unknown>;
}

function stripUndefined<T extends Record<string, unknown>>(value: T): T {
  for (const key of Object.keys(value)) if (value[key] === undefined) delete value[key];
  return value;
}

function earliest(left: string | undefined, right: string | undefined): string | undefined {
  if (!left) return right;
  if (!right) return left;
  return Date.parse(left) <= Date.parse(right) ? left : right;
}

function latest(left: string | undefined, right: string | undefined): string | undefined {
  if (!left) return right;
  if (!right) return left;
  return Date.parse(left) >= Date.parse(right) ? left : right;
}
