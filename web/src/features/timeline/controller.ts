import { isNativeAdapter } from "../../../../src/sessions/session-visibility.ts";
import { OrderedWindow, BoundedCache, estimatedBytes } from "./state.ts";
import type { Direction } from "./state.ts";
import { VirtualList } from "./virtual-list.ts";
import type { ReadingAnchor, ScrollPosition } from "./virtual-list.ts";
import { messageText, mergeToolView, AgentDirectory, conversationGap, conversationAfter, lifecycleEvent } from "../../domain/model.ts";
import { COMPACT_LAYOUT_QUERY } from "../../shared/viewport.ts";
import type { Session, TimelineEntry, TimelineItem, BridgeEvent, UserMessageItem } from "../../domain/model.ts";
import { sync, historyPath, loadHistory, cachedHistory, needsHistory, fillViewport, cancelHistory, updateLoading, awaitingFirstJournal, firstMessageReady, resolveSourceErrorCode } from "./history.ts";
import { openTool, closeTool, observeSubagentToolEvents, refreshToolDialog, loadTool, queueDetail, drainDetails } from "./tool-details.ts";
import { historyEpoch, timelinePage, userPage, validObject } from "./history-validation.ts";
import { updatePinSource } from "./message-pins.ts";
import { historyEdgeDistance } from "./history-viewport.ts";
import { ReadingView } from "./reading-view.ts";
import { retainReadingWindow } from "./reading-window.ts";
import { rebind, reloadSource } from "./source-handoff.ts";
import { SessionCache } from "./session-cache.ts";
import { BootstrapIntent } from "./bootstrap-data.ts";
import { Outbox } from "./outbox.ts";
import { TimelinePublication } from "./publication.ts";
import { paint, publishAgentsSnapshot, toggleToolGroup } from "./presentation.ts";
import { UserNavigation, USER_ROW_HEIGHT } from "./user-navigation.ts";
import { userIndexAt } from "./navigation-model.ts";
import { MessageRecovery, missingNativeReply } from "./message-recovery.ts";
import { readReplyActivity } from "./reply-activity.ts";
import { MessageArrival } from "./message-arrival.ts";
import { setTimelineScroll, TimelineScrollState } from "./scroll-state.ts";
import { installScrollDiagnostics, type ScrollDiagnostics } from "./scroll-diagnostics.ts";
import type { TimelineOptions, TimelinePage, UserPage, HistorySource, MessageDetail, ToolDetail } from "./types.ts";

const HISTORY_TIMEOUT_MS = 35000;
const MiB = 1024 * 1024;
const encode = encodeURIComponent;

function setStatusText(element: HTMLElement, text: string) {
  if (element.textContent !== text) element.textContent = text;
}

