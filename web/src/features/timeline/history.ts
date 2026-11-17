import type { TimelineController } from "./controller.ts";
import type { Session } from "../../domain/model.ts";
import type { Direction } from "./state.ts";
import type { SyncPage, TimelinePage } from "./types.ts";
import { pageCursor } from "./state.ts";
import type { ReadingAnchor } from "./virtual-list.ts";

export const HISTORY_PAGE = 500;
export const INITIAL_PAGE = 80;
export const JUMP_PAGE = 80;
export const USER_PAGE = 1000;
export const validObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
export const cancelled = (error: unknown) => validObject(error) && (error.kind === "cancelled" || error.name === "AbortError");

export function updateLoading(this: TimelineController) {
  const waiting = this.cached || this.loading || (this.filling && this.historyDirection === "older" && this.ui.events.scrollTop < 48);
  const status = this.ui["history-loading"];
  const syncing = Boolean(this.session && this.visible && (this.busy || this.syncPending || this.reconnecting || this.messageRecovery.pending));
  this.ui.events.setAttribute("aria-busy", String(Boolean(waiting)));
  this.ui.events.dataset.navigating = String(this.historySequence !== undefined);
  this.ui.events.dataset.cacheState = this.cached ? "restored" : "fresh";
  this.ui.events.dataset.firstMessage = String(Boolean(this.session?.connected && this.session.adapter === "extension" &&
    this.session.capabilities.prompt && !this.session.lastResponse && !this.list.items.length && this.mainTail &&
    (this.sourceMissing && !this.historyEpoch ||
      !this.sourceUnavailable && this.windowReady && !this.loading && !this.hasEarlier)));
  status.dataset.edge = waiting && !this.loading ? this.historyDirection ?? "" : "";
  const text = status.firstElementChild;
  if (!text) throw new Error("History loading status is missing its label");
  text.textContent = this.cached ? "" : status.dataset.edge === "older" ? "Loading earlier messages…" : "Loading conversation…";
  status.hidden = this.cached || !this.visible || !waiting || !this.list.items.length;
  this.ui["history-syncing"].hidden = !syncing || !status.hidden;
}

