import { lowerBound, packRows } from "./timeline-state.js";

export class VirtualList {
  constructor({ viewport, empty, render, estimate = () => 64, inlineWidth, inlineInsets, rowGap, rowAfter, canAnchor = () => true, anchorElement, onScroll = () => {}, onMount = () => {}, onLayout = () => {}, overscan = 5, maximum = 100, cacheLimit = maximum * 2, cacheCost = () => 1, preserveFocus = false, endPadding = 0 }) {
    if (!Number.isFinite(endPadding) || endPadding < 0) throw new TypeError("Invalid virtual list end padding");
    this.viewport = viewport;
    this.empty = empty;
    this.renderItem = render;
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
    viewport.replaceChildren(...(empty ? [empty] : []), this.top, this.rows, this.bottom);
    this.observer = new ResizeObserver((entries) => {
      if (!this.canLayout()) {
        if (this.pendingAnchor === undefined) this.pendingAnchor = this.lastAnchor;
        return;
      }
      let changed = false;
      for (const entry of entries) {
        if (entry.target === viewport) {
          changed ||= viewport.clientWidth !== this.layoutWidth || viewport.clientHeight !== this.layoutHeight;
          continue;
        }
        const key = entry.target.dataset.virtualKey;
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
      const key = event.target.closest(".virtual-item")?.dataset.virtualKey;
      if (key && this.cache.get(key)?.element === event.target) {
        if (event.target.open) this.openItems.add(key);
        else this.openItems.delete(key);
      }
      this.requestLayout();
    }, true);
    viewport.addEventListener("scroll", () => {
      if (!this.canLayout()) return;
      if (this.pendingAnchor !== undefined) { this.requestLayout(); return; }
      if (performance.now() > this.suppressedUntil) {
        const delta = viewport.scrollTop - (this.lastScrollTop ?? viewport.scrollTop);
        if (delta !== 0) this.scrollDirection = delta < 0 ? "older" : "newer";
        this.following = this.scrollDirection !== "older" && this.atBottom();
      }
      if (this.scrollFrame) return;
      this.scrollFrame = requestAnimationFrame(() => {
        this.scrollFrame = null;
        if (!this.canLayout()) return;
        const userScroll = performance.now() > this.suppressedUntil;
        const direction = this.scrollDirection;
        if (userScroll) this.following = direction !== "older" && this.atBottom();
        this.draw();
        this.lastScrollTop = viewport.scrollTop;
        if (userScroll) this.onScroll({
          top: viewport.scrollTop, bottom: this.totalHeight - viewport.scrollTop - viewport.clientHeight,
          following: this.following, direction,
        });
        else this.onLayout();
      });
    }, { passive: true });
    viewport.addEventListener("wheel", (event) => {
      if (!this.canLayout() || !event.deltaY) return;
      this.suppressedUntil = 0;
      this.following = event.deltaY < 0 ? false : this.atBottom();
      this.scrollDirection = event.deltaY < 0 ? "older" : "newer";
      this.onScroll({ top: viewport.scrollTop, bottom: this.totalHeight - viewport.scrollTop - viewport.clientHeight,
        following: this.following, direction: this.scrollDirection });
    }, { passive: true });
    viewport.addEventListener("touchmove", () => {
      if (this.canLayout()) { this.suppressedUntil = 0; this.following = false; }
    }, { passive: true });
    viewport.addEventListener("keydown", (event) => {
      if (["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End"].includes(event.key)) this.suppressedUntil = 0;
    });
  }

  get totalHeight() { return (this.prefix.at(-1) ?? 0) + (this.items.length ? this.endPadding : 0); }
  canLayout() { return this.visible && this.viewport.clientWidth > 0 && this.viewport.clientHeight > 0; }
  prepareLayout() {
    if (!this.canLayout()) return;
    this.pendingAnchor = this.anchor();
    cancelAnimationFrame(this.measureFrame);
    cancelAnimationFrame(this.scrollFrame);
    this.measureFrame = this.scrollFrame = null;
  }
  setVisible(visible) {
    const next = Boolean(visible);
    if (this.visible === next) return;
    if (!next) this.pendingAnchor = this.anchor();
    this.visible = next;
    cancelAnimationFrame(this.measureFrame);
    cancelAnimationFrame(this.scrollFrame);
    this.measureFrame = this.scrollFrame = null;
    if (next) {
      this.suppressedUntil = performance.now() + 80;
      this.requestLayout();
    }
  }
  atBottom() { return this.totalHeight - this.viewport.scrollTop - this.viewport.clientHeight < 60; }
  anchor(top) {
    if (top === undefined) {
      if (this.pendingAnchor !== undefined) return this.pendingAnchor;
      if (!this.canLayout()) return this.lastAnchor;
      top = this.viewport.scrollTop;
    }
    if (!this.items.length || !this.layoutRows.length) return null;
    const rowIndex = Math.min(this.layoutRows.length - 1, Math.max(0, lowerBound(this.prefix, top + 1) - 1));
    let index = this.layoutRows[rowIndex].start;
    while (index < this.items.length && !this.canAnchor(this.items[index])) index++;
    const item = this.items[index];
    if (!item) return null;
    const row = this.itemRows[index];
    const inset = this.cache.get(item.key)?.anchorInset;
    return { key: item.key, offset: top - this.prefix[row] - this.layoutRows[row].gap - (inset ?? 0),
      ...(inset === undefined ? {} : { inset }) };
  }
  requestLayout() {
    if (!this.canLayout() || this.measureFrame) return;
    this.measureFrame = requestAnimationFrame(() => {
      this.measureFrame = null;
      this.refreshLayout();
    });
  }
  refreshLayout() {
    if (!this.canLayout()) return;
    const anchor = this.anchor();
    this.rebuild();
    this.pendingAnchor = undefined;
    this.draw(this.offset(anchor, this.following), 0, true, anchor);
    this.onLayout();
  }
  rebuild() {
    if (!this.canLayout()) return false;
    this.positions.clear();
    const style = getComputedStyle(this.viewport);
    const availableWidth = Math.max(1, this.viewport.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight));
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
  setItems(items, { follow = false, anchor = this.anchor() } = {}) {
    this.items = items;
    this.viewport.dataset.totalItems = String(items.length);
    this.following = follow;
    this.pendingAnchor = anchor;
    if (!this.rebuild()) return;
    this.pendingAnchor = undefined;
    this.draw(this.offset(anchor, follow), 0, false, anchor);
    this.onLayout();
  }
  offset(anchor, follow) {
    const index = anchor ? this.positions.get(anchor.key) : undefined;
    const inset = anchor?.inset === undefined ? 0 : this.cache.get(anchor.key)?.anchorInset ?? anchor.inset;
    const desired = follow ? this.totalHeight - this.viewport.clientHeight
      : index !== undefined ? this.prefix[this.itemRows[index]] + this.layoutRows[this.itemRows[index]].gap + inset + anchor.offset : this.viewport.scrollTop;
    return Math.max(0, desired);
  }
  scrollToSequence(sequence) {
    if (!this.canLayout()) return false;
    if (this.pendingAnchor !== undefined) this.refreshLayout();
    let index = this.items.findIndex((item) => item.sequence === sequence || item.sequences?.includes(sequence));
    if (index < 0) index = this.items.findIndex((item) => item.sequence >= sequence);
    if (index < 0) return false;
    this.following = false;
    this.suppressedUntil = performance.now() + 150;
    const row = this.itemRows[index];
    this.draw(this.prefix[row] + this.layoutRows[row].gap, 0, false, { key: this.items[index].key, offset: 0 });
    return true;
  }
  scrollToStart() {
    if (!this.canLayout()) return;
    if (this.pendingAnchor !== undefined) this.refreshLayout();
    this.following = false;
    this.suppressedUntil = performance.now() + 80;
    this.draw(0, 0, false, this.items.length ? { key: this.items[0].key, offset: 0 } : null);
  }
  reveal(key) {
    if (!this.canLayout()) return;
    if (this.pendingAnchor !== undefined) this.refreshLayout();
    const index = this.positions.get(key);
    if (index === undefined) return;
    const row = this.itemRows[index];
    const top = this.prefix[row] + this.layoutRows[row].gap, bottom = this.prefix[row + 1];
    const current = this.viewport.scrollTop;
    const target = top < current ? top : bottom > current + this.viewport.clientHeight ? bottom - this.viewport.clientHeight : current;
    if (Math.abs(target - current) <= 1) return;
    this.following = false;
    this.suppressedUntil = performance.now() + 80;
    this.draw(target);
  }
  updateSpacers(firstRow, lastRow, scrollTop) {
    // Preserve the existing blank space below a short reading window when older content is prepended.
    const slack = this.following ? 0 : Math.min(this.layoutHeight, Math.max(0, scrollTop + this.layoutHeight - this.totalHeight));
    const top = `${this.prefix[firstRow]}px`;
    const bottom = `${Math.max(0, this.totalHeight - this.prefix[lastRow]) + slack}px`;
    if (this.top.style.height !== top) this.top.style.height = top;
    if (this.bottom.style.height !== bottom) this.bottom.style.height = bottom;
  }
  restoreFocus(focused) {
    if (!focused || document.activeElement === focused) return;
    (this.rows.contains(focused) ? focused : this.viewport).focus({ preventScroll: true });
  }
  draw(scrollTop = this.viewport.scrollTop, pass = 0, remeasure = false, savedAnchor) {
    if (!this.canLayout()) return;
    if (this.pendingAnchor !== undefined) { this.refreshLayout(); return; }
    const focused = this.preserveFocus && this.rows.contains(document.activeElement) ? document.activeElement : null;
    if (this.empty) this.empty.hidden = this.items.length > 0;
    if (!this.items.length) {
      for (const key of this.mounted) this.observer.unobserve(this.cache.get(key)?.wrapper);
      this.rows.replaceChildren();
      this.mounted.clear();
      this.top.style.height = this.bottom.style.height = "0px";
      this.lastAnchor = null;
      this.restoreFocus(focused);
      return;
    }
    const anchor = savedAnchor === undefined ? this.anchor(scrollTop) : savedAnchor;
    const visibleFirst = Math.max(0, Math.min(this.layoutRows.length - 1, lowerBound(this.prefix, scrollTop + 1) - 1));
    const visibleLast = Math.min(this.layoutRows.length, lowerBound(this.prefix, scrollTop + this.viewport.clientHeight) + 1);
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
    const measure = [];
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
        if (!cached.element && this.openItems.has(item.key)) element.open = true;
        if (element !== cached.element) cached.wrapper.replaceChildren(element);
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
      const height = rect.height - cached.gap - cached.after;
      if (height <= 0) continue;
      if (this.anchorElement) {
        const point = this.anchorElement(item, cached.element);
        cached.anchorInset = point ? point.getBoundingClientRect().top - rect.top - cached.gap : 0;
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
    if (Math.abs(this.viewport.scrollTop - scrollTop) > 1) {
      this.suppressedUntil = performance.now() + 80;
      this.viewport.scrollTop = scrollTop;
    }
    this.lastScrollTop = this.viewport.scrollTop;
    this.lastAnchor = this.anchor(this.lastScrollTop);
    for (const [key, cached] of this.cache) {
      if (this.cachedCost <= this.cacheLimit) break;
      if (!keep.has(key)) { cached.wrapper.remove(); this.cachedCost -= cached.cost; this.cache.delete(key); }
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
  clear() {
    cancelAnimationFrame(this.measureFrame);
    cancelAnimationFrame(this.scrollFrame);
    this.measureFrame = this.scrollFrame = null;
    this.items = [];
    this.prefix = [0];
    this.layoutRows = [];
    this.itemRows = new Int32Array(0);
    this.widths = new Float64Array(0);
    this.positions.clear();
    for (const cached of this.cache.values()) this.observer.unobserve(cached.wrapper);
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
