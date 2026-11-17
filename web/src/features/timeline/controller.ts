import { OrderedWindow, BoundedCache, estimatedBytes } from "./state.ts";
import type { Direction } from "./state.ts";
import { VirtualList } from "./virtual-list.ts";
import type { ReadingAnchor } from "./virtual-list.ts";
import { projectTimeline, messageText, mergeToolView, AgentDirectory, conversationGap, conversationAfter, lifecycleEvent } from "../../domain/model.ts";
import { COMPACT_LAYOUT_QUERY } from "../../shared/viewport.ts";
import type { Session, TimelineEntry, TimelineItem, BridgeEvent, UserMessageItem } from "../../domain/model.ts";
import { sync, historyPath, loadHistory, cachedHistory, needsHistory, fillViewport, cancelHistory, updateLoading, validObject, cancelled } from "./history.ts";
import { SessionCache } from "./session-cache.ts";
import { Outbox } from "./outbox.ts";
import { TimelinePublication } from "./publication.ts";
import { paint } from "./presentation.ts";
import { UserNavigation } from "./user-navigation.ts";
import { MessageRecovery, missingNativeReply } from "./message-recovery.ts";
import { MessageArrival } from "./message-arrival.ts";
import type { TimelineState, TimelineOptions, TimelinePage, UserPage, HistorySource, MessageDetail, ToolDetailResponse } from "./types.ts";

const HISTORY_TIMEOUT_MS = 35000;
const USER_ROW_HEIGHT = 78;
const MiB = 1024 * 1024;
const encode = encodeURIComponent;