export async function sync(this: TimelineController, session: Session, externalSignal?: AbortSignal) {
  if (!this.session || this.session.id !== session.id || !session.capabilities.read) return;
  if (session.adapter !== "extension" && session.generation !== this.session.generation) return;
  const activityChanged = this.session.activity !== session.activity;
  const generationChanged = this.session.generation !== session.generation;
  const reconnected = !this.session.connected && session.connected;
  const identityChanged = JSON.stringify(this.session.user) !== JSON.stringify(session.user);
  if (generationChanged) this.select(session);
  else if (reconnected) this.retrySource();
  this.session = { ...session };
  if (this.busy) return;
  if (this.sourceUnavailable && performance.now() < this.sourceRetryAt) { this.moreSync = false; return; }
  const sourceWasUnavailable = this.sourceUnavailable || !this.ui["history-source-notice"].hidden;
  const version = this.version;
  const signal = this.signal(externalSignal);
  this.busy = true;
  this.updateLoading();
  try {
    if (!this.booted && !this.usersBooted && session.adapter === "extension") {
      let legacy = false;
      const response = await this.request<SyncPage>(this.path(`bootstrap?limit=${INITIAL_PAGE}`), { signal }).catch(error => {
        if (validObject(error) && error.kind === "http" && error.status === 404) { legacy = true; return null; }
        throw error;
      });
      if (!this.active(version)) return;
      if (!legacy) {
        if (!response) throw new Error("Invalid initial timeline response");
        this.acceptSource(response);
        const page = this.validatePage(response.events), users = this.validateUsers(response.users);
        this.sourceRecovered();
        this.rangedHistory = page.scanBefore !== undefined;
        this.live.replace(page.events);
        this.liveEarlier = page.hasEarlier;
        this.liveCursor = pageCursor(page, response.highWatermark);
        this.users.replace(users.messages);
        this.latestUserSequence = this.users.newest;
        this.userCursor = pageCursor(users, response.highWatermark);
        this.usersEarlier = users.hasEarlier;
        this.booted = this.usersBooted = true;
        if (this.activeSequence === null) {
          const retained = this.sourceResetView;
          this.window.replace(page.events);
          this.historyBefore = page.scanBefore === undefined ? null : { oldest: this.window.oldest, cursor: page.scanBefore };
          this.windowReady = true;
          this.hasEarlier = page.hasEarlier;
          this.loading = false;
          this.mainTail = retained?.follow ?? true;
          this.paint(this.mainTail, retained?.anchor);
          this.sourceResetView = null;
        }
        this.paintUsers(true);
        this.stateChanged();
        this.scheduleOlderUsers();
        this.fillViewport();
        if (this.visible && this.pendingJump !== null) {
          const sequence = this.pendingJump;
          this.pendingJump = null;
          await this.jump(sequence);
        }
        return;
      }
    }
    if (!this.booted || !this.usersBooted) {
      const pending = [];
      if (!this.booted) pending.push((async () => {
        const response = await this.request(this.path(`events?tail=true&visible=true&compact=true&limit=${HISTORY_PAGE}${this.scope()}`), { signal });
        if (!this.active(version)) return;
        const page = this.validatePage(response);
        this.sourceRecovered();
        this.rangedHistory = page.scanBefore !== undefined;
        this.live.replace(page.events);
        this.liveEarlier = page.hasEarlier;
        this.liveCursor = pageCursor(page, page.highWatermark);
        if (session.adapter !== "extension") this.userCursor = this.liveCursor;
        this.booted = true;
        // A user jump owns the reading window, even if the initial live-tail request finishes later.
        if (this.activeSequence === null) {
          const retained = this.sourceResetView;
          this.window.replace(page.events);
          this.historyBefore = page.scanBefore === undefined ? null : { oldest: this.window.oldest, cursor: page.scanBefore };
          this.windowReady = true;
          this.hasEarlier = page.hasEarlier;
          this.loading = false;
          this.mainTail = retained?.follow ?? true;
          this.paint(this.mainTail, retained?.anchor);
          this.sourceResetView = null;
        }
        this.stateChanged();
        this.fillViewport();
        if (this.visible && this.pendingJump !== null) {
          const sequence = this.pendingJump;
          this.pendingJump = null;
          await this.jump(sequence);
        }
      })());
      if (!this.usersBooted && session.adapter === "extension") pending.push((async () => {
        const response = await this.request(this.path(`user-messages?tail=true&limit=${USER_PAGE}${this.scope()}`), { signal });
        if (!this.active(version)) return;
        const users = this.validateUsers(response);
        this.users.replace(users.messages);
        this.latestUserSequence = this.users.newest;
        this.userCursor = pageCursor(users, users.highWatermark);
        this.usersEarlier = users.hasEarlier;
        this.usersBooted = true;
        this.paintUsers(true);
        this.scheduleOlderUsers();
      })());
      if (session.adapter !== "extension") this.usersBooted = true;
      const results = await Promise.allSettled(pending);
      const failed = results.find((result) => result.status === "rejected");
      if (failed) throw failed.reason;
      if (sourceWasUnavailable && this.windowReady) this.paint(this.mainTail && this.list.following);
      return;
    }
    const result = await this.request<SyncPage>(this.path(`sync?after=${this.liveCursor}&usersAfter=${this.userCursor}&limit=200${this.scope()}`), { signal });
    if (!this.active(version)) return;
    if (!result) throw new Error("Invalid timeline sync response");
    this.acceptSource(result);
    const events = this.validatePage(result.events);
    const users = this.validateUsers(result.users);
    this.sourceRecovered();
    this.rangedHistory ||= events.scanBefore !== undefined;
    this.liveCursor = pageCursor(events, result.highWatermark);
    this.userCursor = pageCursor(users, result.highWatermark);
    this.ui.events.dataset.syncedThrough = String(this.liveCursor);
    this.ui["user-message-markers"].dataset.syncedThrough = String(this.userCursor);
    const liveOldest = this.live.oldest;
    this.live.merge(events.events);
    this.liveEarlier ||= liveOldest !== null && this.live.oldest! > liveOldest;
    const agentsChanged = this.agents.observe(events.events, this.session.adapter === "extension");
    const detailUpdates = this.detailKey ? events.events.filter((item) =>
      ["tool.execution_start", "tool.execution_complete"].includes(item.event.type) && this.callKey(item.event) === this.detailKey) : [];
    if (detailUpdates.length) this.detailEvents.merge(detailUpdates);
    let changed = false;
    if (this.mainTail && !this.loading) {
      const oldest = this.window.oldest;
      changed = this.window.merge(events.events);
      this.hasEarlier ||= oldest !== null && this.window.oldest! > oldest;
    } else {
      const visibleCalls = new Set(this.window.entries.filter((item) => item.event.data.toolCallId).map((item) => this.callKey(item.event)));
      const updates = events.events.filter((item) => item.event.data.toolCallId && visibleCalls.has(this.callKey(item.event)));
      for (const update of updates) this.toolUpdates.set(this.callKey(update.event), update);
      changed = updates.length > 0;
    }
    if (users.messages.length) {
      const oldest = this.users.oldest;
      this.users.merge(users.messages);
      this.latestUserSequence = Math.max(this.latestUserSequence, this.users.newest);
      this.usersEarlier ||= oldest !== null && this.users.oldest! > oldest;
      this.paintUsers(this.userList.following);
    }
    if (changed || activityChanged || agentsChanged || identityChanged || generationChanged || sourceWasUnavailable) this.paint(this.mainTail && this.list.following);
    if (sourceWasUnavailable) this.scheduleOlderUsers();
    if (detailUpdates.length) {
      const detail = this.refreshToolDialog();
      if (detail) this.loadTool(detail);
    }
    this.moreSync = events.hasMore || users.hasMore;
  } catch (error) {
    if (this.active(version)) throw error;
  } finally {
    if (this.active(version)) { this.busy = false; this.stateChanged(); this.messageRecovery.refresh(); }
  }
}

