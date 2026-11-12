import { NAVIGATION_PAGE_SIZE, type UserWindow } from "./navigation-model.ts";

export const MAX_NAVIGATION_ENTRIES = NAVIGATION_PAGE_SIZE * 6;
export type WindowMerge = "older" | "newer" | "refresh";

export function mergeNavigationWindow(current: UserWindow, incoming: UserWindow, mode: WindowMerge, anchorId?: string): UserWindow {
  if (!current.entries.length) return incoming;
  const start = Math.min(current.offset, incoming.offset);
  const end = Math.max(current.offset + current.entries.length, incoming.offset + incoming.entries.length);
  if (incoming.offset > current.offset + current.entries.length || incoming.offset + incoming.entries.length < current.offset) {
    throw new Error("Noncontiguous message navigation window");
  }
  const entries = Array.from({ length: end - start }, (_, index) => {
    const position = start + index;
    const previous = current.entries[position - current.offset], next = incoming.entries[position - incoming.offset];
    if (previous && next && (previous.id !== next.id || previous.sequence !== next.sequence || previous.ordinal !== next.ordinal)) {
      throw new Error("Message navigation order changed");
    }
    const entry = next ?? previous;
    if (!entry) throw new Error("Missing message navigation entry");
    return entry;
  });
  if (new Set(entries.map(entry => entry.id)).size !== entries.length || entries.some((entry, index) => index > 0 &&
      (entry.ordinal <= entries[index - 1]!.ordinal || entry.sequence <= entries[index - 1]!.sequence))) {
    throw new Error("Message navigation order changed");
  }
  let drop = mode === "newer" ? Math.max(0, entries.length - MAX_NAVIGATION_ENTRIES) : 0;
  const anchor = anchorId ? entries.findIndex(entry => entry.id === anchorId) : -1;
  if (anchor >= 0 && entries.length > MAX_NAVIGATION_ENTRIES) {
    const minimum = Math.max(0, Math.min(entries.length, anchor + 8) - MAX_NAVIGATION_ENTRIES);
    drop = Math.max(minimum, Math.min(drop, anchor));
  }
  const retained = entries.slice(drop, drop + MAX_NAVIGATION_ENTRIES);
  const matched = Math.max(current.matched, incoming.matched), offset = start + drop;
  return { entries: retained, offset, matched, total: Math.max(current.total, incoming.total),
    highWatermark: Math.max(current.highWatermark, incoming.highWatermark), hasMore: offset + retained.length < matched };
}