export interface TimelineController extends TimelineState {}
export class TimelineController {
  projectionDirty = true;
  historyBefore: { oldest: number | null; cursor: number } | null = null;
  historyAfter: { newest: number; cursor: number } | null = null;
  rangedHistory = false;
  sourceMissing = false;
  sourceRetryAt = 0;
  private sourceFailures = 0;
  private sourceRetryTimer: ReturnType<typeof setTimeout> | undefined;
  sourceResetView: { anchor: ReadingAnchor | null; follow: boolean } | null = null;
  readonly navigation: UserNavigation;
  readonly publication = new TimelinePublication((follow, anchor) => this.paint(follow, anchor), () => this.messageRecovery.refresh());
  paint = paint;
  readonly sessions = new SessionCache();
  readonly outbox = new Outbox();
  readonly messageRecovery = new MessageRecovery(this);
  readonly messageArrival = new MessageArrival();
  updateLoading = updateLoading;
  reconnecting = false;
  setReconnecting(reconnecting: boolean) {
    if (this.reconnecting === reconnecting) return;
    this.reconnecting = reconnecting;
    this.updateLoading();
  }
  setSyncPending(pending: boolean) {
    if (this.syncPending === pending) return;
    this.syncPending = pending;
    this.updateLoading();
  }
  sync = sync;
  historyPath = historyPath;
  loadHistory = loadHistory;
  cachedHistory = cachedHistory;
  needsHistory = needsHistory;
  fillViewport = fillViewport;
  cancelHistory = cancelHistory;
  constructor({ ui, request, render, notify, onError, onChange, onHistoryReset }: TimelineOptions) {
    this.ui = ui;
    this.request = (path, options) => request(path, { timeoutMs: HISTORY_TIMEOUT_MS, ...options });
    this.render = render;
    this.notify = notify;
    this.onError = onError;
    this.onChange = onChange;
    this.onHistoryReset = onHistoryReset;
    this.historyEpoch = null;
    this.sourceUnavailable = false;
    this.cached = false;
    this.cacheAt = 0;
    this.lastSourceReset = 0;
    this.mobile = matchMedia(COMPACT_LAYOUT_QUERY);
    this.window = new OrderedWindow<TimelineEntry>(10000, { maxWeight: 24 * MiB, weigh: estimatedBytes });
    this.live = new OrderedWindow<TimelineEntry>(1000, { maxWeight: 4 * MiB, weigh: estimatedBytes });
    this.users = new OrderedWindow<UserMessageItem>(2048, { maxWeight: 2 * MiB, weigh: estimatedBytes });
    this.lifecycle = new OrderedWindow<TimelineEntry>(12, { maxWeight: 256 * 1024, weigh: estimatedBytes });
    this.fullEvents = new BoundedCache<string, MessageDetail>(512, { maxWeight: 16 * MiB, weigh: estimatedBytes });
    this.historyPages = new BoundedCache<string, TimelinePage>(12, { maxWeight: 8 * MiB, weigh: estimatedBytes });
    this.toolDetails = new BoundedCache(300);
    this.agents = new AgentDirectory(this.window.limit + this.live.limit);
    this.detailEvents = new OrderedWindow<TimelineEntry>(4);
    this.detailKey = null;
    this.detailBase = null;
    this.detailAgentKey = null;
    this.toolUpdates = new Map();
    this.pendingDetails = new Map();
    this.toolRefresh = new Map();
    this.detailQueue = [];
    this.detailActive = 0;
    this.version = 0;
    this.liveCursor = this.userCursor = 0;
    this.visible = true;
    this.savedView = null;
    this.mainTail = true;
    this.viewRevision = 0;
    this.contextController = new AbortController();
    this.list = new VirtualList<TimelineItem>({
      viewport: ui.events, empty: ui["history-empty"],
      render: (item, existing) => render.event(item, existing),
      dispose: render.disposeEvent,
      estimate: (item) => item.speakerHeader ? 32 : item.tool || item.agentTask ? 28 : item.event.type === "assistant.message" ? 90 + Math.min(350, messageText(item.event.data).length / 3) : 70,
      inlineWidth: (item) => item.tool || item.agentTask ? render.toolWidth(item.agentTask?.label ?? item.tool?.toolName ?? "Tool call") + (render.isRunningEntry(item.key) ? 30 : 0) : null,
      inlineInsets: (style) => ({
        start: parseFloat(style.getPropertyValue("--message-inset-start")),
        end: parseFloat(style.getPropertyValue("--message-inset-end")),
      }),
      rowGap: conversationGap,
      rowAfter: conversationAfter,
      endPadding: 24,
      canAnchor: (item) => !item.speakerHeader,
      anchorElement: render.anchorElement,
      overscan: 6, maximum: 400, cacheLimit: 2400, cacheCost: (item) => item.tool || item.agentTask ? 1 : 8,
      onMount: (item) => this.loadVisibleDetail(item),
      onLayout: () => { this.messageArrival.play(this.list); this.updateCurrentUser(); this.fillViewport(); },
      onScroll: ({ top, bottom, following, direction }) => {
        if (!this.visible) return;
        if (!following) this.messageArrival.stop();
        this.sampleScroll(top, direction);
        this.updateCurrentUser();
        this.updateLoading();
        if (!this.session) return;
        if (!following) this.mainTail = false;
        if (this.loading) return;
        if (following && this.window.newest >= this.live.newest) this.mainTail = true;
        this.fillDirection = direction ?? (top < bottom ? "older" : "newer");
        if (!this.filling) this.fillCursor = null;
        this.fillViewport();
      },
    });
    this.userList = new VirtualList<UserMessageItem>({
      viewport: ui["user-message-markers"], empty: ui["user-index-empty"], estimate: () => USER_ROW_HEIGHT, maximum: 60,
      preserveFocus: true,
      render: (item, existing) => this.renderMarker(item, existing),
      dispose: render.disposeEvent,
      onScroll: position => { this.hidePreview(); this.navigation?.scroll(position); },
      onLayout: () => this.navigation?.listLayout(),
    });
    this.navigation = new UserNavigation(this);
    const fontLayout = () => { render.clearToolMeasurements(); this.list.requestLayout(); };
    document.fonts.ready.then(fontLayout);
    document.fonts.addEventListener("loadingdone", fontLayout);
    document.addEventListener("pointerdown", (event) => {
      if (!(event.target instanceof Element)) return;
      if (event.target.closest('[role="tab"][data-page]')) return;
      if (!ui["user-message-rail"].contains(event.target)) this.setIndexOpen(false);
      if (!ui["user-message-rail"].contains(event.target) && !ui["user-message-preview"].contains(event.target)) this.hidePreview();
    });
    const closeIndex = () => {
      this.setIndexOpen(false);
      if (!this.visible) return;
      ui["user-overview"].focus({ preventScroll: true });
    };
    ui["user-index-close"].addEventListener("click", closeIndex);
    ui["user-message-rail"].addEventListener("keydown", (event) => {
      if (event.key === "Escape") { event.preventDefault(); closeIndex(); }
      if (this.indexOpen && ["PageUp", "PageDown"].includes(event.key) && event.target instanceof Node && ui["user-message-markers"].contains(event.target)) {
        // Avoid native paging animations competing with focused-marker virtualization.
        event.preventDefault();
        const viewport = ui["user-message-markers"];
        viewport.scrollTop += Math.max(1, viewport.clientHeight * .875) * (event.key === "PageUp" ? -1 : 1);
      }
      if (event.key === "Tab" && this.indexOpen) {
        const buttons = [...ui["user-index-panel"].querySelectorAll<HTMLElement>("button,input,[tabindex]")]
          .filter(button => button.tabIndex >= 0 && !button.hasAttribute("disabled") && button.getClientRects().length);
        if (event.shiftKey && document.activeElement === buttons[0]) { event.preventDefault(); buttons.at(-1)?.focus(); }
        else if (!event.shiftKey && document.activeElement === buttons.at(-1)) { event.preventDefault(); buttons[0]?.focus(); }
      }
    });
    this.mobile.addEventListener("change", () => {
      this.setIndexOpen(false);
      this.userList.heights.clear();
      this.paintUsers(true);
    });
    ui.events.addEventListener("keydown", (event) => {
      if (this.visible && event.key === "End" && event.target instanceof Element && !event.target.closest("input,textarea,select")) {
        event.preventDefault();
        this.pendingJump = null;
        this.activate(null);
        this.cancelHistory();
        this.mainTail = true;
        this.hasEarlier ||= this.window.oldest !== null && this.window.oldest < this.live.oldest!;
        if (this.window.newest >= this.live.oldest!) this.window.merge(this.live.entries);
        else this.window.replace(this.live.entries);
        this.windowReady = this.booted;
        this.loading = !this.windowReady;
        this.paint(true);
        this.stateChanged();
      }
    });
  }

