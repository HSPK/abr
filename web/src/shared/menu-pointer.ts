import { onCleanup } from "solid-js";

let touch = false;

export function bindMenuInput() {
  document.addEventListener("pointerdown", event => { touch = event.pointerType === "touch"; }, true);
  document.addEventListener("keydown", () => { touch = false; }, true);
}

export function shouldFocusMenuInput() {
  return !touch;
}

// Keep Kobalte's keyboard/focus model, but do not refocus the same row or bounce
// through the menu container when the pointer moves directly to its next item.
export function stabilizeMenuPointer(content: HTMLElement) {
  const itemFor = (target: EventTarget | null) => {
    const item = target instanceof Element ? target.closest<HTMLElement>('[role="menuitem"],[role="menuitemcheckbox"],[role="menuitemradio"],[role="option"]') : null;
    return item?.closest('[role="menu"],[role="listbox"]') === content ? item : null;
  };
  const move = (event: PointerEvent) => {
    if (event.pointerType !== "mouse") return;
    const item = itemFor(event.target);
    if (item && (document.activeElement === item && item.hasAttribute("data-highlighted") ||
      item.hasAttribute("data-disabled") && document.activeElement === content)) event.stopPropagation();
  };
  const leave = (event: PointerEvent) => {
    if (event.pointerType !== "mouse") return;
    const item = itemFor(event.target);
    if (!item || item !== event.target) return;
    const next = itemFor(event.relatedTarget);
    if (next && next !== item && !next.hasAttribute("data-disabled")) event.stopPropagation();
  };
  content.addEventListener("pointermove", move, true);
  content.addEventListener("pointerleave", leave, true);
  onCleanup(() => {
    content.removeEventListener("pointermove", move, true);
    content.removeEventListener("pointerleave", leave, true);
  });
}
