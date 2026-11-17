import { createHash } from "node:crypto";
import type { FileHandle } from "node:fs/promises";
import { afterRecord, backwardRange, type RecordRange } from "./native-ranges.js";
import type { NativeBinaryRead, ParsedNativeRecord } from "./native-json.js";
import { HistorySourceError, type HistoryImageResult } from "./history-source.js";
import { historyImageTypes, MAX_HISTORY_IMAGE_BASE64, MAX_HISTORY_IMAGE_BYTES } from "../extensions/copilot/message-images.mjs";
import { imageInfo } from "../extensions/copilot/image-input.mjs";

type Decode = (file: FileHandle, range: RecordRange, binary?: NativeBinaryRead) =>
  Promise<{ parsed: ParsedNativeRecord | undefined; digest: string }>;
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const unavailable = () => new HistorySourceError("Image bytes are unavailable in native history", 404);
const assetIdentifier = /^(?:image-edit:)?sha256:[a-f0-9]{64}$/;
interface Position extends RecordRange { digest: string }

export class NativeImageReader {
  private readonly positions = new Map<string, Position>();
  private readonly scans = new Map<string, Promise<number>>();
  constructor(private readonly decode: Decode,
    private readonly verify: (sessionId: string, epoch: string, eventId: string, range: RecordRange, digest: string) => void = () => {}) {}
  async read(file: FileHandle, sessionId: string, epoch: string, end: number,
    query: { eventId: string; sequence: number; index: number; before?: number }): Promise<HistoryImageResult> {
    const offset = query.sequence - 1;
    if (offset >= end) throw new HistorySourceError("Image message changed", 409, "history_changed");
    if (offset) {
      const byte = Buffer.alloc(1);
      await file.read(byte, 0, 1, offset - 1);
      if (byte[0] !== 10) throw new HistorySourceError("Image message cursor changed", 409, "history_changed");
    }
    const messageEnd = await afterRecord(file, query.sequence, end);
    const messageRange = { offset, length: messageEnd - offset - 1 };
    const { parsed, digest } = await this.decode(file, messageRange,
      { maxChars: MAX_HISTORY_IMAGE_BASE64, attachmentIndex: query.index });
    this.verify(sessionId, epoch, query.eventId, messageRange, digest);
    const event = parsed?.event;
    if (!object(event) || event.id !== query.eventId || event.type !== "user.message" || event.agentId || !object(event.data)) throw unavailable();
    const data = event.data;
    if (data.agentId || data.parentToolCallId || data.isAutopilotContinuation ||
        typeof data.source === "string" && /^(agent-|skill-)/.test(data.source)) throw unavailable();
    const attachment = Array.isArray(data.attachments) ? data.attachments[query.index] : undefined;
    if (!object(attachment) || !["blob", "file"].includes(String(attachment.type)) ||
        !historyImageTypes.includes(String(attachment.mimeType)) || attachment.omittedReason) throw unavailable();
    if (typeof attachment.data === "string") return this.image(attachment.data, String(attachment.mimeType));
    const assetId = attachment.assetId;
    if (typeof assetId !== "string" || !assetIdentifier.test(assetId) ||
        typeof attachment.byteLength === "number" && attachment.byteLength > MAX_HISTORY_IMAGE_BYTES) throw unavailable();
    const key = JSON.stringify([sessionId, epoch, assetId]);
    let position = this.positions.get(key);
    if (!position) {
      const before = query.before ?? offset;
      if (before < 0 || before > end || before > offset) throw new HistorySourceError("Invalid image scan cursor", 409, "history_changed");
      if (before) {
        const byte = Buffer.alloc(1);
        await file.read(byte, 0, 1, before - 1);
        if (byte[0] !== 10) throw new HistorySourceError("Invalid image scan boundary", 409, "history_changed");
      }
      const scanKey = JSON.stringify([sessionId, epoch, before]);
      let scan = this.scans.get(scanKey);
      if (!scan) {
        scan = this.scan(file, sessionId, epoch, before).finally(() => this.scans.delete(scanKey));
        this.scans.set(scanKey, scan);
      }
      const next = await scan;
      position = this.positions.get(key);
      if (!position) {
        if (next === 0) throw unavailable();
        return { status: "pending", before: next };
      }
    }
    const result = await this.decode(file, position, { maxChars: MAX_HISTORY_IMAGE_BASE64 });
    const asset = result.parsed?.event;
    if (result.digest !== position.digest || !object(asset) || asset.type !== "session.binary_asset" ||
        !object(asset.data) || asset.data.assetId !== assetId) {
      this.positions.delete(key);
      throw new HistorySourceError("Native image changed", 409, "history_changed");
    }
    if (typeof asset.data.data !== "string" || typeof asset.data.mimeType !== "string" ||
        asset.data.mimeType !== attachment.mimeType) throw unavailable();
    if (typeof asset.data.byteLength === "number" &&
        Buffer.byteLength(asset.data.data, "base64") !== asset.data.byteLength) throw unavailable();
    return this.image(asset.data.data, asset.data.mimeType, assetId);
  }
  private async scan(file: FileHandle, sessionId: string, epoch: string, before: number) {
    const range = await backwardRange(file, before, undefined, 8 * 1024 * 1024);
    for (const position of range.records) {
      const { parsed, digest } = await this.decode(file, position);
      const event = parsed?.event;
      if (!object(event) || event.type !== "session.binary_asset" || !object(event.data) ||
          typeof event.data.assetId !== "string" || !assetIdentifier.test(event.data.assetId)) continue;
      const key = JSON.stringify([sessionId, epoch, event.data.assetId]);
      this.positions.delete(key);
      this.positions.set(key, { ...position, digest });
      while (this.positions.size > 512) this.positions.delete(this.positions.keys().next().value!);
    }
    return range.from;
  }
  private image(data: string, mimeType: string, assetId?: string): HistoryImageResult {
    if (!historyImageTypes.includes(mimeType) || data.length > MAX_HISTORY_IMAGE_BASE64 || data.length % 4 ||
        !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) throw unavailable();
    const bytes = Buffer.from(data, "base64");
    // Edited assets retain the source identifier, not the digest of the edited bytes.
    if (bytes.length > MAX_HISTORY_IMAGE_BYTES || bytes.toString("base64") !== data ||
        assetId?.startsWith("sha256:") && `sha256:${createHash("sha256").update(bytes).digest("hex")}` !== assetId) throw unavailable();
    const info = imageInfo(bytes);
    if (!info || info.mimeType !== mimeType || !info.width || !info.height ||
        info.width > 16384 || info.height > 16384 || info.width * info.height > 24_000_000) throw unavailable();
    return { status: "ready", data, mimeType, width: info.width, height: info.height };
  }
  clear() { this.positions.clear(); this.scans.clear(); }
}