  scope() { return this.session?.adapter === "extension" ? "" : `&generation=${encode(this.session!.generation)}`; }
  path(suffix: string) {
    const epoch = this.historyEpoch ? `${suffix.includes("?") ? "&" : "?"}historyEpoch=${encode(this.historyEpoch)}` : "";
    return `/api/sessions/${encode(this.session!.id)}/${suffix}${epoch}`;
  }
  acceptSource(response: HistorySource) {
    if (response.historyEpoch !== undefined) {
      if (typeof response.historyEpoch !== "string" || !response.historyEpoch || response.historyEpoch.length > 256) throw new Error("Invalid history source identity");
      if ((this.historyEpoch && this.historyEpoch !== response.historyEpoch) ||
          (!this.historyEpoch && (this.booted || this.usersBooted))) {
        throw Object.assign(new Error("Copilot history changed"), { code: "history_changed" });
      }
      this.historyEpoch = response.historyEpoch;
    }
  }
  sourceRecovered() {
    if (this.sourceUnavailable) this.messageRecovery.sourceRecovered();
    clearTimeout(this.sourceRetryTimer);
    this.sourceRetryAt = this.sourceFailures = 0;
    this.sourceUnavailable = false;
    this.sourceMissing = false;
    this.cached = false;
    this.cacheAt = Date.now();
    this.ui["history-source-notice"].hidden = true;
    this.ui["history-status-retry"].hidden = true;
  }
  handleSourceError(error: unknown): boolean {
    if (!this.session || !validObject(error) || typeof error.code !== "string" || !["history_changed", "history_unavailable", "history_busy", "history_missing"].includes(error.code)) return false;
    if (error.code === "history_changed") {
      const now = Date.now();
      if (now - this.lastSourceReset < 1000) {
        return this.handleSourceError({ code: "history_unavailable", sourceMessage: "Copilot history keeps changing. Retry when the native journal is stable." });
      }
      const session = this.session;
      const retained = { anchor: this.list.anchor(), follow: this.mainTail && this.list.following };
      this.select(session);
      this.historyEpoch = null;
      this.booted = this.usersBooted = false;
      this.live.clear();
      this.liveCursor = this.userCursor = 0;
      this.liveEarlier = this.usersEarlier = false;
      this.moreSync = false;
      this.historyBefore = this.historyAfter = null;
      this.historyPages.clear();
      this.rangedHistory = false;
      this.windowReady = this.window.entries.length > 0;
      this.loading = !this.windowReady;
      this.mainTail = retained.follow;
      this.sourceResetView = retained;
      this.lastSourceReset = now;
      this.ui["history-source-notice"].hidden = true;
      this.paint(retained.follow, retained.anchor);
      this.paintUsers(true);
      this.onHistoryReset?.();
      return true;
    }
    this.sourceUnavailable = true;
    this.sourceMissing = error.code === "history_missing";
    this.moreSync = false;
    clearTimeout(this.sourceRetryTimer);
    const delay = Math.min(30000, 1000 * 2 ** Math.min(this.sourceFailures++, 5));
    this.sourceRetryAt = performance.now() + delay;
    const version = this.version;
    this.sourceRetryTimer = setTimeout(() => { if (this.active(version)) this.onHistoryReset?.(); }, delay);
    this.projectionDirty = true;
    this.render.setRunningEntry(null);
    this.cancelHistory();
    this.cancelOlderUsers();
    this.loading = false;
    console.warn("[abr history]", error.code, error.sourceMessage || "");
    this.ui["history-source-message"].textContent = missingNativeReply(this.session)
      ? "Native history is missing on this machine and the session has ended. Restore that history to recover the recorded reply; no input was resent."
      : this.list.items.length
        ? "History unavailable · Loaded messages are preserved; native history reads will retry automatically."
      : error.code === "history_missing"
      ? "History file not found." : error.code === "history_busy" ? "History busy" :
      typeof error.sourceMessage === "string" && error.sourceMessage ? `History unavailable · ${this.render.safe(error.sourceMessage).slice(0, 160)}` : "History unavailable";
    this.ui["history-source-notice"].hidden = false;
    this.ui["history-empty"].textContent = error.code === "history_missing" ? "No native history file is available yet." : "Copilot history unavailable.";
    this.stateChanged();
    return true;
  }
  retrySource() {
    clearTimeout(this.sourceRetryTimer);
    this.messageRecovery.reconnect();
    this.sourceRetryAt = 0;
    this.lastSourceReset = 0;
    this.loading = !this.windowReady;
    this.ui["history-source-message"].textContent = "Loading history…";
    this.stateChanged();
  }
  signal(external?: AbortSignal) { return external ? AbortSignal.any([external, this.contextController.signal]) : this.contextController.signal; }
  active(version: number) { return version === this.version && this.session && !this.contextController.signal.aborted; }
  stateChanged() {
    this.ui.events.closest(".history-panel")?.setAttribute("data-has-history", String(this.list.items.length > 0));
    this.ui["history-source-retry"].disabled = Boolean(this.busy);
    this.ui["history-status-retry"].disabled = Boolean(this.busy);
    this.ui["history-status-retry"].hidden = !this.sourceUnavailable || this.list.items.length === 0;
    this.updateLoading();
    this.updateCurrentUser();
    this.ui["history-progress"].hidden = true;
    this.ui["history-progress"].textContent = "";
    this.ui["history-footer"].hidden = true;
    this.onChange?.();
  }
  sampleScroll(top: number, direction?: Direction | null) {
    const now = performance.now();
    const previous = this.scrollSample;
    if (previous && previous.top !== top) {
      const elapsed = now - previous.at;
      this.scrollVelocity = direction === previous.direction && elapsed > 0 && elapsed < 250
        ? Math.min(50, Math.abs(top - previous.top) / elapsed) : 0;
    }
    if (!previous || previous.top !== top) this.scrollSample = { top, direction, at: now };
  }
  prefetchDistance() {
    const height = this.ui.events.clientHeight;
    const velocity = this.scrollSample && performance.now() - this.scrollSample.at < 250 ? this.scrollVelocity : 0;
    return Math.max(1200, height * 3, Math.min(height * 8, velocity * (this.historyLatency + 150)));
  }
  validatePage(page: unknown): TimelinePage {
    if (!validObject(page) || !Array.isArray(page.events) || typeof page.hasMore !== "boolean" ||
        typeof page.hasEarlier !== "boolean" || !Number.isSafeInteger(page.cursor)) throw new Error("Invalid timeline response");
    this.acceptSource(page);
    let previous = 0;
    for (const entry of page.events as unknown[]) {
      if (!validObject(entry) || typeof entry.sequence !== "number" || !Number.isSafeInteger(entry.sequence) || entry.sequence <= previous || !validObject(entry.event) ||
          entry.event.sessionId !== this.session!.id || !validObject(entry.event.data) ||
          typeof entry.event.id !== "string" || typeof entry.event.type !== "string" ||
          (this.session!.adapter !== "extension" && entry.event.generation !== this.session!.generation)) throw new Error("Invalid timeline event");
      previous = entry.sequence;
    }
    const validated = page as TimelinePage;
    if (validated.scanBefore !== undefined && (!Number.isSafeInteger(validated.scanBefore) || validated.scanBefore < 0 ||
        validated.oldestCursor !== null && validated.scanBefore > validated.oldestCursor)) throw new Error("Invalid scanned history boundary");
    this.lifecycle.merge(validated.events.filter(({ event }) =>
      event.data.agentId === undefined && event.data.parentToolCallId === undefined && lifecycleEvent(event)));
    return validated;
  }
  validateUsers(page: unknown): UserPage {
    if (!validObject(page) || !Array.isArray(page.messages) || typeof page.hasMore !== "boolean" || !Number.isSafeInteger(page.cursor)) throw new Error("Invalid user-message index");
    this.acceptSource(page);
    for (const item of page.messages as unknown[]) {
      if (!validObject(item) || !Number.isSafeInteger(item.sequence) || item.sessionId !== this.session!.id || typeof item.preview !== "string") throw new Error("Invalid user-message entry");
    }
    const validated = page as UserPage;
    return { ...validated, messages: validated.messages.map((item) => ({ ...item, key: `user:${item.id}`, revision: item.id })) };
  }

