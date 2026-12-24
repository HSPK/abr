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

// An activity summary is keyed by its first native event, but occupies the
// whole range through the last hidden event, exclusive of the answer.
export function coveredThrough(entry: TimelineEntry | undefined) {
  if (!entry) return 0;
  const { event, sequence } = entry;
  const through = event.type === "assistant.activity" ? event.data.activity?.through : undefined;
  return through !== undefined && Number.isSafeInteger(through) && through >= sequence ? through : sequence;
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
  const through = coveredThrough(entries[prefixEnd - 1]);
  if (prefixEnd === entries.length) {
    if ((page.scanBefore ?? first) > through + 1) return null;
  } else if (!overlaps(entries, prefixEnd, page.events)) return null;
  const suffixStart = retainNewer ? sequenceStart(entries, coveredThrough(page.events.at(-1)) + 1) : entries.length;
  if (!prefixEnd && suffixStart === entries.length) return page;
  // A new tail can start halfway through a retained summary, with either
  // individual events or a narrower summary for the same answer.
  const incoming = through >= first ? page.events.slice(sequenceStart(page.events, through + 1)) : page.events;
  // Copy each retained range once, without spreading an unbounded page into arguments.
  const events = incoming.length <= 1024 && typeof entries.toSpliced === "function"
    ? entries.toSpliced(prefixEnd, suffixStart - prefixEnd, ...incoming)
    : entries.slice(0, prefixEnd).concat(incoming, entries.slice(suffixStart));
  return { ...page, events,
    cursor: Math.max(page.cursor, coveredThrough(events.at(-1))),
    oldestCursor: prefixEnd ? entries[0].sequence : page.oldestCursor,
    hasEarlier: prefixEnd ? t.hasEarlier : page.hasEarlier,
    scanBefore: prefixEnd ? t.historyBefore?.oldest === t.window.oldest ? t.historyBefore.cursor : undefined : page.scanBefore };
}
