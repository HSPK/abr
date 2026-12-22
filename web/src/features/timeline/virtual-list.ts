import { lowerBound, mountedRowRange, packRows, updateRowOffsets } from "./state.ts";
import type { Direction, PackedRow, RowInsets } from "./state.ts";
import { applyRowGeometry, measureRows, pruneHeights, resizedBlocks, type RowMeasurement } from "./virtual-list-measurements.ts";
import { gesturePrepend, retainMountedRows, visiblePrependAnchor } from "./virtual-list-prepend.ts";
import type { CachedItem, ReadingAnchor, VirtualItem, VirtualListOptions } from "./virtual-list-types.ts";
export type * from "./virtual-list-types.ts";

export class VirtualList<T extends VirtualItem = VirtualItem> {
  viewport: HTMLElement;
  empty?: HTMLElement;
  renderItem: VirtualListOptions<T>["render"];
  private readonly prepareItem?: VirtualListOptions<T>["prepare"];
  disposeItem: NonNullable<VirtualListOptions<T>["dispose"]>;
  estimate: NonNullable<VirtualListOptions<T>["estimate"]>;
  private readonly fixedRows: boolean;
  onScroll: NonNullable<VirtualListOptions<T>["onScroll"]>;
  onMount: NonNullable<VirtualListOptions<T>["onMount"]>;
  onItemActive?: VirtualListOptions<T>["onItemActive"];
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
  private followGap = 0;
  visible: boolean;
  pendingAnchor: ReadingAnchor | null | undefined;
  lastAnchor: ReadingAnchor | null;
  suppressedUntil: number;
  top: HTMLDivElement;
  rows: HTMLDivElement;
  bottom: HTMLDivElement;
  observer: ResizeObserver;
  declare layoutWidth: number;
  layoutHeight = 0;
  declare availableWidth: number;
  declare rowInsets: RowInsets;
  lastScrollTop?: number;
  private lastNativeScrollTop = 0;
  private lastScrollMaximum = 0;
  private drawn?: { rows: PackedRow[]; first: number; last: number; measured: boolean; prepared?: Direction };
  private startSlack = 0;
  private endSlack = 0;
  private topHeight?: number;
  private bottomHeight?: number;
  scrollDirection?: Direction | null;
  measureFrame = 0;
  scrollFrame = 0;
  private scrollIdleTimer: ReturnType<typeof setTimeout> | undefined;
  private touching = false;
  private lastUserScroll = -Infinity;
  private touchX: number | null = null;
  private touchY: number | null = null;
  private touchAxis: "horizontal" | "vertical" | null = null;
  private pendingItems: { items: T[]; follow: boolean; anchor?: ReadingAnchor | null } | null = null;
  private readonly pendingMounts = new Map<string, T>();
  constructor({ viewport, empty, render, prepare, dispose = () => {}, estimate = () => 64, fixedRowHeight, inlineWidth, inlineInsets, rowGap, rowAfter, canAnchor = () => true, anchorElement, onScroll = () => {}, onScrollIntent = () => {}, onMount = () => {}, onItemActive, onLayout = () => {}, overscan = 5, maximum = 100, cacheLimit = maximum * 2, cacheCost = () => 1, preserveFocus = false, endPadding = 0, origin = "start", canResumeFollowing = () => true }: VirtualListOptions<T>) {
    if (!Number.isFinite(endPadding) || endPadding < 0) throw new TypeError("Invalid virtual list end padding");
    this.viewport = viewport;
    this.empty = empty;
    this.renderItem = render;
    this.prepareItem = prepare;
    this.disposeItem = dispose;
    this.fixedRows = fixedRowHeight !== undefined;
    this.estimate = fixedRowHeight === undefined ? estimate : () => fixedRowHeight;
    this.onScroll = onScroll;
    this.onMount = onMount;
    this.onItemActive = onItemActive;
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
      const resized = resizedBlocks(entries, this.cache, this.heights);
      const viewportHeight = viewport.clientHeight, widthChanged = this.widthChanged();
      if (!resized.length && !widthChanged && viewportHeight === this.layoutHeight) return;
      for (const { key, height } of resized) this.heights.set(key, height);
      if (widthChanged || this.measureFrame || this.pendingAnchor !== undefined) { this.refreshLayout(); return; }
      // Height-only changes can restore the reading line before paint without repacking rows.
      const anchor = this.layoutAnchor(viewportHeight !== this.layoutHeight);
      this.layoutHeight = viewportHeight;
      let firstChanged = this.layoutRows.length;
      for (const { key, height } of resized) {
        const index = this.positions.get(key);
        if (index === undefined) continue;
        const row = this.itemRows[index], layout = this.layoutRows[row];
        layout.height = height + layout.gap + layout.after;
        this.cache.get(key)!.measuredWidth = undefined;
        firstChanged = Math.min(firstChanged, row);
      }
      updateRowOffsets(this.layoutRows, this.prefix, firstChanged);
      this.draw(this.offset(anchor, this.following), 0, false, anchor);
      this.onLayout();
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
    const updateFollowing = (distance = this.distanceFromEnd) => {
      const gap = Math.max(0, distance);
      const previous = this.following;
      this.following = this.scrollDirection !== "older" && gap <= this.nearEndDistance &&
        (this.following || this.scrollDirection === "newer" && canResumeFollowing());
      if (!previous && this.following && this.pendingItems && this.pendingItems.anchor === undefined) this.pendingItems.follow = true;
      // Arm future updates without consuming the remaining pixels of the user's gesture.
      this.followGap = this.following && this.origin === "end" ? gap : 0;
    };
    viewport.addEventListener("scroll", () => {
      if (!this.canLayout()) return;
      const nativeTop = viewport.scrollTop;
      const nativeDelta = nativeTop - this.lastNativeScrollTop;
      this.lastNativeScrollTop = nativeTop;
      if (this.origin === "end" && nativeDelta === 0) {
        if (this.changedExtent || this.dimensionsChanged()) this.requestLayout();
        return;
      }
      if (this.following) {
        // Content can shrink and clamp the tail before ResizeObserver updates our geometry.
        const maximum = this.scrollMaximum();
        const gap = this.origin === "end" ? -nativeTop : maximum - nativeTop;
        if ((this.lastScrollTop ?? 0) > maximum + 1 && Math.abs(gap) <= 1) {
          this.requestLayout();
          return;
        }
      }
      if (performance.now() > this.suppressedUntil) this.lastUserScroll = performance.now();
      this.scheduleScrollEnd();
      if (this.pendingAnchor !== undefined || this.dimensionsChanged()) {
        this.requestLayout(); return;
      }
      if (performance.now() > this.suppressedUntil) {
        const delta = this.origin === "end" ? nativeDelta : nativeTop - (this.lastScrollTop ?? nativeTop);
        if (delta !== 0) this.scrollDirection = delta < 0 ? "older" : "newer";
        updateFollowing(this.origin === "end" ? -nativeTop : this.totalHeight - nativeTop - this.layoutHeight);
      }
      this.scheduleScroll();
    }, { passive: true });
    viewport.addEventListener("wheel", (event) => {
      if (!this.canLayout() || !event.deltaY) return;
      if (Math.abs(event.deltaX || 0) > Math.abs(event.deltaY)) return;
      this.lastUserScroll = performance.now();
      this.scheduleScrollEnd();
      this.suppressedUntil = 0;
      this.scrollDirection = event.deltaY < 0 ? "older" : "newer";
      updateFollowing();
      onScrollIntent();
      this.scheduleScroll();
    }, { passive: true });
    viewport.addEventListener("touchstart", event => {
      this.lastUserScroll = performance.now();
      this.touching = true;
      this.touchX = event.touches?.[0]?.clientX ?? null;
      this.touchY = event.touches?.[0]?.clientY ?? null;
      this.touchAxis = null;
    }, { passive: true });
    viewport.addEventListener("touchmove", event => {
      if (!this.canLayout()) return;
      const touch = event.touches?.[0];
      const x = touch?.clientX, y = touch?.clientY;
      if (x !== undefined && y !== undefined && this.touchX !== null && this.touchY !== null) {
        const dx = x - this.touchX, dy = y - this.touchY;
        if (this.touchAxis === null && (dx !== 0 || dy !== 0)) {
          this.touchAxis = Math.abs(dx) > Math.abs(dy) ? "horizontal" : "vertical";
        }
        if (this.touchAxis === "horizontal") {
          this.touchX = x;
          this.touchY = y;
          return;
        }
      }
      this.suppressedUntil = 0;
      if (y !== undefined && this.touchY !== null && y !== this.touchY) {
        this.scrollDirection = y > this.touchY ? "older" : "newer";
        updateFollowing();
      } else if (y === undefined) this.following = false;
      this.touchX = x ?? null;
      this.touchY = y ?? null;
    }, { passive: true });
    const touchEnd = (event: TouchEvent) => {
      this.lastUserScroll = performance.now();
      this.touching = Boolean(event.touches?.length);
      this.touchX = event.touches?.[0]?.clientX ?? null;
      this.touchY = event.touches?.[0]?.clientY ?? null;
      this.touchAxis = null;
      if (!this.touching) this.scheduleScrollEnd();
    };
    viewport.addEventListener("touchend", touchEnd, { passive: true });
    viewport.addEventListener("touchcancel", touchEnd, { passive: true });
    viewport.addEventListener("scrollend", () => this.finishInteraction(), { passive: true });
    viewport.addEventListener("keydown", (event) => {
      if (["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End"].includes(event.key)) {
        this.lastUserScroll = performance.now();
        this.finishInteraction(true);
        this.suppressedUntil = 0;
      }
    });
  }

