import { Show } from "solid-js";
import { Button, Icon } from "../../components/index.ts";
import { view } from "../../app/state.ts";
import { jumpToLatest, timelineScroll } from "./scroll-state.ts";

export function ScrollToBottom() {
  return <>
    <div class="timeline-fade-start" aria-hidden="true" style={{ transform: `scaleY(${timelineScroll.startFade})` }} />
    <div class="timeline-fade" aria-hidden="true" style={{ transform: `scaleY(${timelineScroll.fade})` }} />
    <Show when={timelineScroll.awayFromBottom && timelineScroll.hasItems}>
      <Button type="button" class="button scroll-to-bottom" aria-label="Jump to latest messages"
        data-working={view.target.statusState === "working"} data-unread={timelineScroll.hasNewActivity || undefined} onClick={jumpToLatest}>
        <Show when={timelineScroll.hasNewActivity}>
          <span class="scroll-to-bottom-dot" aria-hidden="true" />
          <span role="status">New messages</span>
        </Show>
        <Icon name="chevron" />
      </Button>
    </Show>
  </>;
}
