import { projectTimeline, type AgentDirectory, type TimelineEntry, type TimelineItem } from "../../domain/model.ts";
import type { ReadingAnchor } from "./virtual-list.ts";

interface ProjectionOptions {
  mergeConnectionGenerations: boolean;
  sessionIdle: boolean;
  agents?: AgentDirectory;
}

export class TimelinePublication {
  private projection?: ProjectionOptions & {
    entries: readonly TimelineEntry[];
    agentVersion?: number;
    agentCount?: number;
    items: readonly TimelineItem[];
  };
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
  project(entries: readonly TimelineEntry[], options: ProjectionOptions, agentsOnly = false) {
    // Tool overlays can rebuild the array without changing any of its immutable entries.
    const prior = this.projection, { mergeConnectionGenerations, sessionIdle, agents } = options;
    if (prior && prior.mergeConnectionGenerations === mergeConnectionGenerations &&
        prior.sessionIdle === sessionIdle && prior.agents === agents && prior.agentVersion === agents?.version &&
        prior.agentCount === agents?.records.size &&
        (prior.entries === entries || prior.entries.length === entries.length && entries.every((entry, i) => entry === prior.entries[i])) &&
        // An empty, unversioned directory saw no agent rows during projection.
        // Otherwise replay observations to preserve record recency and sequence guards.
        (!agents || prior.agentCount === 0 && prior.agentVersion === 0 ||
          !agents.observe(entries, mergeConnectionGenerations))) return prior.items;
    // The hidden panel only needs projected launch tools, which require a lifecycle row.
    // Still observe child activity, and never cache an incomplete projection for the visible list.
    if (agentsOnly && !entries.some(({ event }) =>
      event.type.startsWith("subagent.") && (event.data.toolCallId || agents?.launchIds.size))) {
      agents?.observe(entries, mergeConnectionGenerations);
      this.projection = undefined;
      return [];
    }
    const items = projectTimeline(entries, options);
    this.projection = { ...options, entries, agentVersion: agents?.version, agentCount: agents?.records.size, items };
    return items;
  }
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
  reset() { this.version++; this.depth = 0; this.pending = this.commit = null; this.projection = undefined; }
}
