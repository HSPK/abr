import { reorderIds, reorderProjectIds, reorderSessionIds } from "../domain/project-groups.ts";

const DRAG_THRESHOLD = 4;
const HOLD_MS = 320;
const HOLD_CANCEL_MOVE = 8;
const EDGE_ZONE = 44;
const MAX_SCROLL_STEP = 14;
const FLIP_EASING = "cubic-bezier(0.22, 1, 0.36, 1)";
const FLIP_MS = 200;
const SETTLE_MS = 160;

const activeSettle = new WeakMap<HTMLElement, () => void>();

export function sameOrder<T>(before: readonly T[], after: readonly T[]) {
  return before.length === after.length && before.every((item, index) => item === after[index]);
}

interface SortableSpec {
  selector: string;
  attr: string;
  keyOf: (el: HTMLElement) => string | undefined;
  anchorHalf: (el: HTMLElement) => number;
  threshold: (sibling: HTMLElement, direction: -1 | 1) => number;
  reorder: (visible: readonly string[], saved: readonly string[], sourceId: string, targetId: string, position: "before" | "after") => string[];
}

const projectSpec: SortableSpec = {
  selector: ":scope > .project-group[data-project-key]",
  attr: "data-project-key",
  keyOf: el => el.dataset.projectKey,
  anchorHalf: el => Math.min((el.querySelector<HTMLElement>(".project-heading")?.offsetHeight || el.offsetHeight) / 2, 18),
  threshold: sibling => sibling.offsetTop + Math.min((sibling.querySelector<HTMLElement>(".project-heading")?.offsetHeight || sibling.offsetHeight) / 2, 18),
  reorder: reorderProjectIds,
};

const sessionSpec: SortableSpec = {
  selector: ":scope > .inventory-row-shell[data-session-key]",
  attr: "data-session-key",
  keyOf: el => el.dataset.sessionKey,
  anchorHalf: el => el.offsetHeight / 2,
  // Trigger at ~50% overlap with a 2px deadzone so equal-height rows swap responsively before hitting bucket clamp bounds.
  threshold: (sibling, direction) => direction < 0 ? sibling.offsetTop + sibling.offsetHeight - 2 : sibling.offsetTop + 2,
  reorder: reorderSessionIds,
};

const milestoneSpec: SortableSpec = {
  ...sessionSpec,
  selector: ":scope > [data-milestone-id]",
  attr: "data-milestone-id",
  keyOf: el => el.dataset.milestoneId,
  reorder: reorderIds,
};

function sortableElements(container: HTMLElement, spec: SortableSpec) {
  return Array.from(container.querySelectorAll<HTMLElement>(spec.selector));
}

function animateFlip(container: HTMLElement | null, spec: SortableSpec, commit: () => void, skipId?: string) {
  if (!container || matchMedia("(prefers-reduced-motion: reduce)").matches) { commit(); return; }
  const before = new Map<string, number>();
  for (const element of sortableElements(container, spec)) {
    const key = spec.keyOf(element);
    if (key && key !== skipId) before.set(key, element.getBoundingClientRect().top);
  }
  commit();
  // Reset all siblings before measuring so each read sees clean layout.
  const resting: { element: HTMLElement; oldTop: number }[] = [];
  for (const element of sortableElements(container, spec)) {
    const key = spec.keyOf(element);
    if (!key || key === skipId) continue;
    const oldTop = before.get(key);
    if (oldTop === undefined) continue;
    element.style.transition = "none";
    element.style.transform = "";
    resting.push({ element, oldTop });
  }
  const moved: { element: HTMLElement; delta: number }[] = [];
  for (const { element, oldTop } of resting) {
    const delta = oldTop - element.getBoundingClientRect().top;
    if (Math.abs(delta) < 0.5) continue;
    moved.push({ element, delta });
  }
  if (!moved.length) return;
  for (const { element, delta } of moved) {
    element.style.transform = `translate3d(0, ${delta}px, 0)`;
  }
  void container.getBoundingClientRect();
  for (const { element } of moved) {
    element.style.transition = `transform ${FLIP_MS}ms ${FLIP_EASING}`;
    element.style.transform = "translate3d(0, 0, 0)";
    const cleanup = () => {
      if (element.style.transform === "translate3d(0, 0, 0)") {
        element.style.transition = "";
        element.style.transform = "";
      }
      element.removeEventListener("transitionend", onEnd);
    };
    const onEnd = (event: TransitionEvent) => { if (event.propertyName === "transform") cleanup(); };
    element.addEventListener("transitionend", onEnd);
    window.setTimeout(cleanup, FLIP_MS + 60);
  }
}

