import { agentFields, eventData, metadata, taskCompletionMessage } from "../../extensions/copilot/event-data.mjs";
import { textSnapshot } from "../../extensions/copilot/tool-details.mjs";
import { isUserMessage } from "../../extensions/copilot/message-content.mjs";
import { publicEvent } from "./event-public.js";
import type { BridgeEvent } from "../protocol.js";
import type { NativeMessageInfo } from "./native-json.js";

const uuid = /^(?:[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/i;
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const identifier = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0 && value.length <= 256;
const publicLabelObject = (value: unknown): value is Record<string, unknown> => object(value) &&
  value.role !== "system" && value.role !== "developer" && !(typeof value.type === "string" && /reasoning|thinking|analysis/i.test(value.type));
function fileAction(data: Record<string, unknown>, secrets: readonly string[]): string | undefined {
  const action = data.toolName === "view" ? "View" : data.toolName === "edit" ? "Edit" : data.toolName === "create" ? "Create" : undefined;
  if (!action || data.mcpServerName || data.mcpToolName || !publicLabelObject(data.arguments)) return;
  const path = data.arguments.path;
  if (typeof path !== "string" || path.length > 1024 || /[\u0000-\u001f?#]|:\/\//.test(path)) return;
  const name = textSnapshot(path, secrets, 1024).text.split(/[/\\]/).filter(Boolean).at(-1);
  return name ? `${action} ${name}` : undefined;
}
function validIdentity(event: Record<string, unknown>): asserts event is Record<string, unknown> & { id: string; timestamp: string } {
  if (typeof event.id !== "string" || !uuid.test(event.id) || typeof event.timestamp !== "string" ||
      !Number.isFinite(Date.parse(event.timestamp))) throw new Error("Invalid native public event identity");
}

const nonNegInt = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

function extractUsageTokens(raw: Record<string, unknown>): { input: number; output: number } | undefined {
  const source = raw.type === "session.usage_record"
    ? (object(raw.data) && object(raw.data.usage) ? raw.data.usage : undefined)
    : (object(raw.data) ? raw.data : undefined);
  if (!source) return undefined;
  const inputTokens = nonNegInt(source.inputTokens);
  const cacheRead = nonNegInt(source.cacheReadTokens) ?? 0;
  const cacheWrite = nonNegInt(source.cacheWriteTokens) ?? 0;
  const input = inputTokens ?? (cacheRead + cacheWrite);
  const output = nonNegInt(source.outputTokens) ?? 0;
  if (input === 0 && output === 0) return undefined;
  return { input, output };
}

/** A scan-local, bounded metadata context. Nothing is inferred from the current registration. */
export class NativeEventMapper {
  private readonly agents = new Map<string, Record<string, unknown>>();
  private readonly turns = new Map<string, Record<string, unknown>>();
  private readonly tools = new Map<string, Record<string, unknown>>();
  private readonly intentions = new Map<string, Record<string, unknown>>();
  private readonly usage = new Map<string, { stepIn: number; stepOut: number; turnIn: number; turnOut: number }>();
  private rootModel: string | undefined;
  private rootReplyKnown = false;

  constructor(private readonly sessionId: string, private readonly generation: string, private readonly secrets: readonly string[] = []) {}

  fork(): NativeEventMapper {
    const copy = new NativeEventMapper(this.sessionId, this.generation, this.secrets);
    copy.rootModel = this.rootModel;
    copy.rootReplyKnown = this.rootReplyKnown;
    for (const [key, value] of this.agents) copy.agents.set(key, { ...value });
    for (const [key, value] of this.turns) copy.turns.set(key, { ...value });
    for (const [key, value] of this.tools) copy.tools.set(key, { ...value });
    for (const [key, value] of this.intentions) copy.intentions.set(key, { ...value });
    for (const [key, value] of this.usage) copy.usage.set(key, { ...value });
    return copy;
  }

  /** Charge strings conservatively as UTF-16 plus object/map overhead. Oversized contexts remain scan-local. */
  fitsCheckpoint(budget: number): boolean {
    let weight = 512 + 2 * (this.rootModel?.length ?? 0) + this.usage.size * 128;
    for (const table of [this.agents, this.turns, this.tools, this.intentions]) {
      for (const [key, fields] of table) {
        weight += 256 + key.length * 2;
        for (const value of Object.values(fields)) weight += 64 + (typeof value === "string" ? value.length * 2 : 0);
        if (weight > budget) return false;
      }
    }
    return weight <= budget;
  }

  observeUserBoundary(raw: unknown) {
    if (object(raw) && raw.type === "user.message" && raw.agentId === undefined && object(raw.data) &&
        raw.data.parentToolCallId === undefined && isUserMessage({ type: raw.type, data: raw.data })) {
      this.usage.delete("");
      this.rootReplyKnown = true;
    }
  }

  map(raw: unknown, messageInfo?: NativeMessageInfo, mode: "all" | "navigation" | "root-range" = "all"): BridgeEvent | undefined {
    raw = taskCompletionMessage(raw);
    if (!object(raw) || !object(raw.data) || typeof raw.type !== "string") return undefined;
    const source = raw.data;
    if ((raw.agentId !== undefined && !identifier(raw.agentId)) ||
        (source.agentId !== undefined && !identifier(source.agentId)) ||
        (raw.agentId !== undefined && source.agentId !== undefined && raw.agentId !== source.agentId)) {
      throw new Error("Invalid native agent identifier");
    }
    const agent = raw.agentId ?? source.agentId;
    if (source.parentToolCallId !== undefined && !identifier(source.parentToolCallId)) throw new Error("Invalid native parent tool identifier");
    const execution = raw.type === "tool.execution_start" || raw.type === "tool.execution_complete";
    // Lazy summaries must not make an invalid tool identity acceptable on a filtered page.
    if (execution && typeof source.toolCallId === "string" && source.toolCallId.length > 256 &&
        textSnapshot(source.toolCallId, this.secrets, 4096).text.length > 256) throw new Error("Invalid native tool identifier");
    // Ordinals/previews do not depend on tool/turn metadata. Still reject malformed identities;
    // unlike a timeline scan this mapper will never be reused to decorate an assistant or tool.
    if (mode === "navigation" && raw.type !== "user.message") {
      if (execution || eventData(raw, this.secrets, true, messageInfo?.hasText === true) !== undefined) {
        validIdentity(raw);
        const year = new Date(raw.timestamp).getUTCFullYear();
        if (year < 0 || year > 9999) throw new Error("Invalid native public event timestamp");
      }
      return undefined;
    }
    const root = agent === undefined && source.parentToolCallId === undefined;
    const key = typeof agent === "string" ? agent : root ? "" : undefined;
    const callKey = (id: unknown) => JSON.stringify([agent ?? "", agent === undefined ? source.parentToolCallId ?? "" : "", id]);
    const label = (value: unknown) => typeof value === "string"
      ? textSnapshot(value, this.secrets, 240).text.replace(/[\s\u0000-\u001f\u007f]+/g, " ").trim() || undefined : undefined;
    if (raw.type === "assistant.message" && Array.isArray(source.toolRequests) &&
        !(typeof source.phase === "string" && /(analysis|thinking|reasoning)/i.test(source.phase)) && (mode !== "root-range" || root)) {
      for (const request of source.toolRequests.slice(0, 64)) {
        if (!publicLabelObject(request) || !identifier(request.toolCallId)) continue;
        const description = label(request.intentionSummary);
        if (description) this.set(this.intentions, callKey(request.toolCallId), { description });
      }
    }
    const model = (value: unknown): string | undefined =>
      typeof value === "string" && value.trim() ? textSnapshot(value, this.secrets, 512).text : undefined;
    if (root && raw.type === "session.start") this.rootModel = model(source.selectedModel) ?? model(source.model);
    if (raw.type === "assistant.turn_start" && key !== undefined) {
      this.set(this.turns, key, {
        ...metadata(source, ["turnId"], this.secrets),
        model: model(source.model) ?? (root ? this.rootModel : this.agents.get(key)?.model),
      });
      return undefined;
    }
    if (raw.type === "assistant.turn_end" && key !== undefined) {
      if (this.turns.get(key)?.turnId === source.turnId) this.turns.delete(key);
      return undefined;
    }
    if ((raw.type === "session.usage_record" || raw.type === "assistant.usage") && key !== undefined) {
      const tokens = extractUsageTokens(raw);
      if (tokens) {
        const current = this.usage.get(key) ?? { stepIn: 0, stepOut: 0, turnIn: 0, turnOut: 0 };
        current.stepIn = Math.min(Number.MAX_SAFE_INTEGER, current.stepIn + tokens.input);
        current.stepOut = Math.min(Number.MAX_SAFE_INTEGER, current.stepOut + tokens.output);
        current.turnIn = Math.min(Number.MAX_SAFE_INTEGER, current.turnIn + tokens.input);
        current.turnOut = Math.min(Number.MAX_SAFE_INTEGER, current.turnOut + tokens.output);
        this.setUsage(key, current);
      }
      return undefined;
    }
    if (raw.type === "session.usage_checkpoint") return undefined;
    if (raw.type === "user.message") this.observeUserBoundary(raw);
    if (raw.type === "session.idle" && key !== undefined) {
      this.usage.delete(key);
      if (root) this.rootReplyKnown = false;
    }
    // Ranged root pages use byte watermarks. A child message needs identity/ancestry for
    // subsequent detail reads, but its text, images and citations cannot enter either page.
    const omitBody = mode === "root-range" && agent !== undefined && (raw.type === "assistant.message" || raw.type === "user.message");
    const data = eventData(raw, this.secrets, omitBody, messageInfo?.hasText === true);
    if (data === undefined) return undefined;
    if ((raw.type === "user.message" || raw.type === "assistant.message") && messageInfo) {
      if (messageInfo.truncated || data.contentTruncated === true) {
        data.contentTruncated = true;
        data.fullContentLength = messageInfo.sourceLength;
      }
      if (messageInfo.redacted) data.contentRedacted = true;
    }
    validIdentity(raw);
    if (source.parentToolCallId !== undefined) data.parentToolCallId = source.parentToolCallId;
    if (raw.type === "session.model_change" && root) this.rootModel = model(source.newModel);
    else if (root && model(source.model)) this.rootModel = model(source.model);
    if (typeof agent === "string") {
      if (["subagent.started", "subagent.configured", "session.model_change"].includes(raw.type)) {
        const context = { ...this.agents.get(agent), ...metadata(data, agentFields, this.secrets) };
        if (identifier(data.toolCallId)) context.parentToolCallId = data.toolCallId;
        const selected = model(raw.type === "session.model_change" ? source.newModel : data.model);
        if (selected) context.model = selected;
        this.set(this.agents, agent, context);
      }
      const inherited = { ...this.agents.get(agent) };
      delete inherited.model;
      delete inherited.modelName;
      if (raw.type.startsWith("subagent.")) delete inherited.parentToolCallId;
      Object.assign(data, { ...inherited, ...data, agentId: agent });
    }
    const toolKey = callKey(source.toolCallId);
    const tool = raw.type === "tool.execution_complete" ? this.tools.get(toolKey) : undefined;
    const selectedModel = model(source.model) ?? model(data.model) ??
      model(tool?.model) ?? (key === undefined ? undefined : model(this.turns.get(key)?.model)) ??
      (root ? this.rootModel : typeof agent === "string" ? model(this.agents.get(agent)?.model) : undefined);
    if (selectedModel) data.model = selectedModel;
    if (typeof source.modelName === "string" && selectedModel) data.modelName = textSnapshot(source.modelName, this.secrets, 512).text;
    if (object(source.user)) data.user = metadata(source.user, ["login", "displayName", "host"], this.secrets);
    if (raw.type === "tool.execution_start" && identifier(source.toolCallId)) {
      const description = label(fileAction(source, this.secrets)) ??
        label(publicLabelObject(source.arguments) ? source.arguments.description : undefined) ??
        this.intentions.get(toolKey)?.description ?? label(publicLabelObject(source.toolDescription)
          ? source.toolDescription.description : source.toolDescription) ?? label(source.toolTitle);
      this.intentions.delete(toolKey);
      if (description) data.toolDescription = description;
      this.set(this.tools, toolKey, metadata(data, ["toolName", "toolDescription", "model", "modelName", "mcpServerName", "mcpToolName"], this.secrets));
    }
    if (raw.type === "tool.execution_complete") {
      this.tools.delete(toolKey);
      if (tool?.toolName && !data.toolName) data.toolName = tool.toolName;
      if (tool?.toolDescription) data.toolDescription = tool.toolDescription;
      if (tool?.modelName && tool.model === data.model && !data.modelName) data.modelName = tool.modelName;
    }
    if ((raw.type === "tool.execution_start" || raw.type === "tool.execution_complete") && data.toolName === "task_complete" &&
        !source.mcpServerName && !source.mcpToolName && !tool?.mcpServerName && !tool?.mcpToolName &&
        source.success !== false && source.error === undefined) return undefined;
    if (key !== undefined) {
      const bucket = this.usage.get(key);
      if (bucket) {
        if (raw.type === "tool.execution_start") {
          if (bucket.stepIn > 0) data.usageInputTokens = bucket.stepIn;
          if (bucket.stepOut > 0) data.usageOutputTokens = bucket.stepOut;
          bucket.stepIn = 0;
          bucket.stepOut = 0;
        }
        if ((!root || this.rootReplyKnown) && (raw.type === "assistant.message" || raw.type === "tool.execution_start")) {
          if (bucket.turnIn > 0) data.turnInputTokens = bucket.turnIn;
          if (bucket.turnOut > 0) data.turnOutputTokens = bucket.turnOut;
        }
      }
    }
    data.nativeEventId = raw.id;
    return publicEvent({
      id: raw.id, sessionId: this.sessionId, generation: this.generation,
      type: raw.type, timestamp: new Date(raw.timestamp).toISOString(), data,
    });
  }

  private set(map: Map<string, Record<string, unknown>>, key: string, value: Record<string, unknown>): void {
    if (!map.has(key) && map.size >= 512) map.delete(map.keys().next().value!);
    map.set(key, value);
  }

  private setUsage(key: string, value: { stepIn: number; stepOut: number; turnIn: number; turnOut: number }): void {
    if (!this.usage.has(key) && this.usage.size >= 512) this.usage.delete(this.usage.keys().next().value!);
    this.usage.set(key, value);
  }
}