export class TimelineController {
  declare ui: TimelineOptions["ui"];
  declare request: TimelineOptions["request"];
  declare render: TimelineOptions["render"];
  declare notify: TimelineOptions["notify"];
  declare onError: TimelineOptions["onError"];
  declare onChange: TimelineOptions["onChange"];
  declare onHistoryReset: TimelineOptions["onHistoryReset"];
  readonly onAgentsChange?: TimelineOptions["onAgentsChange"];
  readonly onLiveCursorChange?: TimelineOptions["onLiveCursorChange"];
  agentsRevision = 0;
  agentsSignature = "";
  fullEventsVersion = 0;
  declare session: Session | null;
  historyEpoch: string | null = null;
  preview?: import("../../../../src/protocol/navigation-protocol.ts").LivePreview;
  sourceUnavailable = false;
  cached = false;
  runningTurnBinding: string | null = null;
  cacheAt = 0;
  lastSourceReset = 0;
  declare mobile: MediaQueryList;
  declare window: OrderedWindow<TimelineEntry>;
  declare live: OrderedWindow<TimelineEntry>;
  declare users: OrderedWindow<UserMessageItem>;
  declare lifecycle: OrderedWindow<TimelineEntry>;
  declare fullEvents: BoundedCache<string, MessageDetail>;
  declare historyPages: BoundedCache<string, TimelinePage>;
  declare toolDetails: BoundedCache<string, ToolDetail>;
  declare agents: AgentDirectory;
  declare detailEvents: OrderedWindow<TimelineEntry>;
  detailKey: string | null = null;
  detailBase: TimelineItem | null = null;
  detailAgentKey: string | null = null;
  toolUpdates = new Map<string, TimelineEntry>();
  pendingDetails = new Map<string, boolean>();
  toolRefresh = new Map<string, TimelineItem>();
  detailQueue: { key: string; run: () => Promise<void>; version: number }[] = [];
  detailActive = 0;
  version = 0;
  liveCursor = 0;
  userCursor = 0;
  visible = true;
  savedView: { version: number; anchor: ReadingAnchor | null; follow: boolean; indexOpen: boolean } | null = null;
  mainTail = true;
  viewRevision = 0;
  contextController = new AbortController();
  declare list: VirtualList<TimelineItem>;
  declare userList: VirtualList<UserMessageItem>;
  declare busy: boolean;
  declare syncPending: boolean;
  declare loading: boolean;
  declare filling: boolean;
  declare booted: boolean;
  declare windowReady: boolean;
  declare usersBooted: boolean;
  declare usersEarlier: boolean;
  declare hasEarlier: boolean;
  declare liveEarlier: boolean;
  declare moreSync: boolean;
  moreEvents = false;
  declare restoringView: boolean;
  declare indexOpen: boolean;
  declare fillDirection: Direction | null;
  declare fillCursor: string | null;
  declare fillFrame: number;
  declare paintFrame: number;
  declare pendingJump: number | null;
  declare activeSequence: number | null;
  declare currentUser: UserMessageItem | null;
  declare latestUserSequence: number;
  declare historySequence: number | undefined;
  declare historyNavigation: boolean;
  declare historyDirection: Direction | null;
  declare historyRevision: number;
  declare historyLatency: number;
  declare historyController: AbortController | null;
  declare scrollVelocity: number;
  declare scrollSample: { top: number; direction?: Direction | null; at: number } | null;
  projectionDirty = true;
  historyBefore: { oldest: number | null; cursor: number } | null = null;
  historyAfter: { newest: number; cursor: number } | null = null;
  rangedHistory = false;
  sourcePending = false;
  sourceMissing = false;
  sourceRetryAt = 0;
  private sourceFailures = 0;
  private sourceRetryTimer: ReturnType<typeof setTimeout> | undefined;
  readonly navigation: UserNavigation;
  readonly reading = new ReadingView(this);
  readonly publication = new TimelinePublication((follow, anchor) => this.paint(follow, anchor),
    () => this.messageRecovery.refresh(), () => this.reading.capture());
  paint = paint;
  readonly sessions = new SessionCache();
  bootstrapIntent?: BootstrapIntent;
  readonly outbox: Outbox;
  private readonly listeners = new AbortController();
  readonly messageRecovery = new MessageRecovery(this);
  readonly messageArrival = new MessageArrival();
  readonly scrollState: TimelineScrollState;
  readonly scrollDiagnostics?: ScrollDiagnostics;
  private steadySync?: boolean;
  updateLoading(this: TimelineController) {
    // Between history transitions, scroll, paint and reader callbacks can all report the same sync.
    const syncing = Boolean(this.busy || this.syncPending || this.reconnecting);
    const steady = this.session && this.visible && this.list.items.length && !this.cached &&
      !this.sourcePending && !this.loading && !this.filling && !this.historyNavigation &&
      (syncing || !this.publication.active && !this.reading.pending && !this.fullEvents.values.size);
    if (steady && syncing === this.steadySync) return;
    this.steadySync = steady ? syncing : undefined;
    updateLoading.call(this);
  }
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
  panelActive = false;
  get syncDelay() { return (this.visible || this.panelActive) && this.moreSync ? 0 : 40; }
  historyPath = historyPath;
  loadHistory = loadHistory;
  cachedHistory = cachedHistory;
  needsHistory = needsHistory;
  fillViewport = fillViewport;
  cancelHistory = cancelHistory;
  constructor({ ui, request, render, notify, onError, onChange, onHistoryReset, onAgentsChange, onLiveCursorChange }: TimelineOptions) {
    this.outbox = new Outbox();
    this.ui = ui;
    this.request = (path, options) => request(path, { timeoutMs: HISTORY_TIMEOUT_MS, ...options });
    this.render = render;
    this.notify = notify;
    this.onError = onError;
    this.onChange = onChange;
    this.onHistoryReset = onHistoryReset;
    this.onAgentsChange = onAgentsChange;
    this.onLiveCursorChange = onLiveCursorChange;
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
    const tailInset = () => this.mobile.matches ? 12 : 24;
    this.list = new VirtualList<TimelineItem>({
      viewport: ui.events, empty: ui["history-empty"],
      origin: "end", canResumeFollowing: () => this.windowReady && !this.loading && this.window.newest >= this.live.newest,
      render: (item, existing) => render.event(item, existing, key => {
        readReplyActivity(this, key, () => toggleToolGroup(this.list, key, anchor => this.paint(false, anchor)));
      }),
      prepare: render.prepareMarkdown,
      dispose: render.disposeEvent,
      estimate: (item) => item.agentTask ? 32 : item.speakerHeader ? item.runProgress || item.waitingForReply ? 64 : 40 : item.tool || item.replyGroup ? 28 : item.event.type === "assistant.message" ? 90 + Math.min(350, (item.messageText ?? messageText(item.event.data)).length / 3) : 70,
      rowGap: conversationGap,
      rowAfter: conversationAfter,
      endPadding: tailInset(),
      canAnchor: (item) => !item.speakerHeader && !item.toolGroup?.expanded,
      anchorElement: render.anchorElement,
      overscan: 6, maximum: 400, cacheLimit: 2400, cacheCost: (item) => item.tool || item.agentTask || item.speakerHeader ? 1 : 8,
      onMount: (item) => { if (this.visible) this.messageRecovery.visible(item); },
      onItemActive: (element, active) => render.setEventActive?.(element, active),
      onLayout: () => {
        this.reading.flush();
        this.messageArrival.play(this.list);
        // Native scrollend may arrive before the scroll frame commits its rows.
        if (this.list.scrollFrame) return;
        this.scrollState.scroll(this.list.following);
        this.updateViewportState();
        this.messageRecovery.refresh();
        this.fillViewport();
      },
      onScrollIntent: () => {
        this.reading.changed();
        this.sampleScroll(this.list.scrollTop, this.list.scrollDirection);
        if (this.historySequence !== undefined) this.cancelHistory();
        if (!this.list.following) this.messageArrival.stop();
      },
      onScroll: position => {
        if (!this.visible) return;
        const { inputTop, top, bottom, following, direction } = position;
        this.reading.changed();
        if (this.historySequence !== undefined) this.cancelHistory();
        if (!following) this.messageArrival.stop();
        this.sampleScroll(inputTop, direction, top);
        this.updateViewportState(position);
        this.messageRecovery.refresh();
        if (!this.session) return;
        if (!following) this.mainTail = false;
        this.scrollState.scroll(following, bottom);
        if (this.loading) return;
        if (following && this.window.newest >= this.live.newest) this.mainTail = true;
        this.fillDirection = direction ?? (top < bottom ? "older" : "newer");
        if (!this.filling) this.fillCursor = null;
        this.fillViewport();
      },
    });
    this.userList = new VirtualList<UserMessageItem>({
      viewport: ui["user-message-markers"], empty: ui["user-index-empty"], fixedRowHeight: USER_ROW_HEIGHT, maximum: 60,
      preserveFocus: true,
      render: (item, existing) => this.navigation.renderMarker(item, existing),
      dispose: render.disposeEvent,
      onScroll: position => { this.hidePreview(); this.navigation?.scroll(position); },
      onLayout: () => { this.navigation?.listLayout(); },
    });
    this.navigation = new UserNavigation(this);
    this.scrollState = new TimelineScrollState(this);
    if (ui.events.id === "events") this.scrollDiagnostics = installScrollDiagnostics(this, this.listeners.signal);
    const fontLayout = () => { if (!this.listeners.signal.aborted) this.list.requestLayout(); };
    document.fonts.ready.then(fontLayout);
    document.fonts.addEventListener("loadingdone", fontLayout, { signal: this.listeners.signal });
    document.addEventListener("pointerdown", (event) => {
      if (!(event.target instanceof Element)) return;
      if (event.target.closest('[role="tab"][data-page]')) return;
      if (!ui["user-message-rail"].contains(event.target)) this.setIndexOpen(false);
      if (!ui["user-message-rail"].contains(event.target) && !ui["user-message-preview"].contains(event.target)) this.hidePreview();
    }, { signal: this.listeners.signal });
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
          .filter(button => button.tabIndex >= 0 && !button.hasAttribute("disabled") && !button.closest("[inert]") && button.getClientRects().length);
        const viewport = ui["user-message-markers"];
        const next = buttons[buttons.indexOf(document.activeElement as HTMLElement) + 1];
        if (!event.shiftKey && next && viewport.contains(next) && !viewport.contains(document.activeElement)) {
          // The first mounted marker may be several overscan rows above the visible range.
          const top = viewport.getBoundingClientRect().top;
          const first = buttons.find(button => viewport.contains(button) && button.getBoundingClientRect().bottom > top + 1);
          if (first) { event.preventDefault(); first.focus({ preventScroll: true }); return; }
        }
        if (event.shiftKey && document.activeElement === buttons[0]) { event.preventDefault(); buttons.at(-1)?.focus(); }
        else if (!event.shiftKey && document.activeElement === buttons.at(-1)) { event.preventDefault(); buttons[0]?.focus(); }
      }
    });
    this.mobile.addEventListener("change", () => {
      this.list.endPadding = tailInset();
      this.list.requestLayout();
      this.setIndexOpen(false);
      this.userList.heights.clear();
      this.paintUsers();
    }, { signal: this.listeners.signal });
    ui.events.addEventListener("touchmove", () => this.reading.changed(), { passive: true });
    ui.events.addEventListener("keydown", (event) => {
      if (this.visible && event.key === "End" && event.target instanceof Element && !event.target.closest("input,textarea,select")) {
        event.preventDefault();
        this.pendingJump = null;
        this.activate(null);
        this.showOutgoing();
        this.stateChanged();
      }
    });
  }

  scope() { return isNativeAdapter(this.session?.adapter) ? "" : `&generation=${encode(this.session!.generation)}`; }
  path(suffix: string, epoch: string | null = this.historyEpoch) {
    const source = epoch ? `${suffix.includes("?") ? "&" : "?"}historyEpoch=${encode(epoch)}` : "";
    return `/api/sessions/${encode(this.session!.id)}/${suffix}${source}`;
  }
  acceptSource(response: HistorySource) {
    this.historyEpoch = historyEpoch(response, this.historyEpoch, this.booted || this.usersBooted);
  }
  sourceRecovered() {
    if (this.sourceUnavailable) this.messageRecovery.sourceRecovered();
    clearTimeout(this.sourceRetryTimer);
    this.sourceRetryAt = this.sourceFailures = 0;
    this.sourceUnavailable = false;
    this.sourceMissing = false;
    this.cached = false;
    this.cacheAt = Date.now();
    if (!this.ui["history-source-notice"].hidden) this.ui["history-source-notice"].hidden = true;
    if (!this.ui["history-status-retry"].hidden) this.ui["history-status-retry"].hidden = true;
  }
  firstMessageReady(): boolean { return firstMessageReady(this); }
  handleSourceError(error: unknown): boolean {
    if (!this.session || !validObject(error)) return false;
    const code = resolveSourceErrorCode(this, error);
    if (!code) return false;
    if (code === "history_changed") {
      const now = Date.now();
      if (now - this.lastSourceReset < 1000) {
        return this.handleSourceError({ code: "history_unavailable", sourceMessage: "History keeps changing. Retry when the native journal is stable." });
      }
      this.lastSourceReset = now;
      reloadSource(this);
      return true;
    }
    this.sourceUnavailable = true;
    this.sourceMissing = code === "history_missing";
    this.moreSync = false;
    clearTimeout(this.sourceRetryTimer);
    const delay = Math.min(30000, 1000 * 2 ** Math.min(this.sourceFailures++, 5));
    this.sourceRetryAt = performance.now() + delay;
    const version = this.version;
    this.sourceRetryTimer = setTimeout(() => { if (this.active(version)) this.onHistoryReset?.(); }, delay);
    this.projectionDirty = true;
    if (this.sourceMissing) {
      this.runningTurnBinding = null;
      this.render.setRunningEntry(null);
    }
    this.cancelHistory();
    this.cancelOlderUsers();
    this.loading = false;
    console.warn("[erga history]", code, error.sourceMessage || "");
    setStatusText(this.ui["history-source-message"], missingNativeReply(this.session)
      ? "Native history is missing on this machine and the session has ended. Restore that history to recover the recorded reply; no input was resent."
      : this.list.items.length
        ? "History unavailable · Loaded messages are preserved; native history reads will retry automatically."
      : code === "history_missing"
      ? "History file not found." : code === "history_busy" ? "History busy" :
      typeof error.sourceMessage === "string" && error.sourceMessage ? `History unavailable · ${this.render.safe(error.sourceMessage).slice(0, 160)}` : "History unavailable");
    const notice = this.ui["history-source-notice"], hideNotice = awaitingFirstJournal(this);
    if (notice.hidden !== hideNotice) notice.hidden = hideNotice;
    setStatusText(this.ui["history-empty"], code === "history_missing" ? "No native history file is available yet." :
      this.session.adapter === "extension" ? "Copilot history unavailable." : "Native history unavailable.");
    this.stateChanged();
    return true;
  }
  retrySource() {
    clearTimeout(this.sourceRetryTimer);
    this.messageRecovery.reconnect();
    this.sourceRetryAt = 0;
    this.lastSourceReset = 0;
    this.loading = !this.windowReady;
    setStatusText(this.ui["history-source-message"], "Loading history…");
    this.stateChanged();
  }
  signal(external?: AbortSignal) { return external ? AbortSignal.any([external, this.contextController.signal]) : this.contextController.signal; }
  active(version: number) { return version === this.version && this.session && !this.contextController.signal.aborted; }
  private hasHistory?: boolean;
  stateChanged() {
    updatePinSource(this);
    this.scrollState.update();
    const hasHistory = this.list.items.length > 0;
    if (this.hasHistory !== hasHistory) {
      const panel = this.ui.events.closest<HTMLElement>(".history-panel");
      if (panel) {
        if (panel.dataset.hasHistory !== String(hasHistory)) panel.dataset.hasHistory = String(hasHistory);
        this.hasHistory = hasHistory;
      }
    }
    const retry = this.ui["history-status-retry"], sourceRetry = this.ui["history-source-retry"];
    const busy = Boolean(this.busy);
    if (sourceRetry.disabled !== busy) sourceRetry.disabled = busy;
    if (retry.disabled !== busy) retry.disabled = busy;
    const hideRetry = !this.sourceUnavailable || !hasHistory || awaitingFirstJournal(this);
    if (retry.hidden !== hideRetry) retry.hidden = hideRetry;
    this.updateLoading();
    this.updateViewportState();
    const progress = this.ui["history-progress"], footer = this.ui["history-footer"];
    if (!progress.hidden) progress.hidden = true;
    if (progress.firstChild) progress.textContent = "";
    if (!footer.hidden) footer.hidden = true;
    this.onChange?.();
  }
  sampleScroll(top: number, direction?: Direction | null, settledTop = top) {
    const now = performance.now();
    const previous = this.scrollSample;
    if (previous && previous.top !== top) {
      const elapsed = now - previous.at;
      this.scrollVelocity = direction === previous.direction && elapsed > 0 && elapsed < 250
        ? Math.min(50, Math.abs(top - previous.top) / elapsed) : 0;
    }
    // A row measurement can shift the origin without changing the reader's velocity.
    if (!previous || previous.top !== top) this.scrollSample = { top: settledTop, direction, at: now };
    else previous.top = settledTop;
  }
  prefetchDistance() {
    const height = this.ui.events.clientHeight;
    const velocity = this.scrollSample && performance.now() - this.scrollSample.at < 250 ? this.scrollVelocity : 0;
    return historyEdgeDistance(height, velocity * (this.historyLatency + 150));
  }
  validatePage(page: unknown): TimelinePage {
    const validated = timelinePage(page, this.session!, this.historyEpoch);
    this.acceptSource(validated);
    this.lifecycle.merge(validated.events.filter(({ event }) =>
      event.data.agentId === undefined && event.data.parentToolCallId === undefined && lifecycleEvent(event)));
    return validated;
  }
  validateUsers(page: unknown): UserPage {
    const validated = userPage(page, this.session!, this.historyEpoch);
    this.acceptSource(validated);
    return validated;
  }

  prepareSelection(session?: Session) {
    if (!session || !this.bootstrapIntent?.matches(session)) {
      this.bootstrapIntent?.cancel();
      this.bootstrapIntent = undefined;
      if (session && isNativeAdapter(session.adapter) && session.capabilities.read &&
          session.id !== this.session?.id && !this.sessions.has(session)) {
        this.bootstrapIntent = new BootstrapIntent(this.request, session);
      }
    }
    const intent = this.bootstrapIntent;
    if (intent) return () => {
      // An embedded selection may start its reader on the next microtask.
      if (this.bootstrapIntent === intent && this.session?.id !== intent.id) this.prepareSelection();
    };
  }
  select(session: Session, restore = true) {
    if (!restore || !this.bootstrapIntent?.matches(session)) this.prepareSelection();
    if (restore && this.session?.id === session.id && isNativeAdapter(session.adapter)) {
      if (this.session.generation !== session.generation) rebind(this, session);
      return;
    }
    if (restore) this.sessions.remember(this);
    else this.sessions.forget(session);
    this.clear(true);
    this.session = { ...session };
    this.mainTail = true;
    this.loading = true;
    setStatusText(this.ui["history-empty"], "Loading conversation…");
    if (restore) this.sessions.restore(this, session);
    this.stateChanged();
  }
  showOutgoing() {
    setTimelineScroll("linkedSequence", null);
    this.pendingJump = null;
    this.scrollDiagnostics?.stop();
    this.list.finishInteraction(true);
    this.list.resetFollowGap();
    this.cancelHistory();
    this.reading.follow();
    if (this.sourcePending) { this.paint(true); this.onHistoryReset?.(); return; }
    if (!this.booted) { this.paint(true); return; }
    const tail: TimelinePage = { events: [...this.live.entries], historyEpoch: this.historyEpoch,
      oldestCursor: this.live.oldest, cursor: this.liveCursor, hasEarlier: this.liveEarlier, hasMore: this.moreEvents };
    this.reading.commit(retainReadingWindow(this, tail, this.historyEpoch, true) ?? tail, { follow: true });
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
  setVisible(visible: boolean, { retainInteraction = false, panelActive = false } = {}) {
    const next = Boolean(visible);
    const nextPanel = Boolean(panelActive);
    const panelChanged = this.panelActive !== nextPanel;
    this.panelActive = nextPanel;
    if (this.visible === next) {
      if (!next && !retainInteraction) this.closeInteractions();
      if (!next && nextPanel && panelChanged && this.session) {
        this.paint(this.list.following && this.mainTail);
        this.drainDetails();
      }
      return;
    }
    if (!next) {
      this.scrollDiagnostics?.stop();
      this.messageArrival.stop();
      this.savedView = this.session ? {
        version: this.version, anchor: this.list.anchor(), follow: this.mainTail && this.list.following,
        indexOpen: this.indexOpen,
      } : null;
      if (this.savedView) this.mainTail = this.savedView.follow;
      if (this.historyNavigation && this.historySequence !== undefined) this.pendingJump = this.historySequence;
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
    this.paintUsers();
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
    this.reading.changed();
    this.reading.cancelPublication();
    this.messageArrival.clear();
    this.messageRecovery.clear();
    clearTimeout(this.sourceRetryTimer);
    this.sourceRetryAt = this.sourceFailures = 0;
    this.historyBefore = this.historyAfter = null;
    this.rangedHistory = false;
    this.navigation.clear(keepSessions);
    this.projectionDirty = true;
    this.publication.reset();
    if (!keepSessions) { this.prepareSelection(); this.sessions.clear(); this.outbox.clear(); }
    this.render.setRunningEntry(null);
    this.hidePreview();
    this.render.closeToolDialog(false);
    this.closeTool();
    this.setIndexOpen(false);
    this.version++;
    this.savedView = null;
    this.contextController.abort();
    this.cancelHistory();
    this.cancelOlderUsers();
    this.contextController = new AbortController();
    this.session = null;
    this.historyEpoch = null;
    this.preview = undefined;
    this.sourcePending = false;
    this.sourceUnavailable = false;
    this.sourceMissing = false;
    this.cached = false;
    this.cacheAt = 0;
    this.runningTurnBinding = null;
    this.lastSourceReset = 0;
    if (!this.ui["history-source-notice"].hidden) this.ui["history-source-notice"].hidden = true;
    if (!this.ui["history-status-retry"].hidden) this.ui["history-status-retry"].hidden = true;
    setStatusText(this.ui["history-source-message"], "");
    this.busy = false;
    this.syncPending = false;
    this.loading = false;
    this.booted = false;
    this.windowReady = false;
    this.usersBooted = false;
    this.moreEvents = false;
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
    this.publishAgents();
    this.toolRefresh.clear();
    this.toolUpdates.clear();
    this.detailQueue = [];
    this.list.clear(); this.userList.clear();
    cancelAnimationFrame(this.fillFrame);
    cancelAnimationFrame(this.paintFrame);
    this.paintFrame = 0;
    this.fillFrame = 0;
    this.fillDirection = this.fillCursor = null;
    this.scrollState.reset();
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

  async jump(sequence: number, eventId?: string) {
    if (!this.session) return;
    setTimelineScroll("linkedSequence", sequence);
    this.scrollDiagnostics?.stop();
    eventId ??= this.window.entries.find(entry => entry.sequence === sequence)?.event.id ??
      this.users.entries.find(entry => entry.sequence === sequence)?.id;
    this.reading.navigate(sequence, eventId);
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
    if (this.sourcePending || !this.booted) { this.onHistoryReset?.(); return; }
    const atTail = this.window.newest >= this.live.newest && !this.moreEvents;
    if (eventId && this.window.entries.some(entry => entry.sequence === sequence && entry.event.id === eventId &&
        entry.event.type !== "assistant.activity")) {
      if (this.list.items.some(item => item.replyGroup && item.sequences?.includes(sequence))) {
        this.paint(false, { key: `event:${eventId}`, offset: 0, alignStart: true, clampToEnd: atTail });
      }
      if (this.list.scrollToSequence(sequence, atTail)) {
        this.reading.read();
        this.stateChanged();
        return;
      }
    }
    await this.loadHistory("newer", sequence, { restoreSequence, eventId });
  }

  decorate(item: TimelineItem, details = false): TimelineItem {
    if (item.event.type === "assistant.activity") return this.pendingDetails.has(item.key)
      ? { ...item, activityLoading: true, revision: `${item.revision}:loading` } : item;
    if (!item.tool && item.isUserMessage) item = { ...item, activeAnchor: item.sequence === this.activeSequence, revision: `${item.revision}:${item.sequence === this.activeSequence}` };
    if (item.tool && !details) return item;
    if (item.tool && details) {
      const key = this.callKey(item.event);
      const detail = this.toolDetails.get(key);
      if (detail && detail.revision === (item.toolRevision ?? item.revision)) {
        return { ...item, sourceRevision: item.toolRevision ?? item.revision, tool: { ...mergeToolView(item.tool, detail.tool), detailError: detail.error, detailLoading: detail.loading }, revision: `${item.revision}:details-${detail.version}` };
      }
    } else {
      const full = this.fullEvents.peek(item.event.id);
      if (full?.event) return { ...item, event: full.event, messageText: messageText(full.event.data), messageDetailLoaded: true,
        revision: `${item.revision}:full:${full.event.data.contentOffset ?? 0}` };
      if (full?.error) return { ...item, detailError: full.error, revision: `${item.revision}:failed` };
    }
    return item;
  }
  callKey(event: BridgeEvent) { return JSON.stringify([event.sessionId, isNativeAdapter(this.session?.adapter) ? null : event.generation, event.data.agentId ?? "", event.data.toolCallId]); }

  schedulePaint() {
    this.projectionDirty = true;
    if ((!this.visible && !this.panelActive) || this.paintFrame) return;
    this.paintFrame = requestAnimationFrame(() => {
      this.paintFrame = 0;
      if (this.session) this.paint(this.list.following && this.mainTail);
    });
  }

  openTool = openTool;
  closeTool = closeTool;
  observeSubagentToolEvents = observeSubagentToolEvents;
  refreshToolDialog = refreshToolDialog;
  loadTool = loadTool;
  queueDetail = queueDetail;
  drainDetails = drainDetails;

  dispose() {
    this.setVisible(false);
    this.clear();
    this.scrollState.dispose();
    this.contextController.abort();
    this.listeners.abort();
    this.list.dispose();
    this.userList.dispose();
  }
  paintUsers() { this.navigation.refresh(); }
  private updateViewportState(position?: ScrollPosition) {
    if (!this.visible || (this.list.items.length && !this.list.canLayout())) return;
    this.scrollState.updateFade(position);
    // Reuse the committed reading line only while the viewport is still at that position.
    const settled = position && !position.following && position.top >= 0 && position.bottom >= 0 &&
      position.top === this.list.lastScrollTop && this.list.pendingAnchor === undefined;
    const anchor = settled && this.list.lastAnchor ? this.list.lastAnchor : this.list.items.length ? this.list.anchor() : null;
    const anchorIndex = anchor ? this.list.positions.get(anchor.key) : undefined;
    const sequence = (this.historyNavigation ? this.historySequence : undefined) ??
      this.pendingJump ?? (anchorIndex === undefined ? undefined : this.list.items[anchorIndex]?.sequence);
    const users = this.users.entries;
    const current = sequence === undefined || (sequence > this.users.newest && this.users.newest < this.latestUserSequence)
      ? undefined : users[userIndexAt(users, sequence)];
    const changed = current?.id !== this.currentUser?.id;
    this.currentUser = current ?? null;
    this.navigation.setCurrent(sequence, changed);
    if (!changed) return;
    if (current) {
      this.ui["user-message-rail"].dataset.currentUserSequence = String(current.sequence);
    } else delete this.ui["user-message-rail"].dataset.currentUserSequence;
  }
  setIndexOpen(open: boolean, { focus = true, paint = true } = {}) {
    this.navigation.setOpen(open, focus);
    if (paint && open) this.navigation.refresh();
  }
  scheduleOlderUsers() { this.navigation.scheduleOverview(); }
  cancelOlderUsers() { this.navigation.suspend(); }

  publishAgents(entries?: readonly TimelineEntry[], projected?: readonly TimelineItem[]) {
    publishAgentsSnapshot(this, entries, projected);
  }
  hidePreview() { this.navigation.hidePreview(); }
}
