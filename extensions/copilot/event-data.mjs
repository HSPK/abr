import { messageContent } from "./message-content.mjs";
import { messageImages } from "./message-images.mjs";
import { normalizeCitations } from "./citations.mjs";

const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const text = (value, limit) => typeof value === "string" && value.trim() && value.length <= limit;
export const agentFields = ["agentName", "agentDisplayName", "agentDescription", "parentId"];
const subagentFields = {
  "subagent.started": [...agentFields, "toolCallId", "agentType", "executionMode", "model", "resumable"],
  "subagent.configured": ["model", "multiTurn", "contextTier", "reasoningEffort"],
  "subagent.completed": ["toolCallId", "agentName", "agentDisplayName", "cancelled", "durationMs", "model"],
  "subagent.failed": ["toolCallId", "agentName", "agentDisplayName", "error", "durationMs", "model"],
  "subagent.selected": ["agentName", "agentDisplayName"],
  "subagent.deselected": [],
};

export function taskCompletionMessage(event) {
  if (!object(event) || event.type !== "session.task_complete" || !object(event.data) || typeof event.data.summary !== "string") return event;
  return { ...event, type: "assistant.message", data: {
    ...event.data, content: event.data.summary, source: "task_complete",
    phase: event.data.success === false ? "commentary" : "final_answer",
  } };
}

export function metadata(data, fields, secrets = []) {
  const result = {};
  for (const field of fields) {
    const value = data[field];
    if (typeof value === "string") result[field] = textSnapshot(value, secrets, 4096).text;
    else if (typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) result[field] = value;
  }
  return result;
}

export function textSnapshot(value, secrets = [], limit = 65536) {
  let lookahead = 512;
  for (const secret of secrets) lookahead = Math.max(lookahead, secret.length);
  const source = value.slice(0, limit + lookahead);
  let clean = source;
  // Redact before clipping; splitting long messages into tool-sized chunks can expose split secrets.
  for (const secret of secrets) clean = clean.split(secret).join("[redacted]");
  clean = clean
    .replace(/\b(Bearer|Basic)[ \t]+[^\s"'<>;,]+/gi, "$1 [redacted]")
    .replace(/-----BEGIN(?: [A-Z0-9]+)* PRIVATE KEY-----[\s\S]*?(?:-----END(?: [A-Z0-9]+)* PRIVATE KEY-----|$)/g, "[redacted private key]")
    .replace(/\b((?:[a-z][\w-]*[_-])?(?:password|passwd|secret|token|api[_-]?key))\s*[:=]\s*(?:"[^"]*(?:"|$)|'[^']*(?:'|$)|[^\s,;]+)/gi, "$1=[redacted]");
  let text = clean.slice(0, limit);
  if (/[\uD800-\uDBFF]$/.test(text) && /^[\uDC00-\uDFFF]/.test(clean.slice(limit))) text = text.slice(0, -1);
  return {
    text,
    truncated: value.length > source.length || clean.length > text.length,
    redacted: clean !== source,
  };
}

// Both the live producer and native reader use this allowlist; only the reader requests bodies.
export function eventData(event, secrets = [], metadataOnly = false, hasUnretainedText = false) {
  if (!object(event) || !object(event.data)) return undefined;
  const data = event.data;
  let result;
  if (Object.hasOwn(subagentFields, event.type)) {
    result = {};
    for (const field of subagentFields[event.type]) {
      const value = data[field];
      if (metadataOnly && field === "error") continue;
      if (field === "toolCallId" || field === "parentId") {
        if (text(value, 256)) result[field] = value;
      } else if (["resumable", "multiTurn", "cancelled"].includes(field)) {
        if (typeof value === "boolean") result[field] = value;
      } else if (field === "durationMs") {
        if (typeof value === "number" && Number.isFinite(value) && value >= 0) result[field] = value;
      } else if (typeof value === "string" && value.trim()) {
        result[field] = textSnapshot(value, secrets, field === "agentDescription" || field === "error" ? 4096 : 512).text;
      }
    }
    return result;
  }
  switch (event.type) {
    case "user.message":
    case "assistant.message": {
      if (event.type === "user.message" && typeof data.source === "string" && data.source.startsWith("skill-")) return undefined;
      if (event.type === "assistant.message" && typeof data.phase === "string" &&
          /(?:^|[^a-z])(analysis|thinking|reasoning)(?:[^a-z]|$)/i.test(data.phase)) return undefined;
      const content = messageContent(data);
      if (!content.text.trim() && content.attachmentCount === 0 && !hasUnretainedText) return undefined;
      result = metadata(data, ["messageId", "source", "chunkIndex", "chunkCount", "turnId", "apiCallId", "isAutopilotContinuation", "parentToolCallId"], secrets);
      if (typeof data.phase === "string" && data.phase) result.phase = data.phase.slice(0, 128);
      if (!metadataOnly) {
        const snapshot = textSnapshot(content.text, secrets);
        result.content = snapshot.text;
        if (snapshot.truncated) { result.contentTruncated = true; result.fullContentLength = content.text.length; }
        if (snapshot.redacted) result.contentRedacted = true;
        if (event.type === "assistant.message") {
          const citations = normalizeCitations(data.citations, value => textSnapshot(value, secrets).text);
          if (citations) result.citations = citations;
        }
      }
      if (content.attachmentCount) result.attachmentCount = content.attachmentCount;
      if (!metadataOnly && event.type === "user.message") {
        const images = messageImages(data).map(image => ({ ...image, name: textSnapshot(image.name, secrets, 256).text }));
        if (images.length) result.images = images;
      }
      return result;
    }
    case "tool.execution_start":
    case "tool.execution_complete":
      result = metadata(data, ["toolCallId", "toolName", "parentToolCallId", "mcpServerName", "mcpToolName", "success"], secrets);
      if (!result.toolName && object(data.toolDescription)) result.toolName = metadata(data.toolDescription, ["name"], secrets).name;
      for (const field of ["toolName", "mcpToolName", "mcpServerName"]) {
        if (typeof result[field] === "string") result[field] = textSnapshot(result[field], secrets, 512).text;
      }
      if (event.type === "tool.execution_complete") result.hasError = data.error !== undefined && data.error !== null;
      return result;
    case "permission.requested":
      return {
        ...metadata(data, ["requestId", "resolvedByHook"], secrets),
        permissionRequest: object(data.permissionRequest) ? metadata(data.permissionRequest, ["kind", "toolCallId", "toolName"], secrets) : {},
      };
    case "session.idle": return metadata(data, ["aborted"], secrets);
    case "session.snapshot_rewind": return metadata(data, ["eventId", "eventsRemoved"], secrets);
    case "session.error": return metadata(data, metadataOnly ? ["errorType", "errorCode", "statusCode"] : ["errorType", "errorCode", "message", "statusCode"], secrets);
    case "session.shutdown": return metadata(data, metadataOnly ? ["shutdownType"] : ["shutdownType", "errorReason"], secrets);
    case "session.title_changed": return metadata(data, ["title"], secrets);
    case "session.model_change": return metadata(data, ["newModel", "previousModel", "source"], secrets);
    case "user_input.requested": return metadata(data, ["requestId"], secrets);
    default: return undefined;
  }
}
