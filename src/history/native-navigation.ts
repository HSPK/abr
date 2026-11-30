import type { FileHandle } from "node:fs/promises";
import type { Session } from "../protocol.js";
import { NativeEventMapper } from "./native-events.js";
import type { ParsedNativeRecord } from "./native-json.js";
import { NativeRangeChanged, type ReadRange, type RecordRange } from "./native-ranges.js";
import { NativePageEvent, preview } from "./event-public.js";
import { UserNavigationCollector } from "./user-navigation.js";
import type { NavigationEntry, UserOverview, UserWindow, UserWindowOptions } from "../protocol/navigation-protocol.js";

interface Position extends RecordRange { ordinal: number; digest: string }
/** Find the last indexed position at or before an ordinal or byte offset. */
function positionBefore(positions: readonly Position[], value: number, key: "ordinal" | "offset") {
  let low = 0, high = positions.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (positions[middle]![key] <= value) low = middle + 1;
    else high = middle;
  }
  return low - 1;
}

interface Index {
  epoch: string; cursor: number; total: number; stride: number; positions: Position[];
  recent: { entry: NavigationEntry; position: RecordRange; digest: string }[];
  mapper: NativeEventMapper; collector: UserNavigationCollector; work?: Promise<void>;
}
interface Window {
  epoch: string; total: number; end: number; cursor: number; ordinal: number; matched: number; position: number;
  entries: NavigationEntry[]; done: boolean; work?: Promise<void>;
}
interface Context { session: Session; epoch: string; end: number; file: FileHandle }
interface Options {
  secrets: readonly string[];
  range(file: FileHandle, start: number, end: number): Promise<ReadRange>;
  decode(file: FileHandle, range: RecordRange): Promise<{ parsed: ParsedNativeRecord | undefined; digest: string }>;
  scan(file: FileHandle, start: number, end: number, visit: (parsed: ParsedNativeRecord, range: RecordRange, digest: string) => void): Promise<number>;
  remember(context: Context, range: RecordRange, digest: string, event: NonNullable<ReturnType<NativeEventMapper["map"]>>): void;
}

