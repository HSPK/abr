import { batch } from "solid-js";
import { navigationPreview, userOverviewResponseSchema as overviewSchema, userWindowResponseSchema as windowSchema } from "../../../../src/protocol/navigation-protocol.ts";
import type { TimelineController } from "./controller.ts";
import { isNativeAdapter, isUserMessage, messageText, type UserMessageItem } from "../../domain/model.ts";
import { RequestFailure } from "../../shared/request.ts";
import { mergeNavigationWindow, navigationItem, NavigationPages, validateNavigationEntries, type WindowMerge } from "./navigation-window.ts";
import { RecentQuestions } from "./recent-questions.ts";
import type { ScrollPosition } from "./virtual-list.ts";
import {
  navigationView as view, setNavigationView as setView, resetNavigationView, currentMarkerKey,
  navigationBuckets, navigationSampleIndices, ordinalAtPosition, positionAtOrdinal, NAVIGATION_PAGE_SIZE,
  NAVIGATION_MARKER_SPACING, MAX_NAVIGATION_MARKERS, scheduleMessageSearch,
  type NavigationEntry, type UserOverview, type UserWindow, type UserNavigationActions,
} from "./navigation-model.ts";

type Overview = UserOverview & { window?: UserWindow };
export const USER_ROW_HEIGHT = 78;
const date = new Intl.DateTimeFormat(undefined, {
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
});
type WindowJob = { offset: number; q: string; ordinal?: number; commit: boolean; show: boolean; intent: number; preserve?: boolean; merge?: WindowMerge };
type Drag = { id: number; top: number; height: number; total: number; start: number; moved: boolean };

function setLabel(element: HTMLElement, value: string) {
  const text = element.firstChild;
  if (text instanceof Text) {
    if (text.data !== value) text.data = value;
  } else if (value) element.textContent = value;
}

export class UserNavigation implements UserNavigationActions {
  private readonly timeline: TimelineController;
  private overview: Overview | null = null;
  private deferredOverview: Overview | null = null;
  private readonly overviewCache = new Map<string, Overview>();
  readonly windows: NavigationPages;
  private source = "";
  private version = 0;
  private intent = 0;
  private pendingOverview = false;
  private pendingWindow: WindowJob | null = null;
  private running = false;
  private readAbort: AbortController | null = null;
  private readingWindow = false;
  private overviewTimer: ReturnType<typeof setTimeout> | undefined;
  private previewTimer: ReturnType<typeof setTimeout> | undefined;
  private hideTimer: ReturnType<typeof setTimeout> | undefined;
  private searchTimer: ReturnType<typeof setTimeout> | undefined;
  private pointerFrame = 0;
  private pointerY = 0;
  private previewY = 0;
  private drag: Drag | null = null;
  private layoutCapacity = 0;
  private layoutOverview: UserOverview | null = null;
  private panelTop: number | null = null;
  private indexing = false;
  private progressTimer: ReturnType<typeof setTimeout> | undefined;
  private scannedThrough = 0;
  private progressKey = "";
  private listWindow: UserWindow | null = null;
  private readonly recent = new RecentQuestions();
  private failedWindow: WindowJob | null = null;
  private scrollDirection: ScrollPosition["direction"] = null;
  private fillFrame = 0;
  private recentFailed = false;
  private markedKey?: string;

  constructor(timeline: TimelineController) {
    this.timeline = timeline;
    this.windows = new NavigationPages(timeline);
    const list = timeline.userList;
    list.viewport.addEventListener("touchmove", () => {
      this.scroll({ direction: list.scrollDirection });
    }, { passive: true });
    list.viewport.addEventListener("keydown", event => {
      const direction = ["ArrowUp", "PageUp", "Home"].includes(event.key) ? "older"
        : ["ArrowDown", "PageDown", "End"].includes(event.key) ? "newer" : null;
      if (direction) this.scroll({ direction });
    });
    const resize = new ResizeObserver(() => {
      if (this.drag && Math.abs(this.track.clientHeight - this.drag.height) > 1) this.pointerCancel();
      this.layout();
    });
    resize.observe(this.track);
    const container = this.timeline.ui["user-message-rail"].parentElement;
    if (container) resize.observe(container);
    for (const event of ["resize", "scroll"]) window.visualViewport?.addEventListener(event, () => this.position());
    window.addEventListener("resize", () => this.position());
    document.addEventListener("abr:layout", () => this.position());
  }
  private get track() { return this.timeline.ui["user-overview"]; }
  private get panel() { return this.timeline.ui["user-index-panel"]; }
  private offset(ordinal: number) { return Math.floor((ordinal - 1) / NAVIGATION_PAGE_SIZE) * NAVIGATION_PAGE_SIZE; }
  private active(version: number) {
    return version === this.version && this.timeline.visible && !this.timeline.sourcePending && Boolean(this.timeline.session);
  }

