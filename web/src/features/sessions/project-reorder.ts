import { reorderProjectIds, reorderSessionIds } from "../../domain/model.ts";

const DRAG_THRESHOLD = 4;
const TOUCH_HOLD_MS = 320;
const TOUCH_CANCEL_MOVE = 8;
const EDGE_ZONE = 44;
const MAX_SCROLL_STEP = 14;
const FLIP_EASING = "cubic-bezier(0.22, 1, 0.36, 1)";
const FLIP_MS = 200;
const SETTLE_MS = 160;

const reducedMotion = () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
const activeSettle = new WeakMap<HTMLElement, () => void>();

interface SortableSpec {
  selector: string;
  attr: string;
  keyOf: (el: HTMLElement) => string | undefined;
  anchorHalf: (el: HTMLElement) => number;
  threshold: (sibling: HTMLElement, direction: -1 | 1) => number;
  clampToVisible: boolean;
  reorder: (visible: readonly string[], saved: readonly string[], sourceId: string, targetId: string, position: "before" | "after") => string[];
}

const projectSpec: SortableSpec = {
  selector: ":scope > .project-group[data-project-key]",
  attr: "data-project-key",
  keyOf: el => el.dataset.projectKey,
  anchorHalf: el => Math.min((el.querySelector<HTMLElement>(".project-heading")?.offsetHeight || el.offsetHeight) / 2, 18),
  threshold: sibling => sibling.offsetTop + Math.min((sibling.querySelector<HTMLElement>(".project-heading")?.offsetHeight || sibling.offsetHeight) / 2, 18),
  clampToVisible: false,
  reorder: reorderProjectIds,
};

const sessionSpec: SortableSpec = {
  selector: ":scope > .inventory-row-shell[data-session-key]",
  attr: "data-session-key",
  keyOf: el => el.dataset.sessionKey,
  anchorHalf: el => el.offsetHeight / 2,
  // Trigger at ~50% overlap with a 2px deadzone so equal-height rows swap responsively before hitting bucket clamp bounds.
  threshold: (sibling, direction) => direction < 0 ? sibling.offsetTop + sibling.offsetHeight - 2 : sibling.offsetTop + 2,
  clampToVisible: true,
  reorder: reorderSessionIds,
};

function sortableElements(container: HTMLElement, spec: SortableSpec) {
  return Array.from(container.querySelectorAll<HTMLElement>(spec.selector));
}

function animateFlip(container: HTMLElement | null, spec: SortableSpec, commit: () => void, skipId?: string) {
  if (!container || reducedMotion()) { commit(); return; }
  const before = new Map<string, number>();
  for (const element of sortableElements(container, spec)) {
    const key = spec.keyOf(element);
    if (key && key !== skipId) before.set(key, element.getBoundingClientRect().top);
  }
  commit();
  const moved: HTMLElement[] = [];
  for (const element of sortableElements(container, spec)) {
    const key = spec.keyOf(element);
    if (!key || key === skipId) continue;
    const oldTop = before.get(key);
    if (oldTop === undefined) continue;
    element.style.transition = "none";
    element.style.transform = "";
    const delta = oldTop - element.getBoundingClientRect().top;
    if (Math.abs(delta) < 0.5) continue;
    element.style.transform = `translate3d(0, ${delta}px, 0)`;
    moved.push(element);
  }
  if (!moved.length) return;
  void container.getBoundingClientRect();
  for (const element of moved) {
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
  const touch = event.pointerType === "touch";
  const item = (event.currentTarget as HTMLElement).closest<HTMLElement>(`[${spec.attr}]`);
  if (!item || item.parentElement !== container || spec.keyOf(item) !== id) return;
  activeSettle.get(item)?.();
  const scrollContainer = container.closest<HTMLElement>(".registry-scroll");
  const startX = event.clientX, startY = event.clientY;
  let initialOrder: string[], anchorHalf: number, grabOffset: number;
  let active = false, changed = false, lastY = startY, scrollFrame = 0, holdTimer = 0;

  function clampedOffset(elements: Map<string, HTMLElement>, visible: readonly string[]) {
    const containerTop = container.getBoundingClientRect().top;
    const rawDy = lastY - grabOffset - (containerTop + item!.offsetTop);
    if (!spec.clampToVisible || visible.length === 0) return { containerTop, dy: rawDy };
    const first = elements.get(visible[0]), last = elements.get(visible[visible.length - 1]);
    if (!first || !last) return { containerTop, dy: rawDy };
    const minTop = first.offsetTop;
    const maxTop = Math.max(minTop, last.offsetTop + last.offsetHeight - item!.offsetHeight);
    const targetTop = Math.min(maxTop, Math.max(minTop, item!.offsetTop + rawDy));
    return { containerTop, dy: targetTop - item!.offsetTop };
  }

  function applyTransform(lifted = true) {
    const visible = options.getVisibleIds();
    const elements = new Map(sortableElements(container, spec).map(el => [spec.keyOf(el)!, el]));
    const { dy } = clampedOffset(elements, visible);
    item!.style.transform = lifted ? `translate3d(0, ${dy}px, 0) scale(1.01)` : `translate3d(0, ${dy}px, 0)`;
    return dy;
  }

  function updateOrder(direction: -1 | 0 | 1) {
    const visible = options.getVisibleIds();
    const dragIndex = visible.indexOf(id);
    if (dragIndex < 0) return;
    const elements = new Map(sortableElements(container, spec).map(el => [spec.keyOf(el)!, el]));
    const { containerTop, dy } = clampedOffset(elements, visible);
    const draggedCenter = containerTop + item!.offsetTop + dy + anchorHalf;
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
    const bounds = scrollContainer.getBoundingClientRect();
    let delta = 0;
    if (lastY < bounds.top + EDGE_ZONE) delta = -Math.ceil(((bounds.top + EDGE_ZONE - lastY) / EDGE_ZONE) * MAX_SCROLL_STEP);
    else if (lastY > bounds.bottom - EDGE_ZONE) delta = Math.ceil(((lastY - (bounds.bottom - EDGE_ZONE)) / EDGE_ZONE) * MAX_SCROLL_STEP);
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
    if (touch) {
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
    const remaining = applyTransform(false);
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
    if (reducedMotion() || Math.abs(remaining) < 0.5) {
      finalize();
    } else {
      activeSettle.set(item!, finalize);
      void item!.getBoundingClientRect();
      item!.style.transition = `transform ${SETTLE_MS}ms ${FLIP_EASING}`;
      item!.style.transform = "translate3d(0, 0, 0) scale(1)";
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
      if (touch) {
        if (distance > TOUCH_CANCEL_MOVE) finish(true);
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
  if (touch) holdTimer = window.setTimeout(() => {
    holdTimer = 0;
    if (beginDrag()) applyTransform();
  }, TOUCH_HOLD_MS);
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
