import { createEffect, onCleanup } from "solid-js";
import type { UIElements } from "../shared/dom.ts";
import { isConversationPage, view } from "./state.ts";

const EDGE = 32;
const SLOP = 9;
const FLICK = .5;

export function bindSidebarGesture(ui: UIElements, setSidebar: (open: boolean) => void) {
  const app = ui.app, panel = ui["session-panel"], rail = ui["navigation-rail"], backdrop = ui["sidebar-backdrop"];
  const grip = ui["sidebar-resize"];
  let start: PointerEvent | undefined, open = false, merged = false;
  let travel = 0, origin = 0, position = 0;
  let lastX = 0, lastTime = 0, velocity = 0;
  let suppressClick = false;

  function paint() {
    const transform = `translate3d(${position - travel}px, 0, 0)`;
    panel.style.transform = transform;
    if (merged) rail.style.transform = transform;
    backdrop.style.opacity = String(position / travel);
  }

  function finish(commit?: boolean) {
    if (!start) return;
    const id = start.pointerId;
    start = undefined;
    if (!travel) return;
    travel = 0;
    if (app.hasPointerCapture(id)) app.releasePointerCapture(id);
    if (commit !== undefined && commit !== open) {
      setSidebar(commit);
      if (commit) panel.focus({ preventScroll: true });
      document.dispatchEvent(new Event("abr:page-state"));
    }
    delete app.dataset.drawerDrag;
    panel.style.transform = rail.style.transform = backdrop.style.opacity = "";
  }

  function down(event: PointerEvent) {
    suppressClick = false;
    if (start) { finish(); return; }
    if (event.pointerType !== "touch" || !event.isPrimary || !view.compact || !isConversationPage(view.page) ||
        view.contextOpen || view.filtersOpen || Object.values(view.dialogs).some(Boolean)) return;
    const target = event.target;
    if (!(target instanceof Element)) return;
    if (target === grip) {
      // Touch hit testing can snap to the resize grip while the drawer is sliding.
      if (!panel.getAnimations().some(animation => animation instanceof CSSTransition && animation.transitionProperty === "transform")) return;
      event.stopPropagation();
    } else if (target.closest("input, textarea, [contenteditable], [role=separator], [role=slider], pre, table, .workspace-tabs")) return;
    open = view.sidebar;
    merged = app.classList.contains("mobile-merged-header");
    if (open) {
      if (!panel.contains(target) && target !== backdrop) return;
    } else if (!merged || !target.closest(".history-panel, .session-tools-heading") ||
        event.clientX > EDGE + panel.offsetLeft) return;
    start = event;
    lastX = event.clientX;
    lastTime = event.timeStamp;
    velocity = 0;
  }

  function move(event: PointerEvent) {
    if (event.pointerId !== start?.pointerId) return;
    const dx = event.clientX - start.clientX, dy = event.clientY - start.clientY;
    const first = !travel;
    if (first) {
      if (Math.max(Math.abs(dx), Math.abs(dy)) < SLOP) return;
      if (Math.abs(dx) < Math.abs(dy) * 1.3 || (open ? dx >= 0 : dx <= 0) ||
          document.body.classList.contains("is-reordering-projects")) { finish(); return; }
      // Read geometry once, including any in-flight transition interrupted by this gesture.
      travel = panel.offsetLeft + panel.offsetWidth;
      if (!travel) { finish(); return; }
      origin = panel.getBoundingClientRect().right;
      app.setPointerCapture(event.pointerId);
      suppressClick = true;
      app.dataset.drawerDrag = "";
    }
    const next = Math.max(0, Math.min(travel, origin + dx));
    // Apply the first offset in the same event that disables the in-flight transition.
    if (first || next !== position) {
      position = next;
      paint();
    }
    const dt = event.timeStamp - lastTime;
    if (dt > 0) {
      const weight = Math.min(1, dt / 32);
      velocity = dt > 90 ? 0 : velocity * (1 - weight) + (event.clientX - lastX) / dt * weight;
      lastX = event.clientX;
      lastTime = event.timeStamp;
    }
  }

  function up(event: PointerEvent) {
    if (event.pointerId !== start?.pointerId) return;
    // A tap immediately after a fling can arrive without a synthesized click.
    if (!travel && start.target === backdrop && Math.hypot(event.clientX - start.clientX, event.clientY - start.clientY) < SLOP) {
      finish();
      suppressClick = true;
      setSidebar(false);
      return;
    }
    const flick = Math.abs(position - origin) >= 24 && event.timeStamp - lastTime < 90 && Math.abs(velocity) >= FLICK;
    finish(flick ? velocity > 0 : position > travel / 2);
  }
  function cancel() { finish(); }
  function click(event: MouseEvent) {
    if (!suppressClick || !event.detail) return;
    suppressClick = false;
    event.preventDefault();
    event.stopImmediatePropagation();
  }
  const listeners = new AbortController();
  const { signal } = listeners;
  app.addEventListener("pointerdown", down, { signal, capture: true });
  app.addEventListener("pointermove", move, { signal, passive: true });
  app.addEventListener("pointerup", up, { signal });
  app.addEventListener("pointercancel", cancel, { signal });
  app.addEventListener("lostpointercapture", event => {
    if (event.target === app && event.pointerId === start?.pointerId) cancel();
  }, { signal });
  app.addEventListener("click", click, { signal, capture: true });
  window.addEventListener("blur", cancel, { signal });
  window.addEventListener("resize", cancel, { signal });
  createEffect(() => {
    view.page; view.sidebar; view.compact; view.signedIn; view.contextOpen; view.selectedId;
    cancel();
  });
  onCleanup(() => {
    cancel();
    listeners.abort();
  });
}
