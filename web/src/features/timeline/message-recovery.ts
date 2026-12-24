import type { TimelineController } from "./controller.ts";
import type { TimelineItem } from "../../domain/model.ts";
import type { MessageDetail } from "./types.ts";
import { cancelled, validObject } from "./history-validation.ts";

export function retryableMessageRead(error: unknown) {
  return validObject(error) && (["history_changed", "history_unavailable", "history_busy", "history_missing"].includes(String(error.code)) ||
    error.kind === "network" || error.kind === "http" && [404, 409, 429, 500, 502, 503, 504].includes(Number(error.status)));
}
export function missingNativeReply(session: TimelineController["session"]) {
  return Boolean(session?.lastResponse && !session.connected && session.nativeDirectory === "missing" && session.processState === "missing");
}

export class MessageRecovery {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private wakeAt = Infinity;
  private resolvedReply: string | null = null;
  private pendingPaint = false;
  private readonly timeline: TimelineController;
  constructor(timeline: TimelineController) { this.timeline = timeline; }

  get pending() {
    const t = this.timeline;
    for (const [id, detail] of t.fullEvents.values) {
      if (detail.loading || detail.retryAt !== undefined &&
          (t.list.mounted.has(`event:${id}`) || t.mainTail && t.session?.lastResponse?.id === id)) return true;
    }
    return false;
  }
  private obsolete(sequence: number) {
    const t = this.timeline;
    return sequence < t.latestUserSequence || t.outbox.blocksReply(sequence, t.historyEpoch, t.session);
  }
  clear() {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.wakeAt = Infinity;
    this.resolvedReply = null;
    this.pendingPaint = false;
  }
  reconnect() {
    this.clear();
    for (const [id, detail] of [...this.timeline.fullEvents.values]) {
      if (detail.error) this.timeline.fullEvents.set(id, { ...detail, retryAt: 0 });
    }
  }
  sourceRecovered() {
    for (const [id, detail] of [...this.timeline.fullEvents.values]) {
      if (detail.sourceMissing) this.timeline.fullEvents.set(id, { ...detail, sourceMissing: false, retryAt: 0 });
    }
  }
  private wake(at: number) {
    if (at >= this.wakeAt) return;
    clearTimeout(this.timer);
    this.wakeAt = at;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.wakeAt = Infinity;
      if (!this.timeline.visible) return;
      if (this.timeline.sourceUnavailable) this.timeline.onHistoryReset?.();
      else this.refresh();
    }, Math.max(0, at - Date.now()));
  }
  visible(item: TimelineItem, scan: { viewport?: DOMRect } = {}) {
    if (this.timeline.sourcePending || item.tool || item.replyGroup || item.speakerHeader || !item.event.data.contentTruncated) return;
    const cached = this.timeline.fullEvents.get(item.event.id);
    if (cached?.event || cached?.loading || cached?.error && cached.retryAt === undefined) return;
    const wrapper = this.timeline.list.cache.get(item.key)?.wrapper;
    if (!wrapper) return;
    const bounds = wrapper.getBoundingClientRect();
    const viewport = scan.viewport ??= this.timeline.ui.events.getBoundingClientRect();
    if (bounds.bottom <= viewport.top || bounds.top >= viewport.bottom) return;
    if (cached?.retryAt && cached.retryAt > Date.now()) this.wake(cached.retryAt);
    else this.load(item);
  }
  ensureItem(item: TimelineItem) {
    if (this.timeline.sourcePending || item.tool || item.replyGroup || item.speakerHeader || !item.event.data.contentTruncated) return;
    const cached = this.timeline.fullEvents.get(item.event.id);
    if (cached?.event || cached?.loading || cached?.error && cached.retryAt === undefined) return;
    if (cached?.retryAt && cached.retryAt > Date.now()) this.wake(cached.retryAt);
    else this.load(item);
  }
  refresh() {
    if (this.pendingPaint && !this.timeline.list.interacting) {
      this.pendingPaint = false;
      this.timeline.schedulePaint();
    }
    this.refreshMessages();
    this.timeline.updateLoading();
  }
  private refreshMessages() {
    const t = this.timeline;
    if (!t.visible || !t.session || !t.booted || t.sourcePending || t.sourceUnavailable) return;
    const scan = {};
    for (const key of t.list.mounted) {
      const index = t.list.positions.get(key), item = index === undefined ? undefined : t.list.items[index];
      if (item) this.visible(item, scan);
    }
    const id = t.session.lastResponse?.id;
    if (t.session.adapter !== "extension" || !id || this.resolvedReply === id ||
        !t.mainTail || !t.list.following || t.activeSequence !== null || t.pendingJump !== null ||
        t.loading || t.busy || t.publication.active || t.reading.pending) return;
    if (t.window.entries.some(entry => entry.event.id === id)) { this.resolvedReply = id; return; }
    const cached = t.fullEvents.peek(id);
    if (cached?.event && cached.sequence !== undefined && this.obsolete(cached.sequence)) return;
    if (cached?.loading || cached?.error && cached.retryAt === undefined) return;
    if (cached?.retryAt && cached.retryAt > Date.now()) this.wake(cached.retryAt);
    else this.read(id);
  }
  load(item: TimelineItem, offset?: number) { this.read(item.event.id, item, offset); }

  private read(id: string, item?: TimelineItem, offset?: number) {
    const t = this.timeline;
    const activeView = item ? (t.visible || t.panelActive) : t.visible;
    if (!activeView || !t.session || t.sourcePending || t.pendingDetails.has(`event:${id}`)) return;
    const version = t.version, generation = t.session.generation, epoch = t.historyEpoch;
    if (offset !== undefined && (!epoch || !item || item.event.sessionId !== t.session.id ||
        item.event.generation !== `native:${epoch}` || !Number.isSafeInteger(offset) || offset < 0)) return;
    const cached = t.fullEvents.peek(id);
    const recorded = !item && cached?.event && Number.isSafeInteger(cached.sequence) ? cached : undefined;
    const failures = cached?.failures ?? 0;
    const current = () => Boolean(t.active(version) && t.session?.generation === generation && t.historyEpoch === epoch &&
      (item || t.session?.lastResponse?.id === id));
    const loading = { ...(offset !== undefined ? cached : {}), loading: true, failures };
    t.fullEvents.set(id, loading);
    t.fullEventsVersion++;
    if (cached?.error) t.schedulePaint();
    t.queueDetail(`event:${id}`, async () => {
      try {
        if (!current()) return;
        const params = item ? `?sequence=${item.sequence}${offset === undefined ? "" : `&offset=${offset}`}` : "";
        const result = recorded ?? await t.request<MessageDetail>(t.path(`events/${encodeURIComponent(id)}${params}`), { signal: t.signal() });
        if (!current()) return;
        if (!result || !result.event || !validObject(result.event.data) || result.event.id !== id ||
            result.event.sessionId !== t.session!.id) throw new Error("Invalid message detail response");
        if (offset !== undefined && (result.historyEpoch !== epoch || result.event.generation !== item!.event.generation ||
            result.sequence !== item!.sequence || result.event.data.contentOffset !== offset)) throw new Error("Message segment changed");
        t.acceptSource(result);
        if (!item && (result.event.type !== "assistant.message" || result.event.data.agentId || result.event.data.parentToolCallId ||
            result.event.data.phase === "reasoning" || !Number.isSafeInteger(result.sequence) || result.sequence! <= 0)) {
          throw new Error("Invalid recorded reply identity");
        }
        if (item) for (const key of ["user", "model", "modelName", "agentId", "agentName", "agentDisplayName", "agentDescription", "parentId", "parentToolCallId"]) {
          if (result.event.data[key] === undefined && item.event.data[key] !== undefined) result.event.data[key] = item.event.data[key];
        }
        t.fullEvents.set(id, result);
        t.fullEventsVersion++;
        if (offset !== undefined && t.list.mounted.has(item!.key)) {
          t.paint(false, { key: item!.key, offset: 0, alignStart: true });
        }
        if (!item) {
          if (t.window.entries.some(entry => entry.event.id === id)) { this.resolvedReply = id; return; }
          if (!t.visible || this.obsolete(result.sequence!) || !t.mainTail || !t.list.following || t.activeSequence !== null ||
              t.pendingJump !== null || t.busy || t.publication.active) return;
          // Prepare contiguous history before publication; never splice an older reply into an unrelated tail.
          const follow = result.sequence! > t.window.newest;
          t.cancelHistory();
          await t.loadHistory("newer", result.sequence, { follow, recoverReply: true });
          if (!current()) return;
          if (!t.window.entries.some(entry => entry.event.id === id)) {
            if (!t.visible || !t.mainTail || !t.list.following || t.publication.active || t.reading.pending || this.obsolete(result.sequence!)) return;
            throw Object.assign(new Error("Recorded reply window could not be read yet"), { code: "history_unavailable" });
          }
          this.resolvedReply = id;
        }
      } catch (error) {
        if (!current() || cancelled(error)) return;
        if (offset !== undefined && cached?.event) {
          t.fullEvents.set(id, cached);
          if (validObject(error) && error.code === "history_changed") t.handleSourceError(error);
          else t.notify("Could not load this part. Select it again to retry.");
          return;
        }
        const missing = validObject(error) && (error.status === 404 || error.code === "history_missing");
        const lost = missingNativeReply(t.session);
        const retryAt = retryableMessageRead(error) && !lost ? Date.now() + Math.min(30000, 1000 * 2 ** Math.min(failures, 5)) : undefined;
        const message = lost ? "Native history is missing on this machine and the session has ended. Restore that history to recover the recorded reply; no input was resent."
          : retryAt === undefined ? "Recorded message could not be loaded. Retry the history read; do not resend the input." : missing
          ? "Recorded message not found in native history. Reads will retry automatically; no input was resent."
          : "Recorded message could not be read yet. Retrying history only; no input was resent.";
        t.fullEvents.set(id, { error: message, failures: failures + 1, retryAt, sourceMissing: lost });
        t.fullEventsVersion++;
        if (retryAt !== undefined) this.wake(retryAt);
        t.onError(error, { handledLocally: true });
        if (!item && current()) {
          t.ui["history-source-message"].textContent = lost || retryAt === undefined ? message : !t.session!.connected
            ? "Session offline. Recorded reply reads will resume automatically when history is available; no input was resent."
            : missing ? "Recorded reply not found in native history. Reads will retry automatically; no input was resent."
              : "Recorded reply could not be read yet. Retrying history only; no input was resent.";
          t.ui["history-source-notice"].hidden = false;
        }
      } finally {
        if (!current() && t.fullEvents.peek(id) === loading) { t.fullEvents.delete(id); t.fullEventsVersion++; }
        if (current()) {
          // Keep fetching visible previews, but publish their new heights once
          // per gesture rather than rebuilding the history window for each read.
          if (item && !item.isUserMessage && offset === undefined && t.visible && !t.list.following && t.list.interacting) {
            this.pendingPaint = true;
          } else t.schedulePaint();
        }
        t.updateLoading();
      }
    });
    t.updateLoading();
  }
}
