import { createEffect, onCleanup } from "solid-js";
import { closeDialog, view, setView } from "./state.ts";
import { popupContains, type UIElements } from "../shared/dom.ts";

export function focusNavigationTrigger(ui: UIElements) {
  const toggle = [...ui.app.querySelectorAll<HTMLElement>(".mobile-nav-toggle")]
    .find(element => !element.closest("[inert]") && element.getClientRects().length > 0);
  (toggle ?? ui["workspace-menu-toggle"]).focus({ preventScroll: true });
}

export function setSidebarPinState(ui: UIElements, collapsed: boolean, setSidebar: (open: boolean) => void) {
  const restoreFocus = document.activeElement?.matches("#session-pin, #sidebar-trigger");
  setView({ sidebarPreview: false, sidebarCollapsed: collapsed });
  setSidebar(false);
  if (restoreFocus) ui[collapsed ? "sidebar-trigger" : "session-pin"].focus({ preventScroll: true });
}

export function applySidebarState(ui: UIElements, state: { sidebarOpen: boolean; sidebarCollapsed: boolean }, mobile: MediaQueryList, open: boolean, closeOverlay: () => void) {
  open = open && mobile.matches;
  if (open) closeDialog("inspector-dialog");
  state.sidebarOpen = open;
  if (open) { setView("composerPanel", ""); closeOverlay(); }
  const expanded = mobile.matches ? open : !state.sidebarCollapsed || view.sidebarPreview;
  const restore = !expanded && ui["session-panel"].contains(document.activeElement);
  ui["workspace-pages"].inert = open;
  setView("sidebar", open);
  setView("sidebarExpanded", expanded);
  ui["session-panel"].inert = !expanded;
  if (restore) queueMicrotask(() => { if (!view.sidebarExpanded) focusNavigationTrigger(ui); });
}

export function bindSidebarPreview(ui: UIElements, update: () => void) {
  const trigger = ui["sidebar-trigger"], panel = ui["session-panel"];
  const enabled = () => view.signedIn && view.page !== "settings" && !view.compact && view.sidebarCollapsed && !Object.values(view.dialogs).some(Boolean);
  const blocked = () => view.contextOpen || view.filtersOpen || view.machine.filtersOpen;
  const hover = matchMedia("(hover: hover) and (pointer: fine)");
  let timer: ReturnType<typeof setTimeout> | undefined;
  const inside = (target: EventTarget | null) => target instanceof Node &&
    (trigger.contains(target) || panel.contains(target) || view.filtersOpen && popupContains(ui["registry-options"], target) ||
      view.machine.filtersOpen && popupContains(ui["machine-options"], target));
  function cancel() { clearTimeout(timer); timer = undefined; }
  function close() {
    cancel();
    if (!view.sidebarPreview) return;
    setView("sidebarPreview", false);
    update();
  }
  function open() {
    if (timer || !enabled() || blocked()) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (!hover.matches || !enabled() || blocked()) return;
      setView("sidebarPreview", true);
      update();
    }, 100);
  }
  function leave() {
    cancel();
    if (!view.sidebarPreview) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (!blocked() && !panel.contains(document.activeElement)) close();
    }, 180);
  }
  const pointerleave = (event: PointerEvent) => { if (event.pointerType === "mouse" && hover.matches) leave(); };
  const focusout = (event: FocusEvent) => { if (view.sidebarPreview && inside(event.target)) leave(); };
  const pointerdown = (event: PointerEvent) => {
    if (!view.sidebarPreview) return cancel();
    if (!inside(event.target) && !(event.target instanceof Element && event.target.closest(".context-menu"))) close();
  };
  const pointermove = (event: PointerEvent) => {
    if (event.pointerType !== "mouse" || !hover.matches || !view.sidebarCollapsed || view.compact) return;
    if (view.sidebarPreview) {
      if (!inside(event.target) && !blocked() && !timer) leave();
      return;
    }
    // Require movement so revealing the trigger under a stationary pointer after Escape won't reopen it.
    if (!event.buttons && (event.clientX < 6 || inside(event.target))) open();
    else if (timer) cancel();
  };
  const keydown = (event: KeyboardEvent) => {
    if (event.key === "Escape" && view.sidebarPreview && !blocked() && !event.defaultPrevented) {
      event.preventDefault();
      close();
      trigger.focus({ preventScroll: true });
    }
  };
  document.addEventListener("pointerleave", pointerleave);
  panel.addEventListener("pointerenter", cancel);
  panel.addEventListener("pointerleave", pointerleave);
  document.addEventListener("focusout", focusout);
  document.addEventListener("pointerdown", pointerdown);
  document.addEventListener("pointermove", pointermove);
  document.addEventListener("keydown", keydown);
  hover.addEventListener("change", close);
  createEffect(() => { if (!enabled()) close(); });
  onCleanup(() => {
    cancel();
    document.removeEventListener("pointerleave", pointerleave);
    panel.removeEventListener("pointerenter", cancel);
    panel.removeEventListener("pointerleave", pointerleave);
    document.removeEventListener("focusout", focusout);
    document.removeEventListener("pointerdown", pointerdown);
    document.removeEventListener("pointermove", pointermove);
    document.removeEventListener("keydown", keydown);
    hover.removeEventListener("change", close);
  });
}
