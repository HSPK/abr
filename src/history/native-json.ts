import { isUtf8 } from "node:buffer";
import type { Duplex } from "node:stream";
import { finished } from "node:stream/promises";
import { parser, type Token } from "stream-json/parser.js";
import { textSnapshot } from "../../extensions/copilot/tool-details.mjs";

export const NATIVE_JSON_BUFFER_BYTES = 256 * 1024;
export const NATIVE_JSON_CHUNK_BYTES = 8 * 1024;
export const NATIVE_JSON_MAX_DEPTH = 256;
const detailNodes = 4096;
const detailChars = 256 * 1024;
const messageLimit = 65536;
const toolLimit = 16384;
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export interface NativeMessageInfo {
  sourceLength: number;
  truncated: boolean;
  redacted: boolean;
  hasText: boolean;
}

export interface ParsedNativeRecord {
  event: unknown;
  message?: NativeMessageInfo;
  detailsTruncated?: boolean;
  detailsRedacted?: boolean;
}

export interface NativeJsonFootprint {
  bufferedBytes: number;
  retainedChars: number;
  streamed: boolean;
}

export class NativeJsonLimitError extends Error {}

type Mode = "discard" | "root" | "data" | "scalar" | "detail" | "redacted" | "result" |
  "error" | "user" | "tool-description" | "permission" | "content" | "text-value" | "text-object" |
  "tag" | "identifier" | "phase" | "private-type" | "attachments" | "attachment" | "binary" |
  "tool-requests" | "tool-request" | "tool-label" | "usage";
type CitationMode = "citations" | "citation-sources" | "citation-source" | "citation-spans" | "citation-span" | "citation-refs" | "citation-ref" | "citation-value";
interface Slot { mode: Mode | CitationMode; limit: number; contentDepth: number; detailDepth: number; attachmentIndex?: number }
export interface NativeBinaryRead {
  maxChars: number;
  attachmentIndex?: number;
  consume?: (chunk: string, reset: boolean) => void;
}
interface TextInfo { prefix: string; length: number; attachments: number; hasText: boolean }
interface Built {
  value: unknown;
  kind: "object" | "array" | "string" | "number" | "literal";
  text?: TextInfo;
  count?: number;
  slot?: Slot;
}
interface Frame {
  slot: Slot;
  kind: "object" | "array";
  value: Record<string, unknown> | unknown[] | undefined;
  key: string;
  keyLength: number;
  count: number;
  summary: TextInfo;
  type: unknown;
  text?: TextInfo;
  message?: TextInfo;
  taskSummary?: TextInfo;
  attachments: number;
  keys?: Set<string>;
  keySensitive?: boolean;
}
interface Scalar {
  slot: Slot; kind: "key" | "string" | "number"; prefix: string; length: number;
  policyTail?: string; private?: boolean;
  hasText?: boolean;
  number?: BoundedNumber;
  keyTail?: string;
  sensitiveKey?: boolean;
}
const emptyText = (): TextInfo => ({ prefix: "", length: 0, attachments: 0, hasText: false });
const discard = (): Slot => ({ mode: "discard", limit: 0, contentDepth: 0, detailDepth: 0 });
const hiddenDetail = /^(reasoning|reasoningText|reasoningBlocks|reasoningOpaque|encryptedContent|binaryResultsForLlm)$/i;
const sensitiveDetail = /token|password|passwd|secret|authorization|cookie|private.?key|api.?key|connection.?string/i;
const textTypes = new Set(["text", "input_text", "output_text"]);
const attachmentTypes = new Set(["image", "image_url", "input_image", "file", "audio", "resource"]);
const dataFields = new Set([
  "messageId", "source", "chunkIndex", "chunkCount", "turnId", "apiCallId", "isAutopilotContinuation",
  "parentToolCallId", "phase", "content", "attachments", "attachmentCount", "toolCallId", "toolName",
  "mcpServerName", "mcpToolName", "success", "toolDescription", "toolTitle", "toolRequests", "arguments", "result", "error",
  "requestId", "resolvedByHook", "permissionRequest", "aborted", "errorType", "errorCode", "message",
  "statusCode", "shutdownType", "errorReason", "title", "newModel", "previousModel", "model", "selectedModel",
  "modelName", "user", "agentId", "agentName", "agentDisplayName", "agentDescription", "parentId",
  "agentType", "executionMode", "resumable", "multiTurn", "contextTier", "reasoningEffort", "cancelled", "durationMs", "citations",
  "assetId", "mimeType", "byteLength", "type", "data",
  "parentAgentTaskId", "summary", "usage", "inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens",
]);
const identifiers = new Set(["agentId", "parentId", "parentToolCallId", "toolCallId"]);
const names = new Set(["model", "selectedModel", "newModel", "previousModel", "modelName", "toolName",
  "mcpServerName", "mcpToolName", "agentName", "agentDisplayName", "agentType", "executionMode", "title"]);

