interface ResizeOptions {
  grip: HTMLElement;
  input: HTMLTextAreaElement;
  visibleInput?: () => HTMLElement;
  limits(): { min: number; max: number };
  preferred(): number | null;
  change(height: number | null): void;
}

export class ComposerResize {
  private drag: { id: number; y: number; height: number; previous: number | null } | null = null;
  private frame: number | null = null;
  private pending = 0;
  private options: ResizeOptions;

  constructor(options: ResizeOptions) {
    this.options = options;
    const { grip, input } = options;
    grip.addEventListener("pointerdown", event => {
      if (!event.isPrimary || event.button !== 0) return;
      event.preventDefault();
      this.drag = { id: event.pointerId, y: event.clientY, height: (options.visibleInput?.() ?? input).getBoundingClientRect().height, previous: options.preferred() };
      this.pending = this.drag.height;
      grip.setPointerCapture(event.pointerId);
      grip.focus({ preventScroll: true });
      document.documentElement.classList.add("composer-resizing");
    });
    grip.addEventListener("pointermove", event => {
      if (this.drag?.id !== event.pointerId) return;
      this.pending = this.drag.height + this.drag.y - event.clientY;
      if (this.frame === null) this.frame = requestAnimationFrame(() => { this.frame = null; this.apply(this.pending); });
    });
    grip.addEventListener("pointerup", event => {
      if (this.drag?.id !== event.pointerId) return;
      this.pending = this.drag.height + this.drag.y - event.clientY;
      this.finish(false);
    });
    grip.addEventListener("pointercancel", () => this.cancel());
    grip.addEventListener("lostpointercapture", () => this.cancel());
    grip.addEventListener("dblclick", () => options.change(null));
    grip.addEventListener("keydown", event => {
      const { min, max } = options.limits();
      const height = (options.visibleInput?.() ?? input).getBoundingClientRect().height;
      const step = event.shiftKey ? 40 : 10;
      if (event.key === "Escape" && this.drag) this.cancel();
      else if (event.key === "ArrowUp") this.apply(height + step);
      else if (event.key === "ArrowDown") this.apply(height - step);
      else if (event.key === "Home") this.apply(min);
      else if (event.key === "End") this.apply(max);
      else if (event.key === "Enter") options.change(null);
      else return;
      event.preventDefault();
      event.stopPropagation();
    });
  }

  private apply(height: number) {
    const { min, max } = this.options.limits();
    this.options.change(Math.round(Math.min(max, Math.max(min, height))));
  }

  private finish(cancel: boolean) {
    const drag = this.drag;
    if (!drag) return;
    this.drag = null;
    if (this.frame !== null) cancelAnimationFrame(this.frame);
    this.frame = null;
    document.documentElement.classList.remove("composer-resizing");
    if (cancel) this.options.change(drag.previous);
    else this.apply(this.pending);
    if (this.options.grip.hasPointerCapture(drag.id)) this.options.grip.releasePointerCapture(drag.id);
  }

  cancel() { this.finish(true); }

  update() {
    const { min, max } = this.options.limits();
    const height = Math.round((this.options.visibleInput?.() ?? this.options.input).getBoundingClientRect().height);
    this.options.grip.setAttribute("aria-valuemin", String(min));
    this.options.grip.setAttribute("aria-valuemax", String(max));
    this.options.grip.setAttribute("aria-valuenow", String(height));
    this.options.grip.setAttribute("aria-valuetext", `${height} pixels`);
  }
}
