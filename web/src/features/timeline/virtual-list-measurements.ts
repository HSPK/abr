import type { PackedRow } from "./state.ts";
import type { CachedItem, VirtualItem, VirtualListOptions } from "./virtual-list-types.ts";

export interface RowMeasurement<T> { cached: CachedItem; item: T; key: string; row: number }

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
