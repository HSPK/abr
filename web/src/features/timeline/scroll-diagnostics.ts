import type { TimelineController } from "./controller.ts";

type Phase = "reading" | "ready" | "prefetched" | "applying" | "displayed" | "no-older-rows" | "cancelled" | "failed" | "superseded";
type Sample = {
  phase: Phase; requestedAtMs: number | null; readyAtMs: number | null; applyAtMs: number | null; displayedAtMs: number | null;
  startDistancePx: number; usedCache: boolean; edgeReachedAtMs: number | null; edgeWaitMs: number;
  anchorKind: "text" | "block" | null; maxIdleShiftPx: number | null; anchorLost: boolean;
};
type Page = { cursor: number | null; sample: Sample; extent?: { previous: number; incoming: number }; edgeSince: number | null };
type Point = { node: Node; target: Range | Element; y: number; sample: Sample };
type Check = { atMs: number; distancePx: number; thresholdPx: number };
export interface ScrollRead {
  ready(): void;
  prefetched(): void;
  apply(newestIncoming: number | undefined): void;
  finish(failure?: "cancelled" | "failed"): void;
}

const rounded = (n: number) => Math.round(n * 10) / 10;

function readingPoint(element: Element, bounds: DOMRect, viewport: DOMRect, sample: Sample): Point {
  const x = (Math.max(bounds.left, viewport.left) + Math.min(bounds.right, viewport.right)) / 2;
  const y = Math.min(bounds.bottom - 1, viewport.bottom - 1, Math.max(bounds.top, viewport.top) + 8);
  const caret = document.caretPositionFromPoint?.(x, y);
  if (caret?.offsetNode instanceof Text && caret.offsetNode.length && element.contains(caret.offsetNode)) {
    const range = document.createRange(), offset = Math.min(caret.offset, caret.offsetNode.length - 1);
    range.setStart(caret.offsetNode, offset);
    range.setEnd(caret.offsetNode, offset + 1);
    const rect = range.getBoundingClientRect();
    if (rect.height && rect.bottom > viewport.top && rect.top < viewport.bottom) {
      sample.anchorKind = "text";
      return { node: caret.offsetNode, target: range, y: rect.top - viewport.top, sample };
    }
  }
  sample.anchorKind = "block";
  return { node: element, target: element, y: bounds.top - viewport.top, sample };
}

export class ScrollDiagnostics {
  private started = 0;
  private frame = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private listeners?: AbortController;
  private samples: Sample[] = [];
  private checks = 0;
  private closestMiss: Check | null = null;
  private current?: Page;
  private point?: Point;
  private edgeSince: number | null = null;
  private settleFrames = 0;
  private readonly t: TimelineController;
  constructor(t: TimelineController) { this.t = t; }