  select(session: Session, restore = true) {
    if (restore) this.sessions.remember(this);
    else this.sessions.forget(session);
    this.clear(true);
    this.session = { ...session };
    this.mainTail = true;
    this.loading = true;
    this.ui["history-empty"].textContent = "Loading conversation…";
    if (restore) this.sessions.restore(this, session);
    this.stateChanged();
  }
  showOutgoing() {
    this.list.finishElastic(true);
    this.cancelHistory();
    this.mainTail = true;
    this.window.replace(this.live.entries);
    this.windowReady = this.booted;
    this.loading = !this.booted;
    this.hasEarlier = this.liveEarlier;
    this.paint(true);
  }
  preserveLayout<T>(change: () => T): T {
    if (!this.visible) return change();
    this.list.prepareLayout();
    this.userList.prepareLayout();
    try { return change(); }
    finally {
      this.list.refreshLayout();
      this.userList.refreshLayout();
      this.navigation.position();
    }
  }
  closeInteractions() {
    if (this.render.selectedTool()) this.render.closeToolDialog(false);
    if (this.detailBase) this.closeTool();
    if (this.indexOpen) this.setIndexOpen(false);
  }
  setVisible(visible: boolean, { retainInteraction = false } = {}) {
    const next = Boolean(visible);
    if (this.visible === next) {
      if (!next && !retainInteraction) this.closeInteractions();
      return;
    }
    if (!next) {
      this.messageArrival.stop();
      this.savedView = this.session ? {
        version: this.version, anchor: this.list.anchor(), follow: this.mainTail && this.list.following,
        userAnchor: this.userList.anchor(), userFollow: this.userList.following, indexOpen: this.indexOpen,
      } : null;
      if (this.savedView) this.mainTail = this.savedView.follow;
      if (this.historySequence !== undefined) this.pendingJump = this.historySequence;
      this.visible = false;
      this.list.setVisible(false);
      this.userList.setVisible(false);
      this.cancelHistory();
      this.cancelOlderUsers();
      cancelAnimationFrame(this.fillFrame);
      cancelAnimationFrame(this.paintFrame);
      this.fillFrame = this.paintFrame = 0;
      this.fillCursor = null;
      this.hidePreview();
      if (!retainInteraction) this.closeInteractions();
      const focused = document.activeElement;
      if (!retainInteraction && focused instanceof HTMLElement && (this.ui.events.contains(focused) || this.ui["user-message-rail"].contains(focused))) focused.blur();
      this.stateChanged();
      return;
    }
    const saved = this.savedView?.version === this.version ? this.savedView : null;
    this.savedView = null;
    this.visible = true;
    this.restoringView = true;
    this.list.setVisible(true);
    this.userList.setVisible(saved?.indexOpen ?? false);
    this.setIndexOpen(saved?.indexOpen ?? false, { focus: false, paint: false });
    this.mainTail = saved?.follow ?? this.mainTail;
    if (this.projectionDirty) this.paint(this.mainTail, saved?.anchor);
    else this.list.setItems(this.list.items, { follow: this.mainTail, anchor: saved?.anchor });
    this.paintUsers(saved?.userFollow ?? this.userList.following, saved?.userAnchor);
    this.restoringView = false;
    this.drainDetails();
    this.messageRecovery.refresh();
    const selected = this.refreshToolDialog();
    if (selected?.tool) this.loadTool(selected);
    this.scheduleOlderUsers();
    if (this.pendingJump !== null) {
      const sequence = this.pendingJump;
      this.pendingJump = null;
      void this.jump(sequence);
    } else this.fillViewport();
    this.stateChanged();
  }
  clear(keepSessions = false) {
    this.messageArrival.clear();
    this.messageRecovery.clear();
    clearTimeout(this.sourceRetryTimer);
    this.sourceRetryAt = this.sourceFailures = 0;
    this.historyBefore = this.historyAfter = null;
    this.rangedHistory = false;
    this.navigation.clear(keepSessions);
    this.projectionDirty = true;
    this.publication.reset();
    if (!keepSessions) { this.sessions.clear(); this.outbox.clear(); }
    this.render.setRunningEntry(null);
    this.hidePreview();
    this.render.closeToolDialog(false);
    this.closeTool();
    this.render.clearToolMeasurements();
    this.setIndexOpen(false);
    this.version++;
    this.savedView = null;
    this.contextController.abort();
    this.cancelHistory();
    this.cancelOlderUsers();
    this.contextController = new AbortController();
    this.session = null;
    this.historyEpoch = null;
    this.sourceUnavailable = false;
    this.sourceMissing = false;
    this.cached = false;
    this.cacheAt = 0;
    this.lastSourceReset = 0;
    this.sourceResetView = null;
    this.ui["history-source-notice"].hidden = true;
    this.ui["history-status-retry"].hidden = true;
    this.ui["history-source-message"].textContent = "";
    this.busy = false;
    this.syncPending = false;
    this.loading = false;
    this.booted = false;
    this.windowReady = false;
    this.usersBooted = false;
    this.moreSync = false;
    this.activeSequence = null;
    this.pendingJump = null;
    this.currentUser = null;
    this.latestUserSequence = 0;
    delete this.ui["user-message-rail"].dataset.currentUserSequence;
    for (const key of ["bufferedEvents", "bufferedUsers", "bufferBytes", "cachedPages", "oldestSequence"]) this.ui.events.dataset[key] = "0";
    this.liveCursor = this.userCursor = 0;
    this.historyLatency = 200;
    this.scrollVelocity = 0;
    this.scrollSample = null;
    this.hasEarlier = this.usersEarlier = false;
    this.liveEarlier = false;
    this.mainTail = true;
    this.window.clear(); this.live.clear(); this.users.clear();
    this.lifecycle.clear();
    this.fullEvents.clear(); this.toolDetails.clear(); this.pendingDetails.clear();
    this.historyPages.clear();
    this.agents.clear();
    this.toolRefresh.clear();
    this.toolUpdates.clear();
    this.detailQueue = [];
    this.list.clear(); this.userList.clear();
    cancelAnimationFrame(this.fillFrame);
    cancelAnimationFrame(this.paintFrame);
    this.paintFrame = 0;
    this.fillFrame = 0;
    this.fillDirection = this.fillCursor = null;
    this.stateChanged();
  }

