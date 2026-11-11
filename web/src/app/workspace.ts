import { ComposerLayout } from "../features/composer/layout.ts";
import { ComposerResize } from "../features/composer/resize.ts";
import { popupContains, type UIElements } from "../shared/dom.ts";
import { view, setView } from "./state.ts";
import { COMPACT_LAYOUT_QUERY } from "../shared/viewport.ts";

function containFocus(event: KeyboardEvent, container: HTMLElement) {
  if (event.key !== "Tab") return;
  const items = [...container.querySelectorAll<HTMLElement>("button, input, select, textarea, a[href], summary, [tabindex]")]
    .filter((element) => !("disabled" in element && element.disabled) && element.tabIndex >= 0 && element.getClientRects().length > 0);
  const first = items[0], last = items[items.length - 1];
  if (!first) { event.preventDefault(); container.focus(); return; }
  if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
  else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
}

export class WorkspaceLayout {
  declare ui: UIElements;
  declare mobile: MediaQueryList;
  declare menuOpen: boolean;
  declare resizeFrame: number | null;
  declare sidebarWidth: number | null;
  declare sidebarFrame: number | null;
  declare sidebarDrag: { id: number; x: number; width: number; previous: number | null } | null;
  declare pendingSidebarWidth: number;
  declare lastSidebarWidth?: number;
  declare composer: ComposerLayout;
  declare composerResize: ComposerResize;
  declare coordinateViewport: (change: () => void) => void;
  declare changingViewport: boolean;
  private composerFrame = 0;

  constructor(ui: UIElements) {
    this.ui = ui;
    this.mobile = matchMedia(COMPACT_LAYOUT_QUERY);
    this.menuOpen = false;
    this.resizeFrame = null;
    this.sidebarWidth = null;
    this.sidebarFrame = null;
    this.sidebarDrag = null;
    this.composer = new ComposerLayout(ui.message);
    this.coordinateViewport = (change) => change();
    this.changingViewport = false;
    this.composerResize = new ComposerResize({
      grip: ui["composer-resize"], input: ui.message,
      visibleInput: () => this.composer.visibleInput,
      limits: () => this.composerLimits(),
      preferred: () => this.composer.manualHeight,
      change: height => { this.composer.manualHeight = height; this.resizeComposer(); },
    });
    const grip = ui["sidebar-resize"];
    grip.addEventListener("pointerdown", (event) => {
      if (!event.isPrimary || event.button !== 0) return;
      event.preventDefault();
      this.sidebarDrag = {
        id: event.pointerId, x: event.clientX, width: ui["session-panel"].getBoundingClientRect().width,
        previous: this.sidebarWidth,
      };
      this.pendingSidebarWidth = this.sidebarDrag.width;
      grip.setPointerCapture(event.pointerId);
      grip.focus({ preventScroll: true });
      document.documentElement.classList.add("sidebar-resizing");
    });
    grip.addEventListener("pointermove", (event) => {
      if (this.sidebarDrag?.id !== event.pointerId) return;
      this.pendingSidebarWidth = this.sidebarDrag.width + event.clientX - this.sidebarDrag.x;
      if (!this.sidebarFrame) this.sidebarFrame = requestAnimationFrame(() => {
        this.sidebarFrame = null;
        this.setSidebarWidth(this.pendingSidebarWidth);
      });
    });
    grip.addEventListener("pointerup", (event) => {
      if (this.sidebarDrag?.id !== event.pointerId) return;
      this.pendingSidebarWidth = this.sidebarDrag.width + event.clientX - this.sidebarDrag.x;
      this.finishSidebarResize();
    });
    grip.addEventListener("pointercancel", () => this.finishSidebarResize(true));
    grip.addEventListener("lostpointercapture", () => this.finishSidebarResize(true));
    grip.addEventListener("dblclick", () => this.setSidebarWidth(null));
    grip.addEventListener("keydown", (event) => {
      const { min, max } = this.sidebarLimits();
      const current = Number(grip.getAttribute("aria-valuenow"));
      const step = event.shiftKey ? 50 : 10;
      if (event.key === "Escape" && this.sidebarDrag) this.finishSidebarResize(true);
      else if (event.key === "ArrowLeft") this.setSidebarWidth(current - step);
      else if (event.key === "ArrowRight") this.setSidebarWidth(current + step);
      else if (event.key === "Home") this.setSidebarWidth(min);
      else if (event.key === "End") this.setSidebarWidth(max);
      else if (event.key === "Enter") this.setSidebarWidth(null);
      else return;
      event.preventDefault();
      event.stopPropagation();
    });
    ui["workspace-menu-toggle"].addEventListener("click", () => this.setMenu(ui["workspace-controls"].hidden));
    ui["filter-toggle"].addEventListener("click", () => this.setFilters(!this.filtersOpen));
    ui["workspace-controls"].addEventListener("click", (event) => {
      if (event.target instanceof Element && event.target.closest("#inspector-toggle, #disconnect")) this.setMenu(false, false);
    });
    document.addEventListener("pointerdown", (event) => {
      if (!(event.target instanceof Node)) return;
      if (!ui["workspace-controls"].contains(event.target) && !ui["workspace-menu-toggle"].contains(event.target)) this.setMenu(false, false);
      if (!popupContains(ui["registry-options"], event.target) && !ui["filter-toggle"].contains(event.target)) this.setFilters(false, false);
    });
    document.addEventListener("keydown", (event) => {
      if (event.defaultPrevented || this.filtersOpen && document.querySelector('[data-popup-owner="registry-options"]')) return;
      if (this.filtersOpen && event.key === "Escape" && event.target instanceof Node &&
          (ui["registry-options"].contains(event.target) || event.target === ui["filter-toggle"])) {
        event.preventDefault(); event.stopPropagation(); this.setFilters(false);
        return;
      }
      if (this.filtersOpen && event.target instanceof Node && ui["registry-options"].contains(event.target)) containFocus(event, ui["registry-options"]);
      if (!this.menuOpen) return;
      if (event.key === "Escape") { event.preventDefault(); this.setMenu(false); }
      else containFocus(event, ui["workspace-controls"]);
    });
    this.mobile.addEventListener("change", () => {
      this.composerResize.cancel();
      this.finishSidebarResize(true);
      this.setMenu(false, false);
      this.setFilters(false, false);
      this.updateViewport();
    });
    const resize = () => {
      this.composerResize.cancel();
      if (!this.resizeFrame) this.resizeFrame = requestAnimationFrame(() => {
        this.resizeFrame = null;
        this.updateViewport();
      });
    };
    window.addEventListener("resize", resize);
    window.visualViewport?.addEventListener("resize", resize);
    window.visualViewport?.addEventListener("scroll", resize);
    ui.message.addEventListener("input", () => this.resizeComposer());
    const composerObserver = new ResizeObserver(() => {
      if (!this.composerFrame) this.composerFrame = requestAnimationFrame(() => { this.composerFrame = 0; this.resizeComposer(); });
    });
    composerObserver.observe(ui["interaction-slot"]);
    composerObserver.observe(ui["message-form"]);
    this.updateViewport();
  }

