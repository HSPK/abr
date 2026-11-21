import { lowerBound, packRows } from "./state.ts";
import type { Direction, PackedRow, RowInsets } from "./state.ts";

export interface VirtualItem { key: string; revision: string; sequence: number; sequences?: number[] }
export interface ReadingAnchor { key: string; offset: number; inset?: number }
export interface ScrollPosition { top: number; bottom: number; following: boolean; direction?: Direction | null }
export interface CachedItem {
  wrapper: HTMLDivElement;
  element: HTMLElement | null;
  revision: string | null;
  observed: boolean;
  cost: number;
  gap?: number;
  after?: number;
  width?: number;
  insetStart?: number;
  insetEnd?: number;
  anchorInset?: number;
  measuredWidth?: number;
}
export interface VirtualListOptions<T extends VirtualItem> {
  viewport: HTMLElement;
  empty?: HTMLElement;
  render: (item: T, existing: HTMLElement | null) => HTMLElement;
  dispose?: (element: HTMLElement) => void;
  estimate?: (item: T) => number;
  inlineWidth?: (item: T, element: HTMLElement | null | undefined, open: boolean) => number | null;
  inlineInsets?: (style: CSSStyleDeclaration) => RowInsets;
  rowGap?: (item: T, previous: T | undefined) => number;
  rowAfter?: (item: T, next: T | undefined) => number;
  canAnchor?: (item: T) => boolean;
  anchorElement?: (item: T, element: HTMLElement) => Element | null | undefined;
  onScroll?: (position: ScrollPosition) => void;
  onMount?: (item: T) => void;
  onLayout?: () => void;
  overscan?: number;
  maximum?: number;
  cacheLimit?: number;
  cacheCost?: (item: T) => number;
  preserveFocus?: boolean;
  endPadding?: number;
  origin?: "start" | "end";
}

