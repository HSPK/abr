import Assembler from "stream-json/assembler.js";
import type { Token } from "stream-json/parser.js";
import { detailSnapshot } from "../../extensions/copilot/tool-details.mjs";
import type { ToolDetails } from "../protocol.js";
import type { HistoryQuery, HistoryToolResult } from "../history/history-source.js";

// Only an authorized tool-details read ever assembles arguments or results.
// Oversized objects are discarded, not parsed from a potentially misleading prefix.
export class ToolPayload {
  private readonly json = new Assembler();
  private scalar = "";
  private remaining = 65536;
  private tokens = 8192;
  truncated = false;

  consume(token: Token) {
    if (this.truncated) return;
    if (--this.tokens < 0) { this.truncated = true; return; }
    switch (token.name) {
      case "startKey": case "startNumber": case "startString": this.scalar = ""; break;
      case "stringChunk": case "numberChunk":
        this.remaining -= token.value.length;
        if (this.remaining < 0) this.truncated = true;
        else this.scalar += token.value;
        break;
      case "endKey": this.json.consume({ name: "keyValue", value: this.scalar }); break;
      case "endString": this.json.consume({ name: "stringValue", value: this.scalar }); break;
      case "endNumber": this.json.consume({ name: "numberValue", value: this.scalar }); break;
      default: this.json.consume(token);
    }
  }

  read(output: boolean) {
    if (this.truncated || !this.json.done) return;
    const value = this.json.current;
    if (!output) return value;
    if (typeof value === "string") return value;
    if (Array.isArray(value)) return value.filter(block => block?.type === "text" && typeof block.text === "string")
      .map(block => block.text).join("\n");
  }
}

export class ClaudeToolDetail {
  private readonly tool: ToolDetails;
  private matched = false;
  private ambiguous = false;

  constructor(private readonly query: Extract<HistoryQuery, { operation: "tool-details" }>, private readonly secrets: string[]) {
    this.tool = { toolCallId: query.toolCallId };
  }

  add(id: string, call: string, name: string | undefined, timestamp: string, payload: ToolPayload | undefined, failed = false) {
    if (call !== this.query.toolCallId || this.query.agentId) return;
    this.matched ||= !this.query.eventId || this.query.eventId === id;
    if (name) {
      this.ambiguous ||= Boolean(this.tool.startedAt);
      this.tool.startedAt = timestamp;
      this.tool.toolName = name;
    } else {
      this.ambiguous ||= Boolean(this.tool.endedAt);
      this.tool.endedAt = timestamp;
      this.tool.success = !failed;
    }
    const value = payload?.read(!name);
    if (value === undefined) { this.tool.detailsTruncated = true; return; }
    const detail = detailSnapshot(value, this.secrets);
    this.tool[name ? "arguments" : failed ? "error" : "output"] = detail.text;
    this.tool.detailsCaptured = true;
    this.tool.detailsTruncated ||= detail.truncated;
    this.tool.detailsRedacted ||= detail.redacted;
  }

  result(): HistoryToolResult {
    if (!this.matched) return { status: "missing", tool: null };
    if (this.ambiguous || !this.tool.detailsCaptured) return { status: "unavailable", tool: null, error: "Inspect this tool in Claude Code" };
    return { status: "found", tool: this.tool };
  }
}
