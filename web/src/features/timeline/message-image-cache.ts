import type { TimelineItem } from "../../domain/model.ts";
import type { Request } from "../../shared/request.ts";
import { getNetworkProfile } from "../../shared/network-profile.ts";
import { MAX_HISTORY_IMAGE_BYTES, MAX_HISTORY_IMAGE_TOTAL_BYTES, type MessageImage } from "../../../../extensions/copilot/message-images.mjs";
import { binaryBytes, imageInfo, MAX_IMAGE_BYTES, type ImageAttachment } from "../../../../extensions/copilot/image-input.mjs";

export interface Picture { url: string; width: number; height: number; bytes: number }
type ImageSource = Pick<TimelineItem, "sequence" | "localCommandId"> & { event: Pick<TimelineItem["event"], "sessionId" | "id"> };
type ImageIndex = Pick<MessageImage, "index">;
interface ImageResponse {
  historyEpoch: string; status: string; before?: number; data?: string; mimeType?: string;
  offset?: number; byteLength?: number; width?: number; height?: number;
}
function imageBytes(data: string, limit: number) {
  if (data.length > Math.ceil(limit / 3) * 4 || data.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) throw new Error("Invalid image encoding");
  const binary = atob(data);
  if (binary.length > limit || btoa(binary) !== data) throw new Error("Invalid image encoding");
  return binaryBytes(binary);
}
class PictureCache {
  private entries = new Map<string, Picture>();
  private bytes = 0;
  get(key: string) {
    const value = this.entries.get(key);
    if (value) { this.entries.delete(key); this.entries.set(key, value); }
    return value;
  }
  add(key: string, bytes: Uint8Array<ArrayBuffer>, mimeType: string) {
    const info = imageInfo(bytes);
    if (!info || info.mimeType !== mimeType) throw new Error("Invalid image");
    const cached = this.get(key);
    if (cached) return cached;
    const value = { url: URL.createObjectURL(new Blob([bytes], { type: mimeType })), width: info.width, height: info.height, bytes: bytes.length };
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
  images.forEach((image, index) => outgoing.add(`${commandId}:${index}`, imageBytes(image.data, MAX_IMAGE_BYTES), image.mimeType));
}
export class MessageImageReader {
  private cache = new PictureCache();
  private active = 0;
  private waiters: (() => boolean)[] = [];
  private drainTimer: ReturnType<typeof setTimeout> | undefined;
  private epoch = 0;
  private request: Request;
  constructor(request: Request) { this.request = request; }
  private drain() {
    clearTimeout(this.drainTimer); this.drainTimer = undefined;
    this.waiters = this.waiters.filter(waiter => !waiter());
  }
  private acquire(signal: AbortSignal, epoch: number) {
    if (!this.waiters.length && this.active < getNetworkProfile().maxConcurrentImages) { this.active++; return; }
    return new Promise<void>((resolve, reject) => {
      const cancel = () => this.drain();
      this.waiters.push(() => {
        if (signal.aborted || epoch !== this.epoch) {
          signal.removeEventListener("abort", cancel);
          reject(signal.aborted ? signal.reason : new Error("Image binding changed"));
        } else {
          if (this.active >= getNetworkProfile().maxConcurrentImages) return false;
          signal.removeEventListener("abort", cancel);
          this.active++;
          resolve();
        }
        return true;
      });
      signal.addEventListener("abort", cancel, { once: true });
      this.drain();
    });
  }
  read(entry: ImageSource, image: ImageIndex, historyEpoch: string | null, signal: AbortSignal): Picture | Promise<Picture> {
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
  private async load(entry: ImageSource, image: ImageIndex, historyEpoch: string, signal: AbortSignal, key: string) {
    const epoch = this.epoch;
    const waiting = this.acquire(signal, epoch);
    if (waiting) await waiting;
    try {
      signal.throwIfAborted();
      if (epoch !== this.epoch) throw new Error("Image binding changed");
      const cached = this.cache.get(key);
      if (cached) return cached;
      let before: number | undefined;
      let offset = 0;
      let assembly: { bytes: Uint8Array<ArrayBuffer>; mimeType: string; width: number; height: number } | undefined;
      for (;;) {
        signal.throwIfAborted();
        if (epoch !== this.epoch) throw new Error("Image binding changed");
        const query: URLSearchParams = new URLSearchParams({ sequence: String(entry.sequence), historyEpoch,
          ...(offset ? { offset: String(offset) } : {}),
          ...(before === undefined ? {} : { before: String(before) }) });
        const reply: ImageResponse = await this.request<ImageResponse>(
          `/api/sessions/${encodeURIComponent(entry.event.sessionId)}/images/${encodeURIComponent(entry.event.id)}/${image.index}?${query}`, { signal, retry: 1 });
        if (reply.historyEpoch !== historyEpoch || signal.aborted || epoch !== this.epoch) throw new Error("Image source changed");
        const value = reply;
        if (value.status === "ready" || value.status === "chunk") {
          if (typeof value.data !== "string" || typeof value.mimeType !== "string" ||
              !["image/png", "image/jpeg", "image/webp"].includes(value.mimeType)) throw new Error("Invalid image response");
          const bytes = imageBytes(value.data, MAX_HISTORY_IMAGE_BYTES);
          if (value.status === "ready") {
            if (offset) throw new Error("Image transfer changed");
            return this.cache.add(key, bytes, value.mimeType);
          }
          const { byteLength, width, height } = value;
          if (value.offset !== offset || typeof byteLength !== "number" || !Number.isSafeInteger(byteLength) ||
              byteLength <= MAX_HISTORY_IMAGE_BYTES || byteLength > MAX_HISTORY_IMAGE_TOTAL_BYTES ||
              offset >= byteLength || bytes.length !== Math.min(MAX_HISTORY_IMAGE_BYTES, byteLength - offset) ||
              typeof width !== "number" || !Number.isSafeInteger(width) || width < 1 || width > 16384 ||
              typeof height !== "number" || !Number.isSafeInteger(height) || height < 1 || height > 16384 ||
              width * height > 24_000_000) throw new Error("Invalid image slice");
          if (!assembly) {
            const info = imageInfo(bytes);
            if (!info || info.mimeType !== value.mimeType || info.width !== width || info.height !== height) throw new Error("Invalid image header");
            assembly = { bytes: new Uint8Array(byteLength), mimeType: value.mimeType, width, height };
          }
          if (assembly.bytes.length !== byteLength || assembly.mimeType !== value.mimeType ||
              assembly.width !== width || assembly.height !== height) throw new Error("Image transfer changed");
          assembly.bytes.set(bytes, offset);
          offset += bytes.length;
          if (offset === byteLength) return this.cache.add(key, assembly.bytes, assembly.mimeType);
          before = undefined;
          continue;
        }
        if (value.status !== "pending" || !Number.isSafeInteger(value.before) || value.before! >= (before ?? entry.sequence - 1)) throw new Error("Invalid image cursor");
        before = value.before;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
    } finally {
      this.active--;
      if (this.waiters.length && this.drainTimer === undefined) this.drainTimer = setTimeout(() => this.drain(), 0);
    }
  }
  clear() { this.epoch++; this.cache.clear(); outgoing.clear(); this.drain(); }
}
export type ReadMessageImage = (entry: ImageSource, image: ImageIndex, signal: AbortSignal) => Picture | Promise<Picture>;