  setMenu(open: boolean, restoreFocus = true) {
    if (open) this.setFilters(false, false);
    this.menuOpen = open;
    this.ui["workspace-controls"].hidden = !open;
    this.ui["workspace-menu-toggle"].setAttribute("aria-expanded", String(this.menuOpen));
    if (this.menuOpen) {
      const panel = this.ui["workspace-controls"];
      (panel.querySelector<HTMLButtonElement>("button:not([hidden]):not(:disabled)") ?? panel).focus({ preventScroll: true });
    } else if (restoreFocus) this.ui["workspace-menu-toggle"].focus({ preventScroll: true });
    this.positionMenu();
  }

  positionMenu() {
    if (!this.menuOpen) return;
    const panel = this.ui["workspace-controls"];
    const anchor = this.ui["workspace-menu-toggle"].getBoundingClientRect();
    const viewport = window.visualViewport;
    const lower = (viewport?.offsetTop ?? 0) + (viewport?.height ?? innerHeight);
    const preferred = this.mobile.matches ? anchor.bottom + 6 : anchor.top - panel.offsetHeight - 6;
    const top = Math.max((viewport?.offsetTop ?? 0) + 8, Math.min(preferred, lower - panel.offsetHeight - 8));
    panel.style.top = `${top}px`;
    panel.style.left = `${Math.max(8, Math.min(anchor.left, innerWidth - panel.offsetWidth - 8))}px`;
    panel.style.right = "auto";
    panel.style.bottom = "auto";
  }

  setFilters(open: boolean, restoreFocus = true) {
    if (open) this.setMenu(false, false);
    const changed = this.filtersOpen !== open;
    setView("filtersOpen", open);
    if (open) requestAnimationFrame(() => {
      if (!this.filtersOpen) return;
      const panel = this.ui["registry-options"], anchor = this.ui["filter-toggle"].getBoundingClientRect();
      const viewport = window.visualViewport, left = viewport?.offsetLeft ?? 0, top = viewport?.offsetTop ?? 0;
      const sidebar = this.ui["session-panel"].getBoundingClientRect();
      const bottom = this.ui["filter-toggle"].closest(".sidebar-toolbar")?.getBoundingClientRect().bottom ?? anchor.bottom;
      panel.style.width = `${Math.min(280, sidebar.width - 16, (viewport?.width ?? innerWidth) - 16)}px`;
      panel.style.maxHeight = `${Math.max(80, top + (viewport?.height ?? innerHeight) - bottom - 16)}px`;
      panel.style.top = `${bottom + 8}px`;
      panel.style.left = `${Math.max(left + 8, Math.min(Math.max(sidebar.left + 8, anchor.right - panel.offsetWidth), left + (viewport?.width ?? innerWidth) - panel.offsetWidth - 8))}px`;
      if (changed && restoreFocus && !panel.contains(document.activeElement)) panel.querySelector<HTMLElement>('[aria-pressed="true"]')?.focus({ preventScroll: true });
    });
    if (!open && changed && restoreFocus) this.ui["filter-toggle"].focus({ preventScroll: true });
  }

  get filtersOpen() { return view.filtersOpen; }