  activate(sequence: number | null) {
    const previous = this.activeSequence;
    this.activeSequence = sequence;
    for (const selected of [previous, sequence]) {
      const entry = this.window.entries.find((item) => item.sequence === selected);
      const key = entry && `event:${entry.event.id}`;
      if (!key) continue;
      const index = this.list.positions.get(key);
      if (index === undefined) continue;
      const item = this.list.items[index];
      if (!item?.isUserMessage) continue;
      const activeAnchor = item.sequence === sequence;
      const highlightRevision = item.highlightRevision ?? item.revision;
      this.list.items[index] = { ...item, activeAnchor, highlightRevision, revision: `${highlightRevision}:active-${activeAnchor}` };
      const cached = this.list.cache.get(key);
      if (cached) {
        this.render.event(this.list.items[index], cached.element);
        cached.revision = this.list.items[index].revision;
      }
    }
  }

  async jump(sequence: number) {
    if (!this.session) return;
    if (!this.visible) {
      this.pendingJump = sequence;
      this.hidePreview(); this.setIndexOpen(false);
      return;
    }
    this.pendingJump = null;
    this.cancelHistory();
    this.fillDirection = "newer";
    this.hidePreview();
    this.setIndexOpen(false);
    const restoreSequence = this.activeSequence;
    this.activate(sequence);
    this.mainTail = false;
    if (sequence >= (this.window.oldest ?? Infinity) && sequence <= this.window.newest && this.list.scrollToSequence(sequence)) {
      this.stateChanged();
      return;
    }
    await this.loadHistory("newer", sequence, { restoreSequence });
  }

