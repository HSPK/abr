import type { ReadingAnchor } from "./virtual-list.ts";

export class TimelinePublication {
  private depth = 0;
  private version = 0;
  private pending: { follow: boolean; anchor?: ReadingAnchor | null; intent?: number } | null = null;
  private commit: (() => void) | null = null;
  private render: (follow: boolean, anchor?: ReadingAnchor | null) => void;
  private settled: () => void;
  private position?: () => { revision: number; follow: boolean; anchor: ReadingAnchor | null };

  constructor(render: (follow: boolean, anchor?: ReadingAnchor | null) => void, settled: () => void = () => {},
    position?: () => { revision: number; follow: boolean; anchor: ReadingAnchor | null }) {
    this.render = render;
    this.settled = settled;
    this.position = position;
  }
  get active() { return this.depth > 0; }
  hold() {
    const version = this.version;
    let released = false;
    this.depth++;
    return () => {
      if (released || version !== this.version) return;
      released = true;
      this.depth--;
      if (this.depth === 0 && this.commit) {
        const commit = this.commit;
        this.commit = this.pending = null;
        commit();
      } else if (this.depth === 0 && this.pending) {
        const pending = this.pending;
        this.pending = null;
        const current = this.position?.();
        const position = current && current.revision !== pending.intent ? current : pending;
        this.render(position.follow, position.anchor);
      }
      if (this.depth === 0) this.settled();
    };
  }
  defer(follow: boolean, anchor?: ReadingAnchor | null) {
    if (!this.active) return false;
    const intent = this.position?.().revision;
    this.pending = { follow, anchor: follow ? undefined : anchor ?? (intent === this.pending?.intent ? this.pending?.anchor : undefined), intent };
    return true;
  }
  deferCommit(commit: () => void) {
    if (!this.active) return false;
    this.commit = commit;
    return true;
  }
  reset() { this.version++; this.depth = 0; this.pending = this.commit = null; }
}
