import { ComposerLayout } from "../features/composer/layout.ts";
import { ResizeHandle } from "../shared/resize.ts";
import type { UIElements } from "../shared/dom.ts";
import { view, setView } from "./state.ts";
import { COMPACT_LAYOUT_QUERY, COARSE_POINTER_QUERY, inventoryWidth } from "../shared/viewport.ts";

const editable = "input,textarea,[contenteditable]:not([contenteditable=false])";

function updateGrip(grip: HTMLElement, min: number, max: number, size: number) {
  if (grip.getAttribute("aria-valuemin") !== String(min)) grip.setAttribute("aria-valuemin", String(min));
  if (grip.getAttribute("aria-valuemax") !== String(max)) grip.setAttribute("aria-valuemax", String(max));
  if (grip.getAttribute("aria-valuenow") !== String(size)) grip.setAttribute("aria-valuenow", String(size));
  if (grip.getAttribute("aria-valuetext") !== `${size} pixels`) grip.setAttribute("aria-valuetext", `${size} pixels`);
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
  private earlyComposerFrame = 0;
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
    ui.message.addEventListener("input", event => {
      this.requestComposerResize(true);
      if (!ui.message.hidden) this.resizeAfterEdit(event);
    });
    const composerObserver = new ResizeObserver(() => this.requestComposerResize());
    composerObserver.observe(ui.workspace);
    composerObserver.observe(ui["interaction-slot"]);
    composerObserver.observe(ui["message-form"]);
    this.updateViewport();
  }

  setFilters(open: boolean, restoreFocus = true) {
    if (this.filtersOpen === open) return;
    setView("filtersOpen", open);
    if (!open && restoreFocus) this.ui["filter-toggle"].focus({ preventScroll: true });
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

  // Explicit breaks and clearing a draft can change the box immediately.
  // Coalesce a synchronous burst without waiting for the next frame.
  resizeAfterEdit(event: Event) {
    const frame = this.composerFrame;
    if (!frame || this.earlyComposerFrame === frame || this.composer.manualHeight !== null) return;
    const edit = event instanceof InputEvent ? event : undefined;
    // Chromium can emit a separate insertText with null data for a rich line break.
    const richBreak = this.ui.message.hidden && edit?.inputType === "insertText" && edit.data === null;
    if (edit?.isComposing || (this.ui.message.textLength && !richBreak && edit?.inputType !== "insertLineBreak" &&
        edit?.inputType !== "insertParagraph" && edit?.inputType !== "insertFromPaste" && !edit?.data?.includes("\n"))) return;
    this.earlyComposerFrame = frame;
    queueMicrotask(() => {
      if (this.composerFrame !== frame || this.fullComposerResize) return;
      this.resizeComposer(!this.ui.message.hidden);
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
  }
}
