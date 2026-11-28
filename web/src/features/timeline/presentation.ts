import { projectTimeline, presentTimeline, type TimelineItem } from "../../domain/model.ts";
import type { TimelineController } from "./controller.ts";
import type { ReadingAnchor } from "./virtual-list.ts";

export function paint(this: TimelineController, follow: boolean, anchor?: ReadingAnchor | null) {
  this.projectionDirty = true;
  if (!this.visible || this.publication.defer(follow, anchor)) return;
  if (this.toolUpdates.size) {
    const calls = new Set<string>();
    for (const item of this.window.entries) if (item.event.data.toolCallId) calls.add(this.callKey(item.event));
    for (const key of this.toolUpdates.keys()) if (!calls.has(key)) this.toolUpdates.delete(key);
  }
  const entries = this.toolUpdates.size
    ? [...this.window.entries, ...this.toolUpdates.values()].sort((a, b) => a.sequence - b.sequence) : this.window.entries;
  const projected = projectTimeline(entries, { mergeConnectionGenerations: this.session?.adapter === "extension",
    sessionIdle: this.session?.activity === "idle", agents: this.agents }).map(item => this.decorate(item));
  const outgoingWindow = this.mainTail ? undefined : { epoch: this.historyEpoch, newest: this.window.newest };

  let publishCount = projected.length;
  if (this.outbox.awaitingNative(this.session, outgoingWindow)) {
    for (const [index, item] of projected.entries()) {
      if (this.outbox.needsIdentity(item, this.historyEpoch, this.session)) {
        const cached = this.fullEvents.peek(item.event.id);
        if (cached?.event || cached?.error || !this.outbox.canReadIdentity(item, this.historyEpoch, this.session)) {
          this.outbox.unavailableIdentity(item, this.historyEpoch, this.session);
        } else {
          publishCount = Math.min(publishCount, index);
          if (!cached && this.pendingDetails.size < 4) this.messageRecovery.load(item);
        }
      }
    }
    const awaiting = projected.findIndex(item => this.outbox.awaitsReceipt(item, this.historyEpoch, this.session));
    if (awaiting >= 0) publishCount = Math.min(publishCount, awaiting);
  }

  const startupOnly = !this.hasEarlier && this.mainTail && projected.every(item =>
    ["session.start", "session.model_change", "session.title_changed"].includes(item.event.type));
  const items = presentTimeline(startupOnly ? [] : publishCount < projected.length ? projected.slice(0, publishCount) : projected, this.session);
  // A raw read or a gated projection is not yet a replacement for the local message.
  const keys = new Map<string, TimelineItem>();
  const replacements = this.outbox.reconcile(items, (key, item) => keys.set(key, item));
  if (keys.size) this.list.reconcileKeys(keys);
  const tail = items.at(-1);
  const liveTail = !this.sourcePending && !this.sourceUnavailable && this.window.newest !== null &&
    (this.live.newest === null || this.window.newest >= this.live.newest);
  this.render.setRunningEntry(liveTail && !this.outbox.awaitingNative(this.session) && tail &&
    (tail.tool || tail.agentTask || tail.event.type === "assistant.message") ? tail.key : null);
  items.push(...this.outbox.project(this.session, outgoingWindow));
  this.messageArrival.prepare(items, this.windowReady,
    follow && !this.loading && !this.cached && !this.restoringView && !this.sourcePending && !this.sourceUnavailable, replacements);
  this.ui.events.dataset.bufferedEvents = String(this.window.entries.length);
  this.ui.events.dataset.oldestSequence = String(this.window.oldest ?? 0);
  this.ui.events.dataset.bufferedUsers = String(items.reduce((count, item) => count + (item.isUserMessage ? 1 : 0), 0));
  this.ui.events.dataset.bufferBytes = String(this.window.weight);
  this.ui.events.dataset.cachedPages = String(this.historyPages.values.size);
  this.ui["history-empty"].textContent = this.sourceUnavailable ? "Copilot history unavailable."
    : this.loading && !items.length ? "Loading conversation…" : this.session?.connected ? "" : "No conversation events recorded.";
  this.projectionDirty = false;
  this.list.setItems(items, { follow, anchor });
  if (this.detailBase) {
    const current: TimelineItem | undefined = items.find(item => item.key === this.detailBase?.key);
    if (current) this.detailBase = current;
    this.refreshToolDialog();
  }
  this.messageRecovery.refresh();
}
