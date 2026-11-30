import { batch } from "solid-js";
import { createStore } from "solid-js/store";
import type { TimelineController } from "./controller.ts";

export const [timelineScroll, setTimelineScroll] = createStore({
  awayFromBottom: false,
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
  private away = false;

  constructor(timeline: TimelineController) {
    this.timeline = timeline;
    if (timeline.navigationEnabled) registerJumpToLatest(() => {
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

  scroll(bottom: number, following: boolean) {
    const t = this.timeline;
    const behindLive = Boolean(t.booted && t.windowReady && t.window.newest < t.live.newest);
    const viewportHeight = t.list.viewport.clientHeight;
    const showThreshold = viewportHeight > 0 ? Math.max(280, Math.min(480, Math.round(viewportHeight * 0.55))) : 360;
    const hideThreshold = Math.min(100, Math.round(showThreshold * 0.25));
    const threshold = this.away ? hideThreshold : showThreshold;
    const away = Boolean(t.session && (behindLive || (!following && bottom > threshold)));
    this.away = away;
    if (t.navigationEnabled) setTimelineScrollAway(away);
    return away;
  }

  update() {
    const t = this.timeline;
    if (!t.navigationEnabled) return;
    batch(() => {
      const away = this.scroll(t.list.distanceFromEnd, t.list.following);
      setTimelineScroll("hasItems", t.list.items.length > 0);
      if (!t.booted || t.sourcePending) return;
      if (this.ready && this.epoch === t.historyEpoch && t.live.newest > this.newest && away) {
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
    this.away = false;
    if (this.timeline.navigationEnabled) setTimelineScroll({ awayFromBottom: false, hasNewActivity: false, hasItems: false });
  }

  dispose() {
    if (this.timeline.navigationEnabled) registerJumpToLatest(null);
  }
}