  decorate(item: TimelineItem, details = false): TimelineItem {
    if (!item.tool && item.isUserMessage) item = { ...item, activeAnchor: item.sequence === this.activeSequence, revision: `${item.revision}:${item.sequence === this.activeSequence}` };
    if (item.tool && !details) return item;
    if (item.tool && details) {
      const key = this.toolKey(item);
      const detail = this.toolDetails.get(key);
      if (detail && detail.revision === (item.toolRevision ?? item.revision)) {
        return { ...item, sourceRevision: item.toolRevision ?? item.revision, tool: { ...mergeToolView(item.tool, detail.tool), detailError: detail.error, detailLoading: detail.loading }, revision: `${item.revision}:details-${detail.version}` };
      }
    } else {
      const full = this.fullEvents.peek(item.event.id);
      if (full?.event) return { ...item, event: full.event, messageText: messageText(full.event.data), messageDetailLoaded: true, revision: `${item.revision}:full` };
      if (full?.error) return { ...item, detailError: full.error, revision: `${item.revision}:failed` };
    }
    return item;
  }
  callKey(event: BridgeEvent) { return JSON.stringify([event.sessionId, this.session?.adapter === "extension" ? null : event.generation, event.data.agentId ?? "", event.data.toolCallId]); }
  toolKey(item: TimelineItem) { return this.callKey(item.event); }
  loadVisibleDetail(item: TimelineItem) {
    if (!this.visible) return;
    if (item.speakerHeader) return;
    this.messageRecovery.visible(item);
  }

