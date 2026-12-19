import { batch } from "solid-js";
import { createStore } from "solid-js/store";
import type { TimelineController } from "./controller.ts";

export const [timelineScroll, setTimelineScroll] = createStore({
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

  updateFade() {
    // Grow with the last line as it moves through the tail inset, before the jump button appears.
    const list = this.timeline.list;
    const startFade = list.items.length ? Math.min(1, Math.max(0, list.scrollTop) / 12) : 0;
    if (startFade !== timelineScroll.startFade) setTimelineScroll("startFade", startFade);
    const fade = list.items.length ? Math.min(1, Math.max(0, list.distanceFromEnd) / Math.max(1, list.endPadding)) : 0;
    if (fade !== timelineScroll.fade) setTimelineScroll("fade", fade);
  }

  scroll(following: boolean) {
    const t = this.timeline;
    const behindLive = Boolean(t.booted && t.windowReady && t.window.newest < t.live.newest);
    const distance = t.list.nearEndDistance * (timelineScroll.awayFromBottom ? 1 : 2);
    const away = Boolean(t.session && (behindLive || !following && t.list.distanceFromEnd > distance));
    if (t.navigationEnabled) setTimelineScrollAway(away);
    return away;
  }

  update() {
    const t = this.timeline;
    if (!t.navigationEnabled) return;
    batch(() => {
      const away = this.scroll(t.list.following);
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
    if (this.timeline.navigationEnabled) setTimelineScroll({ awayFromBottom: false, startFade: 0, fade: 0, hasNewActivity: false, hasItems: false });
  }

  dispose() {
    if (this.timeline.navigationEnabled) registerJumpToLatest(null);
  }
}