export class VirtualList<T extends VirtualItem = VirtualItem> {
  viewport: HTMLElement;
  empty?: HTMLElement;
  renderItem: VirtualListOptions<T>["render"];
  disposeItem: NonNullable<VirtualListOptions<T>["dispose"]>;
  estimate: NonNullable<VirtualListOptions<T>["estimate"]>;
  onScroll: NonNullable<VirtualListOptions<T>["onScroll"]>;
  onMount: NonNullable<VirtualListOptions<T>["onMount"]>;
  onLayout: NonNullable<VirtualListOptions<T>["onLayout"]>;
  overscan: number;
  maximum: number;
  cacheLimit: number;
  cacheCost: NonNullable<VirtualListOptions<T>["cacheCost"]>;
  preserveFocus: boolean;
  cachedCost: number;
  inlineWidth?: VirtualListOptions<T>["inlineWidth"];
  inlineInsets?: VirtualListOptions<T>["inlineInsets"];
  rowGap?: VirtualListOptions<T>["rowGap"];
  rowAfter?: VirtualListOptions<T>["rowAfter"];
  endPadding: number;
  readonly origin: "start" | "end";
  canAnchor: NonNullable<VirtualListOptions<T>["canAnchor"]>;
  anchorElement?: VirtualListOptions<T>["anchorElement"];
  items: T[];
  prefix: number[];
  layoutRows: PackedRow[];
  itemRows: Int32Array<ArrayBufferLike>;
  widths: Float64Array<ArrayBufferLike>;
  positions: Map<string, number>;
  heights: Map<string, number>;
  cache: Map<string, CachedItem>;
  mounted: Set<string>;
  openItems: Set<string>;
  following: boolean;
  visible: boolean;
  pendingAnchor: ReadingAnchor | null | undefined;
  lastAnchor: ReadingAnchor | null;
  suppressedUntil: number;
  top: HTMLDivElement;
  rows: HTMLDivElement;
  bottom: HTMLDivElement;
  observer: ResizeObserver;
  declare layoutWidth: number;
  declare layoutHeight: number;
  declare availableWidth: number;
  declare rowInsets: RowInsets;
  lastScrollTop?: number;
  private lastNativeScrollTop = 0;
  private lastScrollMaximum = 0;
  private startSlack = 0;
  scrollDirection?: Direction | null;
  measureFrame = 0;
  scrollFrame = 0;
  private elasticEdge: "start" | "end" | null = null;
  private elasticTimer: ReturnType<typeof setTimeout> | undefined;
  private touching = false;
  private lastUserScroll = -Infinity;
  private touchY: number | null = null;
  private elasticLayout = false;
  private settlingElastic = false;
  private elasticItems: { items: T[]; follow: boolean; anchor?: ReadingAnchor | null } | null = null;
  constructor({ viewport, empty, render, dispose = () => {}, estimate = () => 64, inlineWidth, inlineInsets, rowGap, rowAfter, canAnchor = () => true, anchorElement, onScroll = () => {}, onMount = () => {}, onLayout = () => {}, overscan = 5, maximum = 100, cacheLimit = maximum * 2, cacheCost = () => 1, preserveFocus = false, endPadding = 0, origin = "start" }: VirtualListOptions<T>) {
    if (!Number.isFinite(endPadding) || endPadding < 0) throw new TypeError("Invalid virtual list end padding");
    this.viewport = viewport;
    this.empty = empty;
    this.renderItem = render;
    this.disposeItem = dispose;
    this.estimate = estimate;
    this.onScroll = onScroll;
    this.onMount = onMount;
    this.onLayout = onLayout;
    this.overscan = overscan;
    this.maximum = maximum;
    this.cacheLimit = cacheLimit;
    this.cacheCost = cacheCost;
    this.preserveFocus = preserveFocus;
    if (preserveFocus && !viewport.hasAttribute("tabindex")) viewport.tabIndex = -1;
    this.cachedCost = 0;
    this.inlineWidth = inlineWidth;
    this.inlineInsets = inlineInsets;
    this.rowGap = rowGap;
    this.rowAfter = rowAfter;
    this.endPadding = endPadding;
    this.origin = origin;
    this.canAnchor = canAnchor;
    this.anchorElement = anchorElement;
    this.items = [];
    this.prefix = [0];
    this.layoutRows = [];
    this.itemRows = new Int32Array(0);
    this.widths = new Float64Array(0);
    this.positions = new Map();
    this.heights = new Map();
    this.cache = new Map();
    this.mounted = new Set();
    this.openItems = new Set();
    this.following = true;
    this.visible = true;
    this.pendingAnchor = undefined;
    this.lastAnchor = null;
    this.suppressedUntil = 0;
    this.top = document.createElement("div");
    this.rows = document.createElement("div");
    this.bottom = document.createElement("div");
    this.top.className = this.bottom.className = "virtual-spacer";
    this.rows.className = "virtual-rows";
    if (inlineWidth) this.rows.classList.add("virtual-flow");
    if (rowGap || rowAfter) this.rows.classList.add("virtual-spaced");
    viewport.classList.toggle("virtual-end-origin", origin === "end");
    viewport.replaceChildren(...(empty ? [empty] : []),
      ...(origin === "end" ? [this.bottom, this.rows, this.top] : [this.top, this.rows, this.bottom]));
    this.observer = new ResizeObserver((entries) => {
      if (!this.canLayout()) {
        if (this.pendingAnchor === undefined) this.pendingAnchor = this.lastAnchor;
        return;
      }
      let changed = false;
      for (const entry of entries) {
        if (entry.target === viewport) {
          changed ||= this.dimensionsChanged();
          continue;
        }
        const key = entry.target instanceof HTMLElement ? entry.target.dataset.virtualKey : undefined;
        if (!key) continue;
        const cached = this.cache.get(key);
        const height = (entry.borderBoxSize?.[0]?.blockSize ?? entry.target.getBoundingClientRect().height) - (cached?.gap ?? 0) - (cached?.after ?? 0);
        if (height <= 0) continue;
        if (Math.abs((this.heights.get(key) ?? 0) - height) > .1) { this.heights.set(key, height); changed = true; }
      }
      if (changed) this.requestLayout();
    });
    this.observer.observe(viewport);
    viewport.addEventListener("toggle", (event) => {
      if (!(event.target instanceof HTMLElement)) return;
      const key = event.target.closest<HTMLElement>(".virtual-item")?.dataset.virtualKey;
      if (key && this.cache.get(key)?.element === event.target) {
        if (event.target instanceof HTMLDetailsElement && event.target.open) this.openItems.add(key);
        else this.openItems.delete(key);
      }
      this.requestLayout();
    }, true);
    viewport.addEventListener("scroll", () => {
      if (!this.canLayout()) return;
      const nativeDelta = viewport.scrollTop - this.lastNativeScrollTop;
      this.lastNativeScrollTop = viewport.scrollTop;
      if (this.origin === "end" && nativeDelta === 0) {
        this.lastScrollTop = this.scrollTop;
        this.requestLayout();
        return;
      }
      const maximum = this.scrollMaximum();
      // Content can shrink and clamp the tail before ResizeObserver updates our geometry.
      if (this.following && (this.lastScrollTop ?? 0) > maximum + 1 && Math.abs(this.scrollTop - maximum) <= 1) {
        this.lastScrollTop = this.scrollTop;
        this.requestLayout();
        return;
      }
      if (performance.now() > this.suppressedUntil) this.lastUserScroll = performance.now();
      this.scheduleElasticEnd();
      if (this.deferElastic()) {
        const top = this.clampedTop(), maximum = this.scrollMaximum();
        const awayFromEdge = this.elasticEdge === "start" ? top > 2 : top < maximum - 2;
        if (!this.outsideEdge() && awayFromEdge) this.elasticEdge = null;
        else {
          this.lastScrollTop = top;
          this.scheduleElasticEnd();
          return;
        }
      }
      if (this.pendingAnchor !== undefined || this.dimensionsChanged()) {
        if (this.pendingAnchor === undefined) this.pendingAnchor = this.lastAnchor;
        this.requestLayout(); return;
      }
      if (performance.now() > this.suppressedUntil) {
        const delta = this.origin === "end" ? nativeDelta : this.scrollTop - (this.lastScrollTop ?? this.scrollTop);
        if (delta !== 0) this.scrollDirection = delta < 0 ? "older" : "newer";
        this.following = this.scrollDirection !== "older" && this.atBottom();
      }
      if (this.scrollFrame) return;
      this.scrollFrame = requestAnimationFrame(() => {
        this.scrollFrame = 0;
        if (!this.canLayout() || this.deferElastic()) return;
        const userScroll = performance.now() > this.suppressedUntil;
        const direction = this.scrollDirection;
        if (userScroll) this.following = direction !== "older" && this.atBottom();
        this.draw();
        this.lastScrollTop = this.scrollTop;
        if (userScroll) this.onScroll({
          top: this.scrollTop, bottom: this.distanceFromEnd,
          following: this.following, direction,
        });
        else this.onLayout();
      });
    }, { passive: true });
    viewport.addEventListener("wheel", (event) => {
      if (!this.canLayout() || !event.deltaY) return;
      this.lastUserScroll = performance.now();
      this.scheduleElasticEnd();
      this.suppressedUntil = 0;
      this.following = event.deltaY < 0 ? false : this.atBottom();
      this.scrollDirection = event.deltaY < 0 ? "older" : "newer";
      if (this.deferElastic()) return;
      this.onScroll({ top: this.scrollTop, bottom: this.distanceFromEnd,
        following: this.following, direction: this.scrollDirection });
    }, { passive: true });
    viewport.addEventListener("touchstart", event => {
      this.lastUserScroll = performance.now();
      this.touching = true;
      this.touchY = event.touches?.[0]?.clientY ?? null;
    }, { passive: true });
    viewport.addEventListener("touchmove", event => {
      if (!this.canLayout()) return;
      this.suppressedUntil = 0;
      const y = event.touches?.[0]?.clientY;
      if (y !== undefined && this.touchY !== null && y !== this.touchY) {
        this.scrollDirection = y > this.touchY ? "older" : "newer";
        this.following = this.scrollDirection === "newer" && this.atBottom();
      } else if (y === undefined) this.following = false;
      this.touchY = y ?? null;
    }, { passive: true });
    const touchEnd = (event: TouchEvent) => {
      this.lastUserScroll = performance.now();
      this.touching = Boolean(event.touches?.length);
      this.touchY = event.touches?.[0]?.clientY ?? null;
      if (!this.touching) this.scheduleElasticEnd();
    };
    viewport.addEventListener("touchend", touchEnd, { passive: true });
    viewport.addEventListener("touchcancel", touchEnd, { passive: true });
    viewport.addEventListener("scrollend", () => this.finishElastic(), { passive: true });
    viewport.addEventListener("keydown", (event) => {
      if (["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End"].includes(event.key)) {
        this.lastUserScroll = performance.now();
        this.finishElastic(true);
        this.suppressedUntil = 0;
      }
    });
  }