// JSON syntax is validated by stream-json. A normalized significand avoids packing enormous
// numeric lexemes; 1024 digits plus a sticky digit exceed binary64's rounding requirements.
class BoundedNumber {
  private negative = false;
  private fraction = false;
  private exponent = false;
  private exponentNegative = false;
  private exponentValue = 0;
  private integerDigits = 0;
  private digits = 0;
  private firstSignificant = -1;
  private significant = "";
  private sticky = false;

  add(chunk: string): void {
    for (const char of chunk) {
      if (char === "e" || char === "E") { this.exponent = true; continue; }
      if (char === "-") { if (this.exponent) this.exponentNegative = true; else this.negative = true; continue; }
      if (char === "+") continue;
      if (char === ".") { this.fraction = true; continue; }
      if (this.exponent) {
        this.exponentValue = Math.min(1e18, this.exponentValue * 10 + Number(char));
      } else {
        if (!this.fraction) this.integerDigits++;
        if (this.firstSignificant < 0 && char !== "0") this.firstSignificant = this.digits;
        if (this.firstSignificant >= 0) {
          if (this.significant.length < 1024) this.significant += char;
          else if (char !== "0") this.sticky = true;
        }
        this.digits++;
      }
    }
  }

  value(): number {
    if (this.firstSignificant < 0) return this.negative ? -0 : 0;
    const significand = this.significant + (this.sticky ? "1" : "");
    const exponent = (this.exponentNegative ? -this.exponentValue : this.exponentValue) +
      this.integerDigits - this.firstSignificant - significand.length;
    return Number(`${this.negative ? "-" : ""}${significand}e${exponent}`);
  }

  retainedChars(): number { return this.significant.length; }
}

/** Builds only fields consumed by the existing public/native normalizers, independent of key order. */
class NativeRecordBuilder {
  private readonly frames: Frame[] = [];
  private scalar: Scalar | undefined;
  private result: unknown;
  private message: NativeMessageInfo | undefined;
  private taskSummary: NativeMessageInfo | undefined;
  private truncated = false;
  private redacted = false;
  private citationChars = 0;
  private readonly lookahead: number;

  constructor(private readonly details: boolean, private readonly secrets: readonly string[], private readonly build: boolean,
    private readonly binary?: NativeBinaryRead) {
    this.lookahead = Math.max(512, ...secrets.map((secret) => secret.length));
  }

