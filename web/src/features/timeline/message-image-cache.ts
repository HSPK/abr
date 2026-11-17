import type { TimelineItem } from "../../domain/model.ts";
import type { Request } from "../../shared/request.ts";
import { MAX_HISTORY_IMAGE_BASE64, type MessageImage } from "../../../../extensions/copilot/message-images.mjs";
import { imageInfo, type ImageAttachment } from "../../../../extensions/copilot/image-input.mjs";

export interface Picture { url: string; width: number; height: number; bytes: number }
interface ImageResponse { historyEpoch: string; status: string; before?: number; data?: string; mimeType?: string }
class PictureCache {
  private entries = new Map<string, Picture>();
  private bytes = 0;
  get(key: string) {
    const value = this.entries.get(key);
    if (value) { this.entries.delete(key); this.entries.set(key, value); }
    return value;
  }
  add(key: string, data: string, mimeType: string) {
    const binary = atob(data), bytes = Uint8Array.from(binary, character => character.charCodeAt(0));
    const info = imageInfo(bytes);
    if (!info || info.mimeType !== mimeType) throw new Error("Invalid image");
    const value = { url: URL.createObjectURL(new Blob([bytes], { type: mimeType })), width: info.width, height: info.height, bytes: bytes.length };
    const old = this.entries.get(key);
    if (old) { this.bytes -= old.bytes; URL.revokeObjectURL(old.url); this.entries.delete(key); }
    this.entries.set(key, value); this.bytes += value.bytes;
    while (this.entries.size > 64 || this.bytes > 16 * 1024 * 1024) {
      const first = this.entries.keys().next().value!, item = this.entries.get(first)!;
      this.entries.delete(first); this.bytes -= item.bytes; URL.revokeObjectURL(item.url);
    }
    return value;
  }
  clear() { for (const value of this.entries.values()) URL.revokeObjectURL(value.url); this.entries.clear(); this.bytes = 0; }
}
const outgoing = new PictureCache();
export function rememberOutgoingImages(commandId: string, images: readonly ImageAttachment[]) {
  images.forEach((image, index) => outgoing.add(`${commandId}:${index}`, image.data, image.mimeType));
}
export class MessageImageReader {
  private cache = new PictureCache();
  private active = 0;
  private epoch = 0;
  private request: Request;
  constructor(request: Request) { this.request = request; }
  read(entry: TimelineItem, image: MessageImage, historyEpoch: string | null, signal: AbortSignal): Picture | Promise<Picture> {
    signal.throwIfAborted();
    if (entry.localCommandId) {
      const value = outgoing.get(`${entry.localCommandId}:${image.index}`);
      if (!value) throw new Error("Image preview expired");
      return value;
    }
    if (!historyEpoch) throw new Error("Image source unavailable");
    const key = JSON.stringify([entry.event.sessionId, historyEpoch, entry.event.id, image.index]);
    const cached = this.cache.get(key);
    if (cached) return cached;
    return this.load(entry, image, historyEpoch, signal, key);
  }
  private async load(entry: TimelineItem, image: MessageImage, historyEpoch: string, signal: AbortSignal, key: string) {
    const epoch = this.epoch;
    while (this.active >= 2 && !signal.aborted && epoch === this.epoch) await new Promise(resolve => setTimeout(resolve, 50));
    signal.throwIfAborted();
    if (epoch !== this.epoch) throw new Error("Image binding changed");
    this.active++;
    try {
      let before: number | undefined;
      for (;;) {
        signal.throwIfAborted();
        if (epoch !== this.epoch) throw new Error("Image binding changed");
        const query: URLSearchParams = new URLSearchParams({ sequence: String(entry.sequence), historyEpoch,
          ...(before === undefined ? {} : { before: String(before) }) });
        const reply: ImageResponse = await this.request<ImageResponse>(
          `/api/sessions/${encodeURIComponent(entry.event.sessionId)}/images/${encodeURIComponent(entry.event.id)}/${image.index}?${query}`, { signal });
        if (reply.historyEpoch !== historyEpoch || signal.aborted || epoch !== this.epoch) throw new Error("Image source changed");
        const value = reply;
        if (value.status === "ready" && typeof value.data === "string" && value.data.length <= MAX_HISTORY_IMAGE_BASE64 &&
            ["image/png", "image/jpeg", "image/webp"].includes(value.mimeType ?? "")) return this.cache.add(key, value.data, value.mimeType!);
        if (value.status !== "pending" || !Number.isSafeInteger(value.before) || value.before! >= (before ?? entry.sequence - 1)) throw new Error("Invalid image cursor");
        before = value.before;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
    } finally { this.active--; }
  }
  clear() { this.epoch++; this.cache.clear(); outgoing.clear(); }
}
export type ReadMessageImage = (entry: TimelineItem, image: MessageImage, signal: AbortSignal) => Picture | Promise<Picture>;
