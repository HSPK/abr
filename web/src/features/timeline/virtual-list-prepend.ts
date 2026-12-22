import type { VirtualList } from "./virtual-list.ts";
import type { ReadingAnchor, VirtualItem } from "./virtual-list-types.ts";

export function retainsSuffix(previous: readonly VirtualItem[], next: readonly VirtualItem[]) {
  const start = next.length - previous.length;
  return start > 0 && previous.every((item, index) => {
    const retained = next[start + index];
    return retained.key === item.key && retained.revision === item.revision;
  });
}

// Mounted keys follow DOM order after a committed draw. A key migration invalidates that
// guarantee; use the DOM cursor for that draw and whenever retained items change order.
export function retainMountedRows<T extends VirtualItem>(list: VirtualList<T>, first: number, last: number, ordered: boolean) {
  let previous = -1, retained = 0;
  for (const key of list.mounted) {
    const index = list.positions.get(key);
    if (index !== undefined && index >= first && index < last) {
      if (index <= previous) ordered = false;
      previous = index;
      retained++;
      continue;
    }
    const cached = list.cache.get(key);
    if (!cached) continue;
    if (cached.observed) list.observer.unobserve(cached.wrapper);
    cached.observed = false;
    if (cached.element) list.onItemActive?.(cached.element, false);
    cached.wrapper.remove();
    list.cache.delete(key);
    list.cache.set(key, cached);
  }
  const unchanged = ordered && retained === list.mounted.size && retained === last - first;
  return { ordered, unchanged };
}

// Earlier context can reorder tool rows or remove a speaker header without moving the message identity.
// The old DOM is still mounted here; the new positions tell us which reading targets survive the update.
export function visiblePrependAnchor<T extends VirtualItem>(list: VirtualList<T>): ReadingAnchor | null {
  if (!list.anchorElement) return null;
  const viewport = list.viewport.getBoundingClientRect();
  const scale = viewport.height / list.viewport.offsetHeight;
  if (!(scale > 0)) return null;
  const top = viewport.top + list.viewport.clientTop * scale;
  const bottom = top + list.viewport.clientHeight * scale;
  for (const key of list.mounted) {
    const index = list.positions.get(key), cached = list.cache.get(key);
    if (index === undefined || !cached?.element) continue;
    const item = list.items[index];
    if (!list.canAnchor(item)) continue;
    const element = list.anchorElement(item, cached.element);
    if (!element) continue;
    const bounds = element.getBoundingClientRect();
    if (!bounds.height || bounds.bottom <= top || bounds.top >= bottom) continue;
    const inset = (bounds.top - cached.wrapper.getBoundingClientRect().top) / scale - (cached.gap ?? 0);
    return { key, inset, offset: (top - bounds.top) / scale };
  }
  return null;
}
