import type { TimelineEntry } from "../../domain/model.ts";
import type { TimelineController } from "./controller.ts";
import type { TimelinePage } from "./types.ts";

// Validated history pages and ordered windows are strictly increasing, but may have gaps.
function sequenceStart(entries: readonly TimelineEntry[], sequence: number) {
  let low = 0, high = entries.length;
  if (!high || sequence > entries[high - 1].sequence) return high;
  if (sequence <= entries[0].sequence) return 0;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (entries[middle].sequence < sequence) low = middle + 1;
    else high = middle;
  }
  return low;
}

export function sequenceIndex(entries: readonly TimelineEntry[], sequence: number) {
  const index = sequenceStart(entries, sequence);
  return entries[index]?.sequence === sequence ? index : -1;
}

function overlaps(entries: readonly TimelineEntry[], index: number, incoming: readonly TimelineEntry[]) {
  for (const entry of incoming) {
    while (index < entries.length && entries[index].sequence < entry.sequence) index++;
    if (index === entries.length) return false;
    if (entries[index].sequence === entry.sequence && entries[index].event.id === entry.event.id) return true;
  }
  return false;
}

export function retainReadingWindow(t: TimelineController, page: TimelinePage, epoch: string | null, retainNewer = false): TimelinePage | null {
  if (epoch !== t.historyEpoch || page.historyEpoch !== undefined && page.historyEpoch !== epoch ||
      !t.windowReady || !t.window.entries.length || !page.events.length) return null;
  const entries = t.window.entries;
  const first = page.events[0].sequence;
  const prefixEnd = sequenceStart(entries, first);
  if (prefixEnd === entries.length) {
    if ((page.scanBefore ?? first) > t.window.newest + 1) return null;
  } else if (!overlaps(entries, prefixEnd, page.events)) return null;
  const suffixStart = retainNewer ? sequenceStart(entries, page.events.at(-1)!.sequence + 1) : entries.length;
  if (!prefixEnd && suffixStart === entries.length) return page;
  // Copy each retained range once, without spreading an unbounded page into arguments.
  const events = page.events.length <= 1024 && typeof entries.toSpliced === "function"
    ? entries.toSpliced(prefixEnd, suffixStart - prefixEnd, ...page.events)
    : entries.slice(0, prefixEnd).concat(page.events, entries.slice(suffixStart));
  return { ...page, events,
    cursor: Math.max(page.cursor, suffixStart < entries.length ? t.window.newest : 0),
    oldestCursor: prefixEnd ? entries[0].sequence : page.oldestCursor,
    hasEarlier: prefixEnd ? t.hasEarlier : page.hasEarlier,
    scanBefore: prefixEnd ? t.historyBefore?.oldest === t.window.oldest ? t.historyBefore.cursor : undefined : page.scanBefore };
}
