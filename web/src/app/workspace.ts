import { ComposerLayout } from "../features/composer/layout.ts";
import { ResizeHandle } from "../shared/resize.ts";
import { popupContains, type UIElements } from "../shared/dom.ts";
import { view, setView } from "./state.ts";
import { COMPACT_LAYOUT_QUERY, COARSE_POINTER_QUERY, inventoryWidth } from "../shared/viewport.ts";

const editable = "input,textarea,[contenteditable]:not([contenteditable=false])";

function updateGrip(grip: HTMLElement, min: number, max: number, size: number) {
  if (grip.getAttribute("aria-valuemin") !== String(min)) grip.setAttribute("aria-valuemin", String(min));
  if (grip.getAttribute("aria-valuemax") !== String(max)) grip.setAttribute("aria-valuemax", String(max));
  if (grip.getAttribute("aria-valuenow") !== String(size)) grip.setAttribute("aria-valuenow", String(size));
  if (grip.getAttribute("aria-valuetext") !== `${size} pixels`) grip.setAttribute("aria-valuetext", `${size} pixels`);
}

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
  declare coarse: MediaQueryList;
  declare resizeFrame: number | null;
  declare sidebarWidth: number | null;
  declare lastSidebarWidth?: number;
  declare composer: ComposerLayout;
  declare composerResize: ResizeHandle;
  declare sidebarResize: ResizeHandle;
  declare coordinateViewport: (change: () => void) => void;
  declare changingViewport: boolean;
  private composerFrame = 0;
  private fullComposerResize = false;
  private viewportSettleTimers: number[] = [];
  private readonly homeScreen = "standalone" in navigator && navigator.standalone === true;

  constructor(ui: UIElements) {
    this.ui = ui;
    document.documentElement.toggleAttribute("data-ios-standalone", this.homeScreen);
    this.mobile = matchMedia(COMPACT_LAYOUT_QUERY);
    this.coarse = matchMedia(COARSE_POINTER_QUERY);
    this.resizeFrame = null;
    this.sidebarWidth = null;
    this.composer = new ComposerLayout(ui.message);
    this.coordinateViewport = (change) => change();
    this.changingViewport = false;
    this.composerResize = new ResizeHandle(ui["composer-resize"], {
      direction: "up", shiftStep: 40,
      size: () => this.composer.visibleInput.getBoundingClientRect().height,
      limits: () => this.composerLimits(),
      preferred: () => this.composer.manualHeight === null ? null : this.composer.manualHeight * this.composer.zoom,
      change: height => {
        this.composer.manualHeight = height === null ? null : Math.max(44, Math.round(height / this.composer.zoom));
        this.resizeComposer();
      },
    });
    this.sidebarResize = new ResizeHandle(ui["sidebar-resize"], {
      direction: "right", size: () => ui["session-panel"].getBoundingClientRect().width,
      limits: () => this.sidebarLimits(), preferred: () => this.sidebarWidth, change: width => this.setSidebarWidth(width),
    });
    ui["filter-toggle"].addEventListener("click", () => this.setFilters(!this.filtersOpen));
    ui["workspace-tabs"].addEventListener("scroll", () => {
      if (this.filtersOpen) this.setFilters(true, false);
    }, { passive: true });
    document.addEventListener("pointerdown", (event) => {
      if (!this.filtersOpen || !(event.target instanceof Node)) return;
      if (!popupContains(ui["registry-options"], event.target) && !ui["filter-toggle"].contains(event.target)) this.setFilters(false, false);
    });
    document.addEventListener("keydown", (event) => {
      if (event.defaultPrevented || this.filtersOpen && document.querySelector('[data-popup-owner="registry-options"]:not([data-closed])')) return;
      if (this.filtersOpen && event.key === "Escape" && event.target instanceof Node &&
          (ui["registry-options"].contains(event.target) || event.target === ui["filter-toggle"])) {
        event.preventDefault(); event.stopPropagation(); this.setFilters(false);
        return;
      }
      if (this.filtersOpen && event.target instanceof Node && ui["registry-options"].contains(event.target)) containFocus(event, ui["registry-options"]);
    });
    this.mobile.addEventListener("change", () => {
      this.composerResize.cancel();
      this.sidebarResize.cancel();
      this.setFilters(false, false);
      this.updateViewport();
    });
    this.coarse.addEventListener("change", () => this.updateViewport());
    const scheduleResize = () => {
      if (!this.resizeFrame) this.resizeFrame = requestAnimationFrame(() => {
        this.resizeFrame = null;
        this.updateViewport();
      });
    };
    const resize = () => {
      this.composerResize.cancel();
      scheduleResize();
    };
    const settle = () => {
      if (!this.mobile.matches && !this.coarse.matches) return;
      resize();
      this.scheduleViewportSettle();
    };
    const settleFocus = (event: FocusEvent) => {
      if (!this.mobile.matches && !this.coarse.matches) return;
      if (!(event.target instanceof Element) || !event.target.matches(editable)) return;
      // Only editable focus can change the keyboard viewport. Unlike an actual
      // viewport resize, blurring the composer must not cancel a new grip drag.
      scheduleResize();
      this.scheduleViewportSettle();
    };
    window.addEventListener("resize", resize);
    window.addEventListener("scroll", resize, { passive: true });
    window.addEventListener("orientationchange", settle);
    document.addEventListener("focusin", settleFocus);
    document.addEventListener("focusout", settleFocus);
    window.visualViewport?.addEventListener("resize", resize);
    window.visualViewport?.addEventListener("scroll", resize);
    ui.message.addEventListener("input", () => this.requestComposerResize(true));
    const composerObserver = new ResizeObserver(() => this.requestComposerResize());
    composerObserver.observe(ui.workspace);
    composerObserver.observe(ui["interaction-slot"]);
    composerObserver.observe(ui["message-form"]);
    this.updateViewport();
  }

  setFilters(open: boolean, restoreFocus = true) {
    const changed = this.filtersOpen !== open;
    if (open) {
      const panel = this.ui["registry-options"], toggle = this.ui["filter-toggle"];
      const anchor = toggle.getBoundingClientRect();
      const viewport = window.visualViewport, left = viewport?.offsetLeft ?? 0, top = viewport?.offsetTop ?? 0;
      const sidebar = this.ui["session-panel"].getBoundingClientRect();
      const bottom = toggle.closest(".sidebar-toolbar")?.getBoundingClientRect().bottom ?? anchor.bottom;
      const viewportWidth = viewport?.width ?? innerWidth;
      const availableWidth = Math.min(sidebar.width, viewportWidth) - 16;
      const width = this.mobile.matches ? availableWidth : Math.min(280, availableWidth);
      const x = Math.max(left + 8, Math.min(Math.max(sidebar.left + 8, anchor.right - width), left + viewportWidth - width - 8));
      panel.style.width = `${width}px`;
      panel.style.left = `${x}px`;
      panel.style.maxHeight = `${Math.max(80, top + (viewport?.height ?? innerHeight) - bottom - 16)}px`;
      panel.style.top = `${bottom + 8}px`;
    }
    if (!changed) return;
    setView("filtersOpen", open);
    if (!restoreFocus) return;
    if (!open) this.ui["filter-toggle"].focus({ preventScroll: true });
    else this.ui["registry-options"].querySelector<HTMLElement>('[aria-pressed="true"]')?.focus({ preventScroll: true });
  }

  get filtersOpen() { return view.filtersOpen; }

  clearViewportSettle() {
    for (const timer of this.viewportSettleTimers) window.clearTimeout(timer);
    this.viewportSettleTimers = [];
  }

  scheduleViewportSettle() {
    this.clearViewportSettle();
    for (const delay of [120, 360]) {
      this.viewportSettleTimers.push(window.setTimeout(() => this.updateViewport(), delay));
    }
  }

  close() {
    cancelAnimationFrame(this.composerFrame);
    this.composerFrame = 0;
    if (this.resizeFrame) {
      cancelAnimationFrame(this.resizeFrame);
      this.resizeFrame = null;
    }
    this.clearViewportSettle();
    this.composerResize.cancel();
    this.sidebarResize.cancel();
    this.setFilters(false, false);
  }

  requestComposerResize(textOnly = false) {
    this.fullComposerResize ||= !textOnly;
    if (!this.composerFrame) this.composerFrame = requestAnimationFrame(() => {
      this.composerFrame = 0;
      const input = this.ui.message;
      const onlyText = !this.fullComposerResize && !input.hidden;
      if (onlyText && this.composer.hasStableHeight(input)) return;
      this.resizeComposer(onlyText);
    });
  }

  resizeComposer(textOnly = false) {
    cancelAnimationFrame(this.composerFrame);
    this.composerFrame = 0;
    this.fullComposerResize = false;
    const input = this.composer.visibleInput;
    const height = input.getBoundingClientRect().height;
    if (!height) return false;
    const style = getComputedStyle(input);
    const wrappedHeight = textOnly && input === this.ui.message ? this.composer.wrappedTextHeight(style) : undefined;
    if (wrappedHeight !== undefined && input.style.height === `${wrappedHeight}px`) return false;
    const zoom = parseFloat(style.zoom) || 1;
    const { min, max } = this.composerLimits(height, zoom);
    const previous = input.style.height;
    const changed = this.composer.resize(input, style, Math.floor(max / zoom), change => this.changeViewport(change), wrappedHeight);
    const size = input.style.height === previous ? height : input.getBoundingClientRect().height;
    updateGrip(this.ui["composer-resize"], min, max, Math.round(size));
    return changed;
  }

  composerLimits(inputHeight = this.composer.visibleInput.getBoundingClientRect().height, zoom = this.composer.zoom) {
    const height = this.ui.workspace.clientHeight;
    const form = this.ui["message-form"];
    const style = getComputedStyle(form);
    const chrome = form.getBoundingClientRect().height - inputHeight
      + parseFloat(style.marginTop) + parseFloat(style.marginBottom);
    const available = height - this.ui["interaction-slot"].getBoundingClientRect().height;
    // The resize handle moves in viewport pixels; the input measures in local CSS pixels.
    const min = Math.round(44 * zoom);
    return { min, max: Math.max(min, Math.floor(Math.min(420 * zoom, available * .55, available - chrome - 120))) };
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
    const reserved = inset + (this.mobile.matches ? 0 : 480);
    const max = Math.max(1, Math.min(480, innerWidth - reserved));
    return { min: Math.min(this.mobile.matches ? 200 : 220, max), max };
  }

  setSidebarWidth(value: number | null) {
    const { min, max } = this.sidebarLimits();
    this.sidebarWidth = value === null ? null : Math.round(Math.max(min, Math.min(max, value)));
    this.applySidebarWidth();
  }

  applySidebarWidth(resizeViewport = false) {
    const { min, max } = this.sidebarLimits();
    const standard = this.mobile.matches ? Math.min(360, max * .75) : inventoryWidth();
    const width = Math.round(Math.max(min, Math.min(max, this.sidebarWidth ?? standard)));
    const root = document.documentElement;
    const value = `${width}px`;
    if (root.style.getPropertyValue("--sidebar-width") !== value) {
      this.changeViewport(() => {
        root.style.setProperty("--sidebar-width", value);
        this.resizeComposer();
      });
    } else if (resizeViewport) this.resizeComposer();
    updateGrip(this.ui["sidebar-resize"], min, max, width);
    if (width !== this.lastSidebarWidth) {
      this.lastSidebarWidth = width;
      document.dispatchEvent(new Event("abr:layout"));
    }
  }

  updateViewport() {
    if (document.visibilityState !== "visible") return;
    setView("compact", this.mobile.matches);
    const root = document.documentElement;
    if (root.dataset.compact !== String(this.mobile.matches)) root.dataset.compact = String(this.mobile.matches);
    const viewport = window.visualViewport;
    const unscaled = viewport && Math.abs(viewport.scale - 1) < .01;
    // Home Screen WebKit can subtract the status bar twice, then shrink both
    // JS heights with the keyboard. Measure against the unoccluded CSS root.
    const layout = this.homeScreen ? root.offsetHeight : innerHeight;
    const visible = unscaled ? Math.round(viewport.height) : layout;
    const inset = layout - visible;
    const safeTop = this.homeScreen ? parseFloat(getComputedStyle(this.ui.app).paddingTop) : 0;
    const covered = inset > safeTop;
    const keyboard = covered && inset > 40 && !!document.activeElement?.matches(editable);
    const height = covered ? `${visible}px` : "";
    const top = keyboard && viewport ? `${Math.round(Math.max(0, Math.min(viewport.offsetTop, inset)))}px` : "";
    if (unscaled && !keyboard && window.scrollY !== 0) window.scrollTo(0, 0);
    if (root.style.getPropertyValue("--viewport-height") !== height ||
        root.style.getPropertyValue("--viewport-top") !== top || root.dataset.keyboardOpen !== String(keyboard)) {
      this.changeViewport(() => {
        root.style.setProperty("--viewport-height", height);
        root.style.setProperty("--viewport-top", top);
        root.dataset.keyboardOpen = String(keyboard);
        this.applySidebarWidth(true);
      });
    } else {
      this.applySidebarWidth(true);
    }
    if (this.filtersOpen) this.setFilters(true, false);
  }
}
