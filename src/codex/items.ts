import { createHash } from "node:crypto";
import type { ImageAttachment } from "../../extensions/copilot/image-input.mjs";
import { imageToken, historyImageTypes, splitImageText, type MessageImage } from "../../extensions/copilot/message-images.mjs";
import { textSnapshot } from "../../extensions/copilot/tool-details.mjs";
import type { BridgeEvent } from "../protocol.js";
import { fields, identifier, type Fields } from "./rpc.js";

const tools = new Set(["commandExecution", "fileChange", "mcpToolCall", "dynamicToolCall", "collabAgentToolCall",
  "webSearch", "imageGeneration", "imageView", "contextCompaction"]);

export type Item = Pick<BridgeEvent, "id" | "timestamp" | "type" | "data"> & {
  sourceId: string; sourceType: string; digest?: string;
};

export function itemKey(turn: string, id: string) {
  return createHash("sha256").update(JSON.stringify([turn, id])).digest("hex");
}

function timestamp(value: unknown) {
  return new Date(typeof value === "number" && value >= 0 && value < 8640000000000000 ? value : 0).toISOString();
}

export function codexInput(text: string, attachments: ImageAttachment[] = []) {
  const remaining = [...attachments];
  const input: Fields[] = [];
  const image = (part: ImageAttachment) => input.push({ type: "image", url: `data:${part.mimeType};base64,${part.data}` });
  const names = remaining.flatMap(part => part.name ? [part.name] : []);
  for (const part of splitImageText(text, names)) {
    if (part.type === "image") {
      const index = remaining.findIndex(value => value.name === part.name);
      if (index !== -1) {
        image(remaining.splice(index, 1)[0]!);
        continue;
      }
    }
    const value = part.type === "text" ? part.text : imageToken(part.name);
    if (value) input.push({ type: "text", text: value, text_elements: [] });
  }
  for (const part of remaining) image(part);
  return input;
}

export function publicMessage(item: Fields) {
  const images: MessageImage[] = [];
  if (item.type === "agentMessage") {
    if (item.phase != null && !["commentary", "partial_answer", "final_answer"].includes(String(item.phase))) return;
    if (typeof item.text === "string") return { text: item.text, images };
  }
  if (item.type !== "userMessage" || !Array.isArray(item.content)) return;
  const parts: (string | MessageImage)[] = [];
  for (const value of item.content) {
    const part = fields(value);
    if (part.type === "text" && typeof part.text === "string") parts.push(part.text);
    if (part.type !== "image") continue;
    const inline = typeof part.url === "string" ? /^data:(image\/[\w+.-]+);base64,/.exec(part.url)?.[1] : undefined;
    if (!part.imageRef && (!inline || !historyImageTypes.includes(inline))) continue;
    const index = images.length;
    // Deferred references omit the MIME type. The image endpoint validates actual bytes before rendering.
    const image = { index, name: `Image ${index + 1}`, mimeType: inline ?? "image/png" };
    images.push(image);
    parts.push(image);
  }
  if (!images.length) return { text: parts.join("\n"), images };
  // Native text has no erga attachment semantics. Reserve literal token names
  // before assigning display names, including tokens split across text inputs.
  const literal = parts.filter(part => typeof part === "string").join("");
  const reserved = new Set<string>();
  for (const match of literal.matchAll(/\[Image\]\(abr-image:([^\s)]+)\)/g)) {
    try { reserved.add(decodeURIComponent(match[1]!)); } catch { /* Literal malformed escape. */ }
  }
  let ordinal = 0;
  for (const image of images) {
    do { image.name = `Image ${++ordinal}`; } while (reserved.has(image.name));
  }
  return { text: parts.map(part => typeof part === "string" ? part : imageToken(part.name)).join(""), images };
}

export function contentDigest(text: string) {
  return createHash("sha256").update(text).digest("hex");
}

export function projectItem(turn: string, item: Fields, time: unknown, secrets: string[], started?: boolean): Item | undefined {
  if (!identifier(item.id) || !identifier(item.type)) return;
  const id = itemKey(turn, item.id);
  const at = timestamp(item.startedAtMs ?? time);
  const user = item.type === "userMessage";
  if (user || item.type === "agentMessage") {
    const message = publicMessage(item);
    if (!message?.text) return;
    const { text: raw, images } = message;
    const snapshot = textSnapshot(raw, secrets, 65536);
    return { id, sourceId: item.id, sourceType: item.type, ...(snapshot.truncated && { digest: contentDigest(raw) }),
      timestamp: at, type: user ? "user.message" : "assistant.message", data: {
      content: snapshot.truncated ? Buffer.from(snapshot.text).toString() : snapshot.text,
      turnId: turn, messageId: user && identifier(item.clientId) ? item.clientId : item.id,
      ...(images.length && { images }),
      ...(snapshot.redacted && { contentRedacted: true }),
      ...(snapshot.truncated && { contentTruncated: true, fullContentLength: raw.length }),
    } };
  }
  if (!tools.has(item.type)) return;
  const running = started ?? item.status === "inProgress";
  const name = identifier(item.tool) ? textSnapshot(item.tool, secrets, 128).text : item.type;
  return { id, sourceId: item.id, sourceType: item.type, timestamp: running ? at : timestamp(item.completedAtMs ?? time),
    type: running ? "tool.execution_start" : "tool.execution_complete",
    data: { toolName: name, toolCallId: item.id, turnId: turn, startedAt: at,
      ...(!running && { success: !["failed", "declined", "cancelled"].includes(String(item.status)) && item.success !== false }),
    } };
}
