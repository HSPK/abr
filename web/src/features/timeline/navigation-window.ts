import { NAVIGATION_PAGE_SIZE, type NavigationEntry, type UserWindow } from "./navigation-model.ts";
import type { TimelineController } from "./controller.ts";
import type { UserMessageItem } from "../../domain/model.ts";

export const MAX_NAVIGATION_ENTRIES = NAVIGATION_PAGE_SIZE * 6;
export type WindowMerge = "older" | "newer" | "refresh";
type NavigationWindow = UserWindow & { historyEpoch?: string };

// Merging adjacent pages preserves the immutable entries in the overlapping window.
const items = new WeakMap<NavigationEntry, UserMessageItem>();
export function navigationItem(entry: NavigationEntry): UserMessageItem {
  let item = items.get(entry);
  if (!item) {
    item = { ...entry, key: `user:${entry.id}`, revision: JSON.stringify([entry.id, entry.ordinal, entry.preview, entry.imageIndices]) };
    items.set(entry, item);
  }
  return item;
}

export function validateNavigationEntries(timeline: TimelineController, entries: NavigationEntry[], total: number, highWatermark: number, epoch: string) {
  if (epoch !== timeline.historyEpoch) throw Object.assign(new Error("Native history changed"), { code: "history_changed" });
  let ordinal = 0, sequence = 0;
  for (const entry of entries) {
    if (entry.sessionId !== timeline.session?.id || entry.ordinal <= ordinal || entry.ordinal > total ||
        entry.sequence <= sequence || entry.sequence > highWatermark) throw new Error("Invalid message navigation response");
    ordinal = entry.ordinal; sequence = entry.sequence;
  }
}

// The rail and global search read the same bounded pages. Never reuse a partial scan or an older user index.
export class NavigationPages {
  private readonly pages = new Map<number | string, UserWindow>();
  private source?: { id: string; generation: string; epoch: string };
  private readonly timeline: TimelineController;
  constructor(timeline: TimelineController) { this.timeline = timeline; }
  private active() {
    const { session, historyEpoch, sourcePending, sourceUnavailable } = this.timeline;
    if (!session || !historyEpoch || sourcePending || sourceUnavailable) return false;
    const { id, generation } = session;
    if (!this.source || this.source.id !== id || this.source.generation !== generation || this.source.epoch !== historyEpoch) {
      this.pages.clear();
      this.source = { id, generation, epoch: historyEpoch };
    }
    return true;
  }
  private key(offset: number, q: string) {
    if (!q) return offset;
    // The daemon uses its own locale. Fold only locale-independent ASCII queries.
    const term = /^[\x20-\x7e]+$/.test(q) && !q.includes("I") ? q.toLowerCase() : q;
    return `${offset}:${term}`;
  }
  clear() { this.pages.clear(); this.source = undefined; }
  *values() {
    if (!this.active()) return;
    for (const page of this.pages.values()) {
      if (page.highWatermark >= this.timeline.latestUserSequence) yield page;
    }
  }
  get(offset: number, q: string) {
    if (!this.active()) return;
    let key = this.key(offset, q), page = this.pages.get(key);
    // A longer literal cannot match after a complete miss. Only infer from prefixes
    // unchanged by locale-sensitive lowercasing; previews themselves are truncated.
    if (!page && !offset && q) {
      for (const [candidate, previous] of this.pages) {
        if (previous.matched || previous.entries.length || typeof candidate !== "string" ||
            !candidate.startsWith("0:") || previous.highWatermark < this.timeline.latestUserSequence) continue;
        const prefix = candidate.slice(2);
        if (q.startsWith(prefix) && /^[a-z0-9 ._/\p{Script=Han}-]+$/u.test(prefix)) {
          key = candidate;
          page = previous;
          break;
        }
      }
    }
    if (!page || page.highWatermark < this.timeline.latestUserSequence) return;
    this.pages.delete(key);
    this.pages.set(key, page);
    return page;
  }
  store(page: NavigationWindow, q = "") {
    if (page.entries.length > NAVIGATION_PAGE_SIZE || page.historyEpoch !== undefined && page.historyEpoch !== this.timeline.historyEpoch ||
        page.entries.some(entry => entry.sessionId !== this.timeline.session?.id)) return;
    this.remember(page, q);
  }
  private remember(page: UserWindow, q: string) {
    if (!this.active() || page.complete === false || page.highWatermark < this.timeline.latestUserSequence) return;
    const key = this.key(page.offset, q);
    const cached = this.pages.get(key);
    if (cached && cached.highWatermark > page.highWatermark) return;
    this.pages.delete(key);
    this.pages.set(key, page);
    while (this.pages.size > 8) this.pages.delete(this.pages.keys().next().value!);
  }
  accept(page: UserWindow & { historyEpoch: string }, offset: number, q: string) {
    validateNavigationEntries(this.timeline, page.entries, page.total, page.highWatermark, page.historyEpoch);
    if (page.complete === false) return;
    if (page.offset !== offset || page.entries.length > NAVIGATION_PAGE_SIZE || page.matched > page.total ||
        page.hasMore !== (page.offset + page.entries.length < page.matched)) throw new Error("Invalid message range");
    this.remember(page, q);
  }
}

