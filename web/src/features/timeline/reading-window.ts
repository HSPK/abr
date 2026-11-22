import type { TimelineController } from "./controller.ts";
import type { TimelinePage } from "./types.ts";

export function retainReadingWindow(t: TimelineController, page: TimelinePage, epoch: string | null, retainNewer = false): TimelinePage | null {
  if (epoch !== t.historyEpoch || page.historyEpoch !== undefined && page.historyEpoch !== epoch ||
      !t.windowReady || !t.window.entries.length || !page.events.length) return null;
  const first = page.events[0].sequence;
  const known = new Map(t.window.entries.map(entry => [entry.sequence, entry.event.id]));
  const overlap = page.events.some(entry => known.get(entry.sequence) === entry.event.id);
  const adjacent = first > t.window.newest && (page.scanBefore ?? first) <= t.window.newest + 1;
  if (!overlap && !adjacent) return null;
  const prefix = t.window.entries.filter(entry => entry.sequence < first);
  const suffix = retainNewer ? t.window.entries.filter(entry => entry.sequence > page.events.at(-1)!.sequence) : [];
  if (!prefix.length && !suffix.length) return page;
  return { ...page, events: [...prefix, ...page.events, ...suffix],
    cursor: Math.max(page.cursor, suffix.at(-1)?.sequence ?? 0),
    oldestCursor: prefix[0]?.sequence ?? page.oldestCursor,
    hasEarlier: prefix.length ? t.hasEarlier : page.hasEarlier,
    scanBefore: prefix.length ? t.historyBefore?.oldest === t.window.oldest ? t.historyBefore.cursor : undefined : page.scanBefore };
}
