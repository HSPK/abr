import { createStore, reconcile } from "solid-js/store";
import type { NavigationEntry, UserOverview, UserWindow } from "../../../../src/navigation-protocol.ts";
export type { NavigationEntry, UserOverview, UserWindow };

export const NAVIGATION_PAGE_SIZE = 48;
export interface NavigationBucket {
  entry: NavigationEntry;
  start: number;
  end: number;
  nextSequence: number;
  position: number;
}

export function navigationBuckets(overview: UserOverview, capacity: number): NavigationBucket[] {
  const count = Math.max(2, Math.min(48, Math.floor(capacity)));
  const source = overview.samples;
  const samples = source.length <= count ? source : Array.from({ length: count }, (_, index) =>
    source[Math.floor(index * (source.length - 1) / (count - 1))]!);
  return samples.map((entry, index) => ({
    entry, start: entry.ordinal, end: (samples[index + 1]?.ordinal ?? overview.total + 1) - 1,
    nextSequence: samples[index + 1]?.sequence ?? Infinity,
    position: overview.total <= 1 ? 50 : (entry.ordinal - 1) * 100 / (overview.total - 1),
  }));
}

export function ordinalAtPosition(y: number, top: number, height: number, total: number) {
  if (total <= 1 || height <= 0) return 1;
  return 1 + Math.round(Math.max(0, Math.min(1, (y - top) / height)) * (total - 1));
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
export function resetNavigationView() { setNavigationView(reconcile(initial())); }

export interface UserNavigationActions {
  pointerDown(event: PointerEvent): void;
  pointerMove(event: PointerEvent): void;
  pointerUp(event: PointerEvent): void;
  pointerCancel(): void;
  pointerLeave(): void;
  keyDown(event: KeyboardEvent): void;
  search(value: string): void;
  retry(): void;
}
