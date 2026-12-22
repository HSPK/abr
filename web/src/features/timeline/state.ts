export interface Sequenced { sequence: number }
export type Direction = "older" | "newer";
export interface WeightOptions<T> { maxWeight?: number; weigh?: (value: T) => number }
export interface PackedRow { start: number; end: number; height: number; gap: number; after: number; inline: boolean }
export interface RowInsets { start: number; end: number }
export interface CursorPage { hasMore: boolean; cursor: number; highWatermark?: number }
const sizes = new WeakMap<object, number>();
export function estimatedBytes(value: unknown): number {
  if (value === null || typeof value !== "object") return 2 * String(value).length;
  if (!sizes.has(value)) sizes.set(value, 256 + 2 * JSON.stringify(value).length);
  return sizes.get(value)!;
}

export class OrderedWindow<T extends Sequenced = Sequenced> {
  limit: number;
  maxWeight: number;
  weigh: (value: T) => number;
  weight: number;
  entries: readonly T[];
  version: number;
  constructor(limit = 2000, { maxWeight = Infinity, weigh = () => 1 }: WeightOptions<T> = {}) {
    this.limit = limit;
    this.maxWeight = maxWeight;
    this.weigh = weigh;
    this.weight = 0;
    this.entries = [];
    this.version = 0;
  }
  clear() { this.entries = []; this.weight = 0; this.version++; }
  // Merge replaces the array, so a validated window can be handed back without another sort or weigh pass.
  snapshot() { return { entries: this.entries, weight: this.weight }; }
  restore(snapshot: Pick<OrderedWindow<T>, "entries" | "weight">) {
    if (snapshot.entries.length > this.limit || snapshot.weight > this.maxWeight) return this.replace(snapshot.entries);
    this.entries = snapshot.entries;
    this.weight = snapshot.weight;
    this.version++;
  }
  replace(entries: readonly T[]) { this.clear(); this.merge(entries); }
  merge(incoming: readonly T[], direction: Direction = "newer", anchor?: number) {
    if (!incoming.length) return false;
    const ordered = incoming.every((entry, index) => !index || entry.sequence > incoming[index - 1].sequence);
    const sorted = ordered ? incoming : [...incoming].sort((a, b) => a.sequence - b.sequence);
    const additions = ordered ? sorted : sorted.filter((entry, index) => !index || entry.sequence !== sorted[index - 1].sequence);
    let merged: T[], weight: number;
    if (!this.entries.length || additions[0].sequence > this.newest) {
      merged = this.entries.concat(additions);
      weight = this.weight + additions.reduce((total, entry) => total + this.weigh(entry), 0);
    } else if (additions.at(-1)!.sequence < this.oldest!) {
      merged = [...additions, ...this.entries];
      weight = this.weight + additions.reduce((total, entry) => total + this.weigh(entry), 0);
    } else {
      let left = 0, high = this.entries.length;
      while (left < high) {
        const middle = (left + high) >>> 1;
        if (this.entries[middle].sequence < additions[0].sequence) left = middle + 1;
        else high = middle;
      }
      // Replayed references need neither a new array nor another weight measurement.
      let updated: T[] | undefined;
      weight = this.weight;
      for (const entry of additions) {
        while (left < this.entries.length && this.entries[left].sequence < entry.sequence) {
          updated?.push(this.entries[left]);
          left++;
        }
        const current = this.entries[left];
        const replaces = current?.sequence === entry.sequence;
        if (current !== entry) {
          updated ??= this.entries.slice(0, left);
          weight += this.weigh(entry) - (replaces ? this.weigh(current) : 0);
        }
        updated?.push(entry);
        if (replaces) left++;
      }
      if (updated) {
        while (left < this.entries.length) updated.push(this.entries[left++]);
        merged = updated;
      } else {
        if (this.entries.length === 1 || (this.entries.length <= this.limit && weight <= this.maxWeight)) return false;
        merged = this.entries.slice();
      }
    }
    let start = 0, end = merged.length;
    // Keep a contiguous range containing the reading anchor, even when a page is larger than the budget.
    while (end - start > 1 && (end - start > this.limit || weight > this.maxWeight)) {
      if ((direction === "older" && merged[end - 1].sequence !== anchor) || merged[start].sequence === anchor) weight -= this.weigh(merged[--end]);
      else weight -= this.weigh(merged[start++]);
    }
    // Trim the private copy in place when only a small part of the window rolls off.
    if (start > end - start) merged = merged.slice(start, end);
    else {
      if (end < merged.length) merged.length = end;
      if (start) merged.splice(0, start);
    }
    this.entries = merged;
    this.weight = weight;
    this.version++;
    return true;
  }
  get oldest() { return this.entries[0]?.sequence ?? null; }
  get newest() { return this.entries.at(-1)?.sequence ?? 0; }
}

