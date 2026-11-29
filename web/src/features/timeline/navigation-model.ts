import { createStore, reconcile } from "solid-js/store";
import type { NavigationEntry, UserOverview, UserWindow } from "../../../../src/protocol/navigation-protocol.ts";
export type { NavigationEntry, UserOverview, UserWindow };

export const NAVIGATION_PAGE_SIZE = 48;
export const NAVIGATION_MARKER_SPACING = 12;
export const MAX_NAVIGATION_MARKERS = 48;
export interface NavigationBucket {
  entry: NavigationEntry;
  start: number;
  end: number;
  nextSequence: number;
  position: number;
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
  const samples = navigationSampleIndices(overview.samples.length, capacity).map(index => overview.samples[index]!);
  return samples.map((entry, index) => ({
    entry, start: entry.ordinal, end: (samples[index + 1]?.ordinal ?? overview.total + 1) - 1,
    nextSequence: samples[index + 1]?.sequence ?? Infinity,
    position: (index - (samples.length - 1) / 2) * NAVIGATION_MARKER_SPACING,
  }));
}

export function ordinalAtPosition(y: number, top: number, height: number, total: number, buckets: NavigationBucket[] = []) {
  if (total <= 1 || height <= 0) return 1;
  if (buckets.length > 1) {
    const position = y - top - height / 2;
    if (position <= buckets[0]!.position) return buckets[0]!.start;
    for (let index = 1; index < buckets.length; index++) {
      const next = buckets[index]!, previous = buckets[index - 1]!;
      if (position <= next.position) {
        return previous.start + Math.round((position - previous.position) * (next.start - previous.start) / NAVIGATION_MARKER_SPACING);
      }
    }
    return total;
  }
  return 1 + Math.round(Math.max(0, Math.min(1, (y - top) / height)) * (total - 1));
}

export function positionAtOrdinal(ordinal: number, height: number, total: number, buckets: NavigationBucket[]) {
  if (buckets.length > 1) {
    if (ordinal <= buckets[0]!.start) return height / 2 + buckets[0]!.position;
    for (let index = 1; index < buckets.length; index++) {
      const next = buckets[index]!, previous = buckets[index - 1]!;
      if (ordinal <= next.start) {
        return height / 2 + previous.position + (ordinal - previous.start) * NAVIGATION_MARKER_SPACING / (next.start - previous.start);
      }
    }
    return height / 2 + buckets.at(-1)!.position;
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
  setNavigationView(reconcile({ ...initial(), ...state }));
}

export interface UserNavigationActions {
  pointerDown(event: PointerEvent): void;
  pointerMove(event: PointerEvent): void;
  pointerUp(event: PointerEvent): void;
  pointerCancel(): void;
  pointerLeave(): void;
  keyDown(event: KeyboardEvent): void;
  search(value: string): void;
  choose(sequence: number): void;
  retry(): void;
}
