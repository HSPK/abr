import type { Command, CommandResult, Session } from "../../../../src/protocol.ts";
import type { TimelineEntry, TimelineItem } from "../../domain/model.ts";
import { messageSpeaker } from "../../domain/model.ts";
import { BoundedCache } from "./state.ts";
import { rememberOutgoingImages } from "./message-image-cache.ts";

type Prompt = Extract<Command, { kind: "prompt" }>;
interface LocalPrompt {
  attachmentCount: number;
  images: { index: number; name: string; mimeType: string }[];
  command: Prompt;
  status: CommandResult["status"] | "sending";
  messageId?: string;
  timestamp: string;
  pending: boolean;
  user?: Session["user"];
  nativeCursor: number;
  nativeEpoch: string | null;
  identityUnavailable: boolean;
}
export class Outbox {
  readonly entries = new Map<string, LocalPrompt>();
  private readonly observed = new BoundedCache<string, true>(512);
  private identity(sessionId: string, messageId: string) { return JSON.stringify([sessionId, messageId]); }
  canAdd(text: string) {
    let bytes = text.length * 2;
    for (const item of this.entries.values()) bytes += item.command.text.length * 2;
    return this.entries.size < 100 && bytes <= 4 * 1024 * 1024;
  }
  add(command: Prompt, session: Session, nativeCursor = 0, nativeEpoch: string | null = null) {
    rememberOutgoingImages(command.id, command.attachments ?? []);
    this.entries.set(command.id, { command: { ...command, attachments: undefined }, attachmentCount: command.attachments?.length ?? 0, timestamp: new Date().toISOString(), status: "sending",
      images: (command.attachments ?? []).map((image, index) => ({ index, name: image.name ?? `Image ${index + 1}`, mimeType: image.mimeType })),
      pending: session.activity === "running" || command.mode === "enqueue", user: session.user,
      nativeCursor, nativeEpoch, identityUnavailable: false });
  }
  update(id: string, status: LocalPrompt["status"], result: Partial<CommandResult> = {}) {
    const item = this.entries.get(id);
    if (!item) return;
    if (status === "rejected") { this.entries.delete(id); return; }
    item.status = status;
    if (result.messageId) item.messageId = result.messageId;
    if ((item.messageId && this.observed.peek(this.identity(item.command.sessionId, item.messageId))) ||
        (!item.pending && !item.messageId && (status === "accepted" || status === "completed"))) this.entries.delete(id);
  }
  private followsSubmission(item: LocalPrompt, entry: TimelineEntry, epoch: string | null) {
    return item.command.sessionId === entry.event.sessionId && (epoch !== item.nativeEpoch || entry.sequence > item.nativeCursor);
  }
  observe(entries: readonly TimelineEntry[], epoch: string | null = null) {
    for (const entry of entries) {
      const { event } = entry;
      if (event.type !== "user.message" || event.data.agentId || event.data.parentToolCallId) continue;
      if (event.id.length > 0 && event.id.length <= 256) this.observed.set(this.identity(event.sessionId, event.id), true);
      const messageId = event.data.messageId;
      if (typeof messageId === "string" && messageId.length > 0 && messageId.length <= 256) this.observed.set(this.identity(event.sessionId, messageId), true);
      for (const [id, item] of this.entries) {
        if (item.command.sessionId === event.sessionId && item.messageId &&
            (item.messageId === event.data.messageId || item.messageId === event.id)) this.entries.delete(id);
      }
    }
  }
  needsIdentity(entry: TimelineEntry, epoch: string | null, session: Session | null) {
    const event = entry.event;
    const identity = event.data.messageId;
    const known = typeof identity === "string" && identity.length > 0 && identity.length <= 256;
    return Boolean(session?.id === event.sessionId && event.type === "user.message" && !event.data.agentId && !event.data.parentToolCallId && !known &&
      [...this.entries.values()].some(item => item.command.generation === session.generation &&
        this.followsSubmission(item, entry, epoch) && item.messageId !== event.id));
  }
  canReadIdentity(entry: TimelineEntry, epoch: string | null, session: Session | null) {
    return Boolean(session?.id === entry.event.sessionId && [...this.entries.values()].some(item => item.command.sessionId === entry.event.sessionId &&
      item.command.generation === session.generation && item.nativeEpoch === epoch && epoch !== null && entry.sequence > item.nativeCursor));
  }
  unavailableIdentity(entry: TimelineEntry, epoch: string | null, session: Session | null) {
    for (const item of this.entries.values()) if (item.command.sessionId === session?.id && item.command.generation === session.generation &&
      this.followsSubmission(item, entry, epoch)) item.identityUnavailable = true;
  }
  awaitsReceipt(entry: TimelineEntry, epoch: string | null, session: Session | null) {
    const event = entry.event;
    return Boolean(session?.id === event.sessionId && event.type === "user.message" && !event.data.agentId && !event.data.parentToolCallId &&
      [...this.entries.values()].some(item => item.command.generation === session.generation &&
      this.followsSubmission(item, entry, epoch) && !item.messageId && !item.identityUnavailable &&
      (item.status === "sending" || item.status === "queued")));
  }
  awaitingNative(session: Session | null) {
    return Boolean(session && [...this.entries.values()].some(item =>
      item.command.sessionId === session.id && item.command.generation === session.generation));
  }
  project(session: Session | null): TimelineItem[] {
    if (!session) return [];
    return [...this.entries.values()].filter(item => item.command.sessionId === session.id && item.command.generation === session.generation &&
      (item.pending || item.status !== "completed" && item.status !== "accepted"))
      .map((item, index) => {
        const status = item.status === "delivery_unknown" ? "Delivery unconfirmed"
          : item.status === "accepted" || item.status === "completed" ? "Sent"
          : item.pending || item.status === "queued" ? "Pending" : "Sending…";
        const content = item.command.text;
        const event = { id: `outgoing:${item.command.id}`, type: "user.message", sessionId: session.id,
          generation: session.generation, timestamp: item.timestamp, data: { content, user: item.user, images: item.images, attachmentCount: item.attachmentCount } };
        const entry = { event, key: event.id, sequence: Number.MAX_SAFE_INTEGER - 100 + index,
          revision: `${item.status}:${item.messageId ?? ""}`, isUserMessage: true, messageText: content,
          localStatus: status, localCommandId: item.command.id };
        return { ...entry, speaker: messageSpeaker(entry) };
      });
  }
  clear() { this.entries.clear(); this.observed.clear(); }
}
