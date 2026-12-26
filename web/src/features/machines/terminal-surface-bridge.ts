import { previewAddress } from "../../../../src/protocol/browser-preview.ts";

interface Options {
  fontSize(): number; preferWebgl(): boolean;
  ready(cols: number, rows: number): void;
  resize(cols: number, rows: number): void;
  active(value: boolean): void;
  input(data: string, binary: boolean): void;
  results(index: number, count: number): void;
  selection(value: boolean): void;
  copy(text: string): void;
  preview?: ((href: string) => void) | undefined;
  find(): void;
  error(message: string): void;
  resetting(): void;
}
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object";
const count = (value: unknown, min: number, max: number): value is number => typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;

export class TerminalSurfaceBridge {
  private readonly pending = new Map<number, { resolve(): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }>();
  private sequence = 0;
  private revision = 0;
  private enabled = false;
  private disposed = false;
  private loaded = false;
  private readonly loadTimer: ReturnType<typeof setTimeout>;
  constructor(private readonly frame: HTMLIFrameElement, private readonly options: Options) {
    window.addEventListener("message", this.receive);
    frame.addEventListener("load", this.configure);
    this.loadTimer = setTimeout(() => options.error("Terminal renderer did not load. Reload the page."), 15000);
  }
  private readonly configure = () => this.send({
    type: "configure", fontSize: this.options.fontSize(), preferWebgl: this.options.preferWebgl(), active: this.enabled,
  });
  private readonly receive = (event: MessageEvent) => {
    if (this.disposed || event.source !== this.frame.contentWindow || event.origin !== location.origin || !record(event.data) || event.data.channel !== "abr-terminal") return;
    const message = event.data;
    if (message.type === "loaded") {
      this.loaded = false;
      this.options.resetting();
      for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.resolve(); }
      this.pending.clear();
      this.configure();
    }
    else if (message.type === "ready" && count(message.cols, 2, 400) && count(message.rows, 1, 200)) {
      clearTimeout(this.loadTimer); this.loaded = true;
      this.send({ type: "active", active: this.enabled, revision: this.revision });
      this.options.ready(message.cols, message.rows);
    } else if (message.type === "resize" && count(message.cols, 2, 400) && count(message.rows, 1, 200)) this.options.resize(message.cols, message.rows);
    else if (message.type === "active" && message.revision === this.revision && message.active === this.enabled) this.options.active(this.enabled);
    else if (message.type === "written" && typeof message.id === "number") {
      const pending = this.pending.get(message.id);
      if (pending) { clearTimeout(pending.timer); this.pending.delete(message.id); pending.resolve(); }
    } else if (message.type === "input" && typeof message.data === "string" && message.data.length <= 32768) this.options.input(message.data, message.binary === true);
    else if (message.type === "selection-state" && typeof message.selected === "boolean") this.options.selection(message.selected);
    else if (message.type === "selection" && typeof message.text === "string" && message.text.length <= 1024 * 1024) this.options.copy(message.text);
    else if (message.type === "results" && count(message.index, -1, 1000000) && count(message.count, 0, 1000000)) this.options.results(message.index, message.count);
    else if (message.type === "find") this.options.find();
    else if (message.type === "error" && typeof message.message === "string") this.options.error(message.message.slice(0, 1024));
    else if (message.type === "link" && typeof message.uri === "string" && message.uri.length <= 8192) {
      try {
        const url = new URL(message.uri);
        if (url.username || url.password) return;
        if (this.enabled && this.options.preview && previewAddress(message.uri)) this.options.preview(url.href);
        else if (url.protocol === "http:" || url.protocol === "https:") window.open(url.href, "_blank", "noopener,noreferrer");
      } catch {}
    }
  };
  send(message: object) {
    if (!this.disposed) this.frame.contentWindow?.postMessage({ channel: "abr-terminal", ...message }, location.origin);
  }
  setActive(value: boolean) {
    if (this.enabled === value) return;
    this.enabled = value; this.revision++;
    // The surface acknowledges after its prior input messages, so switching tabs does not lose typed input.
    if (this.loaded) this.send({ type: "active", active: value, revision: this.revision });
  }
  write(data: string) {
    if (this.disposed) return Promise.resolve();
    const id = ++this.sequence;
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error("Terminal renderer did not consume output")); }, 15000);
      this.pending.set(id, { resolve, reject, timer });
      this.send({ type: "write", id, data });
    });
  }
  dispose() {
    this.disposed = true; clearTimeout(this.loadTimer);
    window.removeEventListener("message", this.receive); this.frame.removeEventListener("load", this.configure);
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.resolve(); }
    this.pending.clear();
  }
}
