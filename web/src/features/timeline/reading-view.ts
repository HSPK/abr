import type { TimelineController } from "./controller.ts";
import type { TimelinePage } from "./types.ts";
import type { ReadingAnchor } from "./virtual-list.ts";
import { USER_MESSAGE_GAP, type TimelineEntry } from "../../domain/model.ts";
import { sequenceIndex } from "./reading-window.ts";
import { pageCursor } from "./state.ts";

export const HISTORY_PAGE = 500;
export const JUMP_PAGE = 80;

export function messageJumpAnchor({ event }: TimelineEntry, page: TimelinePage): ReadingAnchor {
  return { key: `event:${event.id}`, offset: event.type === "user.message" ? -USER_MESSAGE_GAP : 0,
    alignStart: true, clampToEnd: !page.hasMore };
}

export interface SavedReading {
  epoch: string;
  sequence: number;
  key: string;
  offset: number;
  inset?: number;
  eventId?: string;
}
export interface ReadingPosition {
  revision: number;
  follow: boolean;
  anchor: ReadingAnchor | null;
  eventId?: string;
  sequence?: number;
  epoch: string | null;
  selectedId?: string;
}

export class ReadingView {
  private readonly timeline: TimelineController;
  private desired: ReadingPosition | null = null;
  private staged: (() => void) | null = null;
  revision = 0;
  constructor(timeline: TimelineController) { this.timeline = timeline; }
  get restoring() { return this.desired !== null; }
  get pending() { return this.staged !== null; }
  changed() { this.revision++; this.desired = null; }
  cancelPublication() { this.staged = null; }
  publish(commit: () => void, { version, revision, automatic = true, superseded = () => {} }:
    { version: number; revision: number; automatic?: boolean; superseded?: () => void }) {
    const t = this.timeline;
    const apply = () => {
      if (!t.active(version)) return;
      if (revision !== this.revision) { superseded(); return; }
      if (automatic && t.visible && t.list.interacting) { this.staged = apply; return; }
      this.staged = null;
      commit();
    };
    if (!t.publication.deferCommit(apply)) apply();
  }
  flush() {
    if (!this.staged || this.timeline.list.interacting || this.timeline.publication.active) return;
    const apply = this.staged;
    this.staged = null;
    apply();
  }
  restore(saved: SavedReading) {
    this.changed();
    this.desired = { revision: this.revision, follow: false, anchor: {
      key: saved.key, offset: saved.offset, ...(saved.inset === undefined ? {} : { inset: saved.inset }),
    }, eventId: saved.eventId ?? (saved.key.startsWith("event:") ? saved.key.slice(6) : undefined),
    sequence: saved.sequence, epoch: saved.epoch };
    this.timeline.mainTail = false;
  }
  navigate(sequence: number, eventId?: string) {
    this.read();
    this.desired = { revision: this.revision, follow: false, epoch: this.timeline.historyEpoch,
      sequence, eventId, selectedId: eventId, anchor: null };
  }
  follow() { this.changed(); this.timeline.mainTail = true; }
  read() { this.changed(); this.timeline.mainTail = false; }
  capture(): ReadingPosition {
    const t = this.timeline;
    if (this.desired) return this.desired;
    const anchor = t.savedView?.anchor ?? t.list.anchor();
    const index = anchor ? t.list.positions.get(anchor.key) : undefined;
    const item = index === undefined ? undefined : t.list.items[index];
    const native = item?.localCommandId ? undefined : item;
    const eventId = native ? native.event.id
      : anchor?.key.startsWith("event:") ? anchor.key.slice(6) : undefined;
    const entries = t.window.entries;
    let sequence = native?.sequence;
    if (eventId && (sequence === undefined || entries[sequenceIndex(entries, sequence)]?.event.id !== eventId)) {
      sequence = entries.find(entry => entry.event.id === eventId)?.sequence ?? sequence;
    }
    return {
      revision: this.revision, follow: t.savedView?.follow ?? (t.mainTail && t.list.following),
      anchor, epoch: t.historyEpoch, eventId, sequence,
      selectedId: t.activeSequence === null ? undefined : entries[sequenceIndex(entries, t.activeSequence)]?.event.id,
    };
  }
  commit(page: TimelinePage, { follow, tail = follow, anchor, anchorSequence, activeSequence = null }:
    { follow: boolean; tail?: boolean; anchor?: ReadingAnchor | null; anchorSequence?: number; activeSequence?: number | null }) {
    const t = this.timeline;
    this.desired = null;
    const eventId = !follow && anchorSequence === undefined && anchor?.key.startsWith("event:") ? anchor.key.slice(6) : undefined;
    const sequence = anchorSequence ?? (eventId ? page.events.find(entry => entry.event.id === eventId)?.sequence : activeSequence ?? undefined);
    t.window.clear();
    t.window.merge(page.events, "newer", follow ? undefined : sequence);
    t.windowReady = true;
    t.hasEarlier = page.hasEarlier || page.oldestCursor !== null && t.window.oldest !== null && t.window.oldest > page.oldestCursor;
    t.historyBefore = page.scanBefore === undefined || t.window.oldest !== page.oldestCursor
      ? null : { oldest: t.window.oldest, cursor: page.scanBefore };
    t.historyAfter = { newest: t.window.newest,
      cursor: t.window.newest === page.events.at(-1)?.sequence || !page.events.length ? pageCursor(page) : t.window.newest };
    t.activeSequence = activeSequence;
    t.mainTail = tail;
    t.loading = false;
    if (t.savedView) t.savedView = { ...t.savedView, follow: tail, anchor: anchor ?? null };
    t.paint(follow, anchor);
  }
}
