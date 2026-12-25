import { isNativeAdapter } from "../../../../src/sessions/session-visibility.ts";
import type { TimelineController } from "./controller.ts";
import type { Session, TimelineEntry } from "../../domain/model.ts";
import type { Direction } from "./state.ts";
import type { SyncPage, TimelinePage } from "./types.ts";
import { pageCursor } from "./state.ts";
import type { ReadingAnchor } from "./virtual-list.ts";
import { HISTORY_PAGE, JUMP_PAGE, messageJumpAnchor } from "./reading-view.ts";
import { coveredThrough, retainReadingWindow, sequenceIndex } from "./reading-window.ts";
import { cancelled } from "./history-validation.ts";
import { canFillHistory, historyEdgeDistance, needsHistoryHeadroom } from "./history-viewport.ts";
import { bootstrap, rebind } from "./source-handoff.ts";
import { validateBootstrap } from "./bootstrap-data.ts";
import { applyLiveUpdate } from "./live-update.ts";
import { getNetworkProfile } from "../../shared/network-profile.ts";
import type { RequestOptions } from "../../shared/request.ts";
import type { ScrollRead } from "./scroll-diagnostics.ts";

function readOptions(signal: AbortSignal): RequestOptions { return { signal, retry: 1 }; }

function pageKey(path: string) {
  return path.replace(/&limit=\d+/, "");
}

function pageSize(t: TimelineController) {
  const profile = getNetworkProfile();
  const cap = profile.constrained ? Math.min(HISTORY_PAGE, profile.suggestedHistoryPage) : HISTORY_PAGE;
  const height = t.ui?.events?.clientHeight ?? 0, total = t.list?.totalHeight ?? 0;
  if (!t.window.entries.length || total <= height) return cap;
  return Math.min(cap, Math.max(JUMP_PAGE, Math.ceil(t.window.entries.length * height * 2 / total)));
}

export function awaitingFirstJournal(t: TimelineController): boolean {
  return Boolean(t.sourceMissing && t.session?.connected && isNativeAdapter(t.session.adapter) && t.session.capabilities.prompt &&
    !t.session.lastResponse && !t.liveCursor && !t.userCursor && !t.hasEarlier && !t.window.entries.length);
}

export function firstMessageReady(t: TimelineController): boolean {
  if (t.list.items.length) return false;
  return awaitingFirstJournal(t) || Boolean(t.session?.connected && isNativeAdapter(t.session.adapter) &&
    t.session.capabilities.prompt && !t.session.lastResponse && t.mainTail &&
    !t.sourceUnavailable && t.windowReady && !t.loading && !t.hasEarlier);
}

export function resolveSourceErrorCode(t: TimelineController, error: Record<string, unknown>): string | null {
  if (typeof error.code === "string" && ["history_changed", "history_unavailable", "history_busy", "history_missing"].includes(error.code)) {
    return error.code;
  }
  if (error.kind === "http" && error.status === 502 && error.code === undefined &&
      t.session?.connected && isNativeAdapter(t.session.adapter) && t.session.capabilities.prompt &&
      !t.session.lastResponse && !t.list.items.length && !t.historyEpoch) {
    return "history_missing";
  }
  return null;
}

export function updateLoading(this: TimelineController) {
  const waiting = this.cached || this.loading ||
    (this.filling && this.historyDirection === "older" && !this.list.following && this.list.scrollTop < 48);
  const status = this.ui["history-loading"];
  const syncing = Boolean(this.session && this.visible &&
    (this.busy || this.syncPending || this.reconnecting || this.publication.active || this.reading.pending || this.messageRecovery.pending));
  const events = this.ui.events, busy = String(Boolean(waiting)), navigating = String(Boolean(this.historyNavigation));
  const cacheState = this.sourcePending ? "refreshing" : this.cached ? "restored" : "fresh";
  const firstMessage = String(firstMessageReady(this)), edge = waiting && !this.loading ? this.historyDirection ?? "" : "";
  if (events.ariaBusy !== busy) events.ariaBusy = busy;
  if (events.dataset.navigating !== navigating) events.dataset.navigating = navigating;
  if (events.dataset.cacheState !== cacheState) events.dataset.cacheState = cacheState;
  if (events.dataset.firstMessage !== firstMessage) events.dataset.firstMessage = firstMessage;
  if (status.dataset.edge !== edge) status.dataset.edge = edge;
  const text = status.firstElementChild;
  if (!text) throw new Error("History loading status is missing its label");
  const label = this.cached ? "" : edge === "older" ? "Loading earlier messages…" : "Loading conversation…";
  if (text.textContent !== label) text.textContent = label;
  const hidden = this.cached || !this.visible || !waiting || !this.list.items.length;
  if (status.hidden !== hidden) status.hidden = hidden;
  const indicator = this.ui["history-syncing"], hideSync = !syncing || !hidden;
  if (indicator.hidden !== hideSync) indicator.hidden = hideSync;
}

