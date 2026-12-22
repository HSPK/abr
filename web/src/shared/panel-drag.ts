type Side = "left" | "right";
const easing = "cubic-bezier(0.22, 1, 0.36, 1)";

export function startPanelDrag(event: PointerEvent, panel: HTMLElement, options: {
  side(): Side; change(side: Side): void; dragging(value: boolean): void;
}) {
  if (event.button !== 0 || event.isPrimary === false) return () => {};
  const grid = panel.parentElement, sibling = grid?.querySelector<HTMLElement>(".conversation-column");
  if (!grid || !sibling) return () => {};
  const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
  const original = options.side(), start = panel.getBoundingClientRect(), bounds = grid.getBoundingClientRect();
  let siblingAnimation: Animation | undefined, panelAnimation: Animation | undefined;
  let active = false, ended = false, x = event.clientX, offset = 0;
  const handle = event.currentTarget instanceof HTMLElement ? event.currentTarget : null;
  function layout(side: Side) {
    if (side === options.side()) return;
    if (reducedMotion.matches) { siblingAnimation?.cancel(); options.change(side); return; }
    const before = sibling!.getBoundingClientRect().left;
    options.change(side);
    siblingAnimation?.cancel();
    siblingAnimation = sibling!.animate([
      { transform: `translateX(${before - sibling!.getBoundingClientRect().left}px)` }, { transform: "translateX(0)" },
    ], { duration: 200, easing });
  }
  function track() {
    const left = Math.max(bounds.left, Math.min(bounds.right - start.width, start.left + x - event.clientX));
    const center = left + start.width / 2, middle = bounds.left + bounds.width / 2;
    if (center < middle - 20) layout("left");
    else if (center > middle + 20) layout("right");
    offset = left - (bounds.left + panel.offsetLeft);
    panel.style.transform = `translate3d(${offset}px, 0, 0)`;
  }
  function finish(cancelled: boolean) {
    if (ended) return;
    ended = true;
    window.removeEventListener("pointermove", move, true);
    window.removeEventListener("pointerup", up, true);
    window.removeEventListener("pointercancel", cancel, true);
    window.removeEventListener("keydown", keydown, true);
    window.removeEventListener("blur", cancel);
    if (!active) return;
    if (cancelled) { layout(original); offset = start.left + x - event.clientX - (bounds.left + panel.offsetLeft); }
    panel.style.transform = "";
    options.dragging(false);
    if (panel.isConnected && !reducedMotion.matches && Math.abs(offset) >= .5) panelAnimation = panel.animate([
      { transform: `translate3d(${offset}px, 0, 0)` }, { transform: "translate3d(0, 0, 0)" },
    ], { duration: 160, easing });
    if (handle?.hasPointerCapture(event.pointerId)) handle.releasePointerCapture(event.pointerId);
  }
  function move(next: PointerEvent) {
    if (next.pointerId !== event.pointerId) return;
    x = next.clientX;
    if (!active) {
      if (Math.abs(x - event.clientX) < 4) return;
      active = true; options.dragging(true); handle?.setPointerCapture(event.pointerId);
    }
    next.preventDefault(); track();
  }
  function up(next: PointerEvent) { if (next.pointerId === event.pointerId) finish(false); }
  function cancel() { finish(true); }
  function keydown(key: KeyboardEvent) { if (key.key === "Escape" && active) { key.preventDefault(); key.stopImmediatePropagation(); finish(true); } }
  window.addEventListener("pointermove", move, true);
  window.addEventListener("pointerup", up, true);
  window.addEventListener("pointercancel", cancel, true);
  window.addEventListener("keydown", keydown, true);
  window.addEventListener("blur", cancel);
  return () => { finish(true); siblingAnimation?.cancel(); panelAnimation?.cancel(); };
}
