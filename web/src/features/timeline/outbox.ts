import type { Command, CommandResult, Session } from "../../../../src/protocol.ts";
import type { TimelineEntry, TimelineItem } from "../../domain/model.ts";
import { messageSpeaker } from "../../domain/model.ts";
import { rememberOutgoingImages } from "./message-image-cache.ts";
import { BoundedCache } from "./state.ts";
import { MAX_PENDING_INPUT_BYTES } from "../../../../extensions/copilot/image-input.mjs";

type Prompt = Extract<Command, { kind: "prompt" }>;
type Outgoing = Pick<Prompt, "id" | "sessionId" | "generation" | "text" | "attachments" | "mode">;
interface ProjectionWindow { epoch: string | null; newest: number }
interface LocalPrompt {
  adapter?: Session["adapter"];
  attachmentCount: number;
  images: { index: number; name: string; mimeType: string }[];
  command: Outgoing;
  status: CommandResult["status"] | "sending";
  deliveryMode?: CommandResult["mode"];
  messageId?: string;
  timestamp: string;
  user?: Session["user"];
  nativeCursor: number;
  nativeTail: number;
  nativeEpoch: string | null;
  identityUnavailable: boolean;
  confirmationDelayed?: boolean;
  confirmationSettled?: boolean;
  deliveryError?: string;
  edited?: number;
}
function confirmedPending(item: LocalPrompt) {
  return item.status === "queued" || item.status === "accepted" && item.deliveryMode === "enqueue" && Boolean(item.messageId);
}
function preservesTurn(item: LocalPrompt) {
  // A queued delivery receipt is not a request to queue behind the current turn.
  return (item.deliveryMode ?? item.command.mode) === "enqueue";
}
function localPrompt({ attachments = [], ...command }: Outgoing, user?: Session["user"],
  nativeCursor = 0, nativeEpoch: string | null = null, nativeTail = nativeCursor): LocalPrompt {
  rememberOutgoingImages(command.id, attachments);
  return {
    command, attachmentCount: attachments.length, timestamp: new Date().toISOString(), status: "sending",
    images: attachments.map((image, index) => ({ index, name: image.name ?? `Image ${index + 1}`, mimeType: image.mimeType })),
    user, nativeCursor, nativeTail, nativeEpoch, identityUnavailable: false,
  };
}
export class Outbox {
  readonly entries = new Map<string, LocalPrompt>();
  private rejected = new BoundedCache<string, { command: Prompt; inputBytes: number }>(100, {
    maxWeight: MAX_PENDING_INPUT_BYTES, weigh: item => item.inputBytes,
  });
  private draft?: LocalPrompt;
  // Launch previews have no registered target or receipt and never enter the delivery queue.
  setDraftPreview(command?: Outgoing) {
    this.draft = command && localPrompt(command);
  }
  private targetsSession(item: LocalPrompt, session: Session | null, window?: ProjectionWindow) {
    return Boolean(session && item.command.sessionId === session.id &&
      (session.adapter === "extension" || item.command.generation === session.generation) &&
      (!window || item.nativeEpoch === window.epoch && window.newest >= item.nativeTail));
  }
  canAdd(text: string) {
    let bytes = text.length * 2;
    for (const item of this.entries.values()) bytes += item.command.text.length * 2;
    return this.entries.size < 100 && bytes <= 4 * 1024 * 1024;
  }
  add(command: Prompt, session: Session, nativeCursor = 0, nativeEpoch: string | null = null, nativeTail = nativeCursor) {
    this.entries.set(command.id, { ...localPrompt(command, session.user, nativeCursor, nativeEpoch, nativeTail), adapter: session.adapter });
  }
  rejectedPrompt(id: string) {
    return this.entries.get(id)?.status === "rejected" ? this.rejected.peek(id)?.command : undefined;
  }
  update(id: string, status: LocalPrompt["status"], result: Partial<CommandResult> = {}, retry?: { command: Prompt; inputBytes: number }) {
    const item = this.entries.get(id);
    if (!item) return;
    // prompt.submit has no native message UUID. Never correlate by matching text.
    if (item.adapter === "claude" && status === "accepted" && !result.messageId) {
      this.entries.delete(id);
      return;
    }
    if (status === "rejected") {
      if (!retry) { this.entries.delete(id); return; }
      this.rejected.set(id, retry);
    }
    item.status = status;
    item.confirmationDelayed = false;
    if (status === "delivery_unknown" || status === "rejected") {
      if (result.error) item.deliveryError = result.error;
    } else {
      item.confirmationSettled = false;
      item.deliveryError = undefined;
    }
    if (status === "accepted" && result.mode) item.deliveryMode = result.mode;
    if (result.messageId) item.messageId = result.messageId;
  }
  /** Keep the submitted message visible while its existing receipt is unreadable. */
  deferConfirmation(id: string) {
    const item = this.entries.get(id);
    if (item) { item.confirmationDelayed = true; item.confirmationSettled = false; }
  }
  /** Stop portraying a settled delivery_unknown receipt as actively confirming. */
  settleUnconfirmed(id: string, error?: string) {
    const item = this.entries.get(id);
    if (!item || item.status !== "delivery_unknown") return;
    item.confirmationDelayed = false;
    item.confirmationSettled = true;
    if (error) item.deliveryError = error;
  }
  /** Explicitly clear an unconfirmed local message without resending it. */
  dismiss(id: string) {
    const item = this.entries.get(id);
    if (!item || (item.status !== "delivery_unknown" && item.status !== "rejected" && !item.confirmationDelayed)) return false;
    this.rejected.delete(id);
    return this.entries.delete(id);
  }
  changeMessage(sessionId: string, generation: string, messageId: string, text?: string) {
    for (const [id, item] of this.entries) if (item.command.sessionId === sessionId && item.command.generation === generation && item.messageId === messageId) {
      if (text === undefined) this.entries.delete(id);
      else { item.command.text = text; item.edited = (item.edited ?? 0) + 1; }
    }
  }
  private followsSubmission(item: LocalPrompt, entry: TimelineEntry, epoch: string | null) {
    return item.command.sessionId === entry.event.sessionId && (epoch !== item.nativeEpoch || entry.sequence > item.nativeCursor);
  }
  reconcile<T extends TimelineEntry>(published: readonly T[], replace?: (key: string, entry: T) => void) {
    const replacements = new Set<string>();
    for (const entry of published) {
      const { event } = entry;
      if (event.type !== "user.message" || event.data.agentId || event.data.parentToolCallId) continue;
      for (const [id, item] of this.entries) {
        if (item.command.sessionId === event.sessionId && item.messageId &&
            (item.messageId === event.data.messageId || item.messageId === event.id)) {
          this.entries.delete(id);
          replacements.add(event.id);
          replace?.(`outgoing:${id}`, entry);
        }
      }
    }
    return replacements;
  }
  needsIdentity(entry: TimelineEntry, epoch: string | null, session: Session | null) {
    const event = entry.event;
    const identity = event.data.messageId;
    const known = typeof identity === "string" && identity.length > 0 && identity.length <= 256;
    return Boolean(session?.id === event.sessionId && event.type === "user.message" && !event.data.agentId && !event.data.parentToolCallId && !known &&
      [...this.entries.values()].some(item => this.targetsSession(item, session) &&
        this.followsSubmission(item, entry, epoch) && item.messageId !== event.id));
  }
  canReadIdentity(entry: TimelineEntry, epoch: string | null, session: Session | null) {
    return Boolean(session?.id === entry.event.sessionId && [...this.entries.values()].some(item => this.targetsSession(item, session) &&
      item.nativeEpoch === epoch && epoch !== null && entry.sequence > item.nativeCursor));
  }
  unavailableIdentity(entry: TimelineEntry, epoch: string | null, session: Session | null) {
    for (const item of this.entries.values()) if (this.targetsSession(item, session) &&
      this.followsSubmission(item, entry, epoch)) item.identityUnavailable = true;
  }
  awaitsReceipt(entry: TimelineEntry, epoch: string | null, session: Session | null) {
    const event = entry.event;
    return Boolean(session?.id === event.sessionId && event.type === "user.message" && !event.data.agentId && !event.data.parentToolCallId &&
      [...this.entries.values()].some(item => this.targetsSession(item, session) &&
      this.followsSubmission(item, entry, epoch) && !item.messageId && !item.identityUnavailable &&
      (item.status === "sending" || item.status === "queued")));
  }
  awaitingNative(session: Session | null, window?: ProjectionWindow) {
    for (const item of this.entries.values()) if (item.status !== "rejected" && this.targetsSession(item, session, window)) return true;
    return false;
  }
  awaitingReply(id: string, session: Session) {
    const item = this.entries.get(id);
    return item?.status === "accepted" && !preservesTurn(item) &&
      item.command.sessionId === session.id && item.command.generation === session.generation;
  }
  blocksReply(sequence: number, epoch: string | null, session: Session | null) {
    return [...this.entries.values()].some(item => item.status !== "rejected" && this.targetsSession(item, session) && !preservesTurn(item) &&
      (epoch !== item.nativeEpoch || sequence <= item.nativeCursor));
  }
  project(session: Session | null, window?: ProjectionWindow): (TimelineItem & { preservesTurn: boolean })[] {
    const prompts = session ? [...this.entries.values()].filter(item => this.targetsSession(item, session, window))
      : this.draft ? [this.draft] : [];
    return prompts.map((item, index) => {
      const confirming = item.status === "delivery_unknown" || Boolean(item.confirmationDelayed);
      const deliveryState: TimelineItem["localDeliveryState"] = item.status === "rejected" ? "rejected" : !confirming ? undefined
        : item.confirmationSettled && !item.confirmationDelayed ? "unconfirmed" : "confirming";
      const status: TimelineItem["localStatus"] = confirming ? undefined : item.status === "sending" ? "Sending" : confirmedPending(item) ? "Pending" : undefined;
      const content = item.command.text;
      const event = { id: `outgoing:${item.command.id}`, type: "user.message", sessionId: item.command.sessionId,
        generation: item.command.generation, timestamp: item.timestamp, data: { content, user: item.user, images: item.images, attachmentCount: item.attachmentCount } };
      const entry = { event, key: event.id, sequence: Number.MAX_SAFE_INTEGER - 100 + index,
        revision: `${item.status}:${status ?? ""}:${deliveryState ?? ""}:${item.deliveryError ?? ""}:${item.messageId ?? ""}:${item.edited ?? 0}`, isUserMessage: true, messageText: content,
        localStatus: status, localDeliveryUnconfirmed: Boolean(deliveryState), localDeliveryState: deliveryState,
        localDeliveryError: deliveryState ? item.deliveryError : undefined, localCommandId: item.command.id };
      return { ...entry, speaker: session ? messageSpeaker(entry, session) : { name: "You", kind: "user" }, preservesTurn: preservesTurn(item) };
    });
  }
  clear() { this.draft = undefined; this.entries.clear(); this.rejected.clear(); }
}
