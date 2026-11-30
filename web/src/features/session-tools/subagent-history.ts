import { createSignal } from "solid-js";
import type { Session, TimelineEntry } from "../../domain/model.ts";
import { historyEpoch as readHistoryEpoch, timelinePage, validObject, cancelled } from "../timeline/history-validation.ts";
import { OrderedWindow, estimatedBytes, pageCursor } from "../timeline/state.ts";
import { RequestFailure, failureMessage, type Request } from "../../shared/request.ts";

const SUBAGENT_PAGE_LIMIT = 100;
const SUBAGENT_LIVE_LIMIT = 200;
const MAX_CACHED_AGENTS = 4;
const MAX_EMPTY_SLICES = 16;
const LIVE_COALESCE_MS = 40;
const HISTORY_TIMEOUT_MS = 35000;
const MiB = 1024 * 1024;

export interface SubagentHistoryTarget {
  key: string;
  id?: string;
  toolCallId?: string;
}

export interface SubagentHistoryViewState {
  targetKey: string;
  entries: readonly TimelineEntry[];
  loading: boolean;
  loadingEarlier: boolean;
  loaded: boolean;
  hasEarlier: boolean;
  error: string;
  revision: number;
}

interface CacheEntry {
  cacheKey: string;
  target: SubagentHistoryTarget;
  epoch: string | null;
  window: OrderedWindow<TimelineEntry>;
  entries: TimelineEntry[];
  liveCursor: number;
  beforeCursor: number | null;
  hasEarlier: boolean;
  loaded: boolean;
  error: string;
}

const EMPTY_STATE: SubagentHistoryViewState = {
  targetKey: "",
  entries: [],
  loading: false,
  loadingEarlier: false,
  loaded: false,
  hasEarlier: false,
  error: "",
  revision: 0,
};

function normalizeId(value?: string): string {
  return value?.trim() ?? "";
}

function targetCacheKey(target: SubagentHistoryTarget): string {
  const id = normalizeId(target.id);
  const toolCallId = normalizeId(target.toolCallId);
  return id || toolCallId ? `${id}\0${toolCallId}` : "";
}

export class SubagentHistoryController {
  private readonly request: Request;
  private readonly disconnect: (message: string) => void;
  private readonly onEventsLoaded?: (entries: readonly TimelineEntry[]) => void;
  private readonly onHistoryChanged?: () => void;
  private readonly cache = new Map<string, CacheEntry>();
  private readonly stateSignal = createSignal<SubagentHistoryViewState>(EMPTY_STATE);

  private session: Session | null = null;
  private historyEpoch: string | null = null;
  private sessionLiveCursor = 0;
  private activeTarget: SubagentHistoryTarget | null = null;
  private activeCacheKey = "";
  private active = false;
  private hideToolCalls = false;
  private version = 0;
  private revision = 0;
  private inflight: { kind: "initial" | "earlier" | "live"; cacheKey: string; controller: AbortController } | null = null;
  private liveTimer: ReturnType<typeof setTimeout> | undefined;
  private liveDirty = false;

  constructor(options: {
    request: Request;
    disconnect: (message: string) => void;
    hideToolCalls?: boolean;
    onEventsLoaded?: (entries: readonly TimelineEntry[]) => void;
    onHistoryChanged?: () => void;
  }) {
    this.request = options.request;
    this.disconnect = options.disconnect;
    this.hideToolCalls = Boolean(options.hideToolCalls);
    this.onEventsLoaded = options.onEventsLoaded;
    this.onHistoryChanged = options.onHistoryChanged;
  }

  setHideToolCalls(hidden: boolean) {
    if (this.hideToolCalls === hidden) return;
    this.hideToolCalls = hidden;
    this.resetCache();
    if (this.active && this.activeTarget) this.ensureActiveLoaded();
    else this.publish();
  }

  state(): SubagentHistoryViewState {
    return this.stateSignal[0]();
  }

  setSession(session: Session | null) {
    const prev = this.session;
    const sameScope = Boolean(
      prev && session &&
      prev.id === session.id &&
      (session.adapter === "extension" || prev.generation === session.generation),
    );
    this.session = session ? { ...session } : null;
    if (!sameScope) {
      this.resetCache();
      if (this.active && this.activeTarget) this.ensureActiveLoaded();
      else this.publish();
    }
  }

