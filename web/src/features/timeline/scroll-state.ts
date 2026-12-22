import { batch } from "solid-js";
import { createStore } from "solid-js/store";
import type { TimelineController } from "./controller.ts";
import type { ScrollPosition } from "./virtual-list.ts";

function edgeFade(distance: number, range: number) {
  // VirtualList tolerates a pixel of rounding when restoring a scroll anchor.
  return distance <= 1 ? 0 : Math.min(1, distance / range);
}

export const [timelineScroll, setTimelineScroll] = createStore({
  linkedSequence: null as number | null,
  awayFromBottom: false,
  startFade: 0,
  fade: 0,
  hasNewActivity: false,
  hasItems: false,
});
let jumpHandler: (() => void) | null = null;

export function registerJumpToLatest(handler: (() => void) | null) { jumpHandler = handler; }
export function jumpToLatest() { jumpHandler?.(); }
export function setTimelineScrollAway(away: boolean) {
  batch(() => {
    setTimelineScroll("awayFromBottom", away);
    if (!away) setTimelineScroll("hasNewActivity", false);
  });
}

export class TimelineScrollState {
  private readonly timeline: TimelineController;
  private epoch: string | null = null;
  private newest = 0;
  private ready = false;
  private pendingFade: { startFade: number; fade: number } | null = null;

  constructor(timeline: TimelineController) {
    this.timeline = timeline;
    registerJumpToLatest(() => {
      if (!timeline.session) return;
      timeline.pendingJump = null;
      timeline.hidePreview();
      timeline.setIndexOpen(false);
      timeline.activate(null);
      // Use the same bounded live-window handoff as End and outgoing messages.
      timeline.showOutgoing();
      timeline.stateChanged();
      timeline.ui.events.focus({ preventScroll: true });
    });
  }

  updateFade(position?: ScrollPosition) {
    const list = this.timeline.list;
    const startFade = list.items.length ? edgeFade(position?.top ?? list.scrollTop, 12) : 0;
    const fade = list.items.length ? edgeFade(position?.bottom ?? list.distanceFromEnd, 72) : 0;
    if (this.pendingFade) {
      this.pendingFade.startFade = startFade;
      this.pendingFade.fade = fade;
      return;
    }
    if (startFade === timelineScroll.startFade && fade === timelineScroll.fade) return;
    // Finish synchronous anchor measurements before Solid writes the edge transforms.
    const pending = this.pendingFade = { startFade, fade };
    queueMicrotask(() => {
      if (this.pendingFade !== pending) return;
      this.pendingFade = null;
      setTimelineScroll(pending);
    });
  }

  scroll(following: boolean, bottom?: number) {
    const t = this.timeline;
    const behindLive = Boolean(t.booted && t.windowReady && t.window.newest < t.live.newest);
    const wasAway = timelineScroll.awayFromBottom;
    const away = Boolean(t.session && (behindLive ||
      !following && (bottom ?? t.list.distanceFromEnd) > t.list.nearEndDistance * (wasAway ? 1 : 2)));
    if (away !== wasAway) setTimelineScrollAway(away);
    return away;
  }

  update() {
    const t = this.timeline;
    batch(() => {
      const away = this.scroll(t.list.following);
      const hasItems = t.list.items.length > 0;
      if (timelineScroll.hasItems !== hasItems) setTimelineScroll("hasItems", hasItems);
      if (!t.booted || t.sourcePending) return;
      const newest = t.live.newest;
      if (away && this.ready && this.epoch === t.historyEpoch && newest > this.newest && !timelineScroll.hasNewActivity) {
        setTimelineScroll("hasNewActivity", true);
      }
      this.epoch = t.historyEpoch;
      this.newest = newest;
      this.ready = true;
    });
  }

  reset() {
    this.pendingFade = null;
    this.epoch = null;
    this.newest = 0;
    this.ready = false;
    setTimelineScroll({ linkedSequence: null, awayFromBottom: false, startFade: 0, fade: 0, hasNewActivity: false, hasItems: false });
  }

  dispose() {
    this.pendingFade = null;
    registerJumpToLatest(null);
  }
}
