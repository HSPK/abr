import { createEffect, onCleanup } from "solid-js";
import { closeDialog, isConversationPage, view, setView, type WorkspacePage } from "./state.ts";
import { popupContains, type UIElements } from "../shared/dom.ts";

export function focusNavigationTrigger(ui: UIElements, page: WorkspacePage) {
  if (ui.app.classList.contains("mobile-merged-header")) {
    const toggle = [...ui.app.querySelectorAll<HTMLElement>(".mobile-nav-toggle")]
      .find(element => !element.hidden && !element.closest("[inert]") && element.getClientRects().length > 0);
    if (toggle) { toggle.focus({ preventScroll: true }); return; }
  }
  ui[page === "focus" ? "focus-tab" : "sessions-tab"].focus({ preventScroll: true });
}

export function applySidebarState(ui: UIElements, state: { page: WorkspacePage; sidebarOpen: boolean; sidebarCollapsed: boolean }, mobile: MediaQueryList, open: boolean, closeOverlay: () => void) {
  open = Boolean(open);
  if (open) closeDialog("inspector-dialog");
  state.sidebarOpen = open;
  const drawer = open && mobile.matches;
  if (drawer) { setView("composerPanel", ""); closeOverlay(); }
  const expanded = mobile.matches ? open : !state.sidebarCollapsed || view.sidebarPreview;
  const railInsideDrawer = mobile.matches && ui.app.classList.contains("mobile-merged-header");
  if (!expanded && (ui["session-panel"].contains(document.activeElement) || (railInsideDrawer && ui["navigation-rail"].contains(document.activeElement)))) {
    focusNavigationTrigger(ui, state.page);
  }
  setView("sidebar", drawer);
  setView("sidebarExpanded", expanded);
  ui["session-panel"].inert = !expanded;
  ui["session-browser"].inert = !expanded || state.page !== "sessions";
  ui.workspace.inert = drawer;
  ui["workspace-pages"].inert = drawer;
}

export function bindSidebarPreview(ui: UIElements, update: () => void) {
  bindInventoryPreview({
    trigger: [ui["sessions-tab"], ui["focus-tab"]],
    activeTrigger: () => ui[view.page === "focus" ? "focus-tab" : "sessions-tab"],
    panel: ui["session-panel"], update,
    enabled: () => view.signedIn && !view.compact && isConversationPage(view.page) && view.sidebarCollapsed && !Object.values(view.dialogs).some(Boolean),
    visible: () => view.sidebarPreview, setVisible: value => setView("sidebarPreview", value),
    blocked: () => view.contextOpen || (view.page === "sessions" && view.filtersOpen),
    related: () => view.page === "sessions" && view.filtersOpen ? ui["registry-options"] : null,
  });
}

export function bindInventoryPreview(options: {
  trigger: HTMLElement | HTMLElement[]; activeTrigger?(): HTMLElement; panel: HTMLElement; enabled(): boolean; visible(): boolean;
  setVisible(value: boolean): void; blocked(): boolean; update?(): void;
  related?(): HTMLElement | null;
}) {
  const triggers = Array.isArray(options.trigger) ? options.trigger : [options.trigger];
  const currentTrigger = () => options.activeTrigger ? options.activeTrigger() : triggers[0];
  const hover = matchMedia("(hover: hover) and (pointer: fine)");
  let timer: ReturnType<typeof setTimeout> | undefined;
  const inside = (target: EventTarget | null) => target instanceof Node &&
    (currentTrigger().contains(target) || options.panel.contains(target) || popupContains(options.related?.(), target));
  function cancel() { clearTimeout(timer); timer = undefined; }
  function close() {
    cancel();
    if (!options.visible()) return;
    options.setVisible(false);
    options.update?.();
  }
  function open(event: PointerEvent) {
    cancel();
    if (event.currentTarget !== currentTrigger() || event.pointerType !== "mouse" || !hover.matches || !options.enabled()) return;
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
      currentTrigger().focus({ preventScroll: true });
    }
  };
  for (const trigger of triggers) {
    trigger.addEventListener("pointerenter", open);
    trigger.addEventListener("pointerleave", pointerleave);
    // A click must not leave a delayed hover preview queued behind navigation.
    trigger.addEventListener("click", cancel);
  }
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
    for (const trigger of triggers) {
      trigger.removeEventListener("pointerenter", open);
      trigger.removeEventListener("pointerleave", pointerleave);
      trigger.removeEventListener("click", cancel);
    }
    options.panel.removeEventListener("pointerenter", cancel);
    options.panel.removeEventListener("pointerleave", pointerleave);
    document.removeEventListener("focusout", focusout);
    document.removeEventListener("pointerdown", pointerdown);
    document.removeEventListener("pointermove", pointermove);
    document.removeEventListener("keydown", keydown);
    hover.removeEventListener("change", close);
  });
}