  schedulePaint() {
    this.projectionDirty = true;
    if (!this.visible || this.paintFrame) return;
    this.paintFrame = requestAnimationFrame(() => {
      this.paintFrame = 0;
      if (this.session) this.paint(this.list.following && this.mainTail);
    });
  }

  openTool(item: TimelineItem, force = false, load = false) {
    if (!this.visible) { this.render.closeToolDialog(false); return; }
    if (!this.session || item.event.sessionId !== this.session.id) {
      this.render.closeToolDialog(false);
      this.onError(new Error("This task belongs to a different session."));
      return;
    }
    this.detailAgentKey = item.agentTask?.key ?? null;
    if (!item.tool) {
      this.detailKey = null;
      this.detailBase = item;
      this.detailEvents.clear();
      this.refreshToolDialog();
      return;
    }
    const key = this.toolKey(item);
    if (key !== this.detailKey) {
      this.detailKey = key;
      this.detailBase = { ...item, toolRevision: item.toolRevision ?? item.sourceRevision ?? item.revision };
      this.detailEvents.replace([...this.window.entries, ...this.toolUpdates.values()].filter((entry) =>
        ["tool.execution_start", "tool.execution_complete"].includes(entry.event.type) && this.callKey(entry.event) === key));
    }
    const source = this.refreshToolDialog();
    if (source && load) this.loadTool(source, force || this.toolDetails.peek(key)?.tool?.detailsCaptured === false);
  }

  closeTool() {
    this.detailKey = null;
    this.detailBase = null;
    this.detailAgentKey = null;
    this.detailEvents.clear();
  }

