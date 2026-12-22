export type ResizeDirection = "right" | "left" | "up" | "down";

interface ResizeOptions {
  direction: ResizeDirection;
  size(): number;
  limits(): { min: number; max: number };
  preferred(): number | null;
  change(size: number | null): void;
  disabled?: boolean;
  shiftStep?: number;
}

export class ResizeHandle {
  private static readonly active = new Set<ResizeHandle>();
  private drag: { id: number; coordinate: number; size: number; previous: number | null } | null = null;
  private frame = 0;
  private pending = 0;
  private readonly listeners = new AbortController();
  private readonly grip: HTMLElement;
  private readonly options: ResizeOptions;
  private readonly horizontal: boolean;
  private readonly sign: number;

  constructor(grip: HTMLElement, options: ResizeOptions) {
    this.grip = grip;
    this.options = options;
    this.horizontal = options.direction === "up" || options.direction === "down";
    this.sign = options.direction === "up" || options.direction === "left" ? -1 : 1;
    const listeners = { signal: this.listeners.signal };
    grip.addEventListener("pointerdown", event => {
      if (options.disabled || this.drag || !event.isPrimary || event.button !== 0) return;
      event.preventDefault();
      this.drag = { id: event.pointerId, coordinate: this.coordinate(event), size: options.size(), previous: options.preferred() };
      this.pending = this.drag.size;
      grip.setPointerCapture(event.pointerId);
      grip.focus({ preventScroll: true });
      ResizeHandle.active.add(this);
      this.updateActive();
    }, listeners);
    grip.addEventListener("pointermove", event => {
      if (this.drag?.id !== event.pointerId) return;
      this.pending = this.drag.size + this.sign * (this.coordinate(event) - this.drag.coordinate);
      if (!this.frame) this.frame = requestAnimationFrame(() => { this.frame = 0; this.apply(this.pending, options.preferred()); });
    }, listeners);
    grip.addEventListener("pointerup", event => {
      if (this.drag?.id !== event.pointerId) return;
      this.pending = this.drag.size + this.sign * (this.coordinate(event) - this.drag.coordinate);
      this.finish(false);
    }, listeners);
    const cancel = (event: PointerEvent) => { if (this.drag?.id === event.pointerId) this.cancel(); };
    grip.addEventListener("pointercancel", cancel, listeners);
    grip.addEventListener("lostpointercapture", cancel, listeners);
    grip.addEventListener("dblclick", () => { if (!options.disabled) options.change(null); }, listeners);
    grip.addEventListener("keydown", event => {
      if (options.disabled) return;
      const { min, max } = options.limits();
      const step = event.shiftKey ? options.shiftStep ?? 50 : 10;
      if (event.key === "Escape" && this.drag) this.cancel();
      else if (event.key === (this.horizontal ? "ArrowUp" : "ArrowLeft")) this.apply(options.size() - this.sign * step);
      else if (event.key === (this.horizontal ? "ArrowDown" : "ArrowRight")) this.apply(options.size() + this.sign * step);
      else if (event.key === "Home") this.apply(min);
      else if (event.key === "End") this.apply(max);
      else if (event.key === "Enter") options.change(null);
      else return;
      event.preventDefault();
      event.stopPropagation();
    }, listeners);
  }

  private coordinate(event: PointerEvent) { return this.horizontal ? event.clientY : event.clientX; }
  private updateActive() {
    this.grip.toggleAttribute("data-resizing", ResizeHandle.active.has(this));
    document.documentElement.classList.toggle("pane-resizing", ResizeHandle.active.size > 0);
    document.documentElement.classList.toggle("pane-resizing-y", [...ResizeHandle.active].some(handle => handle.horizontal));
  }
  private apply(size: number, preferred?: number | null) {
    const { min, max } = this.options.limits();
    const next = Math.min(max, Math.max(min, Math.round(size)));
    if (next !== preferred) this.options.change(next);
  }

  private finish(cancel: boolean) {
    const drag = this.drag;
    if (!drag) return;
    this.drag = null;
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    ResizeHandle.active.delete(this);
    this.updateActive();
    if (cancel) this.options.change(drag.previous);
    else this.apply(this.pending, this.options.preferred());
    if (this.grip.hasPointerCapture(drag.id)) this.grip.releasePointerCapture(drag.id);
  }

  cancel() { this.finish(true); }
  dispose() { this.cancel(); this.listeners.abort(); }

  update() {
    const { min, max } = this.options.limits();
    const size = Math.round(this.options.size());
    this.grip.setAttribute("aria-valuemin", String(min));
    this.grip.setAttribute("aria-valuemax", String(max));
    this.grip.setAttribute("aria-valuenow", String(size));
    this.grip.setAttribute("aria-valuetext", `${size} pixels`);
  }
}