  dispose() {
    this.setVisible(false);
    this.clear();
    this.observer.disconnect();
    clearTimeout(this.elasticTimer);
    cancelAnimationFrame(this.measureFrame);
    cancelAnimationFrame(this.scrollFrame);
  }
  private scrollMaximum() { return Math.max(0, this.viewport.scrollHeight - this.viewport.clientHeight); }
  get scrollTop() { return this.viewport.scrollTop + (this.origin === "end" ? this.scrollMaximum() : 0); }
  get distanceFromEnd() { return this.origin === "end" ? -this.viewport.scrollTop : this.totalHeight - this.scrollTop - this.viewport.clientHeight; }
  private clampedTop() { return Math.max(0, Math.min(this.scrollMaximum(), this.scrollTop)); }
  private outsideEdge() {
    const top = this.scrollTop;
    return top < -1 ? "start" : top > this.scrollMaximum() + 1 ? "end" : null;
  }
  get overscrolling() { return this.elasticEdge !== null || this.outsideEdge() !== null; }
  get interacting() { return this.touching || this.overscrolling || performance.now() - this.lastUserScroll < 120; }
  // Native rubber-banding owns the offset and scroll extent until it settles.
  private deferElastic() {
    if (this.settlingElastic || !this.canLayout()) return false;
    const edge = this.outsideEdge();
    if (edge && !this.elasticEdge) {
      this.elasticEdge = edge;
      this.lastScrollTop = this.clampedTop();
      this.lastAnchor = this.anchor(this.lastScrollTop);
      this.scheduleElasticEnd();
      this.onScroll({ top: this.lastScrollTop, bottom: Math.max(0, this.totalHeight - this.lastScrollTop - this.viewport.clientHeight),
        following: this.following, direction: this.scrollDirection });
    }
    if (this.elasticEdge && !edge && !this.touching && !this.elasticTimer) this.scheduleElasticEnd();
    return this.elasticEdge !== null;
  }
  private scheduleElasticEnd() {
    clearTimeout(this.elasticTimer);
    this.elasticTimer = setTimeout(() => {
      this.elasticTimer = undefined;
      this.finishElastic();
    }, 120);
  }
  finishElastic(force = false) {
    if (!this.elasticEdge && force) this.deferElastic();
    if (!force && (this.touching || this.outsideEdge())) return;
    if (force) { this.touching = false; this.touchY = null; }
    this.lastUserScroll = -Infinity;
    clearTimeout(this.elasticTimer);
    this.elasticTimer = undefined;
    const update = this.elasticItems, layout = this.elasticLayout;
    const anchor = update?.anchor === undefined ? this.layoutAnchor() : update.anchor;
    const follow = Boolean(update?.follow && this.following);
    const changed = this.elasticEdge !== null || update !== null || layout;
    this.elasticEdge = null;
    this.elasticItems = null;
    this.elasticLayout = false;
    if (force && !changed) return;
    this.settlingElastic = true;
    try {
      if (update) this.setItems(update.items, { follow, anchor });
      else if (layout) this.refreshLayout();
      else if (this.canLayout()) { this.draw(this.clampedTop()); this.onLayout(); }
    } finally { this.settlingElastic = false; }
  }
  private get contentHeight() { return (this.prefix.at(-1) ?? 0) + (this.items.length ? this.endPadding : 0); }
  private get leadingSpace() { return this.origin === "end" && this.items.length ? Math.max(0, this.viewport.clientHeight - this.contentHeight) + this.startSlack : 0; }
  get totalHeight() { return this.contentHeight + this.leadingSpace; }
  private get changedExtent() {
    return this.origin === "end" && Math.abs(this.scrollMaximum() - this.lastScrollMaximum) > 1;
  }
  canLayout() { return this.visible && this.viewport.clientWidth > 0 && this.viewport.clientHeight > 0; }
  dimensionsChanged() {
    return this.viewport.clientWidth !== this.layoutWidth || this.viewport.clientHeight !== this.layoutHeight ||
      Math.max(1, Math.floor(this.rows.getBoundingClientRect().width)) !== this.availableWidth;
  }
  layoutAnchor() {
    if (this.pendingAnchor !== undefined) return this.pendingAnchor;
    return this.dimensionsChanged() || this.changedExtent ? this.lastAnchor : this.anchor();
  }
  prepareLayout() {
    if (!this.canLayout()) return;
    this.pendingAnchor = this.layoutAnchor();
    cancelAnimationFrame(this.measureFrame);
    cancelAnimationFrame(this.scrollFrame);
    this.measureFrame = this.scrollFrame = 0;
  }
  setVisible(visible: boolean) {
    const next = Boolean(visible);
    if (this.visible === next) return;
    if (!next) this.pendingAnchor = this.anchor();
    this.visible = next;
    if (!next) { this.touching = false; this.touchY = null; this.finishElastic(true); }
    cancelAnimationFrame(this.measureFrame);
    cancelAnimationFrame(this.scrollFrame);
    this.measureFrame = this.scrollFrame = 0;
    if (next) {
      this.suppressedUntil = performance.now() + 80;
      this.requestLayout();
    }
  }
  atBottom() { return this.distanceFromEnd < 60; }
  anchor(top?: number): ReadingAnchor | null {
    if (top === undefined) {
      if (this.pendingAnchor !== undefined) return this.pendingAnchor;
      if (!this.canLayout()) return this.lastAnchor;
      top = this.clampedTop();
      if (this.origin === "end" && !this.following && top === this.lastScrollTop && this.lastAnchor) return this.lastAnchor;
    }
    if (!this.items.length || !this.layoutRows.length) return null;
    const rowIndex = Math.min(this.layoutRows.length - 1, Math.max(0, lowerBound(this.prefix, top - this.leadingSpace + 1) - 1));
    let index = this.layoutRows[rowIndex].start;
    while (index < this.items.length && !this.canAnchor(this.items[index])) index++;
    const item = this.items[index];
    if (!item) return null;
    const row = this.itemRows[index];
    const inset = this.cache.get(item.key)?.anchorInset;
    return { key: item.key, offset: top - this.leadingSpace - this.prefix[row] - this.layoutRows[row].gap - (inset ?? 0),
      ...(inset === undefined ? {} : { inset }) };
  }
  requestLayout() {
    if (this.deferElastic()) { this.elasticLayout = true; return; }
    if (!this.canLayout() || this.measureFrame) return;
    this.measureFrame = requestAnimationFrame(() => {
      this.measureFrame = 0;
      this.refreshLayout();
    });
  }
  refreshLayout() {
    if (!this.canLayout()) return;
    if (this.deferElastic()) { this.elasticLayout = true; return; }
    const anchor = this.layoutAnchor();
    this.rebuild();
    this.pendingAnchor = undefined;
    this.draw(this.offset(anchor, this.following), 0, true, anchor);
    this.onLayout();
  }
  rebuild() {
    if (!this.canLayout()) return false;
    this.positions.clear();
    const style = getComputedStyle(this.viewport);
    const availableWidth = Math.max(1, Math.floor(this.rows.getBoundingClientRect().width));
    this.layoutWidth = this.viewport.clientWidth;
    this.layoutHeight = this.viewport.clientHeight;
    this.availableWidth = availableWidth;
    this.rowInsets = this.inlineInsets?.(style) ?? { start: 0, end: 0 };
    this.items.forEach((item, index) => this.positions.set(item.key, index));
    for (const key of this.openItems) if (!this.positions.has(key)) this.openItems.delete(key);
    const layout = packRows(this.items, availableWidth,
      (item) => this.inlineWidth?.(item, this.cache.get(item.key)?.element, this.openItems.has(item.key)) ?? null,
      (item, inline) => inline ? this.estimate(item) : this.heights.get(item.key) ?? this.estimate(item), 6, this.rowGap, this.rowInsets, this.rowAfter);
    this.layoutRows = layout.rows;
    this.prefix = layout.prefix;
    this.itemRows = layout.itemRows;
    this.widths = layout.widths;
    this.viewport.dataset.totalRows = String(layout.rows.length);
    return true;
  }
  setItems(items: T[], options: { follow?: boolean; anchor?: ReadingAnchor | null } = {}) {
    if (!this.settlingElastic && options.anchor !== undefined && this.interacting) this.finishElastic(true);
    const { follow = false, anchor = this.layoutAnchor() } = options;
    if (this.deferElastic() || !this.settlingElastic && this.interacting) {
      this.elasticItems = { items, follow, anchor: options.anchor };
      if (!this.touching && !this.elasticTimer) this.scheduleElasticEnd();
      return;
    }
    this.items = items;
    this.viewport.dataset.totalItems = String(items.length);
    this.following = follow;
    if (follow) this.scrollDirection = null;
    this.pendingAnchor = anchor;
    if (!this.rebuild()) return;
    this.pendingAnchor = undefined;
    this.draw(this.offset(anchor, follow), 0, false, anchor);
    this.onLayout();
  }
  offset(anchor: ReadingAnchor | null, follow: boolean) {
    const index = anchor ? this.positions.get(anchor.key) : undefined;
    if (follow || index === undefined) this.startSlack = 0;
    const inset = anchor?.inset === undefined ? 0 : this.cache.get(anchor.key)?.anchorInset ?? anchor.inset;
    const row = index === undefined ? undefined : this.layoutRows[this.itemRows[index]];
    const height = row ? Math.max(0, row.height - row.gap - inset) : 0;
    const offset = anchor && anchor.offset <= height ? anchor.offset : Math.max(0, height - this.viewport.clientHeight);
    let desired = follow ? this.totalHeight - this.viewport.clientHeight
      : index !== undefined && row && anchor ? this.leadingSpace + this.prefix[this.itemRows[index]] + row.gap + inset +
        offset
        : Math.min(this.scrollTop, this.totalHeight - this.viewport.clientHeight);
    if (this.origin === "end" && !follow && index !== undefined) {
      // A bottom-aligned short window can anchor below where a newly packed row starts.
      desired -= this.startSlack;
      this.startSlack = Math.max(0, -desired);
    }
    return Math.max(0, desired);
  }
  scrollToSequence(sequence: number) {
    if (!this.canLayout()) return false;
    this.finishElastic(true);
    if (this.pendingAnchor !== undefined) this.refreshLayout();
    let index = this.items.findIndex((item) => item.sequence === sequence || item.sequences?.includes(sequence));
    if (index < 0) index = this.items.findIndex((item) => item.sequence >= sequence);
    if (index < 0) return false;
    this.following = false;
    this.suppressedUntil = performance.now() + 150;
    const row = this.itemRows[index];
    this.draw(this.leadingSpace + this.prefix[row] + this.layoutRows[row].gap, 0, false, { key: this.items[index].key, offset: 0 });
    return true;
  }
  scrollToStart() {
    if (!this.canLayout()) return;
    this.finishElastic(true);
    if (this.pendingAnchor !== undefined) this.refreshLayout();
    this.following = false;
    this.suppressedUntil = performance.now() + 80;
    this.draw(0, 0, false, this.items.length ? { key: this.items[0].key, offset: 0 } : null);
  }
  reveal(key: string, { interrupt = true } = {}) {
    if (!this.canLayout() || !interrupt && this.interacting) return;
    this.finishElastic(true);
    if (this.pendingAnchor !== undefined) this.refreshLayout();
    const index = this.positions.get(key);
    if (index === undefined) return;
    const row = this.itemRows[index];
    const top = this.leadingSpace + this.prefix[row] + this.layoutRows[row].gap, bottom = this.leadingSpace + this.prefix[row + 1];
    const current = this.scrollTop;
    const target = top < current ? top : bottom > current + this.viewport.clientHeight ? bottom - this.viewport.clientHeight : current;
    if (Math.abs(target - current) <= 1) return;
    this.following = false;
    this.suppressedUntil = performance.now() + 80;
    this.draw(target);
  }
  updateSpacers(firstRow: number, lastRow: number, scrollTop: number) {
    // Preserve the existing blank space below a short reading window when older content is prepended.
    const maximum = this.origin === "end" ? Math.max(0, this.totalHeight - this.layoutHeight) : this.totalHeight - this.layoutHeight;
    const slack = this.following ? 0 : Math.min(this.layoutHeight, Math.max(0, scrollTop - maximum));
    const top = `${this.leadingSpace + this.prefix[firstRow]}px`;
    // Rounding down the scroll extent can repeatedly clamp a subpixel reading anchor.
    const bottom = `${Math.ceil(Math.max(0, this.contentHeight - this.prefix[lastRow]) + slack)}px`;
    if (this.top.style.height !== top) this.top.style.height = top;
    if (this.bottom.style.height !== bottom) this.bottom.style.height = bottom;
  }
  restoreFocus(focused: Element | null) {
    if (!focused || document.activeElement === focused) return;
    (this.rows.contains(focused) && focused instanceof HTMLElement ? focused : this.viewport).focus({ preventScroll: true });
  }
  draw(scrollTop = this.scrollTop, pass = 0, remeasure = false, savedAnchor?: ReadingAnchor | null) {
    if (!this.canLayout()) return;
    if (this.deferElastic()) { this.elasticLayout ||= remeasure; return; }
    if (this.pendingAnchor !== undefined) { this.refreshLayout(); return; }
    if (!remeasure && pass === 0 && savedAnchor === undefined && this.changedExtent) { this.refreshLayout(); return; }
    const focused = this.preserveFocus && this.rows.contains(document.activeElement) ? document.activeElement : null;
    if (this.empty) this.empty.hidden = this.items.length > 0;
    if (!this.items.length) {
      for (const key of this.mounted) {
        const wrapper = this.cache.get(key)?.wrapper;
        if (wrapper) this.observer.unobserve(wrapper);
      }
      this.rows.replaceChildren();
      this.mounted.clear();
      this.top.style.height = this.bottom.style.height = "0px";
      this.lastScrollMaximum = this.scrollMaximum();
      this.lastAnchor = null;
      this.restoreFocus(focused);
      return;
    }
    const anchor = savedAnchor === undefined ? this.anchor(scrollTop) : savedAnchor;
    const visibleFirst = Math.max(0, Math.min(this.layoutRows.length - 1, lowerBound(this.prefix, scrollTop - this.leadingSpace + 1) - 1));
    const visibleLast = Math.min(this.layoutRows.length, lowerBound(this.prefix, scrollTop - this.leadingSpace + this.viewport.clientHeight) + 1);
    let firstRow = Math.max(0, visibleFirst - this.overscan);
    let lastRow = Math.min(this.layoutRows.length, visibleLast + this.overscan);
    // Trim overscan, never part of a visible wrapped row.
    while (this.layoutRows[lastRow - 1].end - this.layoutRows[firstRow].start > this.maximum) {
      if (firstRow < visibleFirst) firstRow++;
      else if (lastRow > visibleLast) lastRow--;
      else break;
    }
    const first = this.layoutRows[firstRow].start;
    const last = this.layoutRows[lastRow - 1].end;
    const visible = this.items.slice(first, last);
    const keep = new Set(visible.map((item) => item.key));
    for (const key of this.mounted) {
      if (!keep.has(key)) {
        const cached = this.cache.get(key);
        if (cached) {
          if (cached.observed) this.observer.unobserve(cached.wrapper);
          cached.observed = false;
          cached.wrapper.remove();
          this.cache.delete(key);
          this.cache.set(key, cached);
        }
      }
    }
    let cursor = this.rows.firstElementChild;
    const measure: { cached: CachedItem; item: T; key: string; row: number }[] = [];
    visible.forEach((item, index) => {
      let cached = this.cache.get(item.key);
      if (!cached) {
        const wrapper = document.createElement("div");
        wrapper.className = "virtual-item";
        wrapper.dataset.virtualKey = item.key;
        cached = { wrapper, element: null, revision: null, observed: false, cost: this.cacheCost(item) };
        this.cachedCost += cached.cost;
        this.cache.set(item.key, cached);
      }
      const changed = cached.revision !== item.revision;
      if (changed) {
        const element = this.renderItem(item, cached.element);
        if (!cached.element && this.openItems.has(item.key) && element instanceof HTMLDetailsElement) element.open = true;
        if (element !== cached.element) {
          if (cached.element) this.disposeItem(cached.element);
          cached.wrapper.replaceChildren(element);
        }
        cached.element = element;
        cached.revision = item.revision;
      }
      const width = this.widths[first + index];
      const row = this.itemRows[first + index];
      const gap = this.layoutRows[row].gap;
      const after = this.layoutRows[row].after;
      const insetStart = width && first + index === this.layoutRows[row].start ? this.rowInsets.start : 0;
      const insetEnd = width && first + index === this.layoutRows[row].end - 1 ? this.rowInsets.end : 0;
      if (cached.insetStart !== insetStart || cached.insetEnd !== insetEnd) {
        cached.wrapper.style.marginInlineStart = insetStart ? `${insetStart}px` : "";
        cached.wrapper.style.marginInlineEnd = insetEnd ? `${insetEnd}px` : "";
        cached.insetStart = insetStart;
        cached.insetEnd = insetEnd;
      }
      if (cached.gap !== gap) {
        if (this.rowGap) cached.wrapper.style.paddingTop = `${gap}px`;
        cached.gap = gap;
      }
      if (cached.after !== after) {
        if (this.rowAfter) cached.wrapper.style.paddingBottom = `${after}px`;
        cached.after = after;
      }
      if (cached.width !== width) {
        cached.wrapper.style.width = width ? `${width}px` : "";
        cached.wrapper.classList.toggle("virtual-inline", width > 0);
        cached.width = width;
      }
      if (cached.wrapper === cursor) cursor = cursor.nextElementSibling;
      else this.rows.insertBefore(cached.wrapper, cursor);
      if (!width && !cached.observed) { this.observer.observe(cached.wrapper); cached.observed = true; }
      else if (width && cached.observed) { this.observer.unobserve(cached.wrapper); cached.observed = false; }
      if (!width && (changed || remeasure || cached.measuredWidth !== this.availableWidth || !this.mounted.has(item.key))) {
        measure.push({ cached, item, key: item.key, row });
      }
      if (!this.mounted.has(item.key)) {
        this.cache.delete(item.key);
        this.cache.set(item.key, cached);
      }
      if (changed || !this.mounted.has(item.key)) this.onMount(item);
    });
    this.mounted = keep;
    this.restoreFocus(focused);
    this.viewport.dataset.renderedItems = String(keep.size);
    this.viewport.dataset.renderedRows = String(lastRow - firstRow);
    this.updateSpacers(firstRow, lastRow, scrollTop);
    let firstChanged = this.layoutRows.length;
    for (const { cached, item, key, row } of measure) {
      const rect = cached.wrapper.getBoundingClientRect();
      const height = rect.height - (cached.gap ?? 0) - (cached.after ?? 0);
      if (height <= 0) continue;
      if (this.anchorElement && cached.element) {
        const point = this.anchorElement(item, cached.element);
        cached.anchorInset = point ? point.getBoundingClientRect().top - rect.top - (cached.gap ?? 0) : 0;
      }
      cached.measuredWidth = this.availableWidth;
      this.heights.set(key, height);
      const rowHeight = height + this.layoutRows[row].gap + this.layoutRows[row].after;
      if (Math.abs(this.layoutRows[row].height - rowHeight) > .1) {
        this.layoutRows[row].height = rowHeight;
        firstChanged = Math.min(firstChanged, row);
      }
    }
    if (firstChanged < this.layoutRows.length) {
      for (let row = firstChanged; row < this.layoutRows.length; row++) this.prefix[row + 1] = this.prefix[row] + this.layoutRows[row].height;
      if (pass < 2) { this.draw(this.offset(anchor, this.following), pass + 1, false, anchor); return; }
      scrollTop = this.offset(anchor, this.following);
      this.requestLayout();
    }
    if (anchor?.inset !== undefined && !this.following) scrollTop = this.offset(anchor, false);
    this.updateSpacers(firstRow, lastRow, scrollTop);
    // Commit spacers before adjusting the anchor; redundant scrollTop writes interrupt touch momentum.
    const nativeTop = this.origin === "end" ? (this.following ? 0 : scrollTop - this.scrollMaximum()) : scrollTop;
    if (Math.abs(this.viewport.scrollTop - nativeTop) > 1) {
      this.suppressedUntil = performance.now() + 80;
      this.viewport.scrollTop = nativeTop;
    }
    this.lastScrollTop = this.scrollTop;
    this.lastNativeScrollTop = this.viewport.scrollTop;
    this.lastScrollMaximum = this.scrollMaximum();
    const anchorIndex = anchor ? this.positions.get(anchor.key) : undefined;
    const anchorRow = anchorIndex === undefined ? undefined : this.itemRows[anchorIndex];
    const anchorTop = anchorRow === undefined ? undefined : this.leadingSpace + this.prefix[anchorRow] + this.layoutRows[anchorRow].gap;
    // Consecutive prepends must preserve the reader's existing visible anchor, not a newly inserted row.
    this.lastAnchor = this.origin === "end" && !this.following && anchor && anchorTop !== undefined && anchorTop >= this.lastScrollTop &&
      anchorTop < this.lastScrollTop + this.viewport.clientHeight
      ? { ...anchor, offset: this.lastScrollTop - anchorTop - (anchor.inset === undefined ? 0 : this.cache.get(anchor.key)?.anchorInset ?? anchor.inset) }
      : this.anchor(this.lastScrollTop);
    for (const [key, cached] of this.cache) {
      if (this.cachedCost <= this.cacheLimit) break;
      if (!keep.has(key)) {
        cached.wrapper.remove();
        if (cached.element) this.disposeItem(cached.element);
        this.cachedCost -= cached.cost;
        this.cache.delete(key);
      }
    }
    this.viewport.dataset.cachedItems = String(this.cache.size);
    this.viewport.dataset.cachedWeight = String(this.cachedCost);
    if (this.heights.size > Math.max(6000, this.items.length + 1000)) {
      for (const key of this.heights.keys()) {
        if (!this.positions.has(key)) this.heights.delete(key);
        if (this.heights.size <= 4000) break;
      }
    }
  }
  invalidateItems() {
    for (const cached of this.cache.values()) cached.revision = null;
  }
  clear() {
    clearTimeout(this.elasticTimer);
    this.elasticTimer = undefined;
    this.elasticEdge = null;
    this.elasticItems = null;
    this.elasticLayout = false;
    this.touching = false;
    this.lastUserScroll = -Infinity;
    this.touchY = null;
    cancelAnimationFrame(this.measureFrame);
    cancelAnimationFrame(this.scrollFrame);
    this.measureFrame = this.scrollFrame = 0;
    this.items = [];
    this.prefix = [0];
    this.layoutRows = [];
    this.itemRows = new Int32Array(0);
    this.widths = new Float64Array(0);
    this.positions.clear();
    for (const cached of this.cache.values()) {
      this.observer.unobserve(cached.wrapper);
      if (cached.element) this.disposeItem(cached.element);
    }
    this.cache.clear();
    this.cachedCost = 0;
    this.mounted.clear();
    this.openItems.clear();
    this.heights.clear();
    this.pendingAnchor = undefined;
    this.lastAnchor = null;
    this.following = true;
    this.scrollDirection = null;
    this.suppressedUntil = performance.now() + 80;
    this.lastScrollTop = 0;
    this.lastNativeScrollTop = 0;
    this.lastScrollMaximum = 0;
    this.startSlack = 0;
    this.rows.replaceChildren();
    this.viewport.dataset.totalItems = "0";
    this.viewport.dataset.renderedItems = "0";
    this.viewport.dataset.totalRows = "0";
    this.viewport.dataset.renderedRows = "0";
    this.viewport.dataset.cachedItems = "0";
    this.viewport.dataset.cachedWeight = "0";
    this.top.style.height = this.bottom.style.height = "0px";
    if (this.empty) this.empty.hidden = false;
  }
}