  setHistoryContext(epoch: string | null, liveCursor: number) {
    const epochChanged = this.historyEpoch !== null && epoch !== this.historyEpoch;
    if (epochChanged) {
      this.historyEpoch = epoch;
      this.sessionLiveCursor = liveCursor;
      this.resetCache();
      if (this.active && this.activeTarget) this.ensureActiveLoaded();
      else this.publish();
      return;
    }
    if (this.historyEpoch === null && epoch !== null) {
      this.historyEpoch = epoch;
      for (const [key, entry] of this.cache) {
        if (entry.epoch !== null && entry.epoch !== epoch) this.cache.delete(key);
      }
    }
    const cursorAdvanced = liveCursor > this.sessionLiveCursor;
    this.sessionLiveCursor = Math.max(this.sessionLiveCursor, liveCursor);
    if (cursorAdvanced && this.active && this.activeCacheKey) {
      const cached = this.cache.get(this.activeCacheKey);
      if (cached?.loaded && this.sessionLiveCursor > cached.liveCursor) this.scheduleLiveSync();
    }
  }

  setActiveTarget(target: SubagentHistoryTarget | null, active: boolean) {
    const nextTarget = active && target ? {
      key: target.key,
      id: normalizeId(target.id) || undefined,
      toolCallId: normalizeId(target.toolCallId) || undefined,
    } : null;
    const nextCacheKey = nextTarget ? targetCacheKey(nextTarget) : "";
    const changed = this.active !== active || this.activeCacheKey !== nextCacheKey ||
      (this.activeTarget?.key ?? "") !== (nextTarget?.key ?? "");
    this.active = active;
    this.activeTarget = nextTarget;
    this.activeCacheKey = nextCacheKey;

    if (!active || !nextTarget || !nextCacheKey) {
      this.abortInflight();
      this.clearLiveTimer();
      this.liveDirty = false;
      if (changed) this.publish();
      return;
    }
    if (this.inflight && this.inflight.cacheKey !== nextCacheKey) {
      this.abortInflight();
      this.clearLiveTimer();
      this.liveDirty = false;
    }
    if (changed) this.ensureActiveLoaded();
  }

  notifyLiveActivity() {
    if (!this.active || !this.activeCacheKey || !this.session?.capabilities.read) return;
    if (this.inflight) { this.liveDirty = true; return; }
    const cached = this.cache.get(this.activeCacheKey);
    if (!cached?.loaded) return;
    this.scheduleLiveSync();
  }

  retry() {
    if (!this.active || !this.activeTarget || !this.activeCacheKey) return;
    const cached = this.cache.get(this.activeCacheKey);
    if (cached && cached.loaded && cached.entries.length > 0) {
      cached.error = "";
      this.publish();
      this.scheduleLiveSync(0);
      return;
    }
    this.cache.delete(this.activeCacheKey);
    this.ensureActiveLoaded();
  }

  async loadEarlier() {
    if (!this.active || !this.activeTarget || !this.activeCacheKey || !this.session?.capabilities.read) return;
    const entry = this.cache.get(this.activeCacheKey);
    if (!entry?.loaded || !entry.hasEarlier || entry.beforeCursor === null) return;
    if (this.inflight?.kind === "initial" || this.inflight?.kind === "earlier") return;
    this.abortInflight();
    this.clearLiveTimer();

    const session = this.session;
    const version = this.version;
    const cacheKey = entry.cacheKey;
    const controller = new AbortController();
    this.inflight = { kind: "earlier", cacheKey, controller };
    entry.error = "";
    this.publish();

    try {
      let nextBefore: number | null = entry.beforeCursor;
      let loadedAny = false;
      for (let slice = 0; slice < MAX_EMPTY_SLICES && entry.hasEarlier && nextBefore !== null && nextBefore > 1; slice++) {
        const page = await this.fetchPage(session, entry.target, `before=${nextBefore}&limit=${SUBAGENT_PAGE_LIMIT}`, controller.signal);
        if (this.stale(version, controller.signal, cacheKey)) return;
        const prevBefore: number = nextBefore;
        if (page.events.length) {
          this.mergeEntries(entry, page.events, "older");
          loadedAny = true;
        }
        entry.hasEarlier = page.hasEarlier;
        const candidate: number | null = page.scanBefore ?? page.oldestCursor;
        nextBefore = candidate !== null && candidate < prevBefore ? candidate : null;
        entry.beforeCursor = nextBefore;
        if (loadedAny || !entry.hasEarlier || nextBefore === null) break;
      }
      if (!entry.beforeCursor) entry.hasEarlier = false;
    } catch (error) {
      if (this.stale(version, controller.signal, cacheKey) || cancelled(error)) return;
      this.handleError(entry, error);
    } finally {
      if (this.inflight?.controller === controller) this.inflight = null;
      if (version === this.version) this.publish();
    }
  }

  clear() {
    this.session = null;
    this.historyEpoch = null;
    this.sessionLiveCursor = 0;
    this.active = false;
    this.activeTarget = null;
    this.activeCacheKey = "";
    this.resetCache();
    this.publish();
  }

  private resetCache() {
    this.version++;
    this.abortInflight();
    this.clearLiveTimer();
    this.liveDirty = false;
    this.cache.clear();
  }