  consume(token: Token): void {
    switch (token.name) {
      case "startObject":
      case "startArray": {
        if (this.frames.length >= NATIVE_JSON_MAX_DEPTH) throw new NativeJsonLimitError("Native JSON nesting limit exceeded");
        const slot = this.slot();
        const kind = token.name === "startArray" ? "array" : "object";
        const keep = !["discard", "redacted", "content", "text-value", "text-object"].includes(slot.mode);
        this.frames.push({
          slot, kind, value: keep ? kind === "array" ? [] : Object.create(null) as Record<string, unknown> : undefined,
          key: "", keyLength: 0, count: 0, summary: emptyText(), type: undefined, attachments: 0,
          ...(slot.mode === "detail" && kind === "object" ? { keys: new Set<string>() } : {}),
        });
        break;
      }
      case "endObject":
      case "endArray": {
        const frame = this.frames.pop();
        if (!frame) throw new SyntaxError("Invalid native JSON structure");
        this.complete({ ...this.container(frame), slot: frame.slot });
        break;
      }
      case "startKey":
        this.scalar = { slot: discard(), kind: "key", prefix: "", length: 0 };
        break;
      case "startString":
      case "startNumber":
        this.scalar = {
          slot: this.slot(), kind: token.name === "startString" ? "string" : "number", prefix: "", length: 0,
          ...(token.name === "startNumber" ? { number: new BoundedNumber() } : {}),
        };
        break;
      case "stringChunk":
      case "numberChunk": {
        const scalar = this.scalar;
        if (!scalar) throw new SyntaxError("Invalid native JSON scalar");
        scalar.length += token.value.length;
        if (scalar.slot.mode === "binary" && scalar.kind === "string") this.binary?.consume?.(token.value, false);
        if (scalar.kind === "key" && this.frames.at(-1)?.slot.mode === "detail") {
          const next = (scalar.keyTail ?? "") + token.value;
          scalar.sensitiveKey ||= sensitiveDetail.test(next);
          scalar.keyTail = next.slice(-32);
        }
        if (["content", "text-value", "text-object"].includes(scalar.slot.mode)) scalar.hasText ||= /\S/u.test(token.value);
        scalar.number?.add(token.value);
        if (scalar.slot.mode === "phase" || scalar.slot.mode === "private-type") {
          const next = (scalar.policyTail ?? "") + token.value;
          scalar.private ||= scalar.slot.mode === "phase"
            ? /[^a-z](analysis|thinking|reasoning)[^a-z]/i.test(scalar.length === next.length ? " " + next : next)
            : /analysis|thinking|reasoning/i.test(next);
          scalar.policyTail = next.slice(-32);
        }
        const rawTag = ["identifier", "tag", "phase", "private-type", "binary"].includes(scalar.slot.mode);
        const limit = scalar.kind === "key" ? 257 : scalar.kind === "number" ? 0 :
          scalar.slot.limit + (scalar.slot.limit && !rawTag ? this.lookahead + 1 : 0);
        if (scalar.prefix.length < limit) scalar.prefix += token.value.slice(0, limit - scalar.prefix.length);
        break;
      }
      case "endKey": {
        const scalar = this.scalar;
        const frame = this.frames.at(-1);
        if (!scalar || !frame) throw new SyntaxError("Invalid native JSON key");
        const detailKey = frame.slot.mode === "detail";
        frame.key = detailKey ? scalar.prefix.slice(0, 128) : scalar.prefix;
        frame.keyLength = detailKey ? Math.min(scalar.length, 128) : scalar.length;
        frame.keySensitive = scalar.sensitiveKey === true;
        if (detailKey && scalar.length > 128) this.truncated = true;
        this.scalar = undefined;
        break;
      }
      case "endString":
      case "endNumber": {
        const scalar = this.scalar;
        if (!scalar) throw new SyntaxError("Invalid native JSON scalar");
        this.scalar = undefined;
        const text = scalar.kind === "string" ? { prefix: scalar.prefix, length: scalar.length, attachments: 0, hasText: scalar.hasText === true } : undefined;
        let value: unknown = scalar.kind === "number"
          ? scalar.number!.value()
          : scalar.prefix;
        if (scalar.slot.mode === "redacted") value = "[redacted]";
        else if (scalar.slot.mode === "discard") value = undefined;
        else if (scalar.slot.mode === "binary" && scalar.length > scalar.slot.limit) value = undefined;
        else if (scalar.slot.mode === "phase" && (scalar.private || /[^a-z](analysis|thinking|reasoning)$/i.test(
          (scalar.length === scalar.policyTail?.length ? " " : "") + (scalar.policyTail ?? ""),
        ))) value = "analysis";
        else if (scalar.slot.mode === "private-type" && scalar.private) value = "reasoning";
        else if (scalar.slot.mode === "detail") {
          if (scalar.length > scalar.prefix.length) this.truncated = true;
        }
        this.complete({ kind: scalar.kind === "number" ? "number" : "string", value, slot: scalar.slot, ...(text ? { text } : {}) });
        break;
      }
      case "nullValue":
      case "trueValue":
      case "falseValue": {
        const slot = this.slot();
        this.complete({ kind: "literal", value: slot.mode === "redacted" ? "[redacted]" : token.value, slot });
        break;
      }
    }
  }

