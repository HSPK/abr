import { setImmediate as yieldTurn } from "node:timers/promises";
import { HistorySourceError } from "../history/history-source.js";
import type { Item } from "./items.js";

export type Row = { item: Item; sequence: number; revision: number; position?: string };
export type Page = { items: Item[]; cursor: string | null; bytes: number };
export type Anchor = { cursor: string; before: number };
type Block = { start: Anchor; count: number };

// App Server pages newest first. A binary stack of cursor ranges lets an
// oldest-first collector replay arbitrarily deep scans without retaining pages.
export class CodexPages {
  private readonly blocks: Block[] = [];
  private readonly cache = new Map<string, Page>();
  private readonly pivots = new Map<string, Anchor>();
  private bytes = 0;
  private steps = 0;
  private checkpoint: string | undefined;
  private scanned = 0;
  private readonly deadline = Date.now() + 25000;

  constructor(private readonly fetch: (cursor: string) => Promise<Page>) {}

  private async load(start: Anchor) {
    const cached = this.cache.get(start.cursor);
    if (cached) return cached;
    if (Date.now() > this.deadline) throw new HistorySourceError("Codex history request timed out", 504);
    if (++this.steps % 8 === 0) await yieldTurn();
    const page = await this.fetch(start.cursor);
    this.bytes += page.bytes + start.cursor.length;
    this.cache.set(start.cursor, page);
    while (this.bytes > 1024 * 1024 || this.cache.size > 64) {
      const [cursor, oldest] = this.cache.entries().next().value!;
      this.bytes -= oldest.bytes + cursor.length;
      this.cache.delete(cursor);
    }
    return page;
  }

  private next(start: Anchor, page: Page): Anchor | undefined {
    return page.cursor ? { cursor: page.cursor, before: start.before - page.items.length } : undefined;
  }

  async descend(start: Anchor) {
    if (this.checkpoint === start.cursor) throw new HistorySourceError("Cyclic Codex cursor", 502);
    if (Number.isInteger(Math.log2(++this.scanned))) this.checkpoint = start.cursor;
    const page = await this.load(start);
    let block: Block = { start, count: 1 };
    while (this.blocks.at(-1)?.count === block.count) {
      const middle = block.start;
      block = { start: this.blocks.pop()!.start, count: block.count * 2 };
      // Keep sparse midpoint cursors, not their payloads. Eviction only costs
      // another bounded walk to the midpoint, never a gap in the result.
      if (block.count >= 8) {
        this.pivots.set(`${block.count}:${block.start.cursor}`, middle);
        if (this.pivots.size > 256) this.pivots.delete(this.pivots.keys().next().value!);
      }
    }
    this.blocks.push(block);
    return { page, next: this.next(start, page) };
  }

  private async *replay({ start, count }: Block): AsyncGenerator<Row> {
    if (count === 1) {
      const page = await this.load(start);
      for (let i = page.items.length - 1; i >= 0; i--) {
        const sequence = start.before - i - 1;
        yield { item: page.items[i]!, sequence, revision: sequence, position: start.cursor };
      }
      return;
    }
    let middle = this.pivots.get(`${count}:${start.cursor}`);
    if (!middle) {
      middle = start;
      for (let i = 0; i < count / 2; i++) {
        const next = this.next(middle, await this.load(middle));
        if (!next) throw new HistorySourceError("Codex history changed", 409, "history_changed");
        middle = next;
      }
    }
    yield* this.replay({ start: middle, count: count / 2 });
    yield* this.replay({ start, count: count / 2 });
  }

  async *ascending() {
    for (const block of this.blocks.reverse()) yield* this.replay(block);
  }
}