  clear(keepCache = false, { preserveView = false } = {}) {
    this.version++;
    this.intent++;
    this.readAbort?.abort();
    this.readAbort = null;
    this.running = this.pendingOverview = false;
    this.pendingWindow = null;
    clearTimeout(this.overviewTimer); clearTimeout(this.previewTimer); clearTimeout(this.searchTimer);
    this.overviewTimer = undefined;
    cancelAnimationFrame(this.pointerFrame); this.pointerFrame = 0;
    const pointer = this.drag?.id;
    this.drag = null;
    if (pointer !== undefined && this.track.hasPointerCapture(pointer)) this.track.releasePointerCapture(pointer);
    this.source = "";
    this.overview = this.deferredOverview = null;
    this.layoutCapacity = 0; this.layoutOverview = null;
    this.panelTop = null;
    this.windows.clear();
    this.resetWindow();
    clearTimeout(this.progressTimer);
    this.indexing = false;
    this.scannedThrough = 0;
    this.progressKey = "";
    if (!keepCache) this.overviewCache.clear();
    this.hidePreview();
    resetNavigationView(preserveView ? { open: view.open, query: view.query } : undefined);
    this.updateMarker();
    setLabel(this.timeline.ui["user-index-empty"], "Loading messages…");
  }

  suspend() {
    this.intent++;
    this.recent.reset();
    setView("loadingDirection", null);
    this.pendingWindow = null;
    cancelAnimationFrame(this.fillFrame); this.fillFrame = 0;
    this.pendingOverview = false;
    clearTimeout(this.overviewTimer); clearTimeout(this.previewTimer); clearTimeout(this.searchTimer);
    this.overviewTimer = undefined;
    clearTimeout(this.progressTimer);
    this.indexing = false;
    this.readAbort?.abort();
    this.pointerCancel();
    this.hidePreview();
  }

  refresh() {
    const t = this.timeline;
    if (!t.visible || !t.session || !t.historyEpoch || !t.usersBooted || t.sourcePending) return;
    const source = JSON.stringify([t.session.id, t.historyEpoch]);
    const sourceChanged = source !== this.source;
    if (sourceChanged) {
      this.source = source;
      this.windows.clear();
      this.resetWindow();
      this.overview = this.overviewCache.get(source) ?? null;
      if (this.overview) this.publishOverview(this.overview);
    }
    const newUsers = Boolean(this.overview && t.latestUserSequence > this.overview.highWatermark);
    if (newUsers) this.windows.clear();
    if (this.localComplete()) {
      const users = t.users.entries;
      const samples = navigationSampleIndices(users.length, MAX_NAVIGATION_MARKERS).map(position => {
        const entry = users[position]!;
        return { ...entry, ordinal: position + 1, timestamp: entry.timestamp!, generation: entry.generation! };
      });
      this.publishOverview({ total: users.length, highWatermark: t.userCursor, samples });
      this.pendingOverview = false;
      clearTimeout(this.overviewTimer); this.overviewTimer = undefined;
      if (view.open && !view.query && (!this.listWindow || newUsers)) this.showLocalWindow(this.listWindow?.offset ?? view.offset);
      else if (view.open && (newUsers || sourceChanged)) this.queueWindow(this.refreshJob());
    } else {
      if (!this.overview || t.latestUserSequence > this.overview.highWatermark) {
        this.windows.clear();
        this.scheduleOverview();
      }
      if (sourceChanged && view.open && view.query) this.queueWindow(this.refreshJob());
    }
    this.layout();
    if (view.open && !this.overview && !view.query) this.showRecent();
  }

  scheduleOverview() {
    const t = this.timeline;
    const covered = (overview = this.deferredOverview ?? this.overview) => overview && t.latestUserSequence <= overview.highWatermark;
    if (!t.visible || !t.session || !t.historyEpoch || t.sourcePending || t.sourceUnavailable || covered()) return;
    if (this.pendingOverview) { void this.pump(); return; }
    if (this.overviewTimer !== undefined || this.indexing) return;
    if (!this.overview && !this.running && !t.rangedHistory) {
      this.pendingOverview = true;
      void this.pump();
      return;
    }
    if (!this.overview && this.running && !this.readingWindow) return;
    this.overviewTimer = setTimeout(() => {
      this.overviewTimer = undefined;
      if (!t.visible || !t.session || !t.historyEpoch || t.sourcePending || t.sourceUnavailable || this.indexing || covered()) return;
      if (t.rangedHistory && !view.open && (t.fillFrame || t.filling || t.list.interacting)) { this.scheduleOverview(); return; }
      this.pendingOverview = true;
      void this.pump();
    }, this.overview ? 120 : t.rangedHistory && !view.open ? (t.filling || t.list.interacting ? 160 : 8) : 0);
  }

  private publishOverview(overview: Overview) {
    if (this.drag) { this.deferredOverview = overview; return; }
    this.overview = overview;
    if (overview.window) this.windows.store(overview.window);
    this.overviewCache.delete(this.source);
    this.overviewCache.set(this.source, overview);
    while (this.overviewCache.size > 8) this.overviewCache.delete(this.overviewCache.keys().next().value!);
    setView("total", overview.total);
    this.layout();
  }

  setCurrent(sequence: number | undefined, userChanged: boolean) {
    const current = sequence ?? null;
    if (current === view.currentSequence && !userChanged) return;
    setView("currentSequence", current);
    this.updateMarker();
  }

  private updateMarker() {
    const { items, cache } = this.timeline.userList;
    const key = currentMarkerKey(items, view.currentSequence, this.timeline.currentUser?.id, this.overview?.total);
    if (key === this.markedKey) return;
    if (this.markedKey) cache.get(this.markedKey)?.element?.removeAttribute("aria-current");
    this.markedKey = key;
    if (key) cache.get(key)?.element?.setAttribute("aria-current", "location");
  }

