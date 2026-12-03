import { createEffect, onCleanup } from "solid-js";
import { view, setView } from "./state.ts";
import { popupContains, type UIElements } from "../shared/dom.ts";

export function bindSidebarPreview(ui: UIElements, update: () => void) {
  bindInventoryPreview({
    trigger: ui["sessions-tab"], panel: ui["session-panel"], update,
    enabled: () => view.signedIn && !view.compact && view.page === "sessions" && view.sidebarCollapsed && !Object.values(view.dialogs).some(Boolean),
    visible: () => view.sidebarPreview, setVisible: value => setView("sidebarPreview", value),
    blocked: () => view.contextOpen || view.filtersOpen,
    related: () => view.filtersOpen ? ui["registry-options"] : null,
  });
}

export function bindInventoryPreview(options: {
  trigger: HTMLElement; panel: HTMLElement; enabled(): boolean; visible(): boolean;
  setVisible(value: boolean): void; blocked(): boolean; update?(): void;
  related?(): HTMLElement | null;
}) {
  const hover = matchMedia("(hover: hover) and (pointer: fine)");
  let timer: ReturnType<typeof setTimeout> | undefined;
  const inside = (target: EventTarget | null) => target instanceof Node &&
    (options.trigger.contains(target) || options.panel.contains(target) || popupContains(options.related?.(), target));
  function cancel() { clearTimeout(timer); timer = undefined; }
  function close() {
    cancel();
    if (!options.visible()) return;
    options.setVisible(false);
    options.update?.();
  }
  function open(event: PointerEvent) {
    cancel();
    if (event.pointerType !== "mouse" || !hover.matches || !options.enabled()) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (!hover.matches || !options.enabled()) return;
      options.setVisible(true);
      options.update?.();
    }, 100);
  }
  function leave() {
    cancel();
    timer = setTimeout(() => {
      timer = undefined;
      if (!options.blocked() && !inside(document.activeElement)) close();
    }, 180);
  }
  const pointerleave = (event: PointerEvent) => { if (event.pointerType === "mouse" && hover.matches) leave(); };
  const focusout = (event: FocusEvent) => { if (options.visible() && inside(event.target)) leave(); };
  const pointerdown = (event: PointerEvent) => {
    if (options.visible() && !inside(event.target) &&
      !(event.target instanceof Element && event.target.closest(".context-menu"))) close();
  };
  const pointermove = (event: PointerEvent) => {
    if (event.pointerType === "mouse" && hover.matches && options.visible() && !inside(event.target) && !options.blocked() && !timer) leave();
  };
  const keydown = (event: KeyboardEvent) => {
    if (event.key === "Escape" && options.visible() && !options.blocked() && !event.defaultPrevented) {
      event.preventDefault();
      close();
      options.trigger.focus({ preventScroll: true });
    }
  };
  options.trigger.addEventListener("pointerenter", open);
  options.trigger.addEventListener("pointerleave", pointerleave);
  // A click must not leave a delayed hover preview queued behind navigation.
  options.trigger.addEventListener("click", cancel);
  options.panel.addEventListener("pointerenter", cancel);
  options.panel.addEventListener("pointerleave", pointerleave);
  document.addEventListener("focusout", focusout);
  document.addEventListener("pointerdown", pointerdown);
  document.addEventListener("pointermove", pointermove);
  document.addEventListener("keydown", keydown);
  hover.addEventListener("change", close);
  createEffect(() => { if (!options.enabled()) close(); });
  onCleanup(() => {
    cancel();
    options.trigger.removeEventListener("pointerenter", open);
    options.trigger.removeEventListener("pointerleave", pointerleave);
    options.trigger.removeEventListener("click", cancel);
    options.panel.removeEventListener("pointerenter", cancel);
    options.panel.removeEventListener("pointerleave", pointerleave);
    document.removeEventListener("focusout", focusout);
    document.removeEventListener("pointerdown", pointerdown);
    document.removeEventListener("pointermove", pointermove);
    document.removeEventListener("keydown", keydown);
    hover.removeEventListener("change", close);
  });
}
