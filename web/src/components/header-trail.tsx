import type { JSX } from "solid-js";

export function HeaderTrail(props: { class: string; children: JSX.Element }) {
  function wheel(event: WheelEvent & { currentTarget: HTMLDivElement }) {
    const trail = event.currentTarget;
    if (event.defaultPrevented || event.ctrlKey || event.shiftKey || event.deltaX || !event.deltaY ||
      trail.scrollWidth <= trail.clientWidth) return;
    const unit = event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? trail.clientWidth :
      event.deltaMode === WheelEvent.DOM_DELTA_LINE ? parseFloat(getComputedStyle(trail).lineHeight) : 1;
    trail.scrollLeft += event.deltaY * unit;
    event.preventDefault();
  }

  return <div class={props.class} onWheel={wheel}>{props.children}</div>;
}