  private currentOrdinal() {
    const sequence = view.currentSequence;
    const users = this.timeline.users.entries;
    if (this.overview?.samples.at(-1)?.sequence === this.timeline.users.newest) {
      const index = users.findIndex(entry => entry.id === this.timeline.currentUser?.id);
      if (index >= 0) return this.overview.total - users.length + index + 1;
    }
    for (const window of this.windows.values()) {
      const current = window.entries.find(entry => entry.sequence === sequence);
      if (current) return current.ordinal;
    }
    const bucket = view.buckets.find(entry => sequence !== null && entry.entry.sequence <= sequence && sequence < entry.nextSequence);
    return bucket?.start ?? this.overview?.total ?? 1;
  }

  layout() {
    if (!this.timeline.visible) return;
    if (this.drag) { this.position(); return; }
    const rail = this.timeline.ui["user-message-rail"];
    const available = Math.max(0, (rail.parentElement?.clientHeight ?? 0) - 24);
    const capacity = Math.max(1, Math.min(MAX_NAVIGATION_MARKERS, Math.floor(available / NAVIGATION_MARKER_SPACING)));
    if (!this.drag && this.overview && (capacity !== this.layoutCapacity || this.layoutOverview !== this.overview)) {
      this.layoutCapacity = capacity; this.layoutOverview = this.overview;
      setView("buckets", navigationBuckets(this.overview, capacity));
    }
    const height = `${Math.min(available, Math.max(44, view.buckets.length * NAVIGATION_MARKER_SPACING))}px`;
    if (rail.style.getPropertyValue("--user-overview-height") !== height) rail.style.setProperty("--user-overview-height", height);
    this.position();
  }

  setOpen(open: boolean, focus = true) {
    const t = this.timeline;
    const next = Boolean(open && t.visible && isNativeAdapter(t.session?.adapter));
    const changed = next !== t.indexOpen;
    const targetOrdinal = next ? view.previewOrdinal ?? this.currentOrdinal() : 1;
    t.indexOpen = next;
    setView("open", next);
    t.ui["user-message-rail"].classList.toggle("is-open", next);
    t.userList.setVisible(next && t.visible);
    this.hidePreview();
    if (!next) {
      this.recent.reset();
      this.intent++;
      setView("loadingDirection", null);
      this.pendingWindow = null;
      clearTimeout(this.searchTimer);
      if (!this.overview) this.scheduleOverview();
      setView("loading", this.running || this.indexing);
      if (t.visible && this.panel.contains(document.activeElement)) this.track.focus({ preventScroll: true });
      return;
    }
    if (changed) {
      this.resetWindow();
      this.panelTop = null;
      setView({ query: "", error: "", offset: 0, first: null, last: null, matched: null, hasMore: false });
      const ordinal = targetOrdinal;
      if (this.overview) this.queueWindow({ offset: this.offset(Math.max(1, ordinal)), q: "", ordinal, show: true, commit: false, intent: ++this.intent });
      else {
        this.showRecent();
        clearTimeout(this.overviewTimer);
        this.overviewTimer = undefined;
        setView("loading", true);
        if (!this.running && !this.indexing) this.pendingOverview = true;
        void this.pump();
      }
    }
    requestAnimationFrame(() => {
      if (!t.visible || !t.indexOpen) return;
      this.position();
      t.userList.requestLayout();
      if (focus) t.ui["user-index-search"].focus({ preventScroll: true });
    });
  }

  private showRecent() {
    const available = this.timeline.users.entries.length ? this.timeline.users.entries :
      this.timeline.window.entries.filter(entry => isUserMessage(entry.event)).map(({ event, sequence }) => ({
        sequence, id: event.id, sessionId: event.sessionId, generation: event.generation, timestamp: event.timestamp,
        ...navigationPreview(event.data, messageText(event.data)), key: `user:${event.id}`, revision: event.id,
      }));
    const entries = this.recent.entries ?? available.slice(-NAVIGATION_PAGE_SIZE);
    this.timeline.userList.setItems(entries, { follow: false });
    setLabel(this.timeline.ui["user-index-empty"], this.timeline.rangedHistory || this.indexing ? "Indexing messages…" : "Loading messages…");
    setView({ first: null, last: null, offset: 0, matched: null, hasMore: false });
  }

  private showLocalWindow(offset: number) {
    const t = this.timeline;
    if (!this.localComplete() || view.query) return false;
    const entries = t.users.entries.slice(offset, offset + Math.max(NAVIGATION_PAGE_SIZE, this.listWindow?.entries.length ?? 0)).map((entry, index) => ({
      ...entry, ordinal: offset + index + 1, timestamp: entry.timestamp!, generation: entry.generation!,
    }));
    this.applyWindow({ offset, q: "", show: true, commit: false, intent: this.intent, preserve: true }, {
      offset, entries, total: t.users.entries.length, matched: t.users.entries.length,
      highWatermark: t.userCursor, hasMore: offset + entries.length < t.users.entries.length,
    });
    return true;
  }

