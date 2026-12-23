import { createSignal } from "solid-js";
import { navigationPreview } from "../../../../src/protocol/navigation-protocol.ts";
import { applyMessagePin, MAX_MESSAGE_PINS, messagePinInventorySchema, messagePinsSchema,
  type MessagePinMutation, type MessagePins, type MessagePosition } from "../../../../src/protocol/message-pins.ts";
import type { RuntimeState } from "../../app/runtime-state.ts";
import { cleanText, messageText } from "../../domain/model.ts";
import { failureMessage, RequestFailure, type Request } from "../../shared/request.ts";
import type { TimelineController } from "./controller.ts";
import { timelinePage } from "./history-validation.ts";
import { sequenceIndex } from "./reading-window.ts";

export type { MessagePosition };
export interface MessagePin extends MessagePosition { sessionId: string }
const [pins, setPins] = createSignal(new Map<string, MessagePosition[]>());

export function sessionPins(id: string) { return pins().get(id); }
export function isMessagePinned(pin: MessagePin) {
  return sessionPins(pin.sessionId)?.some(item => item.eventId === pin.eventId) ?? false;
}

export function createMessagePins(context: {
  state: RuntimeState; request: Request; notify(message: string): void; disconnect(message: string): void; refresh(): void;
}) {
  const saved = new Map<string, MessagePins>();
  const pending = new Map<string, MessagePinMutation[]>();

  // Replay local intent over the newest committed revision, including socket updates from other devices.
  function publish(id: string) {
    const current = sessionPins(id) ?? [];
    const items = (pending.get(id) ?? []).reduce(applyMessagePin, saved.get(id)?.items ?? []);
    const next = items.map(item => current.find(old => old.eventId === item.eventId && old.sequence === item.sequence) ?? item);
    if (current.length === next.length && current.every((item, i) => item === next[i])) return;
    const update = () => setPins(previous => {
      const result = new Map(previous);
      if (next.length) result.set(id, next);
      else result.delete(id);
      return result;
    });
    const source = pinSource();
    if (source?.id === id && (!current.length || !next.length)) source.timeline.preserveLayout(update);
    else update();
  }
  function accept(row: MessagePins) {
    if (row.revision <= (saved.get(row.sessionId)?.revision ?? -1)) return false;
    saved.set(row.sessionId, row);
    return true;
  }
  function receive(value: unknown) {
    const result = messagePinInventorySchema.safeParse(value ?? []);
    if (!result.success) throw new RequestFailure("protocol");
    for (const row of result.data) if (accept(row)) publish(row.sessionId);
  }
  async function save(id: string, queue: MessagePinMutation[]) {
    const { state } = context, epoch = state.epoch;
    while (queue.length) {
      const mutation = queue[0];
      try {
        const result = await context.request("/api/message-pins", { method: "PUT", body: mutation });
        if (epoch !== state.epoch) return;
        const parsed = messagePinsSchema.safeParse(result);
        if (!parsed.success || parsed.data.sessionId !== id ||
            parsed.data.items.some(item => item.eventId === mutation.eventId) !== mutation.pinned) throw new RequestFailure("protocol");
        accept(parsed.data);
      } catch (error) {
        if (epoch !== state.epoch) return;
        if (error instanceof RequestFailure && error.kind === "auth") { context.disconnect(failureMessage(error)); return; }
        context.notify(error instanceof RequestFailure && error.status === 409
          ? "Pin limit reached. Unpin a message before adding another."
          : `Could not save message pins. ${failureMessage(error)}`);
        context.refresh();
      }
      queue.shift();
      if (!queue.length) pending.delete(id);
      publish(id);
    }
  }
  function setPinned(pin: MessagePin, pinned: boolean) {
    if (!context.state.authenticated || isMessagePinned(pin) === pinned) return;
    const id = pin.sessionId;
    if (pinned && (sessionPins(id)?.length ?? 0) >= MAX_MESSAGE_PINS) {
      context.notify("Pin limit reached. Unpin a message before adding another.");
      return;
    }
    const queue = pending.get(id) ?? [];
    const mutation = { ...pin, pinned };
    const waiting = queue.findIndex((item, index) => index > 0 && item.eventId === pin.eventId);
    if (waiting >= 0) queue.splice(waiting, 1);
    queue.push(mutation);
    pending.set(id, queue);
    publish(id);
    if (queue.length === 1) void save(id, queue);
  }
  function importLocal(entries: [string, MessagePosition[]][]) {
    for (const [sessionId, items] of entries) {
      if (saved.has(sessionId) || !context.state.sessions.some(session => session.id === sessionId)) continue;
      for (const item of items.slice().reverse()) setPinned({ sessionId, ...item }, true);
    }
  }
  return { receive, setPinned, importLocal, reset() { saved.clear(); pending.clear(); setPins(new Map()); } };
}

// Only positions persist. Resolve visible labels from the same source as the reading window.
interface PinSource { timeline: TimelineController; id: string; version: number; epoch: string | null }
const [pinSource, setPinSource] = createSignal<PinSource>();
export { pinSource };
export function updatePinSource(t: TimelineController) {
  setPinSource(previous => {
    if (!t.session || !t.visible || !t.booted || t.sourcePending || t.sourceUnavailable) return;
    if (previous?.version === t.version && previous.epoch === t.historyEpoch && previous.id === t.session.id) return previous;
    return { timeline: t, id: t.session.id, version: t.version, epoch: t.historyEpoch };
  });
}

export async function pinPreview(source: PinSource, pin: MessagePosition, signal: AbortSignal) {
  const { timeline: t, epoch } = source;
  const session = t.session;
  if (!session || session.id !== source.id || t.version !== source.version || t.historyEpoch !== epoch) return;
  const { sequence, eventId } = pin;
  let entry = t.window.entries[sequenceIndex(t.window.entries, sequence)] ??
    t.live.entries[sequenceIndex(t.live.entries, sequence)];
  if (!entry || entry.event.type === "assistant.activity") {
    const path = t.path(`events?after=${sequence - 1}&compact=true&visible=true&excludeSubagents=true&limit=1${t.scope()}`);
    const page = await t.request(path, { signal: t.signal(signal) });
    entry = timelinePage(page, session, epoch).events[0];
  }
  if (entry?.sequence !== sequence || entry.event.id !== eventId) return;
  const data = entry.event.data;
  const { preview, imageIndices } = navigationPreview(data, cleanText(messageText(data)).replace(/^#{1,6}\s+/, ""));
  return preview || (imageIndices?.length ? "Image" : `Message ${sequence}`);
}