  finish(): ParsedNativeRecord {
    const message = object(this.result) && this.result.type === "session.task_complete" ? this.taskSummary : this.message;
    return {
      event: this.result,
      ...(message ? { message } : {}),
      ...(this.truncated ? { detailsTruncated: true } : {}),
      ...(this.redacted ? { detailsRedacted: true } : {}),
    };
  }

  retainedChars(): number {
    const count = (value: unknown): number => {
      if (typeof value === "string") return value.length;
      if (Array.isArray(value)) return value.reduce<number>((sum, item) => sum + count(item), 0);
      if (object(value)) return Object.entries(value).reduce((sum, [key, item]) => sum + key.length + count(item), 0);
      return 0;
    };
    return count(this.result) + (this.scalar?.prefix.length ?? 0) + (this.scalar?.number?.retainedChars() ?? 0) + this.frames.reduce((sum, frame) =>
      sum + count(frame.value) + frame.key.length + frame.summary.prefix.length +
        (frame.text?.prefix.length ?? 0) + (frame.message?.prefix.length ?? 0) + (frame.taskSummary?.prefix.length ?? 0) +
        [...(frame.keys ?? [])].reduce((total, key) => total + key.length, 0), 0);
  }

  private slot(): Slot {
    if (!this.build) return discard();
    const parent = this.frames.at(-1);
    if (!parent) return { ...discard(), mode: "root" };
    const key = parent.key;
    const mode = parent.slot.mode;
    const scalar = (limit = 4096, next: Mode | CitationMode = "scalar"): Slot => ({ ...discard(), mode: next, limit });
    const binary = (): Slot => {
      this.binary!.consume?.("", true);
      if (object(parent.value)) delete parent.value[key];
      return scalar(this.binary!.maxChars, "binary");
    };
    if (mode === "discard" || mode === "redacted" || parent.keyLength > 256) return discard();
    if (mode === "content") {
      if (parent.kind === "array") return parent.slot.contentDepth >= 4 ? discard() :
        { ...parent.slot, contentDepth: parent.slot.contentDepth + 1 };
      if (key === "type") return scalar(129, "tag");
      if (key === "text") return { ...parent.slot, mode: "text-value" };
      return discard();
    }
    if (mode === "text-value" || mode === "text-object") return key === "value" ? { ...parent.slot, mode: "text-object" } : discard();
    if (mode === "attachments") return parent.kind === "array" && parent.count < 16
      ? { ...scalar(0, "attachment"), attachmentIndex: parent.count } : discard();
    if (mode === "attachment") {
      if (key === "data") return this.binary && this.binary.attachmentIndex === parent.slot.attachmentIndex ? binary() : discard();
      return ["type", "mimeType", "displayName", "assetId", "byteLength", "omittedReason"].includes(key) ? scalar(256) : discard();
    }
    if (mode === "scalar" || mode === "binary" || mode === "tag" || mode === "identifier" || mode === "phase" || mode === "private-type") return discard();
    if (mode === "root") {
      if (key === "data") return scalar(0, "data");
      if (["id", "type", "timestamp"].includes(key)) return scalar(129, "identifier");
      if (key === "agentId") return scalar(257, "identifier");
      return discard();
    }
    if (mode === "data") {
      if (!dataFields.has(key)) return discard();
      if (key === "usage") return scalar(0, "usage");
      if (key === "data") return this.binary && this.binary.attachmentIndex === undefined ? binary() : discard();
      if (key === "citations") {
        this.citationChars = 0;
        if (object(parent.value)) delete parent.value.citations;
        return scalar(0, "citations");
      }
      if (key === "content" || key === "summary") return scalar(messageLimit, "content");
      if (key === "phase") return scalar(129, "phase");
      if (key === "attachments") return scalar(0, "attachments");
      if (key === "toolRequests") return scalar(0, "tool-requests");
      if (key === "toolTitle") return scalar(240);
      if (key === "arguments") {
        if (object(parent.value)) delete parent.value.arguments;
        return this.details ? scalar(toolLimit, "detail") : scalar(0, "tool-label");
      }
      if (key === "result") return this.details ? scalar(toolLimit, "result") : discard();
      if (key === "error") return scalar(this.details ? toolLimit : 4096, "error");
      if (key === "user") return scalar(0, "user");
      if (key === "toolDescription") return scalar(240, "tool-description");
      if (key === "permissionRequest") return scalar(0, "permission");
      return scalar(identifiers.has(key) ? 257 : names.has(key) ? 512 : 4096, identifiers.has(key) ? "identifier" : "scalar");
    }
    if (mode === "usage") return ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"].includes(key) ? scalar(0) : discard();
    if (mode === "citations") return parent.kind !== "object" ? discard() :
      key === "sources" ? scalar(0, "citation-sources") : key === "spans" ? scalar(0, "citation-spans") : discard();
    if (mode === "citation-sources") return parent.kind === "array" && parent.count < 32 ? scalar(0, "citation-source") : discard();
    if (mode === "citation-spans") return parent.kind === "array" && parent.count < 64 ? scalar(0, "citation-span") : discard();
    if (mode === "citation-refs") return parent.kind === "array" && parent.count < 8 ? scalar(0, "citation-ref") : discard();
    if (mode === "citation-span" && parent.kind === "object") return key === "references" ? scalar(0, "citation-refs") :
      ["startIndex", "endIndex"].includes(key) ? scalar(0) : discard();
    if ((mode === "citation-source" || mode === "citation-ref") && parent.kind === "object") {
      const limit = mode === "citation-ref" ? key === "sourceId" ? 256 : 0 :
        key === "id" ? 256 : key === "url" ? 4096 : key === "title" ? 512 : key === "path" ? 1024 : key === "provider" ? 64 : 0;
      return limit && this.citationChars + limit <= 32768 ? scalar(limit, "citation-value") : discard();
    }
    if (mode === "citation-value") return discard();
    if (mode === "result") return key === "content" || key === "detailedContent" ? scalar(toolLimit, "content") : discard();
    if (mode === "error") return key === "message" && this.details ? scalar(toolLimit) : discard();
    if (mode === "user") return ["login", "displayName", "host"].includes(key) ? scalar(1024) : discard();
    if (mode === "tool-requests") return parent.kind === "array" && parent.count < 64 ? scalar(0, "tool-request") : discard();
    if ((mode === "tool-request" || mode === "tool-label" || mode === "tool-description") && (key === "role" || key === "type")) {
      return scalar(129, key === "type" ? "private-type" : "tag");
    }
    if (mode === "tool-request") return key === "toolCallId" ? scalar(257, "identifier") : key === "intentionSummary" ? scalar(240) : discard();
    if (mode === "tool-label" && key === "path") return scalar(1025);
    if (mode === "tool-label" || mode === "tool-description") return key === "description" ? scalar(240)
      : mode === "tool-description" && key === "name" ? scalar(512) : discard();
    if (mode === "permission") return ["kind", "toolCallId", "toolName"].includes(key) ? scalar(512) : discard();
    if (mode === "detail") {
      if (parent.kind === "object" && ["role", "type"].includes(key)) return scalar(129, key === "type" ? "private-type" : "tag");
      if (parent.kind === "object") {
        if (!parent.keys!.has(key) && parent.keys!.size >= 40) { this.truncated = true; return discard(); }
        parent.keys!.add(key);
        if (object(parent.value)) delete parent.value[key];
      } else if (parent.count >= 40) { this.truncated = true; return discard(); }
      if (hiddenDetail.test(key) && parent.kind === "object") { this.redacted = true; return discard(); }
      const usage = this.detailUsage();
      if (parent.slot.detailDepth >= 6 || usage.nodes >= detailNodes || usage.chars >= detailChars) {
        this.truncated = true;
        return discard();
      }
      if (parent.kind === "object" && parent.keySensitive) { this.redacted = true; return scalar(0, "redacted"); }
      return { ...scalar(Math.min(toolLimit, detailChars - usage.chars), "detail"), detailDepth: parent.slot.detailDepth + 1 };
    }
    return discard();
  }