  private queueWindow(job: WindowJob) {
    const cached = this.windows.get(job.offset, job.q);
    if (cached) { this.applyWindow(job, cached); return; }
    const local = this.localWindow(job);
    if (local) { this.applyWindow(job, local); return; }
    if (job.show) {
      setLabel(this.timeline.ui["user-index-empty"], job.q ? "Searching…" : "Loading messages…");
      setView({ loading: true, loadingDirection: this.loadDirection(job) });
      if (!job.merge && !job.q && job.ordinal) this.timeline.userList.setItems([], { follow: false, anchor: null });
    }
    this.pendingWindow = job;
    void this.pump();
  }

  private loadDirection(job: WindowJob | null) {
    return view.open && job?.show && job.intent === this.intent && job.q === view.query.trim() &&
      (job.merge === "older" || job.merge === "newer") ? job.merge : null;
  }

  private localComplete() {
    const t = this.timeline;
    return t.usersBooted && !t.usersEarlier && t.users.entries.every(entry =>
      entry.timestamp && Number.isFinite(Date.parse(entry.timestamp)) && entry.generation);
  }

  private localWindow(job: WindowJob): UserWindow | undefined {
    if (job.q) return;
    const t = this.timeline, overview = this.overview;
    let entries: NavigationEntry[], total: number, highWatermark: number;
    if (this.localComplete()) {
      total = t.users.entries.length; highWatermark = t.userCursor;
      entries = t.users.entries.slice(job.offset, job.offset + NAVIGATION_PAGE_SIZE).map((entry, index) => ({
        ...entry, ordinal: job.offset + index + 1, timestamp: entry.timestamp!, generation: entry.generation!,
      }));
    } else if (overview && t.latestUserSequence <= overview.highWatermark &&
        overview.total === overview.samples.length && overview.samples.every((entry, index) => entry.ordinal === index + 1)) {
      total = overview.total; highWatermark = overview.highWatermark;
      entries = overview.samples.slice(job.offset, job.offset + NAVIGATION_PAGE_SIZE);
    } else if (overview && t.usersBooted && t.userCursor >= overview.highWatermark && t.latestUserSequence <= overview.highWatermark &&
        t.users.newest === overview.samples.at(-1)?.sequence && t.users.entries.length <= overview.total &&
        job.offset >= overview.total - t.users.entries.length && job.offset < overview.total &&
        t.users.entries.every(entry => entry.timestamp && Number.isFinite(Date.parse(entry.timestamp)) && entry.generation)) {
      total = overview.total; highWatermark = overview.highWatermark;
      const start = total - t.users.entries.length;
      entries = t.users.entries.slice(job.offset - start, job.offset - start + NAVIGATION_PAGE_SIZE).map((entry, index) => ({
        ...entry, ordinal: job.offset + index + 1, timestamp: entry.timestamp!, generation: entry.generation!,
      }));
    } else return;
    return { offset: job.offset, entries, total, matched: total, highWatermark, hasMore: job.offset + entries.length < total };
  }