export function historyPath(this: TimelineController, direction: Direction | null, sequence?: number) {
  const boundary = sequence !== undefined ? `after=${Math.max(0, sequence - 1)}`
    : direction === "older" ? `before=${this.historyBefore?.oldest === this.window.oldest ? this.historyBefore.cursor : this.window.oldest}`
      : `after=${this.historyAfter?.newest === this.window.newest ? this.historyAfter.cursor : this.window.newest}`;
  return this.path(`events?${boundary}&compact=true&visible=true&limit=${sequence === undefined ? HISTORY_PAGE : JUMP_PAGE}${this.scope()}`);
}

export async function loadHistory(this: TimelineController, direction: Direction | null, sequence?: number,
  { follow = false, restoreSequence = null, readingAnchor, recoverReply = false }:
  { follow?: boolean; restoreSequence?: number | null; readingAnchor?: ReadingAnchor; recoverReply?: boolean } = {}) {
  if (!this.visible || !this.session || this.sourceUnavailable || this.filling || (sequence === undefined && (this.loading || !this.booted))) return;
  const version = this.version;
  const revision = ++this.historyRevision;
  const controller = new AbortController();
  this.historyController = controller;
  this.historySequence = sequence;
  this.historyDirection = direction;
  this.loading = sequence !== undefined;
  this.filling = sequence === undefined;
  if (!follow && !recoverReply) this.mainTail = false;
  this.fillDirection = sequence === undefined ? direction : "newer";
  this.stateChanged();
  try {
    const path = this.historyPath(direction, sequence);
    let page = this.cachedHistory(path, sequence);
    if (!page) {
      const started = performance.now();
      const response = await this.request(path, { signal: this.signal(controller.signal) });
      if (!this.active(version) || revision !== this.historyRevision) return;
      if (sequence === undefined) this.historyLatency = Math.min(2000, (this.historyLatency + performance.now() - started) / 2);
      page = this.validatePage(response);
      this.sourceRecovered();
      if ((sequence === undefined && direction === "older") || page.hasMore) this.historyPages.set(path, page);
    }
    if (!this.active(version) || revision !== this.historyRevision) return;
    if (recoverReply && (!this.visible || !this.mainTail || !this.list.following ||
        this.window.entries.some(item => item.sequence === sequence))) return;
    const oldest = this.window.oldest;
    const keepFollowing = follow && this.mainTail && this.list.following;
    // Fetch ahead of fast scrolling, but defer merging until the nearby page is needed.
    if (sequence === undefined && (!this.needsHistory(direction, keepFollowing) ||
        (this.historyPages.peek(path) && !this.needsHistory(direction, keepFollowing, true)))) return;
    const anchor = this.list.anchor();
    const anchorIndex = anchor ? this.list.positions.get(anchor.key) : undefined;
    const anchorSequence = anchorIndex === undefined ? undefined : this.list.items[anchorIndex]?.sequence;
    if (sequence !== undefined) {
      if (!page.events.some((item) => item.sequence === sequence && (readingAnchor || recoverReply || item.event.type === "user.message"))) throw new Error("The selected history position is no longer available.");
      this.window.replace(page.events);
      this.windowReady = true;
    } else this.window.merge(page.events, keepFollowing ? "newer" : direction ?? "newer", keepFollowing ? undefined : anchorSequence);
    if (keepFollowing && !recoverReply) {
      this.live.merge(page.events);
      this.liveEarlier ||= page.hasEarlier;
    }
    if ((direction === "older" || sequence !== undefined) && page.scanBefore !== undefined) {
      this.historyBefore = { oldest: this.window.oldest, cursor: page.scanBefore };
    }
    if (direction !== "older") this.historyAfter = {
      newest: this.window.newest, cursor: pageCursor(page, page.highWatermark),
    };
    this.hasEarlier = direction === "older" || sequence !== undefined ? page.hasEarlier || (page.oldestCursor !== null && this.window.oldest! > page.oldestCursor)
      : this.hasEarlier || (oldest !== null && this.window.oldest! > oldest);
    this.mainTail = keepFollowing || (direction !== "older" && sequence === undefined && this.list.following && this.window.newest >= this.live.newest && !page.hasMore);
    const target = sequence === undefined || recoverReply && keepFollowing ? undefined : page.events.find((item) => item.sequence === sequence);
    this.paint(this.mainTail, readingAnchor ?? (target ? { key: `event:${target.event.id}`, offset: 0 } : undefined));
  } catch (error) {
    if (this.active(version) && revision === this.historyRevision && !cancelled(error)) {
      if (sequence !== undefined) {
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
    if (this.active(version) && revision === this.historyRevision) {
      this.loading = Boolean(this.session && !this.windowReady);
      this.filling = false;
      this.historyController = null;
      this.historySequence = undefined;
      this.stateChanged();
      this.fillViewport();
    }
  }
}

export function cachedHistory(this: TimelineController, path: string, sequence?: number): TimelinePage | undefined {
  const exact = this.historyPages.get(path);
  if (exact || sequence === undefined) return exact;
  const fromTarget = (page: Pick<TimelinePage, "events" | "highWatermark" | "hasEarlier" | "hasMore">): TimelinePage | undefined => {
    const index = page.events.findIndex((item) => item.sequence === sequence);
    if (index < 0) return;
    const events = page.events.slice(index, index + JUMP_PAGE);
    return { ...page, events, oldestCursor: events[0].sequence, cursor: events.at(-1)!.sequence,
      hasEarlier: page.hasEarlier || index > 0, hasMore: page.hasMore || index + events.length < page.events.length };
  };
  const live = fromTarget({ events: this.live.entries, highWatermark: this.liveCursor,
    hasEarlier: this.liveEarlier, hasMore: Boolean(this.moreSync) });
  if (live) return live;
  for (const [key, page] of this.historyPages.values) {
    const cached = fromTarget(page);
    if (cached) { this.historyPages.get(key); return cached; }
  }
}

export function needsHistory(this: TimelineController, direction: Direction | null, follow: boolean, apply = false) {
  if (direction === "older" ? !this.hasEarlier : direction !== "newer" || this.window.newest >= this.live.newest) return false;
  const viewport = this.ui.events;
  if (follow) return this.list.totalHeight < viewport.clientHeight * 4 && this.window.entries.length < this.window.limit &&
    this.window.weight < this.window.maxWeight * .9;
  const distance = direction === "older" ? viewport.scrollTop : this.list.totalHeight - viewport.scrollTop - viewport.clientHeight;
  return distance < (apply ? Math.max(1200, viewport.clientHeight * 3) : this.prefetchDistance());
}

export function fillViewport(this: TimelineController) {
  if (!this.visible || this.sourceUnavailable || this.restoringView || this.publication.active || this.list.overscrolling || this.fillFrame) return;
  this.fillFrame = requestAnimationFrame(() => {
    this.fillFrame = 0;
    if (!this.visible || this.list.overscrolling || !this.ui.events.clientHeight || !this.session || !this.booted || this.loading || this.filling) return;
    if (!this.window.entries.length) {
      if (this.hasEarlier && this.historyBefore?.cursor) void this.loadHistory("older", undefined, { follow: true });
      return;
    }
    const follow = this.mainTail && this.list.following;
    const direction = follow ? "older" : this.fillDirection;
    if (!this.needsHistory(direction, follow)) return;
    if (this.historyPages.peek(this.historyPath(direction)) && !this.needsHistory(direction, follow, true)) return;
    const cursor = `${this.version}:${this.historyPath(direction)}`;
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
  this.loading = Boolean(this.session && !this.windowReady);
  this.filling = false;
}
