import { textRangeSnapshot } from "../../extensions/copilot/tool-details.mjs";
import { NativePageEvent } from "../history/event-public.js";
import type { BridgeEvent } from "../protocol.js";

// Only the excerpt survives the record, and only for a verified public text block.
export class TextSearch {
  private buffer = "";
  private snippet?: string;
  constructor(private readonly query: string, private readonly secrets: string[]) {}

  add(chunk: string) {
    if (this.snippet) return;
    this.buffer += chunk;
    while (this.buffer.length >= 16384 && !this.snippet) {
      this.find(this.buffer.length - 1024);
      this.buffer = this.buffer.slice(-4096);
    }
  }

  private find(end: number) {
    const text = textRangeSnapshot(this.buffer, 0, end, this.secrets).text;
    const at = text.toLocaleLowerCase().indexOf(this.query);
    if (at >= 0) this.snippet = text.slice(Math.max(0, at - 80), at + this.query.length + 240);
  }

  finish() {
    if (!this.snippet) this.find(this.buffer.length);
    return this.snippet;
  }
}

export class ClaudeSearchHit extends NativePageEvent {
  constructor(event: BridgeEvent, private readonly snippet: string) { super(event, true); }
  override get publicText() { return this.snippet; }
  override searchText() { return this.snippet.toLocaleLowerCase(); }
}
