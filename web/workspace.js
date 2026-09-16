import { ComposerLayout } from "./composer-layout.js";

export function keepDialogFocus(event) {
  const dialog = event.currentTarget;
  if (dialog.open) containFocus(event, dialog);
}

function containFocus(event, container) {
  if (event.key !== "Tab") return;
  const items = [...container.querySelectorAll("button, input, select, textarea, a[href], summary, [tabindex]")]
    .filter((element) => !element.disabled && element.tabIndex >= 0 && element.getClientRects().length > 0);
  const first = items[0], last = items.at(-1);
  if (!first) { event.preventDefault(); container.focus(); return; }
  if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
  else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
}

export class WorkspaceLayout {
  constructor(ui) {
    this.ui = ui;
    this.mobile = matchMedia("(max-width: 820px)");
    this.menuOpen = false;
    this.filtersOpen = false;
    this.resizeFrame = null;
    this.sidebarWidth = null;
    this.sidebarFrame = null;
    this.sidebarDrag = null;
    this.composer = new ComposerLayout(ui.message);
    this.coordinateViewport = (change) => change();
    this.changingViewport = false;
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
      if (event.target.closest("#inspector-toggle, #disconnect")) this.setMenu(false, false);
    });
    document.addEventListener("pointerdown", (event) => {
      if (!ui["workspace-controls"].contains(event.target) && !ui["workspace-menu-toggle"].contains(event.target)) this.setMenu(false, false);
      if (!ui["registry-options"].contains(event.target) && !ui["filter-toggle"].contains(event.target)) this.setFilters(false, false);
    });
    document.addEventListener("keydown", (event) => {
      if (this.filtersOpen) {
        if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); this.setFilters(false); }
        else containFocus(event, ui["registry-options"]);
        return;
      }
      if (!this.menuOpen) return;
      if (event.key === "Escape") { event.preventDefault(); this.setMenu(false); }
      else containFocus(event, ui["workspace-controls"]);
    });
    this.mobile.addEventListener("change", () => {
      this.finishSidebarResize(true);
      this.placeActions();
      this.setMenu(false, false);
      this.setFilters(false, false);
      this.updateViewport();
    });
    const resize = () => {
      if (!this.resizeFrame) this.resizeFrame = requestAnimationFrame(() => {
        this.resizeFrame = null;
        this.updateViewport();
      });
    };
    window.addEventListener("resize", resize);
    window.visualViewport?.addEventListener("resize", resize);
    window.visualViewport?.addEventListener("scroll", resize);
    ui.message.addEventListener("input", () => this.resizeComposer());
    this.placeActions();
    this.updateViewport();
  }

  placeActions() {
    const target = this.mobile.matches ? this.ui["menu-actions"] : this.ui["header-controls"];
    for (const id of ["inspector-toggle", "user-index-toggle", "theme-toggle", "disconnect"]) target.append(this.ui[id]);
  }

  setMenu(open, restoreFocus = true) {
    if (open) this.setFilters(false, false);
    this.menuOpen = open;
    this.ui["workspace-controls"].hidden = !open;
    this.ui["workspace-menu-toggle"].setAttribute("aria-expanded", String(this.menuOpen));
    if (this.menuOpen) {
      const panel = this.ui["workspace-controls"];
      (panel.querySelector("button:not([hidden]):not(:disabled)") ?? panel).focus({ preventScroll: true });
    } else if (restoreFocus) this.ui["workspace-menu-toggle"].focus({ preventScroll: true });
    this.positionMenu();
  }

  positionMenu() {
    if (!this.menuOpen) return;
    const panel = this.ui["workspace-controls"];
    const anchor = this.ui["workspace-menu-toggle"].getBoundingClientRect();
    const viewport = window.visualViewport;
    const lower = (viewport?.offsetTop ?? 0) + (viewport?.height ?? innerHeight);
    const top = Math.max(viewport?.offsetTop ?? 0, Math.min(anchor.bottom + 6, lower - panel.offsetHeight - 8));
    panel.style.top = `${top}px`;
    panel.style.bottom = "auto";
  }

  setFilters(open, restoreFocus = true) {
    if (open) this.setMenu(false, false);
    const changed = this.filtersOpen !== open;
    this.filtersOpen = open;
    this.ui["registry-options"].hidden = !open;
    this.ui["filter-toggle"].setAttribute("aria-expanded", String(open));
    if (open) {
      this.positionFilters();
      this.ui["registry-options"].querySelector('button[aria-pressed="true"]')?.focus({ preventScroll: true });
    } else if (changed && restoreFocus) this.ui["filter-toggle"].focus({ preventScroll: true });
  }

  positionFilters() {
    if (!this.filtersOpen) return;
    const panel = this.ui["registry-options"];
    const anchor = this.ui["filter-toggle"].getBoundingClientRect();
    const viewport = window.visualViewport;
    const top = viewport?.offsetTop ?? 0;
    const bottom = top + (viewport?.height ?? innerHeight);
    panel.style.left = `${Math.max(8, Math.min(anchor.right - panel.offsetWidth, innerWidth - panel.offsetWidth - 8))}px`;
    panel.style.top = `${Math.max(top + 8, Math.min(anchor.bottom + 6, bottom - panel.offsetHeight - 8))}px`;
  }

  close() {
    this.finishSidebarResize(true);
    this.setMenu(false, false);
    this.setFilters(false, false);
  }

  resizeComposer() {
    const max = Math.max(48, Math.min(160, (window.visualViewport?.height ?? innerHeight) * .28));
    return this.composer.resize(max, (change) => this.changeViewport(change));
  }

  setViewportCoordinator(coordinate) { this.coordinateViewport = coordinate; }
  changeViewport(change) {
    if (this.changingViewport) return change();
    this.changingViewport = true;
    try { return this.coordinateViewport(change); }
    finally { this.changingViewport = false; }
  }

  sidebarLimits() {
    const max = Math.max(1, Math.min(480, innerWidth - (this.mobile.matches ? 44 : 480)));
    return { min: Math.min(this.mobile.matches ? 200 : 220, max), max };
  }

  setSidebarWidth(value) {
    const { min, max } = this.sidebarLimits();
    this.sidebarWidth = value === null ? null : Math.round(Math.max(min, Math.min(max, value)));
    this.applySidebarWidth();
  }

  applySidebarWidth() {
    const { min, max } = this.sidebarLimits();
    const standard = this.mobile.matches ? 320 : innerWidth <= 1100 ? 244 : 268;
    const width = Math.round(Math.max(min, Math.min(max, this.sidebarWidth ?? standard)));
    const root = document.documentElement;
    const value = this.sidebarWidth === null ? "" : `${width}px`;
    if (root.style.getPropertyValue("--sidebar-width") !== value) {
      this.changeViewport(() => {
        if (value) root.style.setProperty("--sidebar-width", value);
        else root.style.removeProperty("--sidebar-width");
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
      this.positionFilters();
      document.dispatchEvent(new Event("abr:layout"));
    }
  }

  finishSidebarResize(cancel = false) {
    if (!this.sidebarDrag) return;
    const drag = this.sidebarDrag;
    this.sidebarDrag = null;
    cancelAnimationFrame(this.sidebarFrame);
    this.sidebarFrame = null;
    document.documentElement.classList.remove("sidebar-resizing");
    this.setSidebarWidth(cancel ? drag.previous : this.pendingSidebarWidth);
    const grip = this.ui["sidebar-resize"];
    if (grip.hasPointerCapture(drag.id)) grip.releasePointerCapture(drag.id);
  }

  updateViewport() {
    if (document.visibilityState !== "visible") return;
    const viewport = window.visualViewport;
    // The visual viewport follows mobile keyboards; pinch zoom must remain native.
    const visual = this.mobile.matches && viewport && Math.abs(viewport.scale - 1) < .01;
    const root = document.documentElement;
    const height = `${visual ? viewport.height : innerHeight}px`;
    const top = `${visual ? viewport.offsetTop : 0}px`;
    if (root.style.getPropertyValue("--viewport-height") !== height || root.style.getPropertyValue("--viewport-top") !== top) {
      this.changeViewport(() => {
        root.style.setProperty("--viewport-height", height);
        root.style.setProperty("--viewport-top", top);
        this.applySidebarWidth();
        this.resizeComposer();
      });
    } else {
      this.applySidebarWidth();
      this.resizeComposer();
    }
    this.positionMenu();
    this.positionFilters();
  }
}
