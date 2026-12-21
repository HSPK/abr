import { navigationPreview } from "../protocol/navigation-protocol.js";
import type { StoredEvent } from "../storage/store.js";
import type { NavigationEntry, UserOverview, UserWindow, UserWindowOptions } from "../protocol/navigation-protocol.js";
export type { NavigationEntry, UserOverview, UserWindow, UserWindowOptions } from "../protocol/navigation-protocol.js";
export const MAX_OVERVIEW_SAMPLES = 48;

export class UserNavigationCollector {
  private total = 0;
  private matched = 0;
  private stride = 1;
  private samples: NavigationEntry[] = [];
  private entries: NavigationEntry[] = [];
  private last: { stored: StoredEvent; text: string; ordinal: number } | undefined;
  private readonly query: string;
  private readonly limit: number;
  private readonly options: UserWindowOptions | undefined;

  constructor(options?: UserWindowOptions) {
    this.options = options;
    this.query = options?.q?.trim().toLocaleLowerCase() ?? "";
    this.limit = Math.min(64, Math.max(1, options?.limit ?? 48));
  }

  fork(): UserNavigationCollector {
    const copy = new UserNavigationCollector(this.options);
    copy.total = this.total; copy.matched = this.matched; copy.stride = this.stride;
    copy.samples = [...this.samples]; copy.entries = [...this.entries]; copy.last = this.last;
    return copy;
  }

  add(stored: StoredEvent, text: string) {
    const ordinal = ++this.total;
    const preview = this.query ? navigationPreview(stored.event.data, text, 200, this.query) : undefined;
    if (this.query && !preview) return;
    this.matched++;
    const selected = this.options && this.matched > this.options.offset && this.entries.length < this.limit;
    const sampled = !this.options && (ordinal - 1) % this.stride === 0;
    if (!this.options) this.last = { stored, text, ordinal };
    if (!selected && !sampled) return;
    const entry = this.entry(stored, text, ordinal, preview);
    if (selected) this.entries.push(entry);
    if (sampled) {
      this.samples.push(entry);
      if (this.samples.length > MAX_OVERVIEW_SAMPLES) {
        this.samples = this.samples.filter((_, index) => index % 2 === 0);
        this.stride *= 2;
      }
    }
  }

  private entry(stored: StoredEvent, text: string, ordinal: number, preview = navigationPreview(stored.event.data, text, 200)): NavigationEntry {
    return {
      ordinal, sequence: stored.sequence, id: stored.event.id,
      sessionId: stored.event.sessionId, generation: stored.event.generation,
      timestamp: stored.event.timestamp,
      ...preview,
    };
  }

  overview(highWatermark: number): UserOverview {
    const samples = [...this.samples];
    if (this.last && samples.at(-1)?.ordinal !== this.last.ordinal) {
      if (samples.length === MAX_OVERVIEW_SAMPLES) samples.pop();
      samples.push(this.entry(this.last.stored, this.last.text, this.last.ordinal));
    }
    return { total: this.total, highWatermark, samples };
  }

  window(highWatermark: number): UserWindow {
    const offset = this.options?.offset ?? 0;
    return {
      total: this.total, matched: this.matched, highWatermark, offset,
      hasMore: offset + this.entries.length < this.matched, entries: this.entries,
    };
  }
}
