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
  entries: T[];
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
  replace(entries: readonly T[]) { this.clear(); this.merge(entries); }
  merge(incoming: readonly T[], direction: Direction = "newer", anchor?: number) {
    if (!incoming.length) return false;
    const additions = [...incoming].sort((a, b) => a.sequence - b.sequence);
    const merged: T[] = [];
    let left = 0, right = 0;
    while (left < this.entries.length || right < additions.length) {
      const a = this.entries[left], b = additions[right];
      if (!b || (a && a.sequence < b.sequence)) { merged.push(a); left++; }
      else if (!a || b.sequence < a.sequence) { merged.push(b); right++; }
      else { merged.push(b); left++; right++; }
    }
    const unique = merged.filter((entry, index) => index === 0 || entry.sequence !== merged[index - 1].sequence);
    const weights = unique.map(this.weigh);
    let weight = weights.reduce((total, value) => total + value, 0);
    let start = 0, end = unique.length;
    const pinned = anchor === undefined ? -1 : unique.findIndex((entry) => entry.sequence === anchor);
    // Keep a contiguous range containing the reading anchor, even when a page is larger than the budget.
    while (end - start > 1 && (end - start > this.limit || weight > this.maxWeight)) {
      if ((direction === "older" && end - 1 !== pinned) || start === pinned) weight -= weights[--end];
      else weight -= weights[start++];
    }
    this.entries = unique.slice(start, end);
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
    if (!this.values.has(key)) return undefined;
    const value = this.values.get(key)!;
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
    this.weight -= this.weights.get(key) ?? 0;
    this.values.delete(key);
    this.values.set(key, value);
    const weight = this.weigh(value);
    this.weights.set(key, weight);
    this.weight += weight;
    while (this.values.size > this.limit || (this.values.size > 1 && this.weight > this.maxWeight)) {
      const oldest = this.values.keys().next().value!;
      this.weight -= this.weights.get(oldest)!;
      this.weights.delete(oldest);
      this.values.delete(oldest);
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
