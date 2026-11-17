import type { ReadingAnchor } from "./virtual-list.ts";

export class TimelinePublication {
  private depth = 0;
  private version = 0;
  private pending: { follow: boolean; anchor?: ReadingAnchor | null } | null = null;
  private render: (follow: boolean, anchor?: ReadingAnchor | null) => void;
  private settled: () => void;

  constructor(render: (follow: boolean, anchor?: ReadingAnchor | null) => void, settled: () => void = () => {}) {
    this.render = render;
    this.settled = settled;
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
      if (this.depth === 0 && this.pending) {
        const pending = this.pending;
        this.pending = null;
        this.render(pending.follow, pending.anchor);
      }
      if (this.depth === 0) this.settled();
    };
  }
  defer(follow: boolean, anchor?: ReadingAnchor | null) {
    if (!this.active) return false;
    this.pending = { follow, anchor: follow ? undefined : anchor ?? this.pending?.anchor };
    return true;
  }
  reset() { this.version++; this.depth = 0; this.pending = null; }
}
