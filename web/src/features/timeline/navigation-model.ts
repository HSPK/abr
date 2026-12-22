import { $RAW, createStore, unwrap } from "solid-js/store";
import type { NavigationEntry, UserOverview, UserWindow } from "../../../../src/protocol/navigation-protocol.ts";
export type { NavigationEntry, UserOverview, UserWindow };

export const NAVIGATION_PAGE_SIZE = 48;
export const NAVIGATION_MARKER_SPACING = 12;
export const MAX_NAVIGATION_MARKERS = 48;

// A zero-delay timer can wait behind a whole paint. Cancel superseded edits in
// the same task, and only back off when typing outruns the reader.
export function scheduleMessageSearch(pending: boolean, read: () => void) {
  if (pending) return setTimeout(read, 45);
  queueMicrotask(read);
}

function indexAt<T>(rows: readonly T[], value: number, start: (row: T) => number) {
  let low = 0, high = rows.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (start(rows[middle]!) <= value) low = middle + 1;
    else high = middle;
  }
  return low - 1;
}

export function userIndexAt(rows: readonly { sequence: number }[], sequence: number | null | undefined) {
  return sequence == null ? -1 : indexAt(rows, sequence, row => row.sequence);
}

export function currentMarkerKey(rows: readonly { key: string; id: string; sequence: number; ordinal?: number }[],
  sequence: number | null, currentId: string | undefined, total: number | undefined) {
  const index = userIndexAt(rows, sequence);
  const entry = rows[index];
  if (!entry) return;
  if (entry.sequence === sequence || entry.id === currentId) return entry.key;
  // A filtered index may skip the question that actually owns this reply.
  if (entry.ordinal !== undefined && (entry.ordinal === total || rows[index + 1]?.ordinal === entry.ordinal + 1)) return entry.key;
}

export interface NavigationBucket {
  entry: NavigationEntry;
  start: number;
  end: number;
  nextSequence: number;
  position: number;
}

export function navigationBucketIndex(buckets: readonly NavigationBucket[], value: number, by: "sequence" | "ordinal", previous = -1) {
  const prior = buckets[previous];
  if (by === "sequence") {
    if (prior && prior.entry.sequence <= value && value < prior.nextSequence) return previous;
    const index = indexAt(buckets, value, bucket => bucket.entry.sequence);
    return index >= 0 && value < buckets[index]!.nextSequence ? index : -1;
  }
  if (prior && prior.start <= value && value <= prior.end) return previous;
  const index = indexAt(buckets, value, bucket => bucket.start);
  return index >= 0 && value <= buckets[index]!.end ? index : -1;
}

export function navigationSampleIndices(length: number, capacity: number): number[] {
  if (!length) return [];
  const count = Math.max(1, Math.min(MAX_NAVIGATION_MARKERS, Math.floor(capacity)));
  if (count === 1) return [0];
  const stride = Math.max(1, Math.ceil((length - 1) / (count - 1)));
  const indices = Array.from({ length: Math.floor((length - 1) / stride) + 1 }, (_, index) => index * stride);
  if (indices.at(-1) !== length - 1) indices.push(length - 1);
  return indices;
}

export function navigationBuckets(overview: UserOverview, capacity: number): NavigationBucket[] {
  const indices = navigationSampleIndices(overview.samples.length, capacity);
  return indices.map((sample, index) => {
    const entry = overview.samples[sample]!, nextIndex = indices[index + 1];
    const next = nextIndex === undefined ? undefined : overview.samples[nextIndex];
    return {
      entry, start: entry.ordinal, end: next ? next.ordinal - 1 : overview.total,
      nextSequence: next?.sequence ?? Infinity,
      position: (index - (indices.length - 1) / 2) * NAVIGATION_MARKER_SPACING,
    };
  });
}

// Layout replaces the whole array. Read its snapshot without proxying each tick;
// unwrap would recursively walk a plain array.
function bucketSnapshot(buckets: NavigationBucket[]) {
  return $RAW in buckets ? unwrap(buckets) : buckets;
}

export function ordinalAtPosition(y: number, top: number, height: number, total: number, rows: NavigationBucket[] = []) {
  if (total <= 1 || height <= 0) return 1;
  const buckets = bucketSnapshot(rows);
  if (buckets.length > 1) {
    const position = y - top - height / 2;
    const first = buckets[0]!;
    if (position <= first.position) return first.start;
    const index = Math.ceil((position - first.position) / NAVIGATION_MARKER_SPACING);
    if (index >= buckets.length) return total;
    const next = buckets[index]!, previous = buckets[index - 1]!;
    return previous.start + Math.round((position - previous.position) * (next.start - previous.start) / NAVIGATION_MARKER_SPACING);
  }
  return 1 + Math.round(Math.max(0, Math.min(1, (y - top) / height)) * (total - 1));
}

export function positionAtOrdinal(ordinal: number, height: number, total: number, rows: NavigationBucket[]) {
  const buckets = bucketSnapshot(rows);
  if (buckets.length > 1) {
    const index = indexAt(buckets, ordinal, bucket => bucket.start);
    if (index < 0) return height / 2 + buckets[0]!.position;
    const previous = buckets[index]!, next = buckets[index + 1];
    if (!next) return height / 2 + previous.position;
    return height / 2 + previous.position + (ordinal - previous.start) * NAVIGATION_MARKER_SPACING / (next.start - previous.start);
  }
  return total <= 1 ? height / 2 : height * Math.max(0, Math.min(1, (ordinal - 1) / (total - 1)));
}

export interface NavigationView {
  open: boolean;
  total: number | null;
  buckets: NavigationBucket[];
  currentSequence: number | null;
  previewOrdinal: number | null;
  dragging: boolean;
  loading: boolean;
  loadingDirection: "older" | "newer" | null;
  error: string;
  query: string;
  offset: number;
  matched: number | null;
  first: number | null;
  last: number | null;
  hasMore: boolean;
}
const initial = (): NavigationView => ({
  open: false, total: null, buckets: [], currentSequence: null, previewOrdinal: null,
  dragging: false, loading: false, loadingDirection: null, error: "", query: "", offset: 0, matched: null,
  first: null, last: null, hasMore: false,
});
export const [navigationView, setNavigationView] = createStore<NavigationView>(initial());
export function resetNavigationView(state: Partial<Pick<NavigationView, "open" | "query">> = {}) {
  // Replace the bucket array just like layout does; the rail tracks its identity, not its fields.
  setNavigationView({ ...initial(), ...state });
}

export interface UserNavigationActions {
  pointerDown(event: PointerEvent): void;
  pointerMove(event: PointerEvent): void;
  pointerUp(event: PointerEvent): void;
  pointerCancel(): void;
  pointerLeave(): void;
  keyDown(event: KeyboardEvent): void;
  search(value: string, committed?: boolean): void;
  choose(sequence: number): void;
  retry(): void;
}