  start() {
    if (!this.t.session || !this.t.windowReady || !this.t.visible || !this.t.list.canLayout()) throw new Error("Open a loaded conversation before recording.");
    this.stop();
    this.samples = [];
    this.checks = 0;
    this.closestMiss = null;
    this.started = performance.now();
    this.listeners = new AbortController();
    const signal = this.listeners.signal;
    this.t.contextController.signal.addEventListener("abort", () => this.stop(), { once: true, signal });
    document.addEventListener("visibilitychange", () => { if (document.hidden) this.stop(); }, { signal });
    for (const event of ["wheel", "touchstart", "touchmove", "pointerdown", "keydown"]) {
      this.t.ui.events.addEventListener(event, () => { this.point = undefined; }, { signal, passive: true });
    }
    this.timer = setTimeout(() => this.stop(), 60000);
    this.tick();
  }
  private now() { return performance.now() - this.started; }
  check(distancePx: number, thresholdPx: number) {
    if (!this.listeners) return;
    this.checks++;
    if (distancePx >= thresholdPx && (!this.closestMiss ||
        distancePx - thresholdPx < this.closestMiss.distancePx - this.closestMiss.thresholdPx)) {
      this.closestMiss = { atMs: this.now(), distancePx, thresholdPx };
    }
  }
  private updateEdge(now: number) {
    const list = this.t.list;
    const atEdge = !list.following && list.scrollTop <= 2 && (this.t.hasEarlier || this.current?.sample.phase === "applying");
    if (!atEdge) this.edgeSince = null;
    else this.edgeSince ??= now;
    const page = this.current;
    if (!page) return;
    if (atEdge) {
      page.edgeSince ??= this.edgeSince;
      page.sample.edgeReachedAtMs ??= this.edgeSince;
    } else this.closeEdge(page, now);
  }
  private closeEdge(page: Page, now: number) {
    if (page.edgeSince !== null) page.sample.edgeWaitMs += now - page.edgeSince;
    page.edgeSince = null;
  }
  private tick = () => {
    if (!this.t.visible || !this.t.list.canLayout()) { this.stop(); return; }
    const now = this.now(), page = this.current;
    this.updateEdge(now);
    if (page?.extent) {
      const first = this.t.list.items[0]?.sequence;
      if (first !== undefined && first < page.extent.previous && first <= page.extent.incoming) {
        page.sample.phase = "displayed";
        page.sample.displayedAtMs = now;
        this.end(page);
        this.settleFrames = 3;
      }
    }
    if (this.point) {
      const { node, target, y, sample } = this.point;
      if (this.t.list.interacting) this.point = undefined;
      else if (!node.isConnected) { sample.anchorLost = true; this.point = undefined; }
      else {
        const offset = target.getBoundingClientRect().top - this.t.ui.events.getBoundingClientRect().top;
        sample.maxIdleShiftPx = Math.max(sample.maxIdleShiftPx ?? 0, Math.abs(offset - y));
      }
    }
    if (this.settleFrames && --this.settleFrames === 0) this.point = undefined;
    this.frame = requestAnimationFrame(this.tick);
  };
  begin(cursor: number | null, cached: boolean): ScrollRead | undefined {
    if (!this.listeners) return;
    const now = this.now();
    this.updateEdge(now);
    if (cached && this.current?.cursor === cursor && this.current.sample.phase === "prefetched") {
      this.current.sample.usedCache = true;
      return this.read(this.current);
    }
    if (this.current) this.end(this.current, "superseded");
    this.point = undefined;
    this.settleFrames = 0;
    const sample: Sample = { phase: cached ? "ready" : "reading", requestedAtMs: cached ? null : now, readyAtMs: cached ? now : null,
      applyAtMs: null, displayedAtMs: null, startDistancePx: this.t.list.scrollTop, usedCache: cached, edgeReachedAtMs: this.edgeSince,
      edgeWaitMs: 0, anchorKind: null, maxIdleShiftPx: null, anchorLost: false };
    if (this.samples.length === 32) this.samples.shift();
    this.samples.push(sample);
    this.current = { cursor, sample, edgeSince: this.edgeSince };
    return this.read(this.current);
  }
  private read(page: Page): ScrollRead {
    return {
      ready: () => {
        if (this.current !== page) return;
        page.sample.readyAtMs = this.now();
        page.sample.phase = "ready";
      },
      prefetched: () => { if (this.current === page) page.sample.phase = "prefetched"; },
      apply: newest => this.apply(page, newest),
      finish: failure => {
        if (failure || page.sample.phase === "ready" || page.sample.phase === "reading") this.end(page, failure ?? "cancelled");
      },
    };
  }
  private apply(page: Page, newestIncoming: number | undefined) {
    if (this.current !== page) return;
    const t = this.t, list = t.list, first = list.items[0]?.sequence;
    page.sample.applyAtMs = this.now();
    if (first === undefined || newestIncoming === undefined) { this.end(page, "no-older-rows"); return; }
    page.sample.phase = "applying";
    page.extent = { previous: first, incoming: newestIncoming };
    if (list.interacting) return;
    const viewport = t.ui.events.getBoundingClientRect();
    for (const key of list.mounted) {
      const element = list.cache.get(key)?.element?.querySelector(":scope > .markdown, :scope > .event-content, :scope > .message-media-content");
      if (!element) continue;
      const bounds = element.getBoundingClientRect();
      if (bounds.bottom <= viewport.top || bounds.top >= viewport.bottom) continue;
      this.point = readingPoint(element, bounds, viewport, page.sample);
      break;
    }
  }
  private end(page: Page, phase?: Phase) {
    if (this.current !== page) return;
    this.closeEdge(page, this.now());
    if (phase) { page.sample.phase = phase; this.point = undefined; }
    this.current = undefined;
    this.edgeSince = null;
  }
  stop() {
    if (!this.listeners) return;
    this.listeners.abort();
    this.listeners = undefined;
    cancelAnimationFrame(this.frame);
    clearTimeout(this.timer);
    if (this.current) this.closeEdge(this.current, this.now());
    this.current = this.point = undefined;
    this.settleFrames = 0;
    this.edgeSince = null;
  }
  report() {
    const pages = this.samples.map(s => ({ ...s, edgeWaitMs: rounded(s.edgeWaitMs),
      readMs: s.requestedAtMs !== null && s.readyAtMs !== null ? rounded(s.readyAtMs - s.requestedAtMs) : null,
      applyToDisplayMs: s.displayedAtMs !== null && s.applyAtMs !== null ? rounded(s.displayedAtMs - s.applyAtMs) : null }));
    const waits = pages.filter(p => p.phase === "displayed").map(p => p.edgeWaitMs).sort((a, b) => a - b);
    return { prefetchChecks: this.checks, closestPrefetchMiss: this.closestMiss && { ...this.closestMiss },
      displayedPages: waits.length, edgeWaitP95Ms: waits[Math.ceil(waits.length * .95) - 1] ?? null, pages };
  }
}

export function installScrollDiagnostics(t: TimelineController, signal: AbortSignal) {
  const trace = new ScrollDiagnostics(t);
  const api = { start: () => trace.start(), stop: () => { trace.stop(); return trace.report(); } };
  const host = window as Window & { ergaScrollDiagnostics?: typeof api; abrScrollDiagnostics?: typeof api };
  host.ergaScrollDiagnostics = host.abrScrollDiagnostics = api;
  signal.addEventListener("abort", () => {
    trace.stop();
    if (host.ergaScrollDiagnostics === api) delete host.ergaScrollDiagnostics;
    if (host.abrScrollDiagnostics === api) delete host.abrScrollDiagnostics;
  }, { once: true });
  return trace;
}