  private detailUsage(): { chars: number; nodes: number } {
    const total = { chars: 0, nodes: 0 };
    const count = (value: unknown) => {
      total.nodes++;
      if (typeof value === "string") total.chars += value.length;
      else if (Array.isArray(value)) for (const item of value) count(item);
      else if (object(value)) for (const [key, item] of Object.entries(value)) { total.chars += key.length; count(item); }
    };
    for (const frame of this.frames) {
      if (frame.slot.mode === "detail" && frame.value !== undefined) count(frame.value);
      else if (frame.slot.mode === "data" && object(frame.value) && frame.value.arguments !== undefined) count(frame.value.arguments);
    }
    return total;
  }

  private container(frame: Frame): Built {
    const mode = frame.slot.mode;
    if (mode === "redacted") return { kind: frame.kind, value: "[redacted]" };
    if (mode === "detail" && object(frame.value) &&
        ((typeof frame.value.role === "string" && ["system", "developer"].includes(frame.value.role)) ||
          (typeof frame.value.type === "string" && /reasoning|thinking|analysis/i.test(frame.value.type)))) {
      this.redacted = true;
      return { kind: frame.kind, value: undefined };
    }
    if (mode === "attachments") return { kind: frame.kind, value: frame.value, count: frame.kind === "array" ? frame.count : 0 };
    if (mode === "content") {
      let text = frame.summary;
      if (frame.kind === "object") text = textTypes.has(String(frame.type)) ? frame.text ?? emptyText() :
        { ...emptyText(), attachments: attachmentTypes.has(String(frame.type)) ? 1 : 0 };
      return { kind: frame.kind, value: undefined, text };
    }
    if (mode === "text-value" || mode === "text-object") {
      return { kind: frame.kind, value: undefined, ...(frame.kind === "object" && frame.text ? { text: frame.text } : {}) };
    }
    if (mode === "data" && object(frame.value)) {
      const count = Math.max(frame.attachments, frame.message?.attachments ?? 0,
        typeof frame.value.attachmentCount === "number" && Number.isSafeInteger(frame.value.attachmentCount) ? frame.value.attachmentCount : 0);
      if (count) frame.value.attachmentCount = count;
      this.message = frame.message ? {
        sourceLength: frame.message.length,
        truncated: frame.message.length > frame.message.prefix.length,
        redacted: false,
        hasText: frame.message.hasText,
      } : undefined;
      this.taskSummary = frame.taskSummary ? {
        sourceLength: frame.taskSummary.length,
        truncated: frame.taskSummary.length > frame.taskSummary.prefix.length,
        redacted: false,
        hasText: frame.taskSummary.hasText,
      } : undefined;
    }
    return { kind: frame.kind, value: frame.value };
  }

