import { onCleanup, onMount } from "solid-js";
import { ResizeHandle } from "../shared/resize.ts";
import { setView, view } from "./state.ts";

export function SessionWindowResize() {
  let left!: HTMLDivElement, top!: HTMLDivElement, corner!: HTMLDivElement;
  onMount(() => {
    const panel = left.parentElement!, workspace = panel.parentElement!;
    const width = { min: 0, max: 0 }, height = { min: 0, max: 0 };
    function axis(edge: "left" | "up") {
      const horizontal = edge === "left";
      const dimension = horizontal ? "width" : "height";
      return {
        direction: edge,
        size: () => horizontal ? panel.offsetWidth : panel.offsetHeight,
        limits: () => horizontal ? width : height,
        preferred: () => view.issueWindow[dimension],
        change: (size: number | null) => setView("issueWindow", dimension, size),
      };
    }
    const x = axis("left"), y = axis("up");
    const side = new ResizeHandle(left, x), upper = new ResizeHandle(top, y);
    const handles = [side, upper, new ResizeHandle(corner, x), new ResizeHandle(corner, y)];
    const observer = new ResizeObserver(() => {
      const style = getComputedStyle(panel);
      const header = parseFloat(style.getPropertyValue("--panel-header-height"));
      width.max = Math.max(0, Math.round(workspace.clientWidth - 2 * parseFloat(style.right)));
      height.max = Math.max(0, Math.round(workspace.clientHeight - 2 * parseFloat(style.bottom) - header));
      width.min = Math.min(320, width.max);
      height.min = Math.min(320, height.max);
      side.update();
      upper.update();
      document.dispatchEvent(new Event("abr:layout"));
    });
    observer.observe(workspace);
    observer.observe(panel);
    onCleanup(() => {
      observer.disconnect();
      for (const handle of handles) handle.dispose();
    });
  });
  return <>
    <div ref={left} class="pane-resize session-window-left" role="separator" aria-label="Resize session window width"
      aria-controls="sessions-page" aria-orientation="vertical" tabIndex={0} />
    <div ref={top} class="pane-resize session-window-top" role="separator" aria-label="Resize session window height"
      aria-controls="sessions-page" aria-orientation="horizontal" tabIndex={0} />
    <div ref={corner} class="session-window-corner" role="group" aria-label="Resize session window" tabIndex={-1} />
  </>;
}
