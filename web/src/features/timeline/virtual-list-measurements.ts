import type { CachedItem } from "./virtual-list-types.ts";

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
