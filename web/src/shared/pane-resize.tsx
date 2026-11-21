import { createEffect, createMemo, createSignal, onCleanup, onMount } from "solid-js";
import "./pane-resize.css";

export function paneWidth(container: () => HTMLElement | undefined, preferred: () => number | null,
  initial: number, minimum: number, maximum: number, reserve: number) {
  const [available, setAvailable] = createSignal(initial + reserve);
  onMount(() => {
    const element = container();
    if (!element) return;
    const observer = new ResizeObserver(() => { if (element.clientWidth) setAvailable(element.clientWidth); });
    observer.observe(element);
    onCleanup(() => observer.disconnect());
  });
  const max = createMemo(() => Math.max(minimum, Math.min(maximum, available() - reserve)));
  const width = createMemo(() => Math.max(minimum, Math.min(max(), preferred() ?? initial)));
  return { width, min: minimum, max };
}

export function PaneResize(props: {
  label: string; controls: string; width: number; min: number; max: number; disabled?: boolean;
  orientation?: "vertical" | "horizontal";
  preferred: number | null; change(value: number | null): void;
}) {
  let element!: HTMLDivElement, frame = 0;
  let drag: { id: number; x: number; width: number; previous: number | null } | undefined;
  let pending = props.width;
  const horizontal = () => props.orientation === "horizontal";
  const coordinate = (event: PointerEvent) => horizontal() ? event.clientY : event.clientX;
  const apply = (value: number | null) => {
    props.change(value === null ? null : Math.max(props.min, Math.min(props.max, Math.round(value))));
    document.dispatchEvent(new Event("abr:layout"));
  };
  function finish(cancelled: boolean) {
    if (!drag) return;
    const current = drag; drag = undefined;
    cancelAnimationFrame(frame); frame = 0;
    apply(cancelled ? current.previous : pending);
    document.documentElement.classList.remove("pane-resizing");
    document.documentElement.classList.remove("pane-resizing-y");
    if (element.hasPointerCapture(current.id)) element.releasePointerCapture(current.id);
  }
  createEffect(() => { if (props.disabled) finish(true); });
  onCleanup(() => { cancelAnimationFrame(frame); if (drag) document.documentElement.classList.remove("pane-resizing", "pane-resizing-y"); });
  return <div ref={element} class="pane-resize" role="separator" aria-label={props.label} aria-controls={props.controls}
    aria-orientation={props.orientation ?? "vertical"} aria-valuemin={props.min} aria-valuemax={props.max} aria-valuenow={props.width}
    hidden={props.disabled} tabIndex={0}
    onPointerDown={event => {
      if (props.disabled || !event.isPrimary || event.button !== 0) return;
      event.preventDefault();
      drag = { id: event.pointerId, x: coordinate(event), width: props.width, previous: props.preferred };
      pending = props.width;
      element.focus({ preventScroll: true }); element.setPointerCapture(event.pointerId);
      document.documentElement.classList.add("pane-resizing");
      document.documentElement.classList.toggle("pane-resizing-y", horizontal());
    }}
    onPointerMove={event => {
      if (!drag || drag.id !== event.pointerId) return;
      pending = drag.width + coordinate(event) - drag.x;
      if (!frame) frame = requestAnimationFrame(() => { frame = 0; apply(pending); });
    }}
    onPointerUp={event => {
      if (!drag || drag.id !== event.pointerId) return;
      pending = drag.width + coordinate(event) - drag.x; finish(false);
    }}
    onPointerCancel={() => finish(true)} onLostPointerCapture={() => finish(true)}
    onDblClick={() => apply(null)}
    onKeyDown={event => {
      const step = event.shiftKey ? 50 : 10;
      if (event.key === "Escape" && drag) finish(true);
      else if (event.key === (horizontal() ? "ArrowUp" : "ArrowLeft")) apply(props.width - step);
      else if (event.key === (horizontal() ? "ArrowDown" : "ArrowRight")) apply(props.width + step);
      else if (event.key === "Home") apply(props.min);
      else if (event.key === "End") apply(props.max);
      else if (event.key === "Enter") apply(null);
      else return;
      event.preventDefault(); event.stopPropagation();
    }} />;
}