  dispose() {
    this.setVisible(false);
    this.clear();
    this.observer.disconnect();
    cancelAnimationFrame(this.measureFrame);
    cancelAnimationFrame(this.scrollFrame);
  }
  private scheduleScroll() {
    if (this.scrollFrame) return;
    this.scrollFrame = requestAnimationFrame(() => {
      this.scrollFrame = 0;
      if (!this.canLayout()) return;
      const userScroll = performance.now() > this.suppressedUntil;
      const direction = this.scrollDirection;
      const inputTop = this.scrollTop;
      const unchanged = this.draw(inputTop, 0, false, undefined, "keep");
      if (userScroll) this.onScroll({
        inputTop, top: unchanged ? inputTop : this.scrollTop,
        bottom: unchanged && this.origin === "end" ? -this.lastNativeScrollTop : this.distanceFromEnd,
        following: this.following, direction,
      });
      else this.onLayout();
    });
  }
  private scrollMaximum() { return Math.max(0, this.viewport.scrollHeight - this.viewport.clientHeight); }
  get scrollTop() { return this.viewport.scrollTop + (this.origin === "end" ? this.scrollMaximum() : 0); }
  get distanceFromEnd() { return this.origin === "end" ? -this.viewport.scrollTop : this.totalHeight - this.scrollTop - this.viewport.clientHeight; }
  get nearEndDistance() { return this.origin === "end" ? Math.max(60, Math.min(120, this.viewport.clientHeight * .18)) : 60; }
  resetFollowGap() { this.followGap = 0; }
  private clampedTop() {
    const maximum = this.scrollMaximum();
    return Math.max(0, Math.min(maximum, this.viewport.scrollTop + (this.origin === "end" ? maximum : 0)));
  }
  get interacting() { return this.touching || performance.now() - this.lastUserScroll < 120; }
  get hasPendingItems() { return this.pendingItems !== null; }
  private scheduleScrollEnd() {
    clearTimeout(this.scrollIdleTimer);
    this.scrollIdleTimer = setTimeout(() => {
      this.scrollIdleTimer = undefined;
      this.finishInteraction();
    }, 120);
  }
  finishInteraction(force = false) {
    if (!force && this.touching) return;
    if (force) { this.touching = false; this.touchX = null; this.touchY = null; this.touchAxis = null; }
    this.lastUserScroll = -Infinity;
    clearTimeout(this.scrollIdleTimer);
    this.scrollIdleTimer = undefined;
    const update = this.pendingItems;
    this.pendingItems = null;
    if (update) this.setItems(update.items, {
      follow: update.follow && this.following,
      anchor: update.anchor,
    });
    else if (!force && this.canLayout()) this.onLayout();
  }
  private get contentHeight() { return (this.prefix.at(-1) ?? 0) + (this.items.length ? this.endPadding : 0); }
  private get leadingSpace() { return this.origin === "end" && this.items.length ? Math.max(0, this.layoutHeight - this.contentHeight) + this.startSlack : 0; }
  get totalHeight() { return this.contentHeight + this.leadingSpace; }
  private get changedExtent() {
    return this.origin === "end" && Math.abs(this.scrollMaximum() - this.lastScrollMaximum) > 1;
  }
  canLayout() { return this.visible && this.viewport.clientWidth > 0 && this.viewport.clientHeight > 0; }
  private get rowsWidth() { return Math.max(1, Math.floor(parseFloat(getComputedStyle(this.rows).width))); }
  private widthChanged() { return this.viewport.clientWidth !== this.layoutWidth || this.rowsWidth !== this.availableWidth; }
  dimensionsChanged() {
    return this.viewport.clientHeight !== this.layoutHeight || this.widthChanged();
  }
  layoutAnchor(resized?: boolean) {
    if (this.pendingAnchor !== undefined) return this.pendingAnchor;
    resized ??= this.dimensionsChanged();
    if (this.origin === "start") return resized ? this.lastAnchor : this.anchor();
    if (!resized && !this.changedExtent) return this.anchor();
    if (this.following || this.lastScrollTop === undefined) return this.lastAnchor;
    // Interpret native movement against the last committed rows, not their freshly resized DOM.
    // Shrinking content may also clamp the old native offset without any user movement.
    const min = -this.scrollMaximum();
    const previous = Math.max(min, this.lastScrollTop - this.lastScrollMaximum);
    const delta = Math.min(0, Math.max(min, this.viewport.scrollTop)) - previous;
    return Math.abs(delta) > .5 ? this.anchor(this.lastScrollTop + delta) : this.lastAnchor;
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
    if (this.onItemActive) {
      for (const key of this.mounted) {
        const element = this.cache.get(key)?.element;
        if (element) this.onItemActive(element, next);
      }
    }
    if (!next) this.finishInteraction(true);
    cancelAnimationFrame(this.measureFrame);
    cancelAnimationFrame(this.scrollFrame);
    this.measureFrame = this.scrollFrame = 0;
    if (next) {
      this.suppressedUntil = performance.now() + 80;
      this.requestLayout();
    }
  }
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
    if (!this.canLayout() || this.measureFrame) return;
    this.measureFrame = requestAnimationFrame(() => {
      this.measureFrame = 0;
      this.refreshLayout();
    });
  }
  refreshLayout() {
    if (!this.canLayout()) return;
    cancelAnimationFrame(this.measureFrame);
    this.measureFrame = 0;
    const anchor = this.layoutAnchor();
    this.rebuild();
    this.pendingAnchor = undefined;
    this.draw(this.offset(anchor, this.following), 0, true, anchor);
    this.onLayout();
  }
  rebuild() {
    if (!this.canLayout()) return false;
    this.positions.clear();
    const availableWidth = this.rowsWidth;
    this.layoutWidth = this.viewport.clientWidth;
    this.layoutHeight = this.viewport.clientHeight;
    this.availableWidth = availableWidth;
    this.rowInsets = this.inlineInsets?.(getComputedStyle(this.viewport)) ?? { start: 0, end: 0 };
    this.items.forEach((item, index) => this.positions.set(item.key, index));
    for (const key of this.openItems) if (!this.positions.has(key)) this.openItems.delete(key);
    const layout = packRows(this.items, availableWidth,
      (item) => this.inlineWidth?.(item, this.cache.get(item.key)?.element, this.openItems.has(item.key)) ?? null,
      (item, inline) => inline ? this.estimate(item) : this.heights.get(item.key) ?? this.estimate(item), 6, this.rowGap, this.rowInsets, this.rowAfter);
    this.layoutRows = layout.rows;
    this.prefix = layout.prefix;
    this.itemRows = layout.itemRows;
    this.widths = layout.widths;
    if (this.viewport.dataset.totalRows !== String(layout.rows.length)) this.viewport.dataset.totalRows = String(layout.rows.length);
    return true;
  }
  setItems(items: T[], options: { follow?: boolean; anchor?: ReadingAnchor | null } = {}) {
    if (options.anchor !== undefined && this.interacting) this.finishInteraction(true);
    const { follow = false } = options;
    const prepend = this.origin === "end" && !follow && options.anchor === undefined &&
      items.length > 0 && this.items.length > 0 && items[0].sequence < this.items[0].sequence;
    this.pendingItems = null;
    if (this.interacting) {
      const immediate = prepend && !this.following && this.pendingAnchor === undefined && gesturePrepend(this.items, items);
      if (immediate !== items) this.pendingItems = { items, follow, anchor: options.anchor };
      if (this.pendingItems && !this.touching && !this.scrollIdleTimer) this.scheduleScrollEnd();
      if (!immediate) return;
      items = immediate;
    }
    let { anchor = this.layoutAnchor() } = options;
    const oldIndex = prepend && anchor ? this.positions.get(anchor.key) : undefined;
    const oldSequence = oldIndex === undefined ? undefined : this.items[oldIndex].sequence;
    const remeasure = Boolean(this.measureFrame);
    cancelAnimationFrame(this.measureFrame);
    this.measureFrame = 0;
    const tail = items.at(-1), previous = this.items.at(-1);
    if (!follow || tail?.key !== previous?.key || tail?.revision !== previous?.revision) this.resetFollowGap();
    this.items = items;
    if (this.viewport.dataset.totalItems !== String(items.length)) this.viewport.dataset.totalItems = String(items.length);
    this.following = follow;
    if (follow) this.scrollDirection = null;
    this.pendingAnchor = anchor;
    if (!this.rebuild()) return;
    this.pendingAnchor = undefined;
    if (prepend) anchor = visiblePrependAnchor(this) ?? anchor;
    if (anchor && oldSequence !== undefined && !this.positions.has(anchor.key)) {
      // Earlier calls can rename a collapsed group; anchor to the row that still represents this call.
      const group = items.find(item => item.sequences?.includes(oldSequence));
      if (group) anchor = { ...anchor, key: group.key };
    }
    this.draw(this.offset(anchor, follow), 0, remeasure, anchor);
    this.onLayout();
  }
  reconcileKeys(replacements: ReadonlyMap<string, T>) {
    if (!replacements.size) return;
    this.drawn = undefined;
    const relocate = (anchor: ReadingAnchor | null | undefined) => anchor && replacements.has(anchor.key)
      ? { ...anchor, key: replacements.get(anchor.key)!.key } : anchor;
    this.pendingAnchor = relocate(this.pendingAnchor);
    this.lastAnchor = relocate(this.lastAnchor) ?? null;
    if (this.pendingItems) this.pendingItems.anchor = relocate(this.pendingItems.anchor);
    this.items = this.items.map(item => {
      const next = replacements.get(item.key);
      if (!next) return item;
      const index = this.positions.get(item.key);
      this.positions.delete(item.key);
      if (index !== undefined) this.positions.set(next.key, index);
      const height = this.heights.get(item.key);
      if (height !== undefined) { this.heights.delete(item.key); this.heights.set(next.key, height); }
      const cached = this.cache.get(item.key);
      if (cached && !this.cache.has(next.key)) {
        this.cache.delete(item.key);
        this.cache.set(next.key, cached);
        cached.wrapper.dataset.virtualKey = next.key;
        cached.revision = null;
        if (this.mounted.delete(item.key)) this.mounted.add(next.key);
      }
      this.pendingMounts.delete(item.key);
      return next;
    });
  }
  offset(anchor: ReadingAnchor | null, follow: boolean) {
    const index = anchor ? this.positions.get(anchor.key) : undefined;
    if (follow || index === undefined) this.startSlack = 0;
    const inset = anchor?.inset === undefined ? 0 : this.cache.get(anchor.key)?.anchorInset ?? anchor.inset;
    const row = index === undefined ? undefined : this.layoutRows[this.itemRows[index]];
    const height = row ? Math.max(0, row.height - row.gap - inset) : 0;
    const offset = anchor && anchor.offset <= height ? anchor.offset : Math.max(0, height - this.viewport.clientHeight);
    let desired = follow ? this.totalHeight - this.viewport.clientHeight - this.followGap
      : index !== undefined && row && anchor ? this.leadingSpace + this.prefix[this.itemRows[index]] + row.gap + inset +
        offset
        : Math.min(this.scrollTop, this.totalHeight - this.viewport.clientHeight);
    if (this.origin === "end" && !follow && index !== undefined) {
      // A bottom-aligned short window can anchor below where a newly packed row starts.
      desired -= this.startSlack;
      this.startSlack = Math.max(0, -desired);
    }
    return Math.max(0, !follow && anchor?.clampToEnd ? Math.min(desired, this.totalHeight - this.viewport.clientHeight) : desired);
  }
  scrollToSequence(sequence: number, clampToEnd = false) {
    if (!this.canLayout()) return false;
    this.finishInteraction(true);
    if (this.pendingAnchor !== undefined) this.refreshLayout();
    let index = this.items.findIndex((item) => item.sequence === sequence || item.sequences?.includes(sequence));
    if (index < 0) index = this.items.findIndex((item) => item.sequence >= sequence);
    if (index < 0) return false;
    this.following = false;
    this.suppressedUntil = performance.now() + 150;
    const row = this.itemRows[index];
    const anchor = { key: this.items[index].key, offset: -this.layoutRows[row].gap, clampToEnd };
    this.draw(this.offset(anchor, false), 0, false, anchor, "explicit");
    return true;
  }
  scrollToStart() {
    if (!this.canLayout()) return;
    this.finishInteraction(true);
    if (this.pendingAnchor !== undefined) this.refreshLayout();
    this.following = false;
    this.suppressedUntil = performance.now() + 80;
    this.draw(0, 0, false, this.items.length ? { key: this.items[0].key, offset: -this.layoutRows[0].gap } : null);
  }
  reveal(key: string, { interrupt = true } = {}) {
    if (!this.canLayout() || !interrupt && this.interacting) return;
    this.finishInteraction(true);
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
  private resolveEndSlack(scrollTop: number, slackMode: "keep" | "layout" | "explicit") {
    if (this.following) return 0;
    const maximum = this.origin === "end" ? Math.max(0, this.totalHeight - this.layoutHeight) : this.totalHeight - this.layoutHeight;
    const rawSlack = Math.min(this.layoutHeight, Math.max(0, scrollTop - maximum));
    if (slackMode === "explicit") return rawSlack;
    // Subpixel scrollHeight/Math.ceil rounding can exceed maximum by <=2px and must not grow bottom slack.
    if (slackMode === "keep") return Math.min(this.endSlack, rawSlack);
    return rawSlack > this.endSlack + 2 ? rawSlack : Math.min(this.endSlack, rawSlack);
  }
  updateSpacers(firstRow: number, lastRow: number, scrollTop: number, slackMode: "keep" | "layout" | "explicit" = "layout") {
    // Preserve the existing blank space below a short reading window when older content is prepended.
    const slack = this.resolveEndSlack(scrollTop, slackMode);
    const top = this.leadingSpace + this.prefix[firstRow];
    // Rounding down the scroll extent can repeatedly clamp a subpixel reading anchor.
    const bottom = Math.ceil(Math.max(0, this.prefix[this.prefix.length - 1] - this.prefix[lastRow]) + this.endPadding + slack);
    this.setSpacerHeights(top, bottom);
    return slack;
  }
  private setSpacerHeights(top: number, bottom: number) {
    // CSSOM rounds serialized fractional pixel values; compare the actual layout inputs instead.
    if (this.topHeight !== top) this.top.style.height = `${top}px`;
    if (this.bottomHeight !== bottom) this.bottom.style.height = `${bottom}px`;
    this.topHeight = top;
    this.bottomHeight = bottom;
  }
  private focusedItem() {
    const focused = this.preserveFocus ? document.activeElement : null;
    return focused && this.rows.contains(focused) ? focused : null;
  }
  restoreFocus(focused: Element | null) {
    if (!focused || document.activeElement === focused) return;
    (this.rows.contains(focused) && focused instanceof HTMLElement ? focused : this.viewport).focus({ preventScroll: true });
  }
  draw(scrollTop = this.scrollTop, pass = 0, remeasure = false, savedAnchor?: ReadingAnchor | null, slackMode: "keep" | "layout" | "explicit" = "layout") {
    if (!this.canLayout()) return;
    if (this.pendingAnchor !== undefined) { this.refreshLayout(); return; }
    if (!remeasure && pass === 0 && savedAnchor === undefined && this.changedExtent) { this.refreshLayout(); return; }
    if (this.empty && this.empty.hidden !== (this.items.length > 0)) this.empty.hidden = this.items.length > 0;
    if (!this.items.length) {
      const focused = this.focusedItem();
      for (const key of this.mounted) {
        const cached = this.cache.get(key);
        if (cached?.wrapper) this.observer.unobserve(cached.wrapper);
        if (cached?.element) this.onItemActive?.(cached.element, false);
      }
      this.rows.replaceChildren();
      this.mounted.clear();
      this.pendingMounts.clear();
      this.endSlack = 0;
      this.setSpacerHeights(0, 0);
      this.lastScrollMaximum = this.scrollMaximum();
      this.lastAnchor = null;
      this.restoreFocus(focused);
      return;
    }
    const anchor = savedAnchor === undefined ? this.anchor(scrollTop) : savedAnchor;
    const previous = slackMode === "keep" && !pass && !remeasure && !this.endSlack && !this.startSlack &&
      !this.measureFrame && this.drawn?.rows === this.layoutRows ? this.drawn : undefined;
    const { first: firstRow, last: lastRow } = mountedRowRange(this.layoutRows, this.prefix, scrollTop - this.leadingSpace,
      this.viewport.clientHeight, this.overscan, this.maximum, previous);
    if (previous && previous.first === firstRow && previous.last === lastRow) {
      this.lastAnchor = anchor;
      this.lastNativeScrollTop = this.viewport.scrollTop;
      this.lastScrollTop = scrollTop;
      // The scroll callback can reuse the input geometry unless preparation runs.
      const direction = this.scrollDirection;
      if (!this.prepareItem || !direction || previous.prepared === direction) return true;
      previous.prepared = direction;
      const older = direction === "older";
      let index = older ? this.layoutRows[firstRow].start - 1 : this.layoutRows[lastRow - 1].end;
      for (let i = 0; i < this.overscan; i++, index += older ? -1 : 1) {
        const item = this.items[index];
        if (!item || (!this.cache.has(item.key) && this.prepareItem(item))) break;
      }
      return;
    }
    const first = this.layoutRows[firstRow].start;
    const last = this.layoutRows[lastRow - 1].end;
    const focused = this.focusedItem();
    const { ordered, unchanged } = retainMountedRows(this, first, last, Boolean(this.drawn));
    const keep = unchanged ? this.mounted : new Set<string>();
    let cursor = ordered ? null : this.rows.firstElementChild;
    const pending: HTMLDivElement[] = [];
    const measure: RowMeasurement<T>[] = [];
    for (let index = first; index < last; index++) {
      const item = this.items[index];
      if (!unchanged) keep.add(item.key);
      const wasMounted = unchanged || this.mounted.has(item.key);
      // A scroll over the same packed layout only needs the first retained wrapper after an insertion.
      if (previous?.measured && ordered && wasMounted && !pending.length) continue;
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
      const width = this.widths[index], row = this.itemRows[index];
      applyRowGeometry(cached, this.layoutRows[row], index, width, this.rowInsets, Boolean(this.rowGap), Boolean(this.rowAfter));
      // Insert each contiguous run together without detaching retained rows or their focus.
      if (ordered ? wasMounted : cached.wrapper === cursor) {
        if (pending.length) {
          cached.wrapper.before(...pending);
          pending.length = 0;
        }
        if (cursor) cursor = cursor.nextElementSibling;
      } else pending.push(cached.wrapper);
      if (!this.fixedRows && !width && !cached.observed) { this.observer.observe(cached.wrapper); cached.observed = true; }
      else if (width && cached.observed) { this.observer.unobserve(cached.wrapper); cached.observed = false; }
      if (!this.fixedRows && !width && (changed || remeasure || cached.measuredWidth !== this.availableWidth || !wasMounted)) {
        measure.push({ cached, item, key: item.key, row });
      }
      if (!wasMounted) {
        this.cache.delete(item.key);
        this.cache.set(item.key, cached);
      }
      if (changed || !wasMounted) {
        if (cached.element) this.onItemActive?.(cached.element, this.visible);
        this.pendingMounts.set(item.key, item);
      }
    }
    if (pending.length) this.rows.append(...pending);
    this.mounted = keep;
    this.restoreFocus(focused);
    const data = this.viewport.dataset;
    if (data.renderedItems !== String(keep.size)) data.renderedItems = String(keep.size);
    if (data.renderedRows !== String(lastRow - firstRow)) data.renderedRows = String(lastRow - firstRow);
    // Commit rows and spacers together before the first geometry read.
    const slack = this.updateSpacers(firstRow, lastRow, scrollTop, slackMode);
    const firstChanged = measureRows(this.rows, measure, this.layoutRows, this.heights, this.availableWidth, this.anchorElement);
    const adjustInset = anchor?.inset !== undefined && !this.following;
    if (firstChanged < this.layoutRows.length) {
      updateRowOffsets(this.layoutRows, this.prefix, firstChanged);
      scrollTop = this.offset(anchor, this.following);
      // A new measurement need not remount the window if it still covers the visible rows and reserve.
      const range = mountedRowRange(this.layoutRows, this.prefix, scrollTop - this.leadingSpace,
        this.layoutHeight, this.overscan, this.maximum, slackMode === "keep" ? { first: firstRow, last: lastRow } : undefined);
      if (range.first !== firstRow || range.last !== lastRow) {
        if (pass < 2) { this.draw(scrollTop, pass + 1, false, anchor, slackMode); return; }
        this.requestLayout();
      }
    } else if (adjustInset) scrollTop = this.offset(anchor, false);
    this.endSlack = firstChanged < this.layoutRows.length || adjustInset
      ? this.updateSpacers(firstRow, lastRow, scrollTop, slackMode) : slack;
    // Commit spacers before adjusting the anchor; redundant scrollTop writes interrupt touch momentum.
    const maximum = this.scrollMaximum();
    const nativeTop = this.origin === "end" ? (this.following ? -this.followGap : scrollTop - maximum) : scrollTop;
    let actualTop = this.viewport.scrollTop;
    if (Math.abs(actualTop - nativeTop) > 1) {
      this.suppressedUntil = performance.now() + 80;
      this.viewport.scrollTop = nativeTop;
      actualTop = this.viewport.scrollTop;
    }
    this.lastScrollTop = actualTop + (this.origin === "end" ? maximum : 0);
    this.lastNativeScrollTop = actualTop;
    this.lastScrollMaximum = maximum;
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
    if (data.cachedItems !== String(this.cache.size)) data.cachedItems = String(this.cache.size);
    if (data.cachedWeight !== String(this.cachedCost)) data.cachedWeight = String(this.cachedCost);
    pruneHeights(this.heights, this.positions);
    // Readers must see the final range and anchor, including any measurement passes.
    const measured = measure.every(({ cached }) => cached.measuredWidth === this.availableWidth);
    this.drawn = { rows: this.layoutRows, first: firstRow, last: lastRow, measured };
    const notifications = [...this.pendingMounts.values()];
    this.pendingMounts.clear();
    for (const item of notifications) if (this.mounted.has(item.key)) this.onMount(item);
  }
  invalidateItems() {
    this.drawn = undefined;
    for (const cached of this.cache.values()) cached.revision = null;
  }
  clear() {
    this.drawn = undefined;
    clearTimeout(this.scrollIdleTimer);
    this.scrollIdleTimer = undefined;
    this.pendingItems = null;
    this.touching = false;
    this.lastUserScroll = -Infinity;
    this.touchX = null;
    this.touchY = null;
    this.touchAxis = null;
    this.startSlack = 0;
    this.endSlack = 0;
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
    this.pendingMounts.clear();
    this.openItems.clear();
    this.heights.clear();
    this.pendingAnchor = undefined;
    this.lastAnchor = null;
    this.following = true;
    this.scrollDirection = null;
    this.resetFollowGap();
    this.suppressedUntil = performance.now() + 80;
    this.lastScrollTop = 0;
    this.lastNativeScrollTop = 0;
    this.lastScrollMaximum = 0;
    this.rows.replaceChildren();
    this.viewport.dataset.totalItems = "0";
    this.viewport.dataset.renderedItems = "0";
    this.viewport.dataset.totalRows = "0";
    this.viewport.dataset.renderedRows = "0";
    this.viewport.dataset.cachedItems = "0";
    this.viewport.dataset.cachedWeight = "0";
    this.setSpacerHeights(0, 0);
    if (this.empty) this.empty.hidden = false;
  }
}