  refreshToolDialog() {
    if (!this.visible || !this.detailBase || !this.render.selectedTool()) return null;
    const agentTask = this.detailAgentKey ? this.agents.records.get(this.detailAgentKey) ?? this.detailBase.agentTask : undefined;
    if (!this.detailBase.tool) {
      const source = { ...this.detailBase, agentTask, revision: `agent:${agentTask?.key}:${agentTask?.version}` };
      this.render.updateToolDialog(source);
      return source;
    }
    const current = projectTimeline(this.detailEvents.entries, { mergeConnectionGenerations: this.session?.adapter === "extension", agents: this.agents })
      .find((item) => item.tool && this.toolKey(item) === this.detailKey) ?? this.detailBase;
    const spawnedAgents = this.detailBase.spawnedAgents?.map((agent) => this.agents.records.get(agent.key) ?? agent);
    const source = {
      ...current, agentTask, spawnedAgents,
      revision: `${current.revision}:tasks-${agentTask?.version ?? spawnedAgents?.map((agent) => agent.version).join(",") ?? ""}`,
    };
    this.detailBase = source;
    this.render.updateToolDialog(this.decorate(source, true));
    return source;
  }
  loadMessage(item: TimelineItem) {
    this.messageRecovery.load(item);
  }
  loadTool(item: TimelineItem, force = false) {
    if (!this.visible || !this.session || !item.tool || !this.render.toolDataVisible() || this.render.selectedTool()?.key !== item.key) return;
    const key = this.toolKey(item);
    const tool = item.tool;
    const revision = item.toolRevision ?? item.sourceRevision ?? item.revision;
    const cached = this.toolDetails.get(key);
    if (!force && cached?.revision === revision) return;
    if (this.pendingDetails.has(`tool:${key}`)) { this.toolRefresh.set(`tool:${key}`, item); return; }
    const stamp = ++this.viewRevision;
    this.toolDetails.set(key, { revision, loading: true, version: stamp });
    this.queueDetail(`tool:${key}`, async () => {
      if (!this.render.toolDataVisible() || this.render.selectedTool()?.key !== item.key) { this.toolDetails.delete(key); return; }
      const version = this.version;
      try {
        const agent = tool.agentId ? `&agentId=${encode(tool.agentId)}` : "";
        const anchor = this.rangedHistory && ["tool.execution_start", "tool.execution_complete"].includes(item.event.type)
          ? `&eventId=${encode(item.event.id)}` : "";
        const result = await this.request<ToolDetailResponse>(this.path(`tool-calls/${encode(tool.toolCallId!)}?detail=true${agent}${anchor}${this.scope()}`), { signal: this.signal() });
        if (!this.active(version)) return;
        if (!result) throw new Error("Invalid tool detail response");
        this.acceptSource(result);
        if (!["found", "missing", "unavailable"].includes(result.status) || (result.tool && result.tool.toolCallId !== tool.toolCallId)) throw new Error("Invalid tool detail response");
        this.toolDetails.set(key, { revision, tool: result.tool ?? {}, error: result.status === "found" && result.tool ? undefined : result.error ?? "No recorded tool details are available.", loading: false, version: ++this.viewRevision });
      } catch (error) {
        if (!this.active(version) || cancelled(error)) return;
        this.toolDetails.set(key, { revision, tool: {}, error: "Could not load tool details. Use Retry details to try again.", loading: false, version: ++this.viewRevision });
        this.onError(error, { handledLocally: true });
      } finally {
        if (this.active(version)) this.refreshToolDialog();
      }
    });
    this.refreshToolDialog();
  }
  queueDetail(key: string, run: () => Promise<void>) {
    if (this.pendingDetails.has(key)) return;
    this.pendingDetails.set(key, true);
    this.detailQueue.push({ key, run, version: this.version });
    this.drainDetails();
  }
  drainDetails() {
    if (!this.visible) return;
    while (this.detailActive < 4 && this.detailQueue.length) {
      const task = this.detailQueue.shift()!;
      if (task.version !== this.version) { this.pendingDetails.delete(task.key); continue; }
      this.detailActive++;
      void task.run().catch((error) => { if (this.active(task.version) && !cancelled(error)) this.onError(error); }).finally(() => {
        this.detailActive--;
        if (task.version === this.version) this.pendingDetails.delete(task.key);
        if (task.version === this.version && this.toolRefresh.has(task.key)) {
          const item = this.toolRefresh.get(task.key)!;
          this.toolRefresh.delete(task.key);
          this.loadTool(item);
        }
        if (task.version === this.version) this.messageRecovery.refresh();
        this.drainDetails();
      });
    }
  }

  paintUsers(_follow = false, _anchor?: ReadingAnchor | null) { this.navigation.refresh(); }
  updateCurrentUser() {
    if (!this.visible || !this.list.canLayout()) return;
    const anchor = this.list.anchor();
    const anchorIndex = anchor ? this.list.positions.get(anchor.key) : undefined;
    const sequence = this.historySequence ?? this.pendingJump ?? (anchorIndex === undefined ? undefined : this.list.items[anchorIndex]?.sequence);
    this.navigation.setCurrent(sequence);
    const users = this.users.entries;
    let low = 0, high = users.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (sequence !== undefined && users[middle].sequence <= sequence) low = middle + 1;
      else high = middle;
    }
    const current = sequence === undefined || (sequence > this.users.newest && this.users.newest < this.latestUserSequence)
      ? undefined : users[low - 1];
    if (current?.id === this.currentUser?.id) return;
    if (this.currentUser) this.userList.cache.get(`user:${this.currentUser.id}`)?.element?.removeAttribute("aria-current");
    this.currentUser = current ?? null;
    if (current) {
      this.ui["user-message-rail"].dataset.currentUserSequence = String(current.sequence);
      this.userList.cache.get(`user:${current.id}`)?.element?.setAttribute("aria-current", "location");
    } else delete this.ui["user-message-rail"].dataset.currentUserSequence;
  }
  setIndexOpen(open: boolean, { focus = true, paint = true } = {}) {
    this.navigation.setOpen(open, focus);
    if (paint && open) this.navigation.refresh();
  }
  scheduleOlderUsers() { this.navigation.scheduleOverview(); }
  cancelOlderUsers() { this.navigation.suspend(); }
  renderMarker(item: UserMessageItem, existing: HTMLElement | null) {
    return this.navigation.renderMarker(item, existing);
  }
  hidePreview() { this.navigation.hidePreview(); }
}