  private complete(built: Built): void {
    const frame = this.frames.at(-1);
    if (!frame) { this.result = built.value; return; }
    const key = frame.key;
    const slot = built.slot ?? discard();
    if (frame.slot.mode === "content") {
      if (frame.kind === "array" && slot.mode !== "discard" && built.text) this.append(frame.summary, built.text, frame.slot.limit);
      else if (frame.kind === "object" && key === "type") frame.type = built.value;
      else if (frame.kind === "object" && key === "text" && built.text) frame.text = built.text;
    } else if (frame.slot.mode === "text-value" || frame.slot.mode === "text-object") {
      if (key === "value" && built.kind === "string" && built.text) frame.text = built.text;
    } else if (frame.slot.mode === "data" && key === "content" && object(frame.value)) {
      frame.message = built.text ?? emptyText();
      frame.value.content = frame.message.prefix;
    } else if (frame.slot.mode === "data" && key === "summary" && object(frame.value)) {
      if (built.kind === "string" && built.text) frame.taskSummary = built.text;
      else delete frame.taskSummary;
      frame.value.summary = frame.taskSummary?.prefix;
    } else if (frame.slot.mode === "data" && key === "attachments") {
      frame.attachments = built.count ?? 0;
      if (object(frame.value) && Array.isArray(built.value)) frame.value.attachments = built.value;
    } else if (slot.mode !== "discard" && frame.value !== undefined) {
      let value = built.value;
      if (slot.mode === "citation-value") {
        if (built.kind !== "string" || (built.text?.length ?? 0) > slot.limit) value = undefined;
        else {
          this.citationChars += (value as string).length;
          if (["id", "sourceId", "url"].includes(key) && textSnapshot(value as string, this.secrets, slot.limit).redacted) value = undefined;
        }
      }
      if (frame.slot.mode === "result" && built.text) {
        const snapshot = textSnapshot(built.text.prefix, this.secrets, toolLimit);
        this.truncated ||= snapshot.truncated || built.text.length > built.text.prefix.length;
        this.redacted ||= snapshot.redacted;
        value = built.kind === "string" ? snapshot.text : [{ type: "text", text: snapshot.text }];
      } else if (typeof value === "string" && !["content", "tag", "identifier", "phase", "private-type", "binary"].includes(slot.mode)) {
        const snapshot = textSnapshot(value, this.secrets, slot.limit || 4096);
        if (this.details && (["detail", "error", "result"].includes(frame.slot.mode) || ["detail", "error", "result"].includes(slot.mode))) {
          this.truncated ||= snapshot.truncated || (built.text?.length ?? 0) > value.length;
          this.redacted ||= snapshot.redacted;
        }
        value = snapshot.text;
      }
      if (Array.isArray(frame.value)) frame.value.push(value);
      else frame.value[key] = value;
    }
    frame.count++;
  }

