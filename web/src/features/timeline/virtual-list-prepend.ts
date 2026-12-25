import type { VirtualList } from "./virtual-list.ts";
import type { ReadingAnchor, VirtualItem } from "./virtual-list-types.ts";
import { lowerBound } from "./state.ts";

export function readingLine<T extends VirtualItem>(list: VirtualList<T>, top: number, firstMeasured?: number): ReadingAnchor | null {
  if (!list.layoutRows.length) return null;
  let row = Math.min(list.layoutRows.length - 1, Math.max(0, lowerBound(list.prefix, top + 1) - 1));
  // A fast upward step may outrun overscan. A still-visible measured row
  // provides a stable offset even if the new leading rows change height.
  if (firstMeasured !== undefined && row < firstMeasured && list.prefix[firstMeasured] < top + list.layoutHeight) {
    row = firstMeasured;
  }
  let index = list.layoutRows[row].start;
  while (index < list.items.length && !list.canAnchor(list.items[index])) index++;
  const item = list.items[index];
  if (!item) return null;
  row = list.itemRows[index];
  const inset = list.cache.get(item.key)?.anchorInset;
  return { key: item.key, offset: top - list.prefix[row] - list.layoutRows[row].gap - (inset ?? 0),
    ...(inset === undefined ? {} : { inset }) };
}

// New tail rows may have arrived while loading the older page. Publish only
// the prefix during a gesture, leaving the tail and hydration for settlement.
export function gesturePrepend<T extends VirtualItem>(previous: T[], next: T[]) {
  const latestStart = next.length - previous.length;
  if (latestStart <= 0 || !previous.length) return;
  let start = latestStart;
  while (start > 0 && next[start].key !== previous[0].key) start--;
  if (!start) return;
  let changed = start !== latestStart;
  for (let index = 0; index < previous.length; index++) {
    const item = previous[index];
    const retained = next[start + index];
    if (retained.key !== item.key || retained.sequence !== item.sequence) return;
    if (retained.revision !== item.revision) changed = true;
  }
  return changed ? next.slice(0, start).concat(previous) : next;
}

// Mounted keys follow DOM order after a committed draw. A key migration invalidates that
// guarantee; use the DOM cursor for that draw and whenever retained items change order.
export function retainMountedRows<T extends VirtualItem>(list: VirtualList<T>, first: number, last: number, ordered: boolean) {
  let previous = -1, retained = 0;
  let outgoing: HTMLDivElement[] | undefined;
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
    if (retained || list.mounted.size === 1) cached.wrapper.remove();
    else (outgoing ??= []).push(cached.wrapper);
    list.cache.delete(key);
    list.cache.set(key, cached);
  }
  // A jump or a new search can replace the whole viewport. Never detach a retained focus target.
  if (outgoing) {
    if (!retained) list.rows.replaceChildren();
    else for (const row of outgoing) row.remove();
  }
  const unchanged = ordered && retained === list.mounted.size && retained === last - first;
  return { ordered, unchanged };
}

// Earlier context can reorder tool rows or remove a speaker header without moving the message identity.
// The old DOM is still mounted here; the new positions tell us which reading targets survive the update.
export function visibleReadingAnchor<T extends VirtualItem>(list: VirtualList<T>, prepend: boolean, anchor: ReadingAnchor | null) {
  if (!list.anchorElement) return anchor;
  if (!prepend) {
    if (!anchor || !list.scrollDirection) return anchor;
    const index = list.positions.get(anchor.key);
    if (index !== undefined && list.cache.get(anchor.key)?.revision === list.items[index].revision) return anchor;
  }
  const viewport = list.viewport.getBoundingClientRect();
  const scale = viewport.height / list.viewport.offsetHeight;
  if (!(scale > 0)) return anchor;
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
    const visible = { key, inset, offset: (top - bounds.top) / scale };
    // Growing a clipped preview above the reading line must not push the
    // rest of the screen down. Keep the preview itself if it fills the view.
    if (list.scrollDirection && cached.revision !== item.revision &&
        bounds.top < top && bounds.bottom < (top + bottom) / 2) {
      anchor = visible;
      continue;
    }
    return visible;
  }
  return anchor;
}