  private async pump() {
    const t = this.timeline;
    if (this.running || !t.visible || !t.historyEpoch || t.sourcePending || t.sourceUnavailable) return;
    this.running = true;
    const version = this.version;
    try {
      while (this.active(version) && (this.pendingWindow || this.pendingOverview)) {
        const job = this.pendingWindow;
        if (job) this.pendingWindow = null;
        else this.pendingOverview = false;
        const cached = job ? this.windows.get(job.offset, job.q) : undefined;
        if (job && cached) { this.applyWindow(job, cached); continue; }
        const local = job ? this.localWindow(job) : undefined;
        if (job && local) { this.applyWindow(job, local); continue; }
        this.readAbort = new AbortController();
        this.readingWindow = !!job;
        const signal = AbortSignal.any([t.contextController.signal, this.readAbort.signal]);
        setView({ loading: true, error: "", loadingDirection: this.loadDirection(job) });
        try {
          if (job) {
            const suffix = `user-window?offset=${job.offset}&limit=${NAVIGATION_PAGE_SIZE}${job.q ? `&q=${encodeURIComponent(job.q)}` : ""}`;
            const result = windowSchema.parse(await t.request(t.path(suffix), { signal }));
            if (!this.active(version) || signal.aborted) return;
            this.windows.accept(result, job.offset, job.q);
            if (result.complete === false) { this.resumeIndex(version, result.scannedThrough, job); break; }
            this.indexing = false;
            if (!this.overview || result.total !== this.overview.total) this.pendingOverview = true;
            this.applyWindow(job, result);
            this.scheduleOverview();
          } else {
            // localWindow rechecks the watermark and last sample before reusing the tail.
            const includeWindow = t.users.entries.length < NAVIGATION_PAGE_SIZE || t.userCursor < t.liveCursor;
            const result = overviewSchema.parse(await t.request(t.path(`user-overview?includeWindow=${includeWindow}`), { signal }));
            if (!this.active(version) || signal.aborted) return;
            validateNavigationEntries(t, result.samples, result.total, result.highWatermark, result.historyEpoch);
            if (result.window) {
              const window = result.window;
              validateNavigationEntries(t, window.entries, window.total, window.highWatermark, result.historyEpoch);
              if (result.complete === false || window.complete === false || window.total !== result.total ||
                  window.highWatermark !== result.highWatermark || window.matched !== result.total ||
                  window.offset !== Math.floor(Math.max(0, result.total - 1) / NAVIGATION_PAGE_SIZE) * NAVIGATION_PAGE_SIZE ||
                  window.entries.length !== result.total - window.offset || window.hasMore ||
                  window.entries.some((entry, index) => entry.ordinal !== window.offset + index + 1)) throw new Error("Invalid bundled message window");
            }
            if (result.complete === false) { this.resumeIndex(version, result.scannedThrough); break; }
            this.indexing = false;
            if (result.total ? result.samples[0]?.ordinal !== 1 || result.samples.at(-1)?.ordinal !== result.total : result.samples.length) throw new Error("Incomplete message overview");
            const firstOverview = this.overview === null;
            if (t.latestUserSequence <= result.highWatermark) this.pendingOverview = false;
            this.publishOverview(result);
            this.scheduleOverview();
            if (view.open && !this.pendingWindow) {
              const ordinal = Math.max(1, view.previewOrdinal ?? this.currentOrdinal());
              const recent = firstOverview && !view.query.trim() && this.recent.indexed(result);
              if (recent) this.applyWindow({ offset: recent.offset, q: "", show: true, commit: false, intent: this.intent, preserve: true }, recent);
              else this.pendingWindow = firstOverview && !view.query.trim() ? {
                offset: this.offset(ordinal), q: "", ordinal,
                show: true, commit: false, intent: this.intent, preserve: t.userList.interacting,
              } : this.refreshJob();
            }
          }
        } catch (error) {
          if (!this.active(version) || signal.aborted) return;
          this.indexing = false;
          if (error instanceof RequestFailure && error.kind === "auth" ||
              typeof error === "object" && error !== null && "code" in error && error.code === "history_changed") {
            t.onError(error);
            return;
          }
          if (job ? job.intent !== this.intent : this.pendingWindow) continue;
          this.failedWindow = job;
          setView({ error: "Message index unavailable.", loadingDirection: null });
          t.ui["user-index-empty"].textContent = "Message index unavailable.";
          if (!view.open && job?.commit) {
            t.ui["user-preview-text"].textContent = "Index unavailable. Try again.";
            t.ui["user-message-preview"].hidden = false;
            this.position();
          }
          this.pendingWindow = null; this.pendingOverview = false;
        }
      }
    } finally {
      if (version === this.version) {
        this.running = this.readingWindow = false; this.readAbort = null; setView("loading", this.indexing);
        if (!this.indexing && (!this.listWindow || this.renderedWindow() || view.error)) setView("loadingDirection", null);
        if (this.active(version) && (this.pendingWindow || this.pendingOverview)) void this.pump();
        else this.scheduleFill();
      }
    }
  }

  private resumeIndex(version: number, scannedThrough: number | undefined, job?: WindowJob) {
    this.indexing = true;
    const key = job ? JSON.stringify([job.offset, job.q]) : "overview";
    const advancing = scannedThrough !== undefined && (key !== this.progressKey || scannedThrough > this.scannedThrough);
    this.progressKey = key;
    if (scannedThrough !== undefined) this.scannedThrough = scannedThrough;
    setLabel(this.timeline.ui["user-index-empty"], job?.q ? "Searching…" : "Indexing messages…");
    clearTimeout(this.progressTimer);
    this.progressTimer = setTimeout(() => {
      this.progressTimer = undefined;
      if (!this.active(version) || !this.indexing) return;
      if (job && job.intent !== this.intent) {
        this.indexing = false;
        setView({ loading: false, loadingDirection: null });
        this.scheduleOverview();
        return;
      }
      if (!job && !view.open && (this.timeline.filling || this.timeline.list.interacting)) {
        this.indexing = false;
        this.scheduleOverview();
        return;
      }
      if (job) this.pendingWindow = job; else this.pendingOverview = true;
      void this.pump();
    }, advancing ? 0 : 100);
  }

  private applyWindow(job: WindowJob, result: UserWindow) {
    if (job.intent !== this.intent) return;
    if (job.show && view.open && job.q === view.query.trim()) {
      const list = this.timeline.userList, anchor = job.merge && this.listWindow ? list.anchor() : null;
      const anchorId = anchor ? list.items.find(entry => entry.key === anchor.key)?.id : undefined;
      let window: UserWindow;
      try { window = job.merge && this.listWindow ? mergeNavigationWindow(this.listWindow, result, job.merge, anchorId) : result; }
      catch {
        this.windows.clear();
        const { merge, ...retry } = job;
        this.failedWindow = { ...retry, preserve: false };
        setView({ error: "Message index changed. Retry to reload this range.", loadingDirection: null });
        return;
      }
      this.listWindow = window;
      this.recent.reset();
      this.recentFailed = false;
      this.failedWindow = null;
      setView("error", "");
      const direction = this.loadDirection(job);
      if (direction) setView("loadingDirection", direction);
      setLabel(this.timeline.ui["user-index-empty"], result.entries.length ? "Loading messages…" :
        job.q ? "No matching questions." : result.total === 0 ? "No user messages." : "No messages in this range.");
      const selected = job.ordinal ? window.entries.find(entry => entry.ordinal === job.ordinal) : undefined;
      this.position();
      const fits = window.matched * USER_ROW_HEIGHT <= list.viewport.clientHeight;
      list.setItems(window.entries.map(navigationItem), job.preserve || job.merge ? { follow: false } : {
        follow: false, anchor: selected || window.entries[0] ? { key: `user:${(selected ?? window.entries[0])!.id}`, offset: 0, clampToEnd: fits } : null,
      });
      if (!this.running) setView("loading", false);
      this.scheduleFill();
    }
    const selected = job.ordinal && result.entries.find(entry => entry.ordinal === job.ordinal);
    if (selected && job.ordinal === view.previewOrdinal && !view.open) this.preview(selected);
    if (selected && job.commit) this.choose(selected.sequence, selected.id);
  }