  private ensureActiveLoaded() {
    const target = this.activeTarget;
    const cacheKey = this.activeCacheKey;
    if (!this.active || !target || !cacheKey || !this.session?.capabilities.read) {
      this.publish();
      return;
    }
    const existing = this.getCached(cacheKey);
    if (existing?.loaded) {
      this.publish();
      if (this.sessionLiveCursor > existing.liveCursor) this.scheduleLiveSync(0);
      return;
    }
    if (this.inflight?.kind === "initial" && this.inflight.cacheKey === cacheKey) {
      this.publish();
      return;
    }
    void this.loadInitial(target, cacheKey);
  }

  private async loadInitial(target: SubagentHistoryTarget, cacheKey: string) {
    const session = this.session;
    if (!session?.capabilities.read) return;
    this.abortInflight();
    this.clearLiveTimer();

    const version = this.version;
    const controller = new AbortController();
    this.inflight = { kind: "initial", cacheKey, controller };
    const entry = this.ensureCacheEntry(cacheKey, target);
    entry.error = "";
    this.publish();

    try {
      const tail = await this.fetchPage(session, target, `tail=true&limit=${SUBAGENT_PAGE_LIMIT}`, controller.signal);
      if (this.stale(version, controller.signal, cacheKey)) return;
      entry.epoch = readHistoryEpoch(tail, this.historyEpoch);
      entry.liveCursor = Math.max(entry.liveCursor, pageCursor(tail, tail.highWatermark));
      entry.hasEarlier = tail.hasEarlier;
      entry.beforeCursor = tail.scanBefore ?? tail.oldestCursor;
      if (tail.events.length) this.mergeEntries(entry, tail.events, "newer");

      let nextBefore: number | null = entry.beforeCursor;
      for (let slice = 0; slice < MAX_EMPTY_SLICES && !entry.entries.length && entry.hasEarlier && nextBefore !== null && nextBefore > 1; slice++) {
        const older = await this.fetchPage(session, target, `before=${nextBefore}&limit=${SUBAGENT_PAGE_LIMIT}`, controller.signal);
        if (this.stale(version, controller.signal, cacheKey)) return;
        const prevBefore: number = nextBefore;
        if (older.events.length) this.mergeEntries(entry, older.events, "older");
        entry.hasEarlier = older.hasEarlier;
        const candidate: number | null = older.scanBefore ?? older.oldestCursor;
        nextBefore = candidate !== null && candidate < prevBefore ? candidate : null;
        entry.beforeCursor = nextBefore;
      }
      if (!entry.beforeCursor) entry.hasEarlier = false;
      entry.loaded = true;
      entry.error = "";
    } catch (error) {
      if (this.stale(version, controller.signal, cacheKey) || cancelled(error)) return;
      this.handleError(entry, error);
    } finally {
      if (this.inflight?.controller === controller) this.inflight = null;
      if (version === this.version) {
        this.publish();
        const dirty = this.liveDirty;
        this.liveDirty = false;
        if (entry.loaded && this.active && this.activeCacheKey === cacheKey &&
            (dirty || this.sessionLiveCursor > entry.liveCursor)) {
          this.scheduleLiveSync(0);
        }
      }
    }
  }

  private scheduleLiveSync(delay = LIVE_COALESCE_MS) {
    if (!this.active || !this.activeCacheKey || !this.session?.capabilities.read) return;
    if (this.inflight) { this.liveDirty = true; return; }
    if (this.liveTimer !== undefined && delay > 0) return;
    this.clearLiveTimer();
    this.liveTimer = setTimeout(() => {
      this.liveTimer = undefined;
      void this.syncLive();
    }, delay);
  }

  private async syncLive() {
    const session = this.session;
    const target = this.activeTarget;
    const cacheKey = this.activeCacheKey;
    if (!this.active || !session?.capabilities.read || !target || !cacheKey || this.inflight) return;
    const entry = this.getCached(cacheKey);
    if (!entry?.loaded) return;

    const version = this.version;
    const controller = new AbortController();
    this.inflight = { kind: "live", cacheKey, controller };

    let needMore = false;
    try {
      const prevCursor = entry.liveCursor;
      const page = await this.fetchPage(session, target, `after=${prevCursor}&limit=${SUBAGENT_LIVE_LIMIT}`, controller.signal);
      if (this.stale(version, controller.signal, cacheKey)) return;
      const nextCursor = Math.max(prevCursor, pageCursor(page, page.highWatermark));
      entry.liveCursor = nextCursor;
      entry.error = "";
      if (page.events.length) {
        this.mergeEntries(entry, page.events, "newer");
        this.publish();
      }
      needMore = page.hasMore && nextCursor > prevCursor;
    } catch (error) {
      if (this.stale(version, controller.signal, cacheKey) || cancelled(error)) return;
      if (validObject(error) && error.code === "history_changed") {
        this.handleError(entry, error);
        return;
      }
      if (error instanceof RequestFailure && error.kind === "auth") {
        this.disconnect(failureMessage(error));
        return;
      }
    } finally {
      if (this.inflight?.controller === controller) this.inflight = null;
      const dirty = this.liveDirty;
      this.liveDirty = false;
      if ((needMore || dirty) && version === this.version && this.active && this.activeCacheKey === cacheKey) {
        this.scheduleLiveSync(0);
      }
    }
  }

