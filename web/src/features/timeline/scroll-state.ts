import { batch } from "solid-js";
import { createStore } from "solid-js/store";
import type { TimelineController } from "./controller.ts";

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

  updateFade() {
    const list = this.timeline.list;
    const startFade = list.items.length ? edgeFade(list.scrollTop, 12) : 0;
    const fade = list.items.length ? edgeFade(list.distanceFromEnd, 72) : 0;
    if (startFade !== timelineScroll.startFade) setTimelineScroll("startFade", startFade);
    if (fade !== timelineScroll.fade) setTimelineScroll("fade", fade);
  }

  scroll(following: boolean) {
    const t = this.timeline;
    const behindLive = Boolean(t.booted && t.windowReady && t.window.newest < t.live.newest);
    const wasAway = timelineScroll.awayFromBottom;
    const away = Boolean(t.session && (behindLive ||
      !following && t.list.distanceFromEnd > t.list.nearEndDistance * (wasAway ? 1 : 2)));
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
      if (this.ready && this.epoch === t.historyEpoch && t.live.newest > this.newest && away && !timelineScroll.hasNewActivity) {
        setTimelineScroll("hasNewActivity", true);
      }
      this.epoch = t.historyEpoch;
      this.newest = t.live.newest;
      this.ready = true;
    });
  }

  reset() {
    this.epoch = null;
    this.newest = 0;
    this.ready = false;
    setTimelineScroll({ linkedSequence: null, awayFromBottom: false, startFade: 0, fade: 0, hasNewActivity: false, hasItems: false });
  }

  dispose() {
    registerJumpToLatest(null);
  }
}