  private append(target: TextInfo, source: TextInfo, limit: number): void {
    target.length += source.length;
    target.attachments += source.attachments;
    target.hasText ||= source.hasText;
    const remaining = limit + this.lookahead + 1 - target.prefix.length;
    if (remaining > 0) target.prefix += source.prefix.slice(0, remaining);
  }
}

/** Common bounded JSON path, also used on complete lines borrowed from a scanner's read buffer. */
export function parseBufferedRecord(buffer: Buffer): ParsedNativeRecord | undefined {
  if (!buffer.length || buffer.length === 1 && buffer[0] === 0x0d) return undefined;
  if (!isUtf8(buffer)) throw new SyntaxError("Invalid native JSON encoding");
  let event: unknown;
  try { event = JSON.parse(buffer.toString("utf8")) as unknown; }
  catch { throw new SyntaxError("Invalid native JSON"); }
  const pending = [{ value: event, depth: 0 }];
  while (pending.length) {
    const item = pending.pop()!;
    if (item.value && typeof item.value === "object") {
      if (item.depth >= NATIVE_JSON_MAX_DEPTH) throw new NativeJsonLimitError("Native JSON nesting limit exceeded");
      for (const value of Object.values(item.value)) {
        if (value !== null && typeof value === "object") pending.push({ value, depth: item.depth + 1 });
      }
    }
  }
  return { event };
}

/** A record is committed only by finish(); discard() never validates an unfinished journal tail. */
export class NativeRecordDecoder {
  private readonly buffers: Buffer[] = [];
  private bytes = 0;
  private stream: Duplex | undefined;
  private builder: NativeRecordBuilder | undefined;
  private decoder: TextDecoder | undefined;
  private completion: Promise<void> | undefined;
  private failure: Error | undefined;
  private peakBuffered = 0;
  private peakRetained = 0;