export async function sync(this: TimelineController, session: Session, externalSignal?: AbortSignal) {
  if (!this.session || this.session.id !== session.id || !session.capabilities.read) return;
  if (!isNativeAdapter(session.adapter) && session.generation !== this.session.generation) return;
  const activityChanged = this.session.activity !== session.activity;
  const generationChanged = this.session.generation !== session.generation;
  const connectionChanged = this.session.connected !== session.connected;
  const identityChanged = JSON.stringify(this.session.user) !== JSON.stringify(session.user);
  if (generationChanged) rebind(this, session);
  else if (connectionChanged && session.connected) this.retrySource();
  this.session = { ...session };
  if (this.busy || this.reading.pending) return;
  if (this.sourceUnavailable && performance.now() < this.sourceRetryAt) { this.moreSync = false; return; }
  const sourceWasUnavailable = this.sourceUnavailable || !this.ui["history-source-notice"].hidden;
  const version = this.version;
  const signal = this.signal(externalSignal);
  this.busy = true;
  this.updateLoading();
  try {
    if (this.sourcePending || !this.booted || !this.usersBooted) {
      await bootstrap(this, version, signal);
      return;
    }
    const result = await this.request<SyncPage>(this.path(`sync?after=${this.liveCursor}&usersAfter=${this.userCursor}&limit=200&excludeSubagents=true${this.scope()}`), readOptions(signal));
    if (!this.active(version) || signal.aborted) return;
    if (!result) throw new Error("Invalid timeline sync response");
    const source = validateBootstrap(result, this.session, this.historyEpoch, this.booted || this.usersBooted);
    applyLiveUpdate(this, source, activityChanged || identityChanged || generationChanged || connectionChanged || sourceWasUnavailable);
    if (sourceWasUnavailable) this.scheduleOlderUsers();
  } catch (error) {
    if (this.active(version)) throw error;
  } finally {
    if (this.active(version)) { this.busy = false; this.stateChanged(); this.messageRecovery.refresh(); }
  }
}

export function historyPath(this: TimelineController, direction: Direction | null, sequence?: number) {
  const boundary = sequence !== undefined ? `after=${Math.max(0, sequence - 1)}`
    : direction === "older" ? `before=${this.historyBefore?.oldest === this.window.oldest ? this.historyBefore.cursor : this.window.oldest}`
      : `after=${Math.max(coveredThrough(this.window.entries.at(-1)),
        this.historyAfter?.newest === this.window.newest ? this.historyAfter.cursor : this.window.newest)}`;
  const defer = direction === "older" && sequence === undefined ? "&deferActivity=true" : "";
  return this.path(`events?${boundary}&compact=true&visible=true&excludeSubagents=true&limit=${sequence === undefined ? pageSize(this) : JUMP_PAGE}${defer}${this.scope()}`);
}