  private async fetchPage(session: Session, target: SubagentHistoryTarget, cursorQuery: string, signal: AbortSignal) {
    const params = new URLSearchParams(cursorQuery);
    params.set("compact", "true");
    params.set("visible", "true");
    if (this.hideToolCalls) params.set("excludeTools", "true");
    if (target.id) params.set("agentId", target.id);
    if (target.toolCallId) params.set("parentToolCallId", target.toolCallId);
    if (session.adapter !== "extension") params.set("generation", session.generation);
    if (this.historyEpoch !== null) params.set("historyEpoch", this.historyEpoch);
    const raw = await this.request(`/api/sessions/${encodeURIComponent(session.id)}/events?${params}`, {
      signal,
      timeoutMs: HISTORY_TIMEOUT_MS,
      retry: 1,
    });
    return timelinePage(raw, session, this.historyEpoch);
  }

  private mergeEntries(entry: CacheEntry, incoming: readonly TimelineEntry[], direction: "older" | "newer") {
    if (!incoming.length) return;
    entry.window.merge(incoming, direction);
    entry.entries = [...entry.window.entries];
    this.onEventsLoaded?.(incoming);
  }

  private handleError(entry: CacheEntry, error: unknown) {
    if (error instanceof RequestFailure && error.kind === "auth") {
      this.disconnect(failureMessage(error));
      return;
    }
    if (validObject(error) && error.code === "history_changed") {
      this.cache.delete(entry.cacheKey);
      this.onHistoryChanged?.();
      return;
    }
    entry.error = error instanceof RequestFailure
      ? failureMessage(error)
      : "Could not load subagent conversation.";
  }

  private getCached(cacheKey: string): CacheEntry | undefined {
    const existing = this.cache.get(cacheKey);
    if (!existing) return undefined;
    this.cache.delete(cacheKey);
    this.cache.set(cacheKey, existing);
    return existing;
  }

  private ensureCacheEntry(cacheKey: string, target: SubagentHistoryTarget): CacheEntry {
    const existing = this.getCached(cacheKey);
    if (existing) {
      existing.target = target;
      return existing;
    }
    const created: CacheEntry = {
      cacheKey,
      target,
      epoch: this.historyEpoch,
      window: new OrderedWindow<TimelineEntry>(1500, { maxWeight: 4 * MiB, weigh: estimatedBytes }),
      entries: [],
      liveCursor: 0,
      beforeCursor: null,
      hasEarlier: false,
      loaded: false,
      error: "",
    };
    this.cache.set(cacheKey, created);
    while (this.cache.size > MAX_CACHED_AGENTS) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey === undefined) break;
      this.cache.delete(oldestKey);
    }
    return created;
  }

  private stale(version: number, signal: AbortSignal, cacheKey: string): boolean {
    return version !== this.version || signal.aborted || !this.active || this.activeCacheKey !== cacheKey;
  }

  private abortInflight() {
    if (!this.inflight) return;
    this.inflight.controller.abort();
    this.inflight = null;
  }

  private clearLiveTimer() {
    if (this.liveTimer === undefined) return;
    clearTimeout(this.liveTimer);
    this.liveTimer = undefined;
  }

  private publish() {
    const setState = this.stateSignal[1];
    const target = this.activeTarget;
    const cacheKey = this.activeCacheKey;
    if (!this.active || !target) {
      setState({ ...EMPTY_STATE, revision: ++this.revision });
      return;
    }
    if (!cacheKey) {
      setState({
        targetKey: target.key,
        entries: [],
        loading: false,
        loadingEarlier: false,
        loaded: true,
        hasEarlier: false,
        error: "",
        revision: ++this.revision,
      });
      return;
    }
    const entry = this.cache.get(cacheKey);
    const loading = this.inflight?.kind === "initial" && this.inflight.cacheKey === cacheKey;
    const loadingEarlier = this.inflight?.kind === "earlier" && this.inflight.cacheKey === cacheKey;
    setState({
      targetKey: target.key,
      entries: entry ? [...entry.entries] : [],
      loading,
      loadingEarlier,
      loaded: Boolean(entry?.loaded),
      hasEarlier: Boolean(entry?.hasEarlier),
      error: entry?.error ?? "",
      revision: ++this.revision,
    });
  }
}
