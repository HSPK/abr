import { createEffect, createMemo, createSignal, onCleanup, onMount } from "solid-js";
import { ResizeHandle, type ResizeDirection } from "../shared/resize.ts";
import "./pane-resize.css";

export function paneWidth(container: () => HTMLElement | undefined, preferred: () => number | null,
  initial: number, minimum = 1, maximum = Infinity, reserve = 0) {
  const [available, setAvailable] = createSignal(initial + Math.max(initial, reserve));
  onMount(() => {
    const element = container();
    if (!element) return;
    const observer = new ResizeObserver(() => { if (element.clientWidth) setAvailable(element.clientWidth); });
    observer.observe(element);
    onCleanup(() => observer.disconnect());
  });
  const max = createMemo(() => Math.max(minimum, Math.min(maximum, available() - reserve)));
  const width = createMemo(() => Math.max(minimum, Math.min(max(), preferred() ?? Math.min(initial, Math.floor(available() / 2)))));
  return { width, min: minimum, max };
}

export function PaneResize(props: {
  label: string; controls: string; width: number; min: number; max: number; disabled?: boolean;
  direction?: ResizeDirection;
  preferred: number | null; change(value: number | null): void;
}) {
  let element!: HTMLDivElement, handle: ResizeHandle | undefined;
  createEffect(() => {
    const direction = props.direction ?? "right";
    if (!element) return;
    handle?.dispose();
    handle = new ResizeHandle(element, {
      direction,
      get disabled() { return props.disabled; },
      size: () => props.width, preferred: () => props.preferred, limits: () => ({ min: props.min, max: props.max }),
      change: value => { props.change(value); document.dispatchEvent(new Event("abr:layout")); },
    });
    onCleanup(() => handle?.dispose());
  });
  createEffect(() => { if (props.disabled) handle?.cancel(); });
  return <div ref={element} class="pane-resize" role="separator" aria-label={props.label} aria-controls={props.controls}
    aria-orientation={props.direction === "up" || props.direction === "down" ? "horizontal" : "vertical"}
    aria-valuemin={props.min} aria-valuemax={props.max} aria-valuenow={props.width}
    hidden={props.disabled} tabIndex={0} />;
}
