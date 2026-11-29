import { createHash, type Hash } from "node:crypto";
import { imageInfo } from "../../extensions/copilot/image-input.mjs";
import { historyImageTypes, MAX_HISTORY_IMAGE_BYTES, MAX_HISTORY_IMAGE_TOTAL_BYTES } from "../../extensions/copilot/message-images.mjs";
import { HistorySourceError, type HistoryImageResult } from "./history-source.js";

export class NativeImageBytes {
  present = false;
  private invalid = false;
  private padded = false;
  private tail = "";
  private length = 0;
  private headerLength = 0;
  private header: Buffer[] = [];
  private selected: Buffer[] = [];
  private hash: Hash | undefined;

  constructor(private readonly offset: number, private readonly assetId?: string) {}

  consume = (chunk: string, reset: boolean): void => {
    if (reset) {
      this.present = true;
      this.invalid = this.padded = false;
      this.tail = "";
      this.length = this.headerLength = 0;
      this.header = [];
      this.selected = [];
      this.hash = this.assetId?.startsWith("sha256:") ? createHash("sha256") : undefined;
    }
    if (this.invalid || !chunk) return;
    if (this.padded || !/^[A-Za-z0-9+/=]+$/.test(chunk)) { this.invalid = true; return; }
    const text = this.tail + chunk, end = text.length - text.length % 4;
    this.tail = text.slice(end);
    if (!end) return;
    const encoded = text.slice(0, end), bytes = Buffer.from(encoded, "base64");
    if (bytes.toString("base64") !== encoded || this.length + bytes.length > MAX_HISTORY_IMAGE_TOTAL_BYTES) {
      this.invalid = true;
      return;
    }
    this.padded = encoded.includes("=");
    this.hash?.update(bytes);
    // Keep bounded header/slice bytes, never the full asset; the header is also the first slice.
    const header = bytes.subarray(0, Math.max(0, MAX_HISTORY_IMAGE_BYTES - this.headerLength));
    if (header.length) { this.header.push(Buffer.from(header)); this.headerLength += header.length; }
    if (this.offset) {
      const from = Math.max(0, this.offset - this.length);
      const to = Math.min(bytes.length, this.offset + MAX_HISTORY_IMAGE_BYTES - this.length);
      if (to > from) this.selected.push(Buffer.from(bytes.subarray(from, to)));
    }
    this.length += bytes.length;
  };

  finish(mimeType: string, byteLength?: unknown): HistoryImageResult {
    const unavailable = () => new HistorySourceError("Image bytes are unavailable in native history", 404);
    if (!this.present || this.invalid || this.tail || !this.length || !historyImageTypes.includes(mimeType) ||
        typeof byteLength === "number" && byteLength !== this.length) throw unavailable();
    // Edited assets retain the source identifier, not the digest of the edited bytes.
    if (this.hash && `sha256:${this.hash.digest("hex")}` !== this.assetId) throw unavailable();
    const header = Buffer.concat(this.header, this.headerLength);
    const info = imageInfo(header);
    if (!info || info.mimeType !== mimeType || !info.width || !info.height ||
        info.width > 16384 || info.height > 16384 || info.width * info.height > 24_000_000) throw unavailable();
    if (this.offset >= this.length) throw new HistorySourceError("Image offset is outside the native asset", 409, "history_changed");
    if (this.length <= MAX_HISTORY_IMAGE_BYTES && this.offset) {
      throw new HistorySourceError("Small native images do not have continuation chunks", 409, "history_changed");
    }
    const data = (this.offset ? Buffer.concat(this.selected) : header).toString("base64");
    const dimensions = { mimeType, width: info.width, height: info.height };
    return this.length <= MAX_HISTORY_IMAGE_BYTES && this.offset === 0
      ? { status: "ready", data, ...dimensions }
      : { status: "chunk", data, ...dimensions, offset: this.offset, byteLength: this.length };
  }
}
