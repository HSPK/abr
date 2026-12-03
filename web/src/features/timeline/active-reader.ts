import type { Session } from "../../domain/model.ts";
import { cancelled } from "./history-validation.ts";

interface ReaderOptions {
  current(): Session | null;
  read(session: Session, signal: AbortSignal): Promise<void>;
  more(): boolean;
  pending(value: boolean): void;
  settled(): void;
  error(error: unknown): void;
}

export class ActiveReader {
  private readonly options: ReaderOptions;
  private binding: Pick<Session, "id" | "generation"> | null = null;
  private controller = new AbortController();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private due = Infinity;
  private running = false;
  private dirty = false;

  constructor(options: ReaderOptions) { this.options = options; }
  request(delay = 0, immediate = false) {
    const session = this.options.current();
    if (!session) { this.clear(); return; }
    if (session.id !== this.binding?.id || session.generation !== this.binding?.generation) {
      this.clear(); this.binding = { id: session.id, generation: session.generation };
    }
    this.dirty = true;
    this.options.pending(true);
    if (this.running) return;
    const due = performance.now() + delay;
    if (!immediate && this.due <= due) return;
    clearTimeout(this.timer);
    if (immediate) {
      this.timer = undefined;
      this.due = Infinity;
      void this.run();
      return;
    }
    this.due = due;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.due = Infinity;
      void this.run();
    }, delay);
  }
  clear() {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.due = Infinity;
    this.controller.abort();
    this.controller = new AbortController();
    this.binding = null;
    this.running = this.dirty = false;
    this.options.pending(false);
  }
  private async run() {
    const session = this.options.current();
    if (!session) { this.clear(); return; }
    if (session.id !== this.binding?.id || session.generation !== this.binding?.generation) { this.request(); return; }
    const controller = this.controller;
    this.running = true;
    this.dirty = false;
    let succeeded = false;
    try {
      await this.options.read(session, controller.signal);
      succeeded = true;
    } catch (error) {
      if (!controller.signal.aborted && !cancelled(error)) this.options.error(error);
    } finally {
      if (controller === this.controller && !controller.signal.aborted) {
        this.running = false;
        if (this.dirty || succeeded && this.options.more()) this.request();
        else this.options.pending(false);
        this.options.settled();
      }
    }
  }
}