/** Incremental, bounded memory-only navigation metadata, with no disk cache. */
export class NativeNavigationReader {
  private readonly indexes = new Map<string, Index>();
  private readonly windows = new Map<string, Window>();
  constructor(private readonly options: Options) {}
  clear() { this.indexes.clear(); this.windows.clear(); }
  verify(sessionId: string, epoch: string, range: RecordRange, digest: string) {
    const index = this.indexes.get(sessionId);
    if (!index || index.epoch !== epoch) return;
    const recent = index.recent.find(item => item.position.offset === range.offset);
    if (recent && (recent.position.length !== range.length || recent.digest !== digest)) throw new NativeRangeChanged("Indexed user message changed");
    const position = index.positions[positionBefore(index.positions, range.offset, "offset")];
    if (position?.offset === range.offset && (position.length !== range.length || position.digest !== digest)) throw new NativeRangeChanged("Indexed user message changed");
  }
  private async index(context: Context) {
    const key = context.session.id;
    let index = this.indexes.get(key);
    if (!index || index.epoch !== context.epoch) {
      index = { epoch: context.epoch, cursor: 0, total: 0, stride: 1, positions: [], recent: [],
        mapper: new NativeEventMapper(key, `native:${context.epoch}`, this.options.secrets), collector: new UserNavigationCollector() };
      this.indexes.set(key, index);
      while (this.indexes.size > 4) this.indexes.delete(this.indexes.keys().next().value!);
    }
    this.indexes.delete(key); this.indexes.set(key, index);
    const target = index;
    if (!target.work && target.cursor < context.end) {
      target.work = (async () => {
        const deadline = performance.now() + 150, byteLimit = target.cursor + 32 * 1024 * 1024;
        for (let batch = 0; batch < 4 && target.cursor < context.end; batch++) {
          // A failed batch must not partially advance the ordinals or mapper state.
          const next = { ...target, mapper: target.mapper.fork(), collector: target.collector.fork(),
            positions: [...target.positions], recent: [...target.recent] };
          const cursor = await this.options.scan(context.file, target.cursor, context.end, (parsed, position, digest) => {
            const event = next.mapper.map(parsed.event, parsed.message, "navigation");
            if (!event || event.type !== "user.message") return;
            const projection = new NativePageEvent(event);
            if (!projection.isUserIndex) return;
            next.total++;
            next.collector.add({ sequence: position.offset + 1, event }, projection.publicText);
            next.recent.push({ position, digest, entry: {
              ordinal: next.total, sequence: position.offset + 1, id: event.id, sessionId: event.sessionId,
              generation: event.generation, timestamp: event.timestamp, preview: preview(projection.publicText, 200),
            } });
            if (next.recent.length > 64) next.recent.shift();
            if ((next.total - 1) % next.stride === 0) next.positions.push({ ...position, ordinal: next.total, digest });
            if (next.positions.length > 16384) {
              next.positions = next.positions.filter((_, offset) => offset % 2 === 0);
              next.stride *= 2;
            }
          });
          if (cursor <= target.cursor || cursor > context.end) throw new NativeRangeChanged("Native navigation cursor did not advance");
          Object.assign(target, { cursor, total: next.total, stride: next.stride, positions: next.positions,
            recent: next.recent, mapper: next.mapper, collector: next.collector });
          if (cursor >= byteLimit || performance.now() >= deadline) break;
        }
      })().finally(() => { delete target.work; });
    }
    await target.work;
    return target;
  }
  async overview(context: Context): Promise<UserOverview> {
    const index = await this.index(context);
    if (index.cursor > context.end) return { total: 0, highWatermark: context.end, samples: [], complete: false, scannedThrough: context.end };
    return { ...index.collector.overview(context.end), complete: index.cursor >= context.end, scannedThrough: index.cursor };
  }
  async window(context: Context, options: UserWindowOptions): Promise<UserWindow> {
    const index = await this.index(context);
    if (index.cursor !== context.end) return {
      total: index.cursor > context.end ? 0 : index.total, matched: 0, highWatermark: context.end, offset: options.offset,
      hasMore: false, entries: [], complete: false, scannedThrough: Math.min(index.cursor, context.end),
    };
    const limit = Math.min(64, options.limit ?? 48);
    const query = options.q?.trim().toLocaleLowerCase() ?? "";
    if (!query && options.offset >= index.total - index.recent.length && options.offset <= index.total) {
      const entries = index.recent.slice(options.offset - (index.total - index.recent.length),
        options.offset - (index.total - index.recent.length) + limit).map(item => ({ ...item.entry }));
      return { total: index.total, matched: index.total, highWatermark: context.end, offset: options.offset,
        hasMore: options.offset + entries.length < index.total, entries, complete: true, scannedThrough: context.end };
    }
    const key = JSON.stringify([context.session.id, options]);
    let window = this.windows.get(key);
    if (!window || window.epoch !== context.epoch || window.done && window.total !== index.total) {
      const position = query ? 0 : Math.max(0, positionBefore(index.positions, options.offset + 1, "ordinal"));
      const start = query ? undefined : index.positions[position];
      window = { epoch: context.epoch, total: index.total, end: context.end, cursor: start?.offset ?? 0,
        ordinal: start ? start.ordinal - 1 : 0, matched: query ? 0 : start ? start.ordinal - 1 : 0,
        position, entries: [], done: false };
      this.windows.set(key, window);
      while (this.windows.size > 8) this.windows.delete(this.windows.keys().next().value!);
    }
    const target = window;
    if (!target.done && !target.work) {
      target.work = (async () => {
        const mapper = new NativeEventMapper(context.session.id, `native:${context.epoch}`, this.options.secrets);
        const include = (event: NonNullable<ReturnType<NativeEventMapper["map"]>>, position: RecordRange, digest: string) => {
          const projection = new NativePageEvent(event);
          if (!projection.isUserIndex) return;
          target.ordinal++;
          const match = query ? projection.publicText.toLocaleLowerCase().indexOf(query) : 0;
          if (match < 0) return;
          target.matched++;
          if (target.matched > options.offset && target.entries.length < limit) {
            this.options.remember(context, position, digest, event);
            target.entries.push({
              ordinal: target.ordinal, sequence: position.offset + 1, id: event.id, sessionId: event.sessionId, generation: event.generation,
              timestamp: event.timestamp, preview: preview(projection.publicText.slice(Math.max(0, match - 60)), 200),
            });
          }
        };
        if (index.stride === 1) {
          let bytes = 0;
          while (target.position < index.positions.length && bytes < 8 * 1024 * 1024) {
            // Sparse positions need independent preads, not the intervening tool bodies. Only
            // overlap small records (at most one 64 KiB block in flight); stream large ones alone.
            const batch: Position[] = [];
            let batchBytes = 0;
            const count = query ? 4 : Math.min(4, limit - target.entries.length);
            for (let n = 0; n < count; n++) {
              const position = index.positions[target.position + n];
              if (!position || position.offset >= target.end || n && (batchBytes + position.length > 65536 ||
                  bytes + batchBytes + position.length > 8 * 1024 * 1024)) break;
              batch.push(position); batchBytes += position.length;
            }
            if (!batch.length) break;
            const results = await Promise.allSettled(batch.map(position => this.options.decode(context.file, position)));
            // Drain every read before releasing the file handle, then publish in ordinal order.
            for (const [n, result] of results.entries()) {
              if (result.status === "rejected") throw result.reason;
              const position = batch[n]!, { parsed, digest } = result.value;
              if (digest !== position.digest) throw new NativeRangeChanged("Indexed user message changed");
              const event = parsed ? mapper.map(parsed.event, parsed.message) : undefined;
              if (!event) throw new NativeRangeChanged("Indexed user message is unavailable");
              include(event, position, digest);
              target.position++; target.cursor = position.offset + position.length + 1;
            }
            bytes += batchBytes;
            if (!query && target.entries.length >= limit) break;
          }
          target.done = target.position >= index.positions.length ||
            (index.positions[target.position]?.offset ?? target.end) >= target.end ||
            !query && target.entries.length >= limit;
        } else {
          const range = await this.options.range(context.file, target.cursor, target.end);
          for (const position of range.records) {
            const { parsed, digest } = await this.options.decode(context.file, position);
            const event = parsed ? mapper.map(parsed.event, parsed.message) : undefined;
            if (event) include(event, position, digest);
            target.cursor = position.offset + position.length + 1;
            if (!query && target.entries.length >= limit) break;
          }
          target.done = target.cursor >= target.end || !query && target.entries.length >= limit;
        }
        if (target.done && !query) target.matched = target.total;
      })().finally(() => { delete target.work; });
    }
    await target.work;
    return {
      total: target.total, matched: target.done ? target.matched : 0, highWatermark: target.end, offset: options.offset,
      hasMore: target.done && options.offset + target.entries.length < target.matched,
      entries: target.done ? target.entries : [], complete: target.done, scannedThrough: target.cursor,
    };
  }
}