export async function loadHistory(this: TimelineController, direction: Direction | null, sequence?: number,
  { follow = false, restoreSequence = null, readingAnchor, recoverReply = false, eventId }:
  { follow?: boolean; restoreSequence?: number | null; readingAnchor?: ReadingAnchor; recoverReply?: boolean; eventId?: string } = {}) {
  if (!this.visible || !this.session || this.sourcePending || this.sourceUnavailable || this.filling ||
      (sequence === undefined && (this.loading || !this.booted))) return;
  const version = this.version;
  const intent = this.reading.revision;
  const boundary = direction === "older" ? this.window.oldest : this.window.newest;
  const replyId = recoverReply ? this.session.lastResponse?.id : undefined;
  const revision = ++this.historyRevision;
  const controller = new AbortController();
  this.historyController = controller;
  this.historySequence = sequence;
  this.historyNavigation = sequence !== undefined && !recoverReply;
  this.historyDirection = direction;
  this.loading = sequence !== undefined;
  this.filling = sequence === undefined;
  if (!follow && !recoverReply) this.mainTail = false;
  this.fillDirection = sequence === undefined ? direction : "newer";
  this.stateChanged();
  const trace = sequence === undefined && direction === "older" && !follow ? this.scrollDiagnostics : undefined;
  let span: ScrollRead | undefined;
  try {
    const path = this.historyPath(direction, sequence);
    let page = this.cachedHistory(path, sequence);
    span = trace?.begin(this.historyBefore?.oldest === boundary ? this.historyBefore.cursor : boundary, Boolean(page));
    if (!page) {
      const started = performance.now();
      const response = await this.request(path, readOptions(this.signal(controller.signal)));
      span?.ready();
      if (!this.active(version) || revision !== this.historyRevision || sequence !== undefined && intent !== this.reading.revision) return;
      if (sequence === undefined && boundary !== (direction === "older" ? this.window.oldest : this.window.newest)) {
        this.fillCursor = null;
        return;
      }
      if (sequence === undefined) this.historyLatency = Math.min(2000, (this.historyLatency + performance.now() - started) / 2);
      page = this.validatePage(response);
      this.sourceRecovered();
      if ((sequence === undefined && direction === "older") || page.hasMore) this.historyPages.set(pageKey(path), page);
    }
    if (!this.active(version) || revision !== this.historyRevision || sequence !== undefined && intent !== this.reading.revision) return;
    if (recoverReply && (!this.visible || !this.mainTail || !this.list.following || this.session.lastResponse?.id !== replyId ||
        sequence! < this.latestUserSequence || this.outbox.blocksReply(sequence!, this.historyEpoch, this.session) ||
        sequenceIndex(this.window.entries, sequence!) >= 0)) return;
    if (recoverReply) {
      const retained = retainReadingWindow(this, page, this.historyEpoch, follow);
      if (retained) page = retained;
      else if (page.hasEarlier && page.oldestCursor !== null) {
        const response = await this.request(this.path(
          `events?before=${page.oldestCursor}&compact=true&visible=true&excludeSubagents=true&limit=${pageSize(this)}${this.scope()}`),
        readOptions(this.signal(controller.signal)));
        if (!this.active(version) || revision !== this.historyRevision || intent !== this.reading.revision) return;
        const before = this.validatePage(response);
        page = { ...page, events: [...before.events, ...page.events], hasEarlier: before.hasEarlier,
          oldestCursor: before.oldestCursor ?? page.oldestCursor, scanBefore: before.scanBefore };
        page = retainReadingWindow(this, page, this.historyEpoch, follow) ?? page;
      }
    }
    const keepFollowing = follow && this.mainTail && this.list.following;
    if (sequence !== undefined) {
      const index = sequenceIndex(page.events, sequence);
      const target = page.events[index];
      if (!target || eventId && target.event.id !== eventId ||
          !readingAnchor && !recoverReply && target.event.type !== "user.message" && target.event.type !== "assistant.message") {
        throw new Error("The selected history position is no longer available.");
      }
      const selected = recoverReply ? null : this.activeSequence;
      const end = index + 1;
      const next = recoverReply && !keepFollowing ? { ...page, events: page.events.slice(0, end),
        cursor: sequence, hasMore: page.hasMore || end < page.events.length } : page;
      const commit = () => {
        if (!this.active(version) || revision !== this.historyRevision || intent !== this.reading.revision) return;
        if (recoverReply && (this.session?.lastResponse?.id !== replyId || !this.mainTail || !this.list.following ||
            sequence < this.latestUserSequence || this.outbox.blocksReply(sequence, this.historyEpoch, this.session))) return;
        const ready = recoverReply ? retainReadingWindow(this, next, this.historyEpoch, keepFollowing) ?? next : next;
        // The committed window can render live progress again if it reaches the tail.
        this.historyNavigation = false;
        this.reading.commit(ready, { follow: recoverReply || keepFollowing, tail: keepFollowing,
          activeSequence: selected, anchorSequence: sequence,
          anchor: recoverReply ? undefined : readingAnchor ?? messageJumpAnchor(target, ready) });
        this.stateChanged();
      };
      this.reading.publish(commit, { version, revision: intent, automatic: recoverReply });
      return;
    }
    // Fetch ahead of fast scrolling, but defer merging until the nearby page is needed.
    if (!this.needsHistory(direction, keepFollowing) ||
        (!keepFollowing && this.historyPages.peek(pageKey(path)) && !this.needsHistory(direction, false, true))) {
      span?.prefetched();
      this.fillCursor = null;
      return;
    }
    const oldest = this.window.oldest;
    const anchor = keepFollowing || !page.events.length ? null : this.list.anchor();
    const anchorIndex = anchor ? this.list.positions.get(anchor.key) : undefined;
    const anchorSequence = anchorIndex === undefined ? undefined : this.list.items[anchorIndex]?.sequence;
    span?.apply(page.events.at(-1)?.sequence);
    this.window.merge(page.events, keepFollowing ? "newer" : direction ?? "newer", anchorSequence);
    if (keepFollowing && !recoverReply) {
      this.live.merge(page.events);
      this.liveEarlier ||= page.hasEarlier;
    }
    if (direction === "older" && page.scanBefore !== undefined) {
      this.historyBefore = { oldest: this.window.oldest, cursor: page.scanBefore };
    }
    if (direction !== "older") this.historyAfter = {
      newest: this.window.newest, cursor: pageCursor(page, page.highWatermark),
    };
    this.hasEarlier = direction === "older" ? page.hasEarlier || (page.oldestCursor !== null && this.window.oldest! > page.oldestCursor)
      : this.hasEarlier || (oldest !== null && this.window.oldest! > oldest);
    this.mainTail = keepFollowing || (direction !== "older" && this.list.following && this.window.newest >= this.live.newest && !page.hasMore);
    this.paint(this.mainTail);
  } catch (error) {
    span?.finish(cancelled(error) ? "cancelled" : "failed");
    if (this.active(version) && revision === this.historyRevision && !cancelled(error)) {
      if (sequence !== undefined) {
        if (!recoverReply) this.reading.changed();
        this.activate(restoreSequence);
        if (!this.windowReady && this.booted) {
          this.window.replace(this.live.entries);
          this.windowReady = true;
          this.mainTail = true;
          this.hasEarlier = this.liveEarlier;
          this.paint(true);
        }
      }
      this.onError(error);
    }
  } finally {
    span?.finish();
    if (this.active(version) && revision === this.historyRevision) {
      this.loading = Boolean(this.session && !this.windowReady);
      this.filling = false;
      this.historyController = null;
      this.historySequence = undefined;
      this.historyNavigation = false;
      this.stateChanged();
      this.fillViewport();
    }
  }
}

