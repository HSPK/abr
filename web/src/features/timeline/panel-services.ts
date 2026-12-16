import type { CommandResult } from "../../../../src/protocol.ts";
import { MAX_SPACE_NODES } from "../../../../src/protocol/space-protocol.ts";
import { draftKey, restoreDraft, type PendingCommand, type RuntimeState, type SessionTarget } from "../../app/runtime-state.ts";
import type { Request } from "../../shared/request.ts";
import { RequestQueue } from "../../shared/request-queue.ts";
import type { SyncChange } from "../../shared/connection.ts";
import type { TimelineController } from "./controller.ts";
import type { Outbox } from "./outbox.ts";
import { MessageImageReader } from "./message-image-cache.ts";
import type { SavedReading } from "./reading-view.ts";
import type { RendererOptions } from "./renderer.tsx";

interface PanelContext {
  state: RuntimeState; request: Request; outbox: Outbox; notify(message: string): void; disconnect(message: string): void;
  subscribe(ids: string[]): void; draftChanged(target: SessionTarget, text: string): void;
  localLink?: RendererOptions["localLink"];
  dismiss?: (commandId: string) => void;
  submit(target: SessionTarget, text: string, timeline: TimelineController): Promise<void>;
}
type PanelUpdate = (read: boolean, interactions?: boolean) => void;

export class PanelServices {
  private readonly watchers = new Map<string, Set<PanelUpdate>>();
  private readonly versions = new Map<string, string>();
  private inventory: RuntimeState["sessions"] | undefined;
  private readonly targets = new Map<string, RuntimeState["sessions"][number]>();
  private readonly errors = new Map<string, string>();
  private readonly reading = new Map<string, SavedReading>();
  readonly queue: RequestQueue;
  readonly images: MessageImageReader;
  readonly context: PanelContext;
  constructor(context: PanelContext) {
    this.context = context;
    // Allow a history and pending-input read per visible pin without increasing concurrent I/O.
    this.queue = new RequestQueue(context.request, 3, MAX_SPACE_NODES * 2);
    this.images = new MessageImageReader(this.queue.read);
  }
  session(id: string) {
    const sessions = this.context.state.sessions;
    if (this.inventory !== sessions) {
      this.inventory = sessions;
      this.targets.clear();
      for (const session of sessions) if (this.watchers.has(session.id)) this.targets.set(session.id, session);
    }
    return this.targets.get(id) ?? sessions.find(session => session.id === id);
  }
  private version(id: string) {
    const session = this.session(id);
    return JSON.stringify([session?.generation, session?.nativeSessionId, session?.machineId, session?.adapter,
      session?.activity, session?.connected, session?.lastResponse, session?.nativeDirectory, session?.processState,
      this.historyAvailability(id)]);
  }
  historyAvailability(id: string) {
    const state = this.context.state, session = this.session(id);
    if (!state.authenticated || !session?.capabilities.read) return "unavailable";
    return state.inventory.machineById.get(session.machineId)?.connected ? "ready" : "offline";
  }
  live() { return this.context.state.authenticated && this.context.state.socketStatus.state === "connected"; }
  connected(id: string) {
    const state = this.context.state, session = this.session(id);
    return state.authenticated && state.online && state.socketStatus.state === "connected" &&
      Boolean(session && state.inventory.machineById.get(session.machineId)?.connected);
  }
  watch(id: string, update: PanelUpdate) {
    const callbacks = this.watchers.get(id) ?? new Set();
    callbacks.add(update); this.watchers.set(id, callbacks);
    const session = this.session(id);
    if (session) this.targets.set(id, session);
    if (!this.versions.has(id)) this.versions.set(id, this.version(id));
    this.context.subscribe([...this.watchers.keys()]);
    return () => {
      callbacks.delete(update);
      if (!callbacks.size) { this.watchers.delete(id); this.versions.delete(id); this.targets.delete(id); }
      this.context.subscribe([...this.watchers.keys()]);
    };
  }
  invalidate(change: SyncChange = { events: true }) {
    const changed = change.sessionIds ? new Set(change.sessionIds) : undefined;
    if (!change.sessions) {
      // sessionIds scopes history changes; command receipts are broadcast independently.
      if (change.events || change.commands) for (const id of change.commands ? this.watchers.keys() : changed ?? this.watchers.keys()) {
        for (const callback of this.watchers.get(id) ?? []) callback(Boolean(change.events && (!changed || changed.has(id))), true);
      }
      return;
    }
    for (const [id, callbacks] of this.watchers) {
      const version = this.version(id);
      const read = Boolean(change.events && (!changed || changed.has(id))) ||
        Boolean(change.sessions && version !== this.versions.get(id));
      if (change.sessions) this.versions.set(id, version);
      if (read || change.sessions) for (const callback of callbacks) callback(read, true);
    }
  }
  receive(change: SyncChange) {
    this.invalidate(change);
    const selected = this.context.state.selection?.id;
    return Boolean(change.sessions || change.commands ||
      change.events && (!change.sessionIds || selected && change.sessionIds.includes(selected)));
  }
  draft(target: SessionTarget) { return restoreDraft(this.context.state.drafts, target)?.text ?? ""; }
  writeDraft(target: SessionTarget, text: string) {
    const key = draftKey(target), drafts = this.context.state.drafts;
    if (text) drafts.set(key, { text, mode: drafts.get(key)?.mode ?? "immediate" });
    else drafts.delete(key);
    this.context.draftChanged(target, text);
  }
  clearDraft(target: SessionTarget, text: string) {
    this.errors.delete(draftKey(target));
    if (this.context.state.drafts.get(draftKey(target))?.text === text) this.writeDraft(target, "");
  }
  error(target: SessionTarget) { return this.errors.get(draftKey(target)) ?? ""; }
  restore(id: string, timeline: TimelineController) {
    const saved = this.reading.get(id);
    if (saved) timeline.reading.restore(saved);
  }
  remember(id: string, timeline: TimelineController) {
    if (!this.context.state.authenticated) return;
    const position = timeline.reading.capture();
    this.reading.delete(id);
    if (!position.follow && position.anchor && position.epoch && position.sequence !== undefined) {
      this.reading.set(id, { ...position.anchor, epoch: position.epoch, sequence: position.sequence, eventId: position.eventId });
      while (this.reading.size > 256) this.reading.delete(this.reading.keys().next().value!);
    }
  }
  command(record: PendingCommand, result: Partial<CommandResult>) {
    if (record.origin === "panel") {
      const target = { id: record.command.sessionId, generation: record.command.generation };
      if (record.status === "rejected" && record.command.kind === "prompt" && !this.context.state.drafts.has(draftKey(target))) {
        this.writeDraft(target, record.command.text);
      }
      this.errors.delete(draftKey(target));
      if (record.status === "rejected") this.errors.set(draftKey(target), `Not delivered: ${result.error ?? "rejected"}. Draft kept; nothing was resent.`);
      while (this.errors.size > 100) this.errors.delete(this.errors.keys().next().value!);
    }
    this.invalidate({ events: true, sessionIds: [record.command.sessionId] });
  }
  clear() { this.queue.clear(); this.errors.clear(); this.reading.clear(); this.images.clear(); this.targets.clear(); this.inventory = undefined; }
}