  close() {
    this.composerResize.cancel();
    this.finishSidebarResize(true);
    this.setMenu(false, false);
    this.setFilters(false, false);
  }

  resizeComposer() {
    const { max: manualMax } = this.composerLimits();
    const style = getComputedStyle(this.composer.visibleInput);
    const fiveLines = Math.ceil(parseFloat(style.lineHeight) * 5 + parseFloat(style.paddingTop) + parseFloat(style.paddingBottom));
    const max = Math.min(manualMax, Math.max(44, fiveLines));
    const changed = this.composer.resize(max, (change) => this.changeViewport(change), manualMax);
    this.composerResize.update();
    return changed;
  }

  composerLimits() {
    const height = this.ui.workspace.clientHeight;
    const chrome = this.ui["message-form"].getBoundingClientRect().height - this.composer.visibleInput.getBoundingClientRect().height;
    const gap = parseFloat(getComputedStyle(this.ui.app).rowGap);
    const attention = this.ui["interaction-slot"].getBoundingClientRect().height;
    const available = height - attention - (attention ? gap : 0);
    return { min: 44, max: Math.max(44, Math.floor(Math.min(420, available * .55, available - chrome - gap - 120))) };
  }
  setViewportCoordinator(coordinate: (change: () => void) => void) { this.coordinateViewport = coordinate; }
  changeViewport(change: () => void) {
    if (this.changingViewport) return change();
    this.changingViewport = true;
    try { return this.coordinateViewport(change); }
    finally { this.changingViewport = false; }
  }

  sidebarLimits() {
    const style = getComputedStyle(this.ui.app);
    const inset = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
    const gap = parseFloat(style.columnGap);
    const rail = parseFloat(style.getPropertyValue("--rail-width"));
    const reserved = inset + (this.mobile.matches ? 0 : rail + gap * 2 + 480);
    const max = Math.max(1, Math.min(480, innerWidth - reserved));
    return { min: Math.min(this.mobile.matches ? 200 : 220, max), max };
  }

  setSidebarWidth(value: number | null) {
    const { min, max } = this.sidebarLimits();
    this.sidebarWidth = value === null ? null : Math.round(Math.max(min, Math.min(max, value)));
    this.applySidebarWidth();
  }

  applySidebarWidth() {
    const { min, max } = this.sidebarLimits();
    const standard = this.mobile.matches ? 320 : innerWidth <= 1100 ? 244 : 268;
    const width = Math.round(Math.max(min, Math.min(max, this.sidebarWidth ?? standard)));
    const root = document.documentElement;
    const value = `${width}px`;
    if (root.style.getPropertyValue("--sidebar-width") !== value) {
      this.changeViewport(() => {
        root.style.setProperty("--sidebar-width", value);
        this.resizeComposer();
      });
    }
    const grip = this.ui["sidebar-resize"];
    grip.setAttribute("aria-valuemin", String(min));
    grip.setAttribute("aria-valuemax", String(max));
    grip.setAttribute("aria-valuenow", String(width));
    grip.setAttribute("aria-valuetext", `${width} pixels`);
    if (width !== this.lastSidebarWidth) {
      this.lastSidebarWidth = width;
      this.resizeComposer();
      this.positionMenu();
      document.dispatchEvent(new Event("abr:layout"));
    }
  }

  finishSidebarResize(cancel = false) {
    if (!this.sidebarDrag) return;
    const drag = this.sidebarDrag;
    this.sidebarDrag = null;
    if (this.sidebarFrame !== null) cancelAnimationFrame(this.sidebarFrame);
    this.sidebarFrame = null;
    document.documentElement.classList.remove("sidebar-resizing");
    this.setSidebarWidth(cancel ? drag.previous : this.pendingSidebarWidth);
    const grip = this.ui["sidebar-resize"];
    if (grip.hasPointerCapture(drag.id)) grip.releasePointerCapture(drag.id);
  }

  updateViewport() {
    if (document.visibilityState !== "visible") return;
    setView("compact", this.mobile.matches);
    document.documentElement.dataset.compact = String(this.mobile.matches);
    const viewport = window.visualViewport;
    // The visual viewport follows mobile keyboards; pinch zoom must remain native.
    const visual = this.mobile.matches && viewport && Math.abs(viewport.scale - 1) < .01;
    const root = document.documentElement;
    const height = `${visual ? viewport.height : innerHeight}px`;
    const top = `${visual ? viewport.offsetTop : 0}px`;
    const compact = String(this.mobile.matches && (visual ? viewport.height : innerHeight) < 520);
    if (root.style.getPropertyValue("--viewport-height") !== height || root.style.getPropertyValue("--viewport-top") !== top || root.dataset.compactHeight !== compact) {
      this.changeViewport(() => {
        root.style.setProperty("--viewport-height", height);
        root.style.setProperty("--viewport-top", top);
        root.dataset.compactHeight = compact;
        this.applySidebarWidth();
        this.resizeComposer();
      });
    } else {
      this.applySidebarWidth();
      this.resizeComposer();
    }
    this.positionMenu();
    if (this.filtersOpen) this.setFilters(true, false);
  }
}
