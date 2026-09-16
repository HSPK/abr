import { OrderedWindow, BoundedCache, pageCursor, estimatedBytes } from "./timeline-state.js";
import { VirtualList } from "./timeline-view.js";
import { projectTimeline, presentTimeline, messageText, cleanText, mergeToolView, AgentDirectory, conversationGap, conversationAfter, lifecycleEvent } from "./model.js";

const HISTORY_PAGE = 500;
const JUMP_PAGE = 80;
const USER_PAGE = 1000;
const HISTORY_TIMEOUT_MS = 35000;
const USER_ROW_HEIGHT = 78;
const userTimeFormatter = new Intl.DateTimeFormat(undefined, {
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
});
const MiB = 1024 * 1024;
const validObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const cancelled = (error) => error?.kind === "cancelled" || error?.name === "AbortError";
const encode = encodeURIComponent;

function userTimestamp(value) {
  const date = typeof value === "string" ? new Date(value) : null;
  return date && Number.isFinite(date.valueOf())
    ? { label: userTimeFormatter.format(date), dateTime: value }
    : { label: "Time unavailable" };
}

export class TimelineController {
  constructor({ ui, request, render, notify, onError, onChange, onHistoryReset }) {
    this.ui = ui;
    this.request = (path, options) => request(path, { timeoutMs: HISTORY_TIMEOUT_MS, ...options });
    this.render = render;
    this.notify = notify;
    this.onError = onError;
    this.onChange = onChange;
    this.onHistoryReset = onHistoryReset;
    this.historyEpoch = null;
    this.sourceUnavailable = false;
    this.lastSourceReset = 0;
    this.mobile = matchMedia("(max-width: 820px)");
    this.touchTools = matchMedia("(max-width: 820px), (any-pointer: coarse)");
    this.window = new OrderedWindow(10000, { maxWeight: 24 * MiB, weigh: estimatedBytes });
    this.live = new OrderedWindow(1000, { maxWeight: 4 * MiB, weigh: estimatedBytes });
    this.users = new OrderedWindow(50000);
    this.lifecycle = new OrderedWindow(12, { maxWeight: 256 * 1024, weigh: estimatedBytes });
    this.fullEvents = new BoundedCache(512, { maxWeight: 16 * MiB, weigh: estimatedBytes });
    this.historyPages = new BoundedCache(12, { maxWeight: 8 * MiB, weigh: estimatedBytes });
    this.toolDetails = new BoundedCache(300);
    this.agents = new AgentDirectory(this.window.limit + this.live.limit);
    this.detailEvents = new OrderedWindow(4);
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
    this.list = new VirtualList({
      viewport: ui.events, empty: ui["history-empty"],
      render: (item, existing) => render.event(item, existing),
      estimate: (item) => item.speakerHeader ? 32 : item.tool || item.agentTask ? this.touchTools.matches ? 44 : 28 : item.event.type === "assistant.message" ? 90 + Math.min(350, messageText(item.event.data).length / 3) : 70,
      inlineWidth: (item) => item.tool || item.agentTask ? render.toolWidth(item.agentTask?.label ?? item.tool.toolName, this.touchTools.matches) : null,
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
      onLayout: () => { this.updateCurrentUser(); this.fillViewport(); },
      onScroll: ({ top, bottom, following, direction }) => {
        if (!this.visible) return;
        this.sampleScroll(top, direction);
        this.updateCurrentUser();
        this.updateLoading();
        if (!this.session || this.loading) return;
        if (!following) this.mainTail = false;
        else if (this.window.newest >= this.live.newest) this.mainTail = true;
        this.fillDirection = direction ?? (top < bottom ? "older" : "newer");
        if (!this.filling) this.fillCursor = null;
        this.fillViewport();
      },
    });
    this.userList = new VirtualList({
      viewport: ui["user-message-markers"], empty: ui["user-index-empty"], estimate: () => this.indexOpen ? USER_ROW_HEIGHT : 15, maximum: 60,
      preserveFocus: true,
      render: (item, existing) => this.renderMarker(item, existing),
      onScroll: ({ top }) => { this.hidePreview(); if (top < 40 && this.usersEarlier) void this.loadOlderUsers(); },
    });
    const fontLayout = () => { render.clearToolMeasurements(); this.list.requestLayout(); };
    document.fonts.ready.then(fontLayout);
    document.fonts.addEventListener("loadingdone", fontLayout);
    this.touchTools.addEventListener("change", fontLayout);
    document.addEventListener("pointerdown", (event) => {
      if (event.target.closest('[role="tab"][data-page]')) return;
      if (!ui["user-message-rail"].contains(event.target) && !ui["user-index-toggle"].contains(event.target)) this.setIndexOpen(false);
      if (!ui["user-message-rail"].contains(event.target) && !ui["user-message-preview"].contains(event.target)) this.hidePreview();
    });
    ui["user-index-toggle"].addEventListener("click", () => this.setIndexOpen(!this.indexOpen));
    const closeIndex = () => {
      this.setIndexOpen(false);
      if (!this.visible) return;
      const toggle = ui["user-index-toggle"];
      (toggle.getClientRects().length ? toggle : ui["workspace-menu-toggle"]).focus({ preventScroll: true });
    };
    ui["user-index-close"].addEventListener("click", closeIndex);
    ui["user-message-rail"].addEventListener("keydown", (event) => {
      if (event.key === "Escape") { event.preventDefault(); closeIndex(); }
      if (this.indexOpen && ["PageUp", "PageDown"].includes(event.key) && ui["user-message-markers"].contains(event.target)) {
        // Avoid native paging animations competing with focused-marker virtualization.
        event.preventDefault();
        const viewport = ui["user-message-markers"];
        viewport.scrollTop += Math.max(1, viewport.clientHeight * .875) * (event.key === "PageUp" ? -1 : 1);
      }
      if (event.key === "Tab" && this.indexOpen) {
        const buttons = [...ui["user-message-rail"].querySelectorAll("button")].filter((button) => button.getClientRects().length);
        if (event.shiftKey && document.activeElement === buttons[0]) { event.preventDefault(); buttons.at(-1)?.focus(); }
        else if (!event.shiftKey && document.activeElement === buttons.at(-1)) { event.preventDefault(); buttons[0]?.focus(); }
      }
    });
    this.mobile.addEventListener("change", () => {
      this.setIndexOpen(false);
      this.userList.heights.clear();
      this.paintUsers(true);
    });
    ui["user-message-preview"].addEventListener("pointerenter", () => clearTimeout(this.previewTimer));
    ui["user-message-preview"].addEventListener("pointerleave", () => this.schedulePreviewHide());
    window.addEventListener("resize", () => this.positionPreview());
    window.visualViewport?.addEventListener("resize", () => this.positionPreview());
    document.addEventListener("abr:layout", () => this.positionPreview());
    ui.events.addEventListener("keydown", (event) => {
      if (this.visible && event.key === "End" && !event.target.closest("input,textarea,select")) {
        event.preventDefault();
        this.pendingJump = null;
        this.activate(null);
        this.cancelHistory();
        this.mainTail = true;
        this.hasEarlier ||= this.window.oldest !== null && this.window.oldest < this.live.oldest;
        if (this.window.newest >= this.live.oldest) this.window.merge(this.live.entries);
        else this.window.replace(this.live.entries);
        this.windowReady = this.booted;
        this.loading = !this.windowReady;
        this.paint(true);
        this.stateChanged();
      }
    });
  }