export class BoundedCache<K, V> {
  limit: number;
  maxWeight: number;
  weigh: (value: V) => number;
  weight: number;
  values: Map<K, V>;
  weights: Map<K, number>;
  constructor(limit: number, { maxWeight = Infinity, weigh = () => 1 }: WeightOptions<V> = {}) {
    this.limit = limit; this.maxWeight = maxWeight; this.weigh = weigh;
    this.weight = 0; this.values = new Map(); this.weights = new Map();
  }
  get(key: K) {
    const value = this.values.get(key)!;
    if (value === undefined && !this.values.has(key)) return undefined;
    this.values.delete(key);
    this.values.set(key, value);
    return value;
  }
  peek(key: K) { return this.values.get(key); }
  delete(key: K) {
    this.weight -= this.weights.get(key) ?? 0;
    this.weights.delete(key);
    return this.values.delete(key);
  }
  set(key: K, value: V) {
    const weight = this.weigh(value);
    this.delete(key);
    this.values.set(key, value);
    this.weights.set(key, weight);
    this.weight += weight;
    while (this.values.size > this.limit || (this.values.size > 1 && this.weight > this.maxWeight)) {
      this.delete(this.values.keys().next().value!);
    }
  }
  clear() { this.values.clear(); this.weights.clear(); this.weight = 0; }
}

export function lowerBound(values: readonly number[], target: number) {
  let low = 0, high = values.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (values[middle] < target) low = middle + 1;
    else high = middle;
  }
  return low;
}

export function updateRowOffsets(rows: readonly PackedRow[], prefix: number[], firstChanged: number) {
  for (let i = firstChanged; i < rows.length; i++) prefix[i + 1] = prefix[i] + rows[i].height;
}

export function mountedRowRange(rows: readonly PackedRow[], prefix: readonly number[], top: number, height: number, overscan: number,
  maximum: number, previous?: { first: number; last: number }) {
  const visibleFirst = Math.max(0, Math.min(rows.length - 1, lowerBound(prefix, top + 1) - 1));
  const visibleLast = Math.min(rows.length, lowerBound(prefix, top + height) + 1);
  // Spend some of the mounted overscan before moving the window, keeping a buffer in both directions.
  const reserve = Math.floor(overscan / 2);
  const start = Math.max(0, visibleFirst - reserve), end = Math.min(rows.length, visibleLast + reserve);
  if (previous && previous.first <= start && previous.last >= end &&
      rows[previous.last - 1].end - rows[previous.first].start <= maximum) return previous;
  // Shift spare rows towards travel without increasing the mounted budget or losing the reverse buffer.
  const shift = previous ? Math.max(0, overscan - reserve - 1) : 0;
  const bias = previous && previous.first > start ? -shift : previous && previous.last < end ? shift : 0;
  let first = Math.max(0, visibleFirst - overscan + bias), last = Math.min(rows.length, visibleLast + overscan + bias);
  // Trim overscan, never part of a visible wrapped row.
  while (rows[last - 1].end - rows[first].start > maximum) {
    if (first < visibleFirst) first++;
    else if (last > visibleLast) last--;
    else break;
  }
  return { first, last };
}

export function packRows<T>(items: readonly T[], availableWidth: number, inlineWidth: (item: T) => number | null,
  height: (item: T, inline: boolean) => number, gap = 6, rowGap: (item: T, previous: T | undefined) => number = () => 0,
  insets: RowInsets = { start: 0, end: 0 }, rowAfter: (item: T, next: T | undefined) => number = () => 0) {
  const rows: PackedRow[] = [];
  const prefix = [0];
  const itemRows = new Int32Array(items.length);
  const widths = new Float64Array(items.length);
  let occupied = 0;
  for (let index = 0; index < items.length; index++) {
    const requested = inlineWidth(items[index]);
    const inline = requested !== null;
    const rowWidth = inline ? Math.max(1, availableWidth - insets.start - insets.end) : availableWidth;
    const width = inline ? Math.min(rowWidth, Math.max(1, Math.ceil(requested))) : availableWidth;
    const itemHeight = Math.max(1, height(items[index], inline));
    let row = rows.at(-1);
    if (!inline || !row?.inline || occupied + gap + width > rowWidth) {
      if (row) {
        row.after = Math.max(0, rowAfter(items[row.end - 1], items[index]));
        row.height += row.after;
        prefix.push(prefix.at(-1)! + row.height);
      }
      const before = Math.max(0, rowGap(items[index], items[index - 1]));
      row = { start: index, end: index + 1, height: itemHeight + before, gap: before, after: 0, inline };
      rows.push(row);
      occupied = width;
    } else {
      row.end = index + 1;
      row.height = Math.max(row.height, itemHeight + row.gap);
      occupied += gap + width;
    }
    itemRows[index] = rows.length - 1;
    widths[index] = inline ? width : 0;
  }
  if (rows.length) {
    const row = rows.at(-1)!;
    row.after = Math.max(0, rowAfter(items[row.end - 1], undefined));
    row.height += row.after;
    prefix.push(prefix.at(-1)! + row.height);
  }
  return { rows, prefix, itemRows, widths };
}

export function pageCursor(page: CursorPage, highWatermark?: number) {
  return page.hasMore ? page.cursor : Math.max(page.cursor, highWatermark ?? page.highWatermark ?? page.cursor);
}
