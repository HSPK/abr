import { imageInfo } from "../../extensions/copilot/image-input.mjs";
import { MAX_HISTORY_IMAGE_BYTES, MAX_HISTORY_IMAGE_TOTAL_BYTES } from "../../extensions/copilot/message-images.mjs";
import { detailSnapshot, textRangeSnapshot } from "../../extensions/copilot/tool-details.mjs";
import { HistorySourceError, type HistoryImageResult, type HistoryToolResult } from "../history/history-source.js";
import type { StoredEvent } from "../storage/store.js";
import { contentDigest, publicMessage, type Item } from "./items.js";
import { fields, type CodexReader, type Fields } from "./rpc.js";

export const segment = 65536;

export function segmentEvent(stored: StoredEvent, item: Item, raw: Fields, offset: number, secrets: string[]) {
  const source = publicMessage(raw)?.text;
  if (!source || item.digest && contentDigest(source) !== item.digest) {
    throw new HistorySourceError("Codex message changed", 409, "history_changed");
  }
  if (!Number.isSafeInteger(offset) || offset < 0 || offset >= source.length) {
    throw new HistorySourceError("Invalid Codex message offset", 409);
  }
  const end = Math.min(offset + segment, source.length);
  const boundary = (i: number) => /[\uDC00-\uDFFF]/.test(source.charAt(i)) &&
    /[\uD800-\uDBFF]/.test(source.charAt(i - 1)) ? i - 1 : i;
  const clean = textRangeSnapshot(source, boundary(offset), boundary(end), secrets);
  return { ...stored, event: { ...stored.event, data: {
    ...stored.event.data, content: clean.text, contentOffset: offset,
    ...(end < source.length && { nextContentOffset: end }),
    ...(offset && { previousContentOffset: Math.max(0, offset - segment) }),
    fullContentLength: source.length, contentTruncated: end < source.length || offset > 0,
    contentRedacted: clean.redacted,
  } } };
}

export function toolDetails(item: Item, raw: Fields, secrets: string[]): HistoryToolResult {
  const input = raw.type === "commandExecution" ? { command: raw.command, cwd: raw.cwd } :
    raw.type === "fileChange" ? raw.changes : raw.arguments;
  const output = raw.type === "commandExecution" ? raw.aggregatedOutput :
    raw.type === "mcpToolCall" ? fields(raw.result).content : undefined;
  const args = input != null ? detailSnapshot(input, secrets) : undefined;
  const result = output != null ? detailSnapshot(output, secrets) : undefined;
  const error = raw.error != null ? detailSnapshot(raw.error, secrets) : undefined;
  if (!args && !result && !error) return { status: "unavailable", tool: null };
  return { status: "found", tool: {
    toolCallId: item.sourceId, toolName: String(item.data.toolName),
    ...(typeof item.data.success === "boolean" && { success: item.data.success }),
    ...(args && { arguments: args.text }), ...(result && { output: result.text }), ...(error && { error: error.text }),
    detailsCaptured: true, detailsTruncated: [args, result, error].some(value => value?.truncated),
    detailsRedacted: [args, result, error].some(value => value?.redacted),
  } };
}

export async function readImage(rpc: CodexReader, threadId: string, item: Item, raw: Fields,
  index: number, offset: number): Promise<HistoryImageResult> {
  const unavailable = () => new HistorySourceError("Codex image is unavailable", 404);
  if (raw.type !== "userMessage" || !Array.isArray(raw.content)) throw unavailable();
  let ordinal = 0;
  for (const [position, value] of raw.content.entries()) {
    const part = fields(value);
    if (part.type !== "image" || !part.imageRef && !(typeof part.url === "string" &&
      /^data:image\/(?:png|jpeg|webp);base64,/.test(part.url))) continue;
    if (ordinal++ !== index) continue;
    let url = part.url;
    if (part.imageRef) {
      const ref = fields(part.imageRef);
      if (ref.turnId !== item.data.turnId || ref.itemId !== item.sourceId || ref.index !== position) throw unavailable();
      const reply = await rpc.call("thread/images/read", {
        threadId, turnId: ref.turnId, itemId: ref.itemId, index: position,
        ...(typeof ref.sourceKey === "string" && { sourceKey: ref.sourceKey }),
      });
      url = reply.url;
    }
    const header = typeof url === "string" && /^data:(image\/(?:png|jpeg|webp));base64,/.exec(url);
    if (!header || typeof url !== "string") throw unavailable();
    const encoded = url.slice(header[0].length);
    const bytes = Buffer.from(encoded, "base64");
    const info = imageInfo(bytes);
    if (!info || bytes.toString("base64") !== encoded || bytes.length > MAX_HISTORY_IMAGE_TOTAL_BYTES ||
        info.mimeType !== header[1] || !info.width || !info.height || info.width > 16384 || info.height > 16384 ||
        info.width * info.height > 24000000 || offset < 0 || offset >= bytes.length) throw unavailable();
    if (bytes.length <= MAX_HISTORY_IMAGE_BYTES) {
      if (offset) throw unavailable();
      return { status: "ready", ...info, data: encoded };
    }
    return { status: "chunk", ...info, byteLength: bytes.length, offset,
      data: bytes.subarray(offset, offset + MAX_HISTORY_IMAGE_BYTES).toString("base64") };
  }
  throw unavailable();
}