export function mergeNavigationWindow(current: NavigationWindow, incoming: NavigationWindow, mode: WindowMerge, anchorId?: string): NavigationWindow {
  if (current.historyEpoch !== undefined && incoming.historyEpoch !== undefined && current.historyEpoch !== incoming.historyEpoch) {
    throw Object.assign(new Error("Native history changed"), { code: "history_changed" });
  }
  const currentEnd = current.offset + current.entries.length, incomingEnd = incoming.offset + incoming.entries.length;
  if (current.entries.length && (incoming.offset > currentEnd || incomingEnd < current.offset)) {
    throw new Error("Noncontiguous message navigation window");
  }
  const start = current.entries.length ? Math.min(current.offset, incoming.offset) : incoming.offset;
  let entries: NavigationEntry[];
  if (!current.entries.length || incoming.offset === currentEnd) entries = current.entries.concat(incoming.entries);
  else if (incomingEnd === current.offset) entries = incoming.entries.concat(current.entries);
  else {
    for (let position = Math.max(current.offset, incoming.offset); position < Math.min(currentEnd, incomingEnd); position++) {
      const previous = current.entries[position - current.offset], next = incoming.entries[position - incoming.offset];
      if (!previous || !next || previous.id !== next.id || previous.sequence !== next.sequence || previous.ordinal !== next.ordinal ||
          previous.sessionId !== next.sessionId || previous.generation !== next.generation) {
        throw new Error("Message navigation order changed");
      }
    }
    const prefixEnd = Math.max(0, incoming.offset - current.offset), suffixStart = incomingEnd - current.offset;
    entries = incoming.entries.length <= NAVIGATION_PAGE_SIZE && typeof current.entries.toSpliced === "function"
      ? current.entries.toSpliced(prefixEnd, suffixStart - prefixEnd, ...incoming.entries)
      : current.entries.slice(0, prefixEnd).concat(incoming.entries, current.entries.slice(suffixStart));
  }
  // Validate the full range, including entries about to be dropped on the opposite edge.
  const ids = new Set<string>();
  let anchor = -1;
  let last: NavigationEntry | undefined;
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    if (!entry) throw new Error("Missing message navigation entry");
    if (last && (entry.sessionId !== last.sessionId || entry.ordinal <= last.ordinal || entry.sequence <= last.sequence)) {
      throw new Error("Message navigation order changed");
    }
    ids.add(entry.id);
    if (entry.id === anchorId) anchor = index;
    last = entry;
  }
  if (ids.size !== entries.length) throw new Error("Message navigation order changed");
  let drop = mode === "newer" ? Math.max(0, entries.length - MAX_NAVIGATION_ENTRIES) : 0;
  if (anchor >= 0 && entries.length > MAX_NAVIGATION_ENTRIES) {
    const minimum = Math.max(0, Math.min(entries.length, anchor + 8) - MAX_NAVIGATION_ENTRIES);
    drop = Math.max(minimum, Math.min(drop, anchor));
  }
  const retained = entries.length <= MAX_NAVIGATION_ENTRIES ? entries : entries.slice(drop, drop + MAX_NAVIGATION_ENTRIES);
  const matched = Math.max(current.matched, incoming.matched), offset = start + drop;
  const result: NavigationWindow = { entries: retained, offset, matched, total: Math.max(current.total, incoming.total),
    highWatermark: Math.max(current.highWatermark, incoming.highWatermark), hasMore: offset + retained.length < matched };
  const epoch = current.historyEpoch ?? incoming.historyEpoch;
  if (epoch !== undefined) result.historyEpoch = epoch;
  if (current.complete !== undefined || incoming.complete !== undefined) result.complete = current.complete !== false && incoming.complete !== false;
  if (current.scannedThrough !== undefined || incoming.scannedThrough !== undefined) {
    result.scannedThrough = Math.max(current.scannedThrough ?? 0, incoming.scannedThrough ?? 0);
  }
  return result;
}