  constructor(
    private readonly bufferedLimit: number,
    private readonly build: boolean,
    private readonly details: boolean,
    private readonly secrets: readonly string[],
    private readonly binary?: NativeBinaryRead,
  ) {}

  footprint(): NativeJsonFootprint {
    return { bufferedBytes: this.peakBuffered, retainedChars: this.peakRetained, streamed: this.stream !== undefined };
  }

  async write(part: Buffer): Promise<void> {
    this.bytes += part.length;
    if (this.failure || !part.length) return;
    if (!this.stream && this.bytes <= this.bufferedLimit) {
      this.buffers.push(Buffer.from(part));
      this.peakBuffered = this.bytes;
      return;
    }
    if (!this.stream) {
      this.builder = new NativeRecordBuilder(this.details, this.secrets, this.build, this.binary);
      this.decoder = new TextDecoder("utf-8", { fatal: true });
      this.stream = parser.asStream({ packValues: false, streamValues: true, writableHighWaterMark: NATIVE_JSON_CHUNK_BYTES });
      this.stream.on("data", (token: Token) => {
        if (this.failure) return;
        try { this.builder!.consume(token); }
        catch (error) {
          this.failure = error instanceof NativeJsonLimitError ? error : new SyntaxError("Invalid native JSON");
          this.stream!.destroy();
        }
      });
      this.stream.on("error", () => { this.failure ??= new SyntaxError("Invalid native JSON"); });
      this.completion = finished(this.stream, { cleanup: true }).catch(() => { this.failure ??= new SyntaxError("Invalid native JSON"); });
      for (const buffer of this.buffers) await this.feed(buffer);
      this.buffers.length = 0;
    }
    await this.feed(part);
  }

  async finish(): Promise<ParsedNativeRecord | undefined> {
    if (this.stream) {
      if (!this.failure) {
        try { this.stream.end(this.decoder!.decode()); }
        catch { this.failure = new SyntaxError("Invalid native JSON encoding"); this.stream.destroy(); }
      }
      await this.completion;
      if (this.failure) throw this.failure;
      this.peakRetained = Math.max(this.peakRetained, this.builder!.retainedChars());
      return this.build ? this.builder!.finish() : undefined;
    }
    if (this.failure) throw this.failure;
    const parsed = parseBufferedRecord(this.buffers.length === 1 ? this.buffers[0]! : Buffer.concat(this.buffers, this.bytes));
    if (!parsed) return undefined;
    const { event } = parsed;
    this.peakRetained = this.bytes;
    if (this.build && this.binary?.consume && object(event) && object(event.data)) {
      const target = this.binary.attachmentIndex === undefined ? event.data :
        Array.isArray(event.data.attachments) ? event.data.attachments[this.binary.attachmentIndex] : undefined;
      if (object(target) && Object.hasOwn(target, "data")) {
        this.binary.consume(typeof target.data === "string" ? target.data : "", true);
      }
    }
    return this.build ? parsed : undefined;
  }

  async discard(): Promise<void> {
    this.buffers.length = 0;
    this.stream?.destroy();
    await this.completion;
  }

  private async feed(part: Buffer): Promise<void> {
    for (let from = 0; from < part.length && !this.failure; from += NATIVE_JSON_CHUNK_BYTES) {
      try {
        const text = this.decoder!.decode(part.subarray(from, from + NATIVE_JSON_CHUNK_BYTES), { stream: true });
        await new Promise<void>((resolve) => {
          this.stream!.write(text, (error) => {
            if (error) this.failure ??= new SyntaxError("Invalid native JSON");
            resolve();
          });
        });
      } catch {
        this.failure ??= new SyntaxError("Invalid native JSON encoding");
        this.stream!.destroy();
      }
      this.peakRetained = Math.max(this.peakRetained, this.builder!.retainedChars());
    }
  }
}