export function cachedHistory(this: TimelineController, path: string, sequence?: number): TimelinePage | undefined {
  const exact = this.historyPages.get(pageKey(path));
  if (exact || sequence === undefined) return exact;
  const fromTarget = (page: Pick<TimelinePage, "highWatermark" | "hasEarlier" | "hasMore"> & { events: readonly TimelineEntry[] }): TimelinePage | undefined => {
    const index = sequenceIndex(page.events, sequence);
    if (index < 0 || page.events[index].event.type === "assistant.activity") return;
    // At the live end, fill the rest of the jump page with preceding context.
    const start = page.hasMore ? index : Math.max(0, Math.min(index, page.events.length - JUMP_PAGE));
    const events = page.events.slice(start, start + JUMP_PAGE);
    return { ...page, events, oldestCursor: events[0].sequence, cursor: coveredThrough(events.at(-1)),
      hasEarlier: page.hasEarlier || start > 0, hasMore: page.hasMore || start + events.length < page.events.length };
  };
  const live = fromTarget({ events: this.live.entries, highWatermark: this.liveCursor,
    hasEarlier: this.liveEarlier, hasMore: this.moreEvents });
  if (live) return live;
  for (const [key, page] of this.historyPages.values) {
    const cached = fromTarget(page);
    if (cached) { this.historyPages.get(key); return cached; }
  }
}

export function needsHistory(this: TimelineController, direction: Direction | null, follow: boolean, apply = false) {
  if (direction === "older" ? !this.hasEarlier : direction !== "newer" || this.window.newest >= this.live.newest) return false;
  const viewport = this.ui.events;
  if (follow) return needsHistoryHeadroom(this.list.totalHeight, viewport.clientHeight) && canFillHistory(this.window);
  const distance = direction === "older" ? this.list.scrollTop : this.list.distanceFromEnd;
  const threshold = apply ? historyEdgeDistance(viewport.clientHeight) : this.prefetchDistance();
  if (!apply && direction === "older") this.scrollDiagnostics?.check(distance, threshold);
  return distance < threshold;
}

export function fillViewport(this: TimelineController) {
  if (!this.visible || this.sourcePending || this.sourceUnavailable || this.restoringView || this.publication.active || this.fillFrame) return;
  this.fillFrame = requestAnimationFrame(() => {
    this.fillFrame = 0;
    if (!this.visible || this.sourcePending || !this.ui.events.clientHeight ||
        !this.session || !this.booted || this.loading || this.filling) return;
    if (!this.window.entries.length) {
      if (this.hasEarlier && this.historyBefore?.cursor) void this.loadHistory("older", undefined, { follow: true });
      return;
    }
    const follow = this.mainTail && this.list.following;
    const direction = follow ? "older" : this.fillDirection;
    if (!this.needsHistory(direction, follow)) return;
    const key = pageKey(this.historyPath(direction));
    if (!follow && this.historyPages.peek(key) && !this.needsHistory(direction, false, true)) return;
    const cursor = `${this.version}:${key}`;
    if (cursor === this.fillCursor) return;
    this.fillCursor = cursor;
    void this.loadHistory(direction, undefined, { follow });
  });
}

export function cancelHistory(this: TimelineController) {
  this.historyRevision = (this.historyRevision ?? 0) + 1;
  this.fillCursor = null;
  this.historyController?.abort();
  this.historyController = null;
  this.historySequence = undefined;
  this.historyNavigation = false;
  this.loading = Boolean(this.session && !this.windowReady);
  this.filling = false;
}