  search(value: string, committed = false) {
    const q = value.slice(0, 256);
    const immediate = committed || q.length > view.query.length + 1;
    const pending = view.loading || !this.listWindow;
    this.resetWindow();
    clearTimeout(this.searchTimer);
    const intent = ++this.intent;
    this.pendingWindow = null;
    if (this.readingWindow) this.readAbort?.abort();
    const job = { offset: 0, q: q.trim(), show: true, commit: false, intent };
    const ready = this.windows.get(0, job.q) ?? this.localWindow(job);
    batch(() => {
      setView({ query: q, offset: 0, matched: null, first: null, last: null, hasMore: false, error: "" });
      if (ready) this.applyWindow(job, ready);
    });
    if (ready) return;
    if (!job.q) this.timeline.userList.setItems([], { follow: false, anchor: null });
    setLabel(this.timeline.ui["user-index-empty"], "Searching…");
    if (!job.q || immediate) this.queueWindow(job);
    else this.searchTimer = scheduleMessageSearch(pending, () => { if (intent === this.intent) this.queueWindow(job); });
  }

  private resetWindow() {
    this.recent.reset();
    this.recentFailed = false;
    setView("loadingDirection", null);
    this.listWindow = this.failedWindow = null;
    this.scrollDirection = null;
    cancelAnimationFrame(this.fillFrame); this.fillFrame = 0;
  }
  private refreshJob(): WindowJob {
    const window = this.listWindow;
    return { offset: window ? Math.max(window.offset, window.offset + window.entries.length - NAVIGATION_PAGE_SIZE) : view.offset,
      q: view.query.trim(), show: true, commit: false, intent: this.intent, preserve: true,
      ...(window ? { merge: "refresh" } : {}) };
  }
  scroll(position: Pick<ScrollPosition, "direction">) {
    this.recent.scrollIntent();
    this.scrollDirection = position.direction ?? this.scrollDirection;
    this.scheduleFill();
  }
  private renderedWindow() {
    const window = this.listWindow, items = this.timeline.userList.items;
    return window && items.length === window.entries.length && items[0]?.id === window.entries[0]?.id &&
      items.at(-1)?.id === window.entries.at(-1)?.id ? window : null;
  }
  listLayout() {
    this.updateMarker();
    const window = this.renderedWindow();
    if (window) setView({ offset: window.offset, matched: window.matched, first: window.entries[0]?.ordinal ?? null,
      last: window.entries.at(-1)?.ordinal ?? null, hasMore: window.hasMore });
    if (window && !this.running && !this.indexing) setView("loadingDirection", null);
    this.position(); this.scheduleFill();
  }
  private scheduleFill() {
    if (this.fillFrame || !view.open || !this.timeline.visible) return;
    this.fillFrame = requestAnimationFrame(() => { this.fillFrame = 0; this.fillWindow(); });
  }
  private fillWindow() {
    const window = this.renderedWindow(), t = this.timeline, list = t.userList;
    if (!view.open || !t.visible || t.sourcePending || t.sourceUnavailable || view.error || !list.viewport.clientHeight) return;
    const top = list.viewport.scrollTop, bottom = list.totalHeight - top - list.viewport.clientHeight;
    if (!this.overview && !this.listWindow && !view.query && !list.hasPendingItems && this.scrollDirection &&
        (this.scrollDirection === "older" ? top : bottom) < 156) {
      void this.fillRecent(this.scrollDirection);
      return;
    }
    if (this.running || this.pendingWindow || this.indexing || !window?.entries.length) return;
    const older = this.scrollDirection === "older" && top < 156 && window.offset > 0;
    const newer = this.scrollDirection !== "older" && bottom < 156 && window.hasMore;
    if (!older && !newer) return;
    this.queueWindow({ offset: older ? Math.max(0, window.offset - NAVIGATION_PAGE_SIZE) : window.offset + window.entries.length,
      q: view.query.trim(), show: true, commit: false, intent: this.intent, preserve: true, merge: older ? "older" : "newer" });
  }
  private async fillRecent(direction: NonNullable<ScrollPosition["direction"]>) {
    const version = this.version, intent = this.intent;
    try {
      if (await this.recent.load(this.timeline, direction) && this.active(version) && intent === this.intent && !this.overview && view.open) {
        this.showRecent();
        this.scheduleFill();
      }
    } catch (error) {
      if (!this.active(version) || intent !== this.intent || this.overview || !view.open) return;
      if (error instanceof RequestFailure && error.kind === "auth" ||
          typeof error === "object" && error !== null && "code" in error && error.code === "history_changed") this.timeline.onError(error);
      else { this.recentFailed = true; setView("error", `Could not load ${direction === "older" ? "earlier" : "later"} questions.`); }
    }
  }
  retry() {
    if (this.recentFailed) { this.recentFailed = false; setView("error", ""); this.scheduleFill(); }
    else if (this.failedWindow) this.queueWindow({ ...this.failedWindow, intent: ++this.intent });
    else if (!this.overview) { this.pendingOverview = true; void this.pump(); }
    else this.queueWindow({ offset: view.offset, q: view.query.trim(), show: view.open, commit: false, intent: ++this.intent, preserve: true });
  }
  private entry(ordinal: number) {
    const sampled = this.overview?.samples.find(entry => entry.ordinal === ordinal);
    if (sampled) return sampled;
    return this.windows.get(this.offset(ordinal), "")?.entries.find(entry => entry.ordinal === ordinal);
  }
  private preview(entry?: NavigationEntry, locating = false) {
    if (!this.timeline.visible || view.open) return;
    clearTimeout(this.hideTimer);
    const ui = this.timeline.ui;
    const time = `#${view.previewOrdinal ?? entry?.ordinal ?? ""}${entry ? ` · ${date.format(new Date(entry.timestamp))}` : ""}`;
    const text = entry ? entry.preview || "Image" :
      locating ? "Locating question…" : view.dragging ? "Release to jump" : "Loading preview…";
    setLabel(ui["user-preview-time"], time);
    setLabel(ui["user-preview-text"], text);
    if (ui["user-message-preview"].hidden) ui["user-message-preview"].hidden = false;
    this.position();
  }
  private previewOrdinal(ordinal: number, fetch = true) {
    if (ordinal !== view.previewOrdinal) { this.intent++; this.pendingWindow = null; }
    setView("previewOrdinal", ordinal);
    const entry = this.entry(ordinal);
    this.preview(entry);
    clearTimeout(this.previewTimer);
    if (!entry && fetch) {
      const intent = this.intent;
      this.previewTimer = setTimeout(() => this.queueWindow({
        offset: this.offset(ordinal), q: "", ordinal, show: false, commit: false, intent,
      }), 90);
    }
  }
  private confirm(ordinal: number) {
    clearTimeout(this.previewTimer);
    const entry = this.entry(ordinal);
    if (entry) { this.choose(entry.sequence, entry.id); return; }
    this.preview(undefined, true);
    this.queueWindow({ offset: this.offset(ordinal), q: "", ordinal, show: false, commit: true, intent: ++this.intent });
  }

