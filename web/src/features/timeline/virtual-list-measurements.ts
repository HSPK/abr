import type { PackedRow, RowInsets } from "./state.ts";
import type { VirtualList } from "./virtual-list.ts";
import type { CachedItem, VirtualItem, VirtualListOptions } from "./virtual-list-types.ts";

export interface RowMeasurement<T> { cached: CachedItem; item: T; key: string; row: number }

export function measureViewport<T extends VirtualItem>(list: VirtualList<T>, availableWidth: number) {
  const viewport = list.viewport;
  list.layoutWidth = viewport.clientWidth;
  list.layoutHeight = viewport.clientHeight;
  list.availableWidth = availableWidth;
  const style = list.origin === "end" || list.inlineInsets ? getComputedStyle(viewport) : undefined;
  // Floating controls need scrollable headroom, not a smaller viewport.
  list.startPadding = style ? parseFloat(style.scrollPaddingTop) || 0 : 0;
  list.rowInsets = style && list.inlineInsets ? list.inlineInsets(style) : { start: 0, end: 0 };
}

export function applyRowGeometry(cached: CachedItem, row: PackedRow, index: number, width: number, insets: RowInsets,
  applyGap: boolean, applyAfter: boolean) {
  if (cached.gap !== row.gap) {
    if (applyGap) cached.wrapper.style.paddingTop = `${row.gap}px`;
    cached.gap = row.gap;
  }
  if (cached.after !== row.after) {
    if (applyAfter) cached.wrapper.style.paddingBottom = `${row.after}px`;
    cached.after = row.after;
  }
  if (width === 0 && (cached.width ?? 0) === 0) return;
  const insetStart = width && index === row.start ? insets.start : 0;
  const insetEnd = width && index === row.end - 1 ? insets.end : 0;
  if ((cached.insetStart ?? 0) !== insetStart) {
    cached.wrapper.style.marginInlineStart = insetStart ? `${insetStart}px` : "";
    cached.insetStart = insetStart;
  }
  if ((cached.insetEnd ?? 0) !== insetEnd) {
    cached.wrapper.style.marginInlineEnd = insetEnd ? `${insetEnd}px` : "";
    cached.insetEnd = insetEnd;
  }
  if ((cached.width ?? 0) !== width) {
    cached.wrapper.style.width = width ? `${width}px` : "";
    if (Boolean(cached.width) !== Boolean(width)) cached.wrapper.classList.toggle("virtual-inline", width > 0);
    cached.width = width;
  }
}

export function pruneHeights(heights: Map<string, number>, positions: ReadonlyMap<string, number>) {
  if (heights.size <= Math.max(6000, positions.size + 1000)) return;
  for (const key of heights.keys()) {
    if (!positions.has(key)) heights.delete(key);
    if (heights.size <= 4000) break;
  }
}

export function measureRows<T extends VirtualItem>(container: HTMLElement, measurements: RowMeasurement<T>[],
  rows: PackedRow[], heights: Map<string, number>, availableWidth: number, anchorElement: VirtualListOptions<T>["anchorElement"]) {
  let firstChanged = rows.length;
  if (!measurements.length) return firstChanged;
  // DOMRects are screen pixels but scroll offsets and spacers are layout pixels.
  const ratio = container.getBoundingClientRect().height / parseFloat(getComputedStyle(container).height) || 1;
  const scaleY = Math.abs(ratio - 1) < 0.00001 ? 1 : ratio;
  for (const { cached, item, key, row } of measurements) {
    const rect = cached.wrapper.getBoundingClientRect();
    const height = rect.height / scaleY - (cached.gap ?? 0) - (cached.after ?? 0);
    if (height <= 0) continue;
    if (anchorElement && cached.element) {
      const point = anchorElement(item, cached.element);
      cached.anchorInset = point ? (point.getBoundingClientRect().top - rect.top) / scaleY - (cached.gap ?? 0) : 0;
    }
    cached.measuredWidth = availableWidth;
    heights.set(key, height);
    const rowHeight = height + rows[row].gap + rows[row].after;
    if (Math.abs(rows[row].height - rowHeight) > .1) {
      rows[row].height = rowHeight;
      firstChanged = Math.min(firstChanged, row);
    }
  }
  return firstChanged;
}

export function resizedBlocks(entries: readonly ResizeObserverEntry[], cache: ReadonlyMap<string, CachedItem>, heights: ReadonlyMap<string, number>) {
  const resized: { key: string; height: number }[] = [];
  for (const entry of entries) {
    const key = entry.target instanceof HTMLElement ? entry.target.dataset.virtualKey : undefined;
    if (!key) continue;
    const cached = cache.get(key);
    if (!cached?.observed || cached.wrapper !== entry.target) continue;
    const box = entry.borderBoxSize?.[0]?.blockSize ?? parseFloat(getComputedStyle(entry.target).height);
    const height = box - (cached.gap ?? 0) - (cached.after ?? 0);
    if (height > 0 && Math.abs((heights.get(key) ?? 0) - height) > .1) resized.push({ key, height });
  }
  return resized;
}
