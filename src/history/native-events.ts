import { agentFields, eventData, metadata, taskCompletionMessage } from "../../extensions/copilot/event-data.mjs";
import { textSnapshot } from "../../extensions/copilot/tool-details.mjs";
import { publicEvent } from "./event-public.js";
import type { BridgeEvent } from "../protocol.js";
import type { NativeMessageInfo } from "./native-json.js";

const uuid = /^(?:[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/i;
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const identifier = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0 && value.length <= 256;

/** A scan-local, bounded metadata context. Nothing is inferred from the current registration. */
export class NativeEventMapper {
  private readonly agents = new Map<string, Record<string, unknown>>();
  private readonly turns = new Map<string, Record<string, unknown>>();
  private readonly tools = new Map<string, Record<string, unknown>>();
  private rootModel: string | undefined;

  constructor(private readonly sessionId: string, private readonly generation: string, private readonly secrets: readonly string[] = []) {}

  fork(): NativeEventMapper {
    const copy = new NativeEventMapper(this.sessionId, this.generation, this.secrets);
    copy.rootModel = this.rootModel;
    for (const [key, value] of this.agents) copy.agents.set(key, { ...value });
    for (const [key, value] of this.turns) copy.turns.set(key, { ...value });
    for (const [key, value] of this.tools) copy.tools.set(key, { ...value });
    return copy;
  }

  map(raw: unknown, messageInfo?: NativeMessageInfo): BridgeEvent | undefined {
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
    const root = agent === undefined && source.parentToolCallId === undefined;
    const key = typeof agent === "string" ? agent : root ? "" : undefined;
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
    const data = eventData(raw, this.secrets, false, messageInfo?.hasText === true);
    if (data === undefined) return undefined;
    if ((raw.type === "user.message" || raw.type === "assistant.message") && messageInfo) {
      if (messageInfo.truncated || data.contentTruncated === true) {
        data.contentTruncated = true;
        data.fullContentLength = messageInfo.sourceLength;
      }
      if (messageInfo.redacted) data.contentRedacted = true;
    }
    if (typeof raw.id !== "string" || !uuid.test(raw.id) || typeof raw.timestamp !== "string" ||
        !Number.isFinite(Date.parse(raw.timestamp))) throw new Error("Invalid native public event identity");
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
    const toolKey = JSON.stringify([agent ?? "", agent === undefined ? source.parentToolCallId ?? "" : "", source.toolCallId]);
    const tool = raw.type === "tool.execution_complete" ? this.tools.get(toolKey) : undefined;
    const selectedModel = model(source.model) ?? model(data.model) ??
      model(tool?.model) ?? (key === undefined ? undefined : model(this.turns.get(key)?.model)) ??
      (root ? this.rootModel : typeof agent === "string" ? model(this.agents.get(agent)?.model) : undefined);
    if (selectedModel) data.model = selectedModel;
    if (typeof source.modelName === "string" && selectedModel) data.modelName = textSnapshot(source.modelName, this.secrets, 512).text;
    if (object(source.user)) data.user = metadata(source.user, ["login", "displayName", "host"], this.secrets);
    if (raw.type === "tool.execution_start" && identifier(source.toolCallId)) {
      this.set(this.tools, toolKey, metadata(data, ["toolName", "model", "modelName", "mcpServerName", "mcpToolName"], this.secrets));
    }
    if (raw.type === "tool.execution_complete") {
      this.tools.delete(toolKey);
      if (tool?.toolName && !data.toolName) data.toolName = tool.toolName;
      if (tool?.modelName && tool.model === data.model && !data.modelName) data.modelName = tool.modelName;
    }
    if ((raw.type === "tool.execution_start" || raw.type === "tool.execution_complete") && data.toolName === "task_complete" &&
        !source.mcpServerName && !source.mcpToolName && !tool?.mcpServerName && !tool?.mcpToolName &&
        source.success !== false && source.error === undefined) return undefined;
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
}