  scope() { return this.session?.adapter === "extension" ? "" : `&generation=${encode(this.session.generation)}`; }
  path(suffix) {
    const epoch = this.historyEpoch ? `${suffix.includes("?") ? "&" : "?"}historyEpoch=${encode(this.historyEpoch)}` : "";
    return `/api/sessions/${encode(this.session.id)}/${suffix}${epoch}`;
  }
  acceptSource(response) {
    if (response.historyEpoch !== undefined) {
      if (typeof response.historyEpoch !== "string" || !response.historyEpoch || response.historyEpoch.length > 256) throw new Error("Invalid history source identity");
      if ((this.historyEpoch && this.historyEpoch !== response.historyEpoch) ||
          (!this.historyEpoch && (this.booted || this.usersBooted))) {
        throw Object.assign(new Error("Copilot history changed"), { code: "history_changed" });
      }
      this.historyEpoch = response.historyEpoch;
    }
    this.sourceUnavailable = false;
    this.ui["history-source-notice"].hidden = true;
  }
  handleSourceError(error) {
    if (!this.session || !["history_changed", "history_unavailable", "history_busy"].includes(error?.code)) return false;
    if (error.code === "history_changed") {
      const now = Date.now();
      if (now - this.lastSourceReset < 1000) {
        return this.handleSourceError({ code: "history_unavailable", sourceMessage: "Copilot history keeps changing. Retry when the native journal is stable." });
      }
      const session = this.session;
      this.select(session);
      this.lastSourceReset = now;
      this.ui["history-source-message"].textContent = "Copilot history changed. Reloading from the current native source.";
      this.ui["history-source-notice"].hidden = false;
      this.onHistoryReset?.();
      return true;
    }
    this.sourceUnavailable = true;
    this.cancelHistory();
    this.cancelOlderUsers();
    this.loading = false;
    const reason = error.sourceMessage || (error.code === "history_busy"
      ? "The history source is busy. Try again shortly."
      : "Copilot history is unavailable. Check the owning daemon and the native session files.");
    this.ui["history-source-message"].textContent = this.render.safe(`${reason}${this.window.entries.length ? " Showing only messages already loaded in this tab." : ""}`);
    this.ui["history-source-notice"].hidden = false;
    this.ui["history-empty"].textContent = "Copilot history unavailable.";
    this.stateChanged();
    return true;
  }
  retrySource() {
    this.sourceUnavailable = false;
    this.lastSourceReset = 0;
    this.loading = !this.windowReady;
    this.ui["history-source-message"].textContent = "Loading Copilot history…";
    this.stateChanged();
  }
  signal(external) { return external ? AbortSignal.any([external, this.contextController.signal]) : this.contextController.signal; }
  active(version) { return version === this.version && this.session && !this.contextController.signal.aborted; }
  stateChanged() {
    this.ui["history-source-retry"].disabled = Boolean(this.busy);
    this.updateLoading();
    this.updateCurrentUser();
    this.ui["history-progress"].hidden = true;
    this.ui["history-progress"].textContent = "";
    this.ui["history-footer"].hidden = true;
    this.onChange?.();
  }
  updateLoading() {
    const waiting = this.loading || (this.filling && (this.historyDirection === "older" ? this.ui.events.scrollTop
      : this.list.totalHeight - this.ui.events.scrollTop - this.list.layoutHeight) < 48);
    const busy = String(Boolean(waiting));
    const navigating = String(this.historySequence !== undefined);
    const edge = waiting && !this.loading ? this.historyDirection : "";
    const label = edge === "older" ? "Loading earlier messages…" : edge === "newer" ? "Loading newer messages…" : "Loading conversation…";
    const status = this.ui["history-loading"];
    const hidden = !this.visible || !waiting || !this.list.items.length;
    if (this.ui.events.getAttribute("aria-busy") !== busy) this.ui.events.setAttribute("aria-busy", busy);
    if (this.ui.events.dataset.navigating !== navigating) this.ui.events.dataset.navigating = navigating;
    if (status.dataset.edge !== edge) status.dataset.edge = edge;
    if (status.firstElementChild.textContent !== label) status.firstElementChild.textContent = label;
    if (status.hidden !== hidden) status.hidden = hidden;
  }
  sampleScroll(top, direction) {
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
  validatePage(page) {
    if (!validObject(page) || !Array.isArray(page.events) || typeof page.hasMore !== "boolean" ||
        typeof page.hasEarlier !== "boolean" || !Number.isSafeInteger(page.cursor)) throw new Error("Invalid timeline response");
    this.acceptSource(page);
    let previous = 0;
    for (const entry of page.events) {
      if (!Number.isSafeInteger(entry.sequence) || entry.sequence <= previous || !validObject(entry.event) ||
          entry.event.sessionId !== this.session.id || !validObject(entry.event.data) ||
          typeof entry.event.id !== "string" || typeof entry.event.type !== "string" ||
          (this.session.adapter !== "extension" && entry.event.generation !== this.session.generation)) throw new Error("Invalid timeline event");
      previous = entry.sequence;
    }
    this.lifecycle.merge(page.events.filter(({ event }) =>
      event.data.agentId === undefined && event.data.parentToolCallId === undefined && lifecycleEvent(event)));
    return page;
  }
  validateUsers(page) {
    if (!validObject(page) || !Array.isArray(page.messages) || typeof page.hasMore !== "boolean" || !Number.isSafeInteger(page.cursor)) throw new Error("Invalid user-message index");
    this.acceptSource(page);
    for (const item of page.messages) {
      if (!Number.isSafeInteger(item.sequence) || item.sessionId !== this.session.id || typeof item.preview !== "string") throw new Error("Invalid user-message entry");
    }
    return { ...page, messages: page.messages.map((item) => ({ ...item, key: `user:${item.id}`, revision: item.id })) };
  }

  select(session) {
    this.clear();
    this.session = { ...session };
    this.mainTail = true;
    this.loading = true;
    this.ui["history-empty"].textContent = "Loading conversation…";
    this.stateChanged();
  }
  preserveLayout(change) {
    if (!this.visible) return change();
    this.list.prepareLayout();
    this.userList.prepareLayout();
    try { return change(); }
    finally {
      this.list.refreshLayout();
      this.userList.refreshLayout();
    }
  }
  closeInteractions() {
    if (this.render.selectedTool()) this.render.closeToolDialog(false);
    if (this.detailBase) this.closeTool();
    if (this.indexOpen) this.setIndexOpen(false);
  }
  setVisible(visible, { retainInteraction = false } = {}) {
    const next = Boolean(visible);
    if (this.visible === next) {
      if (!next && !retainInteraction) this.closeInteractions();
      return;
    }
    if (!next) {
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
      this.fillFrame = this.paintFrame = null;
      this.fillCursor = null;
      this.hidePreview();
      this.render.hideToolPreview();
      if (!retainInteraction) this.closeInteractions();
      const focused = document.activeElement;
      if (!retainInteraction && (this.ui.events.contains(focused) || this.ui["user-message-rail"].contains(focused))) focused?.blur();
      this.stateChanged();
      return;
    }
    const saved = this.savedView?.version === this.version ? this.savedView : null;
    this.savedView = null;
    this.visible = true;
    this.restoringView = true;
    this.list.setVisible(true);
    this.userList.setVisible(true);
    this.setIndexOpen(saved?.indexOpen ?? false, { focus: false, paint: false });
    this.mainTail = saved?.follow ?? this.mainTail;
    this.paint(this.mainTail, saved?.anchor);
    this.paintUsers(saved?.userFollow ?? this.userList.following, saved?.userAnchor);
    this.restoringView = false;
    this.drainDetails();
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
  clear() {
    this.hidePreview();
    this.render.closeToolDialog(false);
    this.closeTool();
    this.render.hideToolPreview();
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
    this.lastSourceReset = 0;
    this.ui["history-source-notice"].hidden = true;
    this.ui["history-source-message"].textContent = "";
    this.busy = false;
    this.loading = false;
    this.booted = false;
    this.windowReady = false;
    this.usersBooted = false;
    this.moreSync = false;
    this.usersLoading = false;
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
    this.paintFrame = null;
    this.fillFrame = null;
    this.fillDirection = this.fillCursor = null;
    this.stateChanged();
  }

  async sync(session, externalSignal) {
    if (!this.session || this.session.id !== session.id || !session.capabilities.read || this.busy) return;
    if (session.adapter !== "extension" && session.generation !== this.session.generation) return;
    const activityChanged = this.session.activity !== session.activity;
    const identityChanged = JSON.stringify(this.session.user) !== JSON.stringify(session.user);
    this.session = { ...session };
    const version = this.version;
    const signal = this.signal(externalSignal);
    this.busy = true;
    try {
      if (!this.booted || !this.usersBooted) {
        const pending = [];
        if (!this.booted) pending.push((async () => {
          const response = await this.request(this.path(`events?tail=true&visible=true&compact=true&limit=${HISTORY_PAGE}${this.scope()}`), { signal });
          if (!this.active(version)) return;
          const page = this.validatePage(response);
          this.live.replace(page.events);
          this.liveEarlier = page.hasEarlier;
          this.liveCursor = pageCursor(page, page.highWatermark);
          if (session.adapter !== "extension") this.userCursor = this.liveCursor;
          this.booted = true;
          // A user jump owns the reading window, even if the initial live-tail request finishes later.
          if (this.activeSequence === null) {
            this.window.replace(page.events);
            this.windowReady = true;
            this.hasEarlier = page.hasEarlier;
            this.loading = false;
            this.paint(true);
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
        return;
      }
      const result = await this.request(this.path(`sync?after=${this.liveCursor}&usersAfter=${this.userCursor}&limit=200${this.scope()}`), { signal });
      if (!this.active(version)) return;
      this.acceptSource(result);
      const events = this.validatePage(result.events);
      const users = this.validateUsers(result.users);
      this.liveCursor = pageCursor(events, result.highWatermark);
      this.userCursor = pageCursor(users, result.highWatermark);
      this.ui.events.dataset.syncedThrough = String(this.liveCursor);
      this.ui["user-message-markers"].dataset.syncedThrough = String(this.userCursor);
      const liveOldest = this.live.oldest;
      this.live.merge(events.events);
      this.liveEarlier ||= liveOldest !== null && this.live.oldest > liveOldest;
      const agentsChanged = this.agents.observe(events.events, this.session.adapter === "extension");
      const detailUpdates = this.detailKey ? events.events.filter((item) =>
        ["tool.execution_start", "tool.execution_complete"].includes(item.event.type) && this.callKey(item.event) === this.detailKey) : [];
      if (detailUpdates.length) this.detailEvents.merge(detailUpdates);
      let changed = false;
      if (this.mainTail && !this.loading) {
        const oldest = this.window.oldest;
        changed = this.window.merge(events.events);
        this.hasEarlier ||= oldest !== null && this.window.oldest > oldest;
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
        this.usersEarlier ||= oldest !== null && this.users.oldest > oldest;
        this.paintUsers(this.userList.following);
      }
      if (changed || activityChanged || agentsChanged || identityChanged) this.paint(this.mainTail && this.list.following);
      if (detailUpdates.length) {
        const detail = this.refreshToolDialog();
        if (detail) this.loadTool(detail);
      }
      this.moreSync = events.hasMore || users.hasMore;
    } catch (error) {
      if (this.active(version)) throw error;
    } finally {
      if (this.active(version)) { this.busy = false; this.stateChanged(); }
    }
  }

  historyPath(direction, sequence) {
    const boundary = sequence !== undefined ? `after=${Math.max(0, sequence - 1)}`
      : direction === "older" ? `before=${this.window.oldest}` : `after=${this.window.newest}`;
    return this.path(`events?${boundary}&compact=true&visible=true&limit=${sequence === undefined ? HISTORY_PAGE : JUMP_PAGE}${this.scope()}`);
  }

  async loadHistory(direction, sequence, { follow = false, restoreSequence = null } = {}) {
    if (!this.visible || !this.session || this.sourceUnavailable || this.filling || (sequence === undefined && (this.loading || !this.booted))) return;
    const version = this.version;
    const revision = ++this.historyRevision;
    const controller = new AbortController();
    this.historyController = controller;
    this.historySequence = sequence;
    this.historyDirection = direction;
    this.loading = sequence !== undefined;
    this.filling = sequence === undefined;
    if (!follow) this.mainTail = false;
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
        if ((sequence === undefined && direction === "older") || page.hasMore) this.historyPages.set(path, page);
      }
      if (!this.active(version) || revision !== this.historyRevision) return;
      const oldest = this.window.oldest;
      const keepFollowing = follow && this.mainTail && this.list.following;
      // Fetch ahead of fast scrolling, but defer merging until the nearby page is needed.
      if (sequence === undefined && (!this.needsHistory(direction, keepFollowing) ||
          (this.historyPages.peek(path) && !this.needsHistory(direction, keepFollowing, true)))) return;
      const anchor = this.list.anchor();
      const anchorSequence = anchor ? this.list.items[this.list.positions.get(anchor.key)]?.sequence : undefined;
      if (sequence !== undefined) {
        if (!page.events.some((item) => item.sequence === sequence && item.event.type === "user.message")) throw new Error("The selected user message is no longer available.");
        this.window.replace(page.events);
        this.windowReady = true;
      } else this.window.merge(page.events, keepFollowing ? "newer" : direction, keepFollowing ? undefined : anchorSequence);
      this.hasEarlier = direction === "older" || sequence !== undefined ? page.hasEarlier || (page.oldestCursor !== null && this.window.oldest > page.oldestCursor)
        : this.hasEarlier || (oldest !== null && this.window.oldest > oldest);
      this.mainTail = keepFollowing || (direction !== "older" && sequence === undefined && this.list.following && this.window.newest >= this.live.newest && !page.hasMore);
      const target = sequence === undefined ? undefined : page.events.find((item) => item.sequence === sequence);
      this.paint(this.mainTail, target ? { key: `event:${target.event.id}`, offset: 0 } : undefined);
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

  cachedHistory(path, sequence) {
    const exact = this.historyPages.get(path);
    if (exact || sequence === undefined) return exact;
    const fromTarget = (page) => {
      const index = page.events.findIndex((item) => item.sequence === sequence);
      if (index < 0) return;
      const events = page.events.slice(index, index + JUMP_PAGE);
      return { ...page, events, oldestCursor: events[0].sequence, cursor: events.at(-1).sequence,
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

  needsHistory(direction, follow, apply = false) {
    if (direction === "older" ? !this.hasEarlier : direction !== "newer" || this.window.newest >= this.live.newest) return false;
    const viewport = this.ui.events;
    if (follow) return this.list.totalHeight < viewport.clientHeight * 4 && this.window.entries.length < this.window.limit &&
      this.window.weight < this.window.maxWeight * .9;
    const distance = direction === "older" ? viewport.scrollTop : this.list.totalHeight - viewport.scrollTop - viewport.clientHeight;
    return distance < (apply ? Math.max(1200, viewport.clientHeight * 3) : this.prefetchDistance());
  }

  fillViewport() {
    if (!this.visible || this.sourceUnavailable || this.restoringView || this.fillFrame) return;
    this.fillFrame = requestAnimationFrame(() => {
      this.fillFrame = null;
      if (!this.visible || !this.ui.events.clientHeight || !this.session || !this.booted || this.loading || this.filling || !this.window.entries.length) return;
      const follow = this.mainTail && this.list.following;
      const direction = follow ? "older" : this.fillDirection;
      if (!this.needsHistory(direction, follow)) return;
      if (this.historyPages.peek(this.historyPath(direction)) && !this.needsHistory(direction, follow, true)) return;
      const cursor = `${this.version}:${direction}:${direction === "older" ? this.window.oldest : this.window.newest}`;
      if (cursor === this.fillCursor) return;
      this.fillCursor = cursor;
      void this.loadHistory(direction, undefined, { follow });
    });
  }

  cancelHistory() {
    this.historyRevision = (this.historyRevision ?? 0) + 1;
    this.historyController?.abort();
    this.historyController = null;
    this.historySequence = undefined;
    this.loading = Boolean(this.session && !this.windowReady);
    this.filling = false;
  }

  activate(sequence) {
    const previous = this.activeSequence;
    this.activeSequence = sequence;
    for (const selected of [previous, sequence]) {
      const entry = this.window.entries.find((item) => item.sequence === selected);
      const key = entry && `event:${entry.event.id}`;
      const index = this.list.positions.get(key);
      const item = this.list.items[index];
      if (!item?.isUserMessage) continue;
      const activeAnchor = item.sequence === sequence;
      const highlightRevision = item.highlightRevision ?? item.revision;
      this.list.items[index] = { ...item, activeAnchor, highlightRevision, revision: `${highlightRevision}:active-${activeAnchor}` };
      const cached = this.list.cache.get(key);
      if (cached) {
        cached.element.classList.toggle("user-anchor-active", activeAnchor);
        cached.revision = null;
      }
    }
  }

  async jump(sequence) {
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

  decorate(item, details = false) {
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
  paint(follow, anchor) {
    if (!this.visible) return;
    const calls = new Set(this.window.entries.filter((item) => item.event.data.toolCallId).map((item) => this.callKey(item.event)));
    for (const key of this.toolUpdates.keys()) if (!calls.has(key)) this.toolUpdates.delete(key);
    const entries = [...this.window.entries, ...this.toolUpdates.values()].sort((a, b) => a.sequence - b.sequence);
    const projected = projectTimeline(entries, { mergeConnectionGenerations: this.session?.adapter === "extension", sessionIdle: this.session?.activity === "idle", agents: this.agents }).map((item) => this.decorate(item));
    const items = presentTimeline(projected, this.session);
    this.ui.events.dataset.bufferedEvents = String(this.window.entries.length);
    this.ui.events.dataset.oldestSequence = String(this.window.oldest ?? 0);
    this.ui.events.dataset.bufferedUsers = String(items.filter((item) => item.isUserMessage).length);
    this.ui.events.dataset.bufferBytes = String(this.window.weight);
    this.ui.events.dataset.cachedPages = String(this.historyPages.values.size);
    this.ui["history-empty"].textContent = this.sourceUnavailable ? "Copilot history unavailable."
      : this.loading && !items.length ? "Loading conversation…" : "No conversation events recorded.";
    this.list.setItems(items, { follow, anchor });
    if (this.detailBase) {
      const current = items.find((item) => item.key === this.detailBase.key);
      if (current) this.detailBase = current;
      this.refreshToolDialog();
    }
  }
  callKey(event) { return JSON.stringify([event.sessionId, this.session?.adapter === "extension" ? null : event.generation, event.data.agentId ?? "", event.data.toolCallId]); }
  toolKey(item) { return this.callKey(item.event); }
  loadVisibleDetail(item) {
    if (!this.visible) return;
    if (item.speakerHeader) return;
    if (!item.tool && item.event.data.contentTruncated && !this.fullEvents.get(item.event.id)) {
      this.loadMessage(item);
    }
  }

  schedulePaint() {
    if (!this.visible || this.paintFrame) return;
    this.paintFrame = requestAnimationFrame(() => {
      this.paintFrame = null;
      if (this.session) this.paint(this.list.following && this.mainTail);
    });
  }

  openTool(item, force = false) {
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
    if (source) this.loadTool(source, force);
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
  loadMessage(item) {
    if (!this.visible || !this.session) return;
    if (this.pendingDetails.has(`event:${item.event.id}`)) return;
    const version = this.version;
    this.fullEvents.set(item.event.id, { loading: true });
    this.schedulePaint();
    this.queueDetail(`event:${item.event.id}`, async () => {
      try {
        const result = await this.request(this.path(`events/${encode(item.event.id)}`), { signal: this.signal() });
        if (!this.active(version)) return;
        this.acceptSource(result);
        if (!result.event || result.event.id !== item.event.id || result.event.sessionId !== this.session.id) throw new Error("Invalid message detail response");
        this.fullEvents.set(item.event.id, result);
      } catch (error) {
        if (!this.active(version)) return;
        this.fullEvents.set(item.event.id, { error: "Full message could not be loaded." });
        if (!cancelled(error)) this.onError(error, { handledLocally: true });
      } finally {
        if (this.active(version)) this.schedulePaint();
      }
    });
  }
  loadTool(item, force = false) {
    if (!this.visible || !this.session || !item.tool || this.render.selectedTool()?.key !== item.key) return;
    const key = this.toolKey(item);
    const revision = item.toolRevision ?? item.sourceRevision ?? item.revision;
    const cached = this.toolDetails.get(key);
    if (!force && cached?.revision === revision) return;
    if (this.pendingDetails.has(`tool:${key}`)) { this.toolRefresh.set(`tool:${key}`, item); return; }
    const stamp = ++this.viewRevision;
    this.toolDetails.set(key, { revision, loading: true, version: stamp });
    this.queueDetail(`tool:${key}`, async () => {
      const version = this.version;
      try {
        const agent = item.tool.agentId ? `&agentId=${encode(item.tool.agentId)}` : "";
        const result = await this.request(this.path(`tool-calls/${encode(item.tool.toolCallId)}?detail=true${agent}${this.scope()}`), { signal: this.signal() });
        if (!this.active(version)) return;
        this.acceptSource(result);
        if (!["found", "missing", "unavailable"].includes(result.status) || (result.tool && result.tool.toolCallId !== item.tool.toolCallId)) throw new Error("Invalid tool detail response");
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
  queueDetail(key, run) {
    if (this.pendingDetails.has(key)) return;
    this.pendingDetails.set(key, true);
    this.detailQueue.push({ key, run, version: this.version });
    this.drainDetails();
  }
  drainDetails() {
    if (!this.visible) return;
    while (this.detailActive < 4 && this.detailQueue.length) {
      const task = this.detailQueue.shift();
      if (task.version !== this.version) { this.pendingDetails.delete(task.key); continue; }
      this.detailActive++;
      void task.run().catch((error) => { if (this.active(task.version) && !cancelled(error)) this.onError(error); }).finally(() => {
        this.detailActive--;
        if (task.version === this.version) this.pendingDetails.delete(task.key);
        if (task.version === this.version && this.toolRefresh.has(task.key)) {
          const item = this.toolRefresh.get(task.key);
          this.toolRefresh.delete(task.key);
          this.loadTool(item);
        }
        this.drainDetails();
      });
    }
  }

  paintUsers(follow = false, anchor) {
    if (!this.visible) return;
    this.userList.setItems(this.users.entries, { follow, anchor });
    this.ui["user-message-rail"].style.setProperty("--user-index-height", `${44 + Math.max(80, this.userList.totalHeight)}px`);
    this.updateCurrentUser();
    this.positionPreview();
  }
  updateCurrentUser() {
    if (!this.visible || !this.list.canLayout()) return;
    const anchor = this.list.anchor();
    const sequence = this.historySequence ?? this.pendingJump ?? (anchor ? this.list.items[this.list.positions.get(anchor.key)]?.sequence : undefined);
    const users = this.users.entries;
    let low = 0, high = users.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (users[middle].sequence <= sequence) low = middle + 1;
      else high = middle;
    }
    const current = sequence === undefined || (sequence > this.users.newest && this.users.newest < this.latestUserSequence)
      ? undefined : users[low - 1];
    if (current?.id === this.currentUser?.id) return;
    if (this.currentUser) this.userList.cache.get(`user:${this.currentUser.id}`)?.element.removeAttribute("aria-current");
    this.currentUser = current ?? null;
    if (current) {
      this.ui["user-message-rail"].dataset.currentUserSequence = String(current.sequence);
      if (!this.indexOpen && !this.restoringView) this.userList.reveal(`user:${current.id}`);
      this.userList.cache.get(`user:${current.id}`)?.element.setAttribute("aria-current", "location");
    } else delete this.ui["user-message-rail"].dataset.currentUserSequence;
  }
  setIndexOpen(open, { focus = true, paint = true } = {}) {
    const next = Boolean(open && this.visible && this.session?.adapter === "extension");
    if (this.indexOpen === next) return;
    this.indexOpen = next;
    this.hidePreview();
    this.ui["user-message-rail"].classList.toggle("is-open", next);
    this.ui["user-index-toggle"].setAttribute("aria-expanded", String(this.indexOpen));
    this.userList.heights.clear();
    if (paint) this.paintUsers(this.indexOpen || this.userList.following);
    if (paint && this.visible && this.currentUser) this.userList.reveal(`user:${this.currentUser.id}`);
    if (focus && this.indexOpen) {
      this.ui["user-index-close"].focus({ preventScroll: true });
    }
  }
  scheduleOlderUsers() {
    clearTimeout(this.usersTimer);
    if (this.visible && !this.sourceUnavailable && this.usersEarlier && this.users.entries.length < this.users.limit) this.usersTimer = setTimeout(() => void this.loadOlderUsers(), 100);
  }
  cancelOlderUsers() {
    this.usersRevision = (this.usersRevision ?? 0) + 1;
    this.usersController?.abort();
    this.usersController = null;
    this.usersLoading = false;
    clearTimeout(this.usersTimer);
  }
  async loadOlderUsers() {
    if (!this.visible || this.sourceUnavailable || !this.session || !this.usersEarlier || this.usersLoading || !this.users.oldest) return;
    this.usersLoading = true;
    const version = this.version;
    const revision = this.usersRevision;
    const controller = new AbortController();
    this.usersController = controller;
    try {
      const response = await this.request(this.path(`user-messages?before=${this.users.oldest}&limit=${USER_PAGE}${this.scope()}`), { signal: this.signal(controller.signal) });
      if (!this.active(version) || revision !== this.usersRevision) return;
      const page = this.validateUsers(response);
      this.users.merge(page.messages, "older");
      this.usersEarlier = page.hasEarlier;
      this.paintUsers(this.userList.following);
      this.scheduleOlderUsers();
    } catch (error) { if (this.active(version) && revision === this.usersRevision && !cancelled(error)) this.onError(error); }
    finally {
      if (this.active(version) && revision === this.usersRevision) {
        this.usersLoading = false;
        this.usersController = null;
      }
    }
  }
  renderMarker(item, existing) {
    const marker = existing ?? document.createElement("button");
    marker.type = "button";
    marker.className = "message-marker";
    marker.dataset.userSequence = String(item.sequence);
    const timestamp = userTimestamp(item.timestamp);
    marker.setAttribute("aria-label", `Jump to user message: ${cleanText(item.preview)} (${timestamp.label})`);
    if (item.id === this.currentUser?.id) marker.setAttribute("aria-current", "location");
    else marker.removeAttribute("aria-current");
    const time = this.render.node("time", "marker-time", timestamp.label);
    if (timestamp.dateTime) time.dateTime = timestamp.dateTime;
    marker.replaceChildren(time, this.render.node("span", "marker-preview", item.preview));
    marker.onclick = () => void this.jump(item.sequence);
    marker.onpointerenter = (event) => { if (event.pointerType !== "touch") this.showPreview(marker, item); };
    marker.onpointerleave = () => this.schedulePreviewHide();
    marker.onfocus = () => this.showPreview(marker, item);
    marker.onblur = () => this.schedulePreviewHide();
    return marker;
  }

  showPreview(marker, item) {
    if (!this.visible || this.indexOpen) return;
    clearTimeout(this.previewTimer);
    this.previewMarker = marker;
    this.ui["user-preview-time"].textContent = userTimestamp(item.timestamp).label;
    this.ui["user-preview-text"].textContent = cleanText(item.preview);
    this.ui["user-message-preview"].hidden = false;
    this.positionPreview();
  }

  positionPreview() {
    if (!this.visible || this.ui["user-message-preview"].hidden) return;
    if (!this.previewMarker?.isConnected) { this.hidePreview(); return; }
    const bounds = this.previewMarker.getBoundingClientRect();
    const panel = this.ui["user-message-preview"];
    const width = Math.min(320, Math.max(120, bounds.left - 16));
    const viewport = window.visualViewport;
    const top = viewport?.offsetTop ?? 0;
    const bottom = top + (viewport?.height ?? innerHeight);
    panel.style.width = `${width}px`;
    panel.style.left = `${Math.max(8, bounds.left - width - 8)}px`;
    panel.style.top = `${Math.max(top + 8, Math.min(bounds.top - 8, bottom - panel.offsetHeight - 8))}px`;
  }

  schedulePreviewHide() {
    clearTimeout(this.previewTimer);
    this.previewTimer = setTimeout(() => this.hidePreview(), 140);
  }

  hidePreview() {
    clearTimeout(this.previewTimer);
    this.previewMarker = null;
    this.ui["user-message-preview"].hidden = true;
    this.ui["user-preview-text"].textContent = "";
    this.ui["user-preview-time"].textContent = "";
  }
}
