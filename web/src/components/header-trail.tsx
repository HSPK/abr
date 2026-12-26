import type { JSX } from "solid-js";

export function scrollHeader(event: WheelEvent & { currentTarget: HTMLDivElement }) {
  const trail = event.currentTarget;
  if (event.defaultPrevented || event.ctrlKey || event.shiftKey || event.deltaX || !event.deltaY ||
    trail.scrollWidth <= trail.clientWidth) return;
  const unit = event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? trail.clientWidth :
    event.deltaMode === WheelEvent.DOM_DELTA_LINE ? parseFloat(getComputedStyle(trail).lineHeight) : 1;
  trail.scrollLeft += event.deltaY * unit;
  event.preventDefault();
}

export function HeaderTrail(props: { class: string; label?: string; ref?: (element: HTMLDivElement) => void; children: JSX.Element }) {
  return <div ref={props.ref} class={props.class} role={props.label ? "group" : undefined} aria-label={props.label}
    onWheel={scrollHeader}>{props.children}</div>;
}