/** Smoothly animate sibling project groups from their previous viewport tops to their new resting slots. */
export function animateProjectFlip(list: HTMLElement | null, commit: () => void, skipId?: string) {
  animateFlip(list, projectSpec, commit, skipId);
}

/** Smoothly animate sibling session rows within a project from their previous tops to their new slots. */
export function animateSessionFlip(container: HTMLElement | null, commit: () => void, skipId?: string) {
  animateFlip(container, sessionSpec, commit, skipId);
}

export interface ProjectDragOptions {
  event: PointerEvent;
  id: string;
  list: HTMLElement;
  getVisibleIds: () => string[];
  getSavedOrder: () => string[];
  onOrderChange: (next: string[]) => void;
  onComplete: (changed: boolean) => void;
  onDraggingChange: (id: string | null) => void;
  onSuppressClick: () => void;
}

export interface SessionDragOptions {
  event: PointerEvent;
  id: string;
  container: HTMLElement;
  getBucketIds: () => string[];
  getSavedOrder: () => string[];
  onOrderChange: (next: string[]) => void;
  onComplete: (changed: boolean) => void;
  onDraggingChange: (id: string | null) => void;
  onSuppressClick: () => void;
}

function startSortableDrag(
  container: HTMLElement, spec: SortableSpec,
  options: Omit<ProjectDragOptions, "list">,
) {
  const { event, id } = options;
  if (event.button !== 0 || event.isPrimary === false) return;
  const requiresHold = event.pointerType === "touch" || event.pointerType === "pen";
  const item = (event.currentTarget as HTMLElement).closest<HTMLElement>(`[${spec.attr}]`);
  if (!item || item.parentElement !== container || spec.keyOf(item) !== id) return;
  activeSettle.get(item)?.();
  const insights = container.closest<HTMLElement>(".issue-insights");
  const scrollContainer = insights && getComputedStyle(insights).overflowY === "auto"
    ? insights : container.closest<HTMLElement>(".registry-scroll");
  const navigation = scrollContainer?.closest<HTMLElement>(".workspace-navigation");
  const startX = event.clientX, startY = event.clientY;
  let initialOrder: string[], anchorHalf: number, grabOffset: number;
  let active = false, changed = false, lastY = startY, scrollFrame = 0, holdTimer = 0;

  function viewportBounds() {
    const scroll = (scrollContainer ?? container).getBoundingClientRect();
    const outer = navigation?.getBoundingClientRect() ?? scroll;
    return { top: Math.max(scroll.top, outer.top), bottom: Math.min(scroll.bottom, outer.bottom) };
  }

  function listBounds() {
    const list = container.getBoundingClientRect();
    if (spec === projectSpec) return { top: list.top, bottom: list.bottom, containerTop: list.top };
    const visible = options.getVisibleIds();
    const elements = new Map(sortableElements(container, spec).map(el => [spec.keyOf(el)!, el]));
    const first = elements.get(visible[0]), last = elements.get(visible[visible.length - 1]);
    if (!first || !last) return;
    return { top: list.top + first.offsetTop, bottom: list.top + last.offsetTop + last.offsetHeight, containerTop: list.top };
  }

  function applyTransform() {
    const list = listBounds(), viewport = viewportBounds();
    if (!list) return 0;
    const height = item!.offsetHeight;
    // A group taller than the scrollport can only keep its heading fully visible.
    const visibleHeight = height > viewport.bottom - viewport.top ? anchorHalf * 2 : height;
    const minTop = Math.max(list.top, viewport.top);
    const maxTop = Math.min(list.bottom - height, viewport.bottom - visibleHeight);
    const targetTop = Math.max(minTop, Math.min(maxTop, lastY - grabOffset));
    const dy = targetTop - list.containerTop - item!.offsetTop;
    item!.style.transform = `translate3d(0, ${dy}px, 0)`;
    return dy;
  }

  function updateOrder(direction: -1 | 0 | 1) {
    const visible = options.getVisibleIds();
    const dragIndex = visible.indexOf(id);
    if (dragIndex < 0) return;
    const elements = new Map(sortableElements(container, spec).map(el => [spec.keyOf(el)!, el]));
    const containerTop = container.getBoundingClientRect().top;
    // A tall folder must still be able to cross a shorter sibling at either edge.
    const viewport = viewportBounds();
    const draggedCenter = Math.max(viewport.top, Math.min(viewport.bottom, lastY - grabOffset + anchorHalf));
    let targetId: string | undefined;
    let position: "before" | "after" | undefined;
    if (direction <= 0) {
      for (let i = 0; i < dragIndex; i++) {
        const sibling = elements.get(visible[i]);
        if (!sibling) continue;
        if (draggedCenter < containerTop + spec.threshold(sibling, -1)) {
          targetId = visible[i]; position = "before"; break;
        }
      }
    }
    if (!targetId && direction >= 0) {
      for (let i = visible.length - 1; i > dragIndex; i--) {
        const sibling = elements.get(visible[i]);
        if (!sibling) continue;
        if (draggedCenter > containerTop + spec.threshold(sibling, 1)) {
          targetId = visible[i]; position = "after"; break;
        }
      }
    }
    if (!targetId || !position) return;
    const next = spec.reorder(visible, options.getSavedOrder(), id, targetId, position);
    changed = true;
    animateFlip(container, spec, () => options.onOrderChange(next), id);
  }

  function stepScroll() {
    scrollFrame = 0;
    if (!active || !scrollContainer) return;
    const list = listBounds(), viewport = viewportBounds();
    if (!list) return;
    const step = (distance: number, remaining: number) =>
      Math.min(MAX_SCROLL_STEP, remaining, Math.ceil(distance / EDGE_ZONE * MAX_SCROLL_STEP));
    let delta = 0;
    if (lastY < viewport.top + EDGE_ZONE && list.top < viewport.top) {
      delta = -step(viewport.top + EDGE_ZONE - lastY, viewport.top - list.top);
    } else if (lastY > viewport.bottom - EDGE_ZONE && list.bottom > viewport.bottom) {
      delta = step(lastY - viewport.bottom + EDGE_ZONE, list.bottom - viewport.bottom);
    }
    if (delta === 0) return;
    const previous = scrollContainer.scrollTop;
    scrollContainer.scrollTop += delta;
    if (scrollContainer.scrollTop !== previous) {
      updateOrder(delta < 0 ? -1 : 1);
      applyTransform();
      scrollFrame = requestAnimationFrame(stepScroll);
    }
  }

  function beginDrag() {
    if (!item!.isConnected || options.getVisibleIds().length < 2) { finish(true); return false; }
    initialOrder = [...options.getSavedOrder()];
    anchorHalf = spec.anchorHalf(item!);
    grabOffset = startY - item!.getBoundingClientRect().top;
    active = true;
    options.onDraggingChange(id);
    document.body.classList.add("is-reordering-projects");
    item!.style.transition = "none";
    if (requiresHold) {
      window.addEventListener("touchmove", onTouchMove, { capture: true, passive: false });
      window.addEventListener("contextmenu", onContextMenu, true);
      try { navigator.vibrate?.(10); } catch { /* Haptics are optional. */ }
    }
    return true;
  }

  function finish(cancelled: boolean) {
    window.clearTimeout(holdTimer);
    window.removeEventListener("pointermove", onMove, true);
    window.removeEventListener("pointerup", onUp, true);
    window.removeEventListener("pointercancel", onCancel, true);
    window.removeEventListener("keydown", onKeyDown, true);
    window.removeEventListener("blur", onBlur);
    window.removeEventListener("touchmove", onTouchMove, true);
    window.removeEventListener("contextmenu", onContextMenu, true);
    if (scrollFrame) { cancelAnimationFrame(scrollFrame); scrollFrame = 0; }
    if (!active) return;
    active = false;
    document.body.classList.remove("is-reordering-projects");
    options.onSuppressClick();
    if (cancelled && changed) {
      animateFlip(container, spec, () => options.onOrderChange(initialOrder), id);
      changed = false;
    }
    const remaining = applyTransform();
    let settled = false;
    let timer = 0;
    const onEnd = (transition: TransitionEvent) => {
      if (transition.propertyName !== "transform") return;
      finalize();
    };
    const finalize = () => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      item!.removeEventListener("transitionend", onEnd);
      if (activeSettle.get(item!) === finalize) activeSettle.delete(item!);
      item!.style.transition = "";
      item!.style.transform = "";
      options.onDraggingChange(null);
    };
    if (Math.abs(remaining) < 0.5 || matchMedia("(prefers-reduced-motion: reduce)").matches) {
      finalize();
    } else {
      activeSettle.set(item!, finalize);
      void item!.getBoundingClientRect();
      item!.style.transition = `transform ${SETTLE_MS}ms ${FLIP_EASING}`;
      item!.style.transform = "translate3d(0, 0, 0)";
      item!.addEventListener("transitionend", onEnd);
      timer = window.setTimeout(finalize, SETTLE_MS + 50);
    }
    options.onComplete(changed);
  }

  const onMove = (move: PointerEvent) => {
    if (move.pointerId !== event.pointerId) return;
    const direction: -1 | 0 | 1 = move.clientY < lastY ? -1 : move.clientY > lastY ? 1 : 0;
    lastY = move.clientY;
    if (!active) {
      const distance = Math.hypot(move.clientX - startX, move.clientY - startY);
      if (requiresHold) {
        if (distance > HOLD_CANCEL_MOVE) finish(true);
        return;
      }
      if (distance < DRAG_THRESHOLD) return;
      if (!beginDrag()) return;
    }
    move.preventDefault();
    updateOrder(direction);
    applyTransform();
    if (scrollContainer && !scrollFrame) scrollFrame = requestAnimationFrame(stepScroll);
  };
  const onUp = (up: PointerEvent) => { if (up.pointerId === event.pointerId) finish(false); };
  const onCancel = (cancel: PointerEvent) => { if (cancel.pointerId === event.pointerId) finish(true); };
  const onBlur = () => finish(true);
  const onTouchMove = (move: TouchEvent) => { if (move.cancelable) move.preventDefault(); };
  const onContextMenu = (menu: Event) => menu.preventDefault();
  const onKeyDown = (key: KeyboardEvent) => {
    if (key.key === "Escape" && active) { key.preventDefault(); finish(true); }
  };

  window.addEventListener("pointermove", onMove, true);
  window.addEventListener("pointerup", onUp, true);
  window.addEventListener("pointercancel", onCancel, true);
  window.addEventListener("keydown", onKeyDown, true);
  window.addEventListener("blur", onBlur);
  if (requiresHold) holdTimer = window.setTimeout(() => {
    holdTimer = 0;
    if (beginDrag()) applyTransform();
  }, HOLD_MS);
  return () => finish(true);
}

export function startMilestoneDrag(options: ProjectDragOptions) {
  return startSortableDrag(options.list, milestoneSpec, options);
}

/** Pointer-driven live sortable drag for project groups with 0ms cursor tracking and FLIP glide. */
export function startProjectDrag(options: ProjectDragOptions) {
  const { list, ...rest } = options;
  startSortableDrag(list, projectSpec, rest);
}

/** Pointer-driven live sortable drag for sessions, strictly bounded within starred or unstarred siblings. */
export function startSessionDrag(options: SessionDragOptions) {
  if (options.event.target instanceof Element && options.event.target.closest(".favorite-toggle")) return;
  const { container, getBucketIds, ...rest } = options;
  startSortableDrag(container, sessionSpec, { ...rest, getVisibleIds: getBucketIds });
}