  pointerDown(event: PointerEvent) {
    if (!event.isPrimary || event.button !== 0) return;
    if (!this.overview) { event.preventDefault(); this.setOpen(true); return; }
    if (!this.overview.total) return;
    event.preventDefault();
    if (view.open) this.setOpen(false, false);
    this.track.focus({ preventScroll: true });
    const rect = this.track.getBoundingClientRect();
    this.drag = { id: event.pointerId, top: rect.top, height: rect.height, total: this.overview.total, start: event.clientY, moved: false };
    this.track.setPointerCapture(event.pointerId);
    setView("dragging", true);
    this.previewY = event.clientY;
    this.previewOrdinal(ordinalAtPosition(event.clientY, rect.top, rect.height, this.overview.total, view.buckets), false);
  }
  pointerMove(event: PointerEvent) {
    if (view.open || !this.overview?.total || event.pointerType === "touch" && !this.drag) return;
    this.pointerY = event.clientY;
    if (this.drag) this.drag.moved ||= Math.abs(event.clientY - this.drag.start) > 4;
    if (this.pointerFrame) return;
    this.pointerFrame = requestAnimationFrame(() => {
      this.pointerFrame = 0;
      if (view.open) return;
      const rect = this.drag ?? this.track.getBoundingClientRect();
      const total = this.drag?.total ?? this.overview?.total ?? 0;
      if (!total) return;
      this.previewY = this.pointerY;
      this.previewOrdinal(ordinalAtPosition(this.pointerY, rect.top, rect.height, total, view.buckets));
    });
  }
  pointerUp(event: PointerEvent) {
    const drag = this.drag;
    if (!drag || drag.id !== event.pointerId) return;
    cancelAnimationFrame(this.pointerFrame); this.pointerFrame = 0;
    const ordinal = ordinalAtPosition(event.clientY, drag.top, drag.height, drag.total, view.buckets);
    this.drag = null;
    if (this.track.hasPointerCapture(event.pointerId)) this.track.releasePointerCapture(event.pointerId);
    setView({ dragging: false, previewOrdinal: ordinal });
    if (drag.moved) this.confirm(ordinal);
    else this.setOpen(true);
    if (this.deferredOverview) { const next = this.deferredOverview; this.deferredOverview = null; this.publishOverview(next); }
  }
  pointerCancel() {
    if (!this.drag) return;
    const id = this.drag.id;
    this.drag = null;
    if (this.track.hasPointerCapture(id)) this.track.releasePointerCapture(id);
    this.intent++; this.pendingWindow = null;
    cancelAnimationFrame(this.pointerFrame); this.pointerFrame = 0;
    setView("dragging", false);
    this.hidePreview();
    if (this.deferredOverview) { const next = this.deferredOverview; this.deferredOverview = null; this.publishOverview(next); }
  }
  pointerLeave() { if (!this.drag) this.hideTimer = setTimeout(() => this.hidePreview(), 140); }
  keyDown(event: KeyboardEvent) {
    const total = this.overview?.total;
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); this.intent++; this.pendingWindow = null; this.hidePreview(); return; }
    if (event.key === "ArrowRight") { event.preventDefault(); this.setOpen(true); return; }
    if (!total && (event.key === "Enter" || event.key === " ")) { event.preventDefault(); this.setOpen(true); return; }
    if (!total) return;
    const current = view.previewOrdinal ?? this.currentOrdinal();
    let ordinal = current;
    if (event.key === "ArrowUp") ordinal--;
    else if (event.key === "ArrowDown") ordinal++;
    else if (event.key === "PageUp") ordinal -= Math.max(1, Math.floor(total / 20));
    else if (event.key === "PageDown") ordinal += Math.max(1, Math.floor(total / 20));
    else if (event.key === "Home") ordinal = 1;
    else if (event.key === "End") ordinal = total;
    else if (event.key === "Enter" || event.key === " ") { event.preventDefault(); this.confirm(current); return; }
    else return;
    event.preventDefault();
    this.previewY = this.track.getBoundingClientRect().top +
      positionAtOrdinal(ordinal, this.track.clientHeight, total, view.buckets);
    this.previewOrdinal(Math.max(1, Math.min(total, ordinal)));
  }

  choose(sequence: number, eventId?: string) {
    const entry = this.timeline.userList.items.find(item => item.sequence === sequence) ??
      this.overview?.samples.find(item => item.sequence === sequence) ??
      this.listWindow?.entries.find(item => item.sequence === sequence);
    this.setOpen(false, false);
    void this.timeline.jump(sequence, eventId ?? entry?.id);
  }

  renderMarker(entry: UserMessageItem, existing: HTMLElement | null) {
    const number = "ordinal" in entry && typeof entry.ordinal === "number" ? entry.ordinal : undefined;
    const ordinal = number === undefined ? "" : `#${number} · `;
    const timestamp = entry.timestamp && Number.isFinite(Date.parse(entry.timestamp)) ? date.format(new Date(entry.timestamp)) : "Time unavailable";
    const marker = this.timeline.render.marker({ ...entry, time: { label: ordinal + timestamp, ...(entry.timestamp ? { dateTime: entry.timestamp } : {}) } }, existing, {
      jump: sequence => this.choose(sequence, entry.id), preview: () => {}, hide: () => {},
    });
    if (number === undefined) delete marker.dataset.userOrdinal;
    else marker.dataset.userOrdinal = String(number);
    if (entry.key === this.markedKey && !marker.hasAttribute("aria-current")) marker.setAttribute("aria-current", "location");
    return marker;
  }

  position() {
    if (!this.timeline.visible) return;
    const preview = this.timeline.ui["user-message-preview"];
    if (!view.open && preview.hidden) return;
    const viewport = window.visualViewport;
    const top = viewport?.offsetTop ?? 0, bottom = top + (viewport?.height ?? innerHeight);
    const rect = this.track.getBoundingClientRect();
    if (view.open) {
      const history = this.timeline.ui.events.getBoundingClientRect();
      const chrome = [".user-index-heading", ".user-index-search", ".navigation-error"]
        .reduce((height, selector) => height + (this.panel.querySelector<HTMLElement>(selector)?.offsetHeight ?? 0), 0);
      const rows = this.listWindow ? Math.max(1, Math.min(NAVIGATION_PAGE_SIZE, this.listWindow.matched))
        : this.timeline.userList.items.length || (view.matched === null && (view.loading || view.query) ? 4 : 1);
      const height = Math.min(420, bottom - top - 16, Math.max(140, history.height - 16), Math.max(140, chrome + rows * USER_ROW_HEIGHT + 2));
      const lower = Math.min(bottom - 8, Math.max(history.bottom - 8, top + height + 8));
      const width = this.panel.offsetWidth;
      if (this.panel.style.getPropertyValue("--user-index-height") !== `${height}px`) this.panel.style.setProperty("--user-index-height", `${height}px`);
      this.panel.style.left = `${Math.max(8, Math.min(rect.left, innerWidth) - width - 8)}px`;
      this.panelTop = Math.max(top + 8, Math.min(this.panelTop ?? (this.previewY || rect.top), lower - height));
      this.panel.style.top = `${this.panelTop}px`;
    }
    if (!preview.hidden) {
      const width = Math.min(320, Math.max(120, rect.left - 16));
      preview.style.width = `${width}px`;
      preview.style.left = `${Math.max(8, rect.left - width - 8)}px`;
      // Only force layout near the bottom, where the 160px preview cap may not fit.
      const y = (this.previewY || rect.top) - 24;
      const clamped = y + 160 <= bottom - 8 ? y : Math.min(y, bottom - preview.offsetHeight - 8);
      preview.style.top = `${Math.max(top + 8, clamped)}px`;
    }
  }
  hidePreview() {
    clearTimeout(this.hideTimer); clearTimeout(this.previewTimer);
    const ui = this.timeline.ui;
    if (!ui["user-message-preview"].hidden) ui["user-message-preview"].hidden = true;
    setLabel(ui["user-preview-text"], "");
    setLabel(ui["user-preview-time"], "");
    setView("previewOrdinal", null);
  }
}
