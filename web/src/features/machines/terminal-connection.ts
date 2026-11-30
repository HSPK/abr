import { terminalEventSchema } from "../../../../src/protocol/machine-terminal-protocol.ts";

type State = "connecting" | "connected" | "paused" | "exited" | "error";
interface Options {
  machineId: string; terminalId: string;
  dimensions(): { cols: number; rows: number };
  reset(cols: number, rows: number): void;
  write(data: string): Promise<void>;
  state(state: State, message?: string): void;
}
export class TerminalConnection {
  private socket: WebSocket | undefined;
  private active = false;
  private disposed = false;
  private exited = false;
  private ready = false;
  private fatal = false;
  private version = 0;
  private delay = 500;
  private reconnect: ReturnType<typeof setTimeout> | undefined;
  private inputTimer: ReturnType<typeof setTimeout> | undefined;
  private inputDeadline: ReturnType<typeof setTimeout> | undefined;
  private attachDeadline: ReturnType<typeof setTimeout> | undefined;
  private inputSequence = 0;
  private pendingInput: { data: string; binary: boolean }[] = [];
  private pendingSize = 0;
  private inFlight: number | undefined;
  private render = Promise.resolve();
  private lastSize = "";
  private unconfirmedThrough = 0;
  private unsent = false;
  private notice = "";
  private readonly options: Options;
  private readonly onlineTarget = typeof window === "undefined" ? undefined : window;
  private readonly online = () => {
    if (this.fatal || this.exited || !this.active || this.disposed || this.socket) return;
    this.delay = 500;
    clearTimeout(this.reconnect); this.reconnect = undefined;
    this.connect();
  };
  constructor(options: Options) {
    this.options = options;
    this.onlineTarget?.addEventListener("online", this.online);
  }

  setActive(active: boolean) {
    if (this.disposed || this.active === active) return;
    this.active = active;
    if (active) { if (!this.fatal && !this.exited) this.connect(); }
    else {
      this.flushBeforePause();
      this.disconnect();
      if (!this.fatal) this.options.state(this.exited ? "exited" : "paused");
    }
  }
  retry() {
    if (this.disposed || !this.active || this.exited) return;
    this.fatal = false; this.disconnect(); this.connect();
  }
  private connect() {
    if (this.disposed || !this.active || this.socket || this.fatal || this.exited) return;
    clearTimeout(this.reconnect); this.reconnect = undefined;
    const url = new URL("/bridge/machine-terminal", location.href);
    url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
    const socket = new WebSocket(url);
    this.socket = socket;
    const version = ++this.version;
    let received = 0;
    let reset = false;
    this.options.state("connecting");
    this.attachDeadline = setTimeout(() => this.dropTransient("Terminal restoration timed out. Reconnecting…"), 20000);
    const current = () => !this.disposed && this.socket === socket && version === this.version;
    socket.onopen = () => {
      if (current()) {
        const dimensions = this.options.dimensions();
        this.lastSize = JSON.stringify(dimensions);
        this.send({ type: "attach", machineId: this.options.machineId, terminalId: this.options.terminalId, ...dimensions });
      }
    };
    socket.onmessage = event => {
      if (!current()) return;
      try {
        const message = terminalEventSchema.parse(JSON.parse(event.data));
        if (message.type === "reset") {
          if (reset) throw new Error("Repeated terminal reset");
          reset = true;
          received = 0;
          this.render = this.render.then(() => { if (current()) this.options.reset(message.cols, message.rows); })
            .catch(() => { if (current()) this.fail("Terminal output could not be rendered"); });
        } else if (message.type === "data") {
          if (!reset || message.cursor !== received + message.data.length) throw new Error("Terminal output order changed");
          received = message.cursor;
          this.render = this.render.then(async () => {
            if (!current()) return;
            await this.options.write(message.data);
            if (current()) this.send({ type: "ack", cursor: message.cursor });
          }).catch(() => { if (current()) this.fail("Terminal output could not be rendered"); });
        } else if (message.type === "ready") {
          if (!reset) throw new Error("Terminal snapshot was not received");
          clearTimeout(this.attachDeadline); this.attachDeadline = undefined;
          this.inputSequence = message.inputSequence;
          this.ready = true; this.delay = 500;
          this.notice = this.unsent || message.inputSequence < this.unconfirmedThrough ? "Unconfirmed input was not replayed. Check the restored terminal before continuing." : "";
          this.options.state("connected", this.notice);
          this.resize();
        } else if (message.type === "input-ack") {
          if (this.inFlight !== message.sequence) throw new Error("Terminal input receipt changed");
          this.inputSequence = message.sequence; this.inFlight = undefined;
          clearTimeout(this.inputDeadline); this.inputDeadline = undefined;
          this.flush();
        } else if (message.type === "exit") {
          this.exited = true; this.ready = false;
          this.options.state("exited", `Process exited (${message.exitCode ?? "unknown"})`);
          this.disconnect();
        } else this.fail(message.message);
      } catch { this.fail("Incompatible terminal stream. Reload the page."); }
    };
    socket.onclose = event => {
      if (!current()) return;
      const uncertain = this.inFlight !== undefined || this.pendingSize > 0;
      this.rememberInput();
      this.socket = undefined; this.ready = false; this.version++;
      clearTimeout(this.attachDeadline); this.attachDeadline = undefined;
      this.discardInput();
      if (event.code === 4401 || event.code === 1008 || event.code === 4000) this.fatal = true;
      this.options.state("error", event.code === 4401 ? "Sign in again to reconnect the terminal."
        : uncertain ? "Connection interrupted. Unconfirmed input was not replayed." : "Terminal disconnected.");
      this.scheduleReconnect();
    };
  }
  input(data: string, binary = false) {
    if (!this.ready || !this.active || this.disposed || this.exited || !data) return;
    if (this.notice) { this.notice = ""; this.unsent = false; this.unconfirmedThrough = 0; this.options.state("connected"); }
    if (this.pendingSize + data.length > 32768) { this.fail("Input buffer is full. Unsent input was discarded."); return; }
    const last = this.pendingInput.at(-1);
    if (last?.binary === binary) last.data += data;
    else this.pendingInput.push({ data, binary });
    this.pendingSize += data.length;
    this.inputTimer ??= setTimeout(() => { this.inputTimer = undefined; this.flush(); }, 8);
  }
  private flush() {
    if (this.inFlight !== undefined || !this.ready || !this.active || !this.pendingInput.length) return;
    const item = this.pendingInput[0]!;
    let length = Math.min(8192, item.data.length);
    if (length < item.data.length && /[\uD800-\uDBFF]/.test(item.data[length - 1]!)) length--;
    const data = item.data.slice(0, length);
    item.data = item.data.slice(length); this.pendingSize -= length;
    if (!item.data) this.pendingInput.shift();
    const sequence = this.inputSequence + 1;
    this.inFlight = sequence;
    if (this.send({ type: "input", sequence, data, binary: item.binary })) {
      this.inputDeadline = setTimeout(() => this.dropTransient("Terminal input acknowledgement timed out. Unconfirmed input was not replayed. Reconnecting…"), 20000);
    }
  }
  private flushBeforePause() {
    if (!this.ready || this.socket?.readyState !== WebSocket.OPEN) return;
    let sequence = this.inFlight ?? this.inputSequence;
    // Finish already-entered input on the ordered socket before its close frame, without replaying it.
    while (this.pendingInput.length) {
      const item = this.pendingInput[0]!;
      let length = Math.min(8192, item.data.length);
      if (length < item.data.length && /[\uD800-\uDBFF]/.test(item.data[length - 1]!)) length--;
      const data = item.data.slice(0, length);
      item.data = item.data.slice(length); this.pendingSize -= length;
      if (!item.data) this.pendingInput.shift();
      this.inFlight = ++sequence;
      if (!this.send({ type: "input", sequence, data, binary: item.binary })) break;
    }
  }
  private rememberInput() {
    this.unconfirmedThrough = Math.max(this.unconfirmedThrough, this.inFlight ?? this.inputSequence);
    this.unsent ||= this.pendingSize > 0;
  }
  resize() {
    if (!this.ready || !this.active) return;
    const dimensions = this.options.dimensions(), key = JSON.stringify(dimensions);
    if (key !== this.lastSize && this.send({ type: "resize", ...dimensions })) this.lastSize = key;
  }
  private send(message: object) {
    if (this.socket?.readyState !== WebSocket.OPEN || this.socket.bufferedAmount > 65536) {
      this.dropTransient("Terminal connection stalled. Unconfirmed input was not replayed. Reconnecting…"); return false;
    }
    this.socket.send(JSON.stringify(message));
    return true;
  }
  private fail(message: string) {
    this.fatal = true; this.ready = false;
    this.disconnect(); this.options.state("error", message);
  }
  private scheduleReconnect() {
    if (this.fatal || this.exited || !this.active || this.disposed) return;
    clearTimeout(this.reconnect);
    const jitter = 0.75 + Math.random() * 0.5;
    this.reconnect = setTimeout(() => { this.reconnect = undefined; this.connect(); }, Math.round(this.delay * jitter));
    this.delay = Math.min(15000, this.delay * 2);
  }
  private dropTransient(message: string) {
    this.disconnect();
    this.options.state("error", message);
    this.scheduleReconnect();
  }
  private discardInput() {
    clearTimeout(this.inputTimer); this.inputTimer = undefined;
    clearTimeout(this.inputDeadline); this.inputDeadline = undefined;
    this.pendingInput = []; this.pendingSize = 0; this.inFlight = undefined;
  }
  private disconnect() {
    clearTimeout(this.reconnect); this.reconnect = undefined;
    clearTimeout(this.attachDeadline); this.attachDeadline = undefined;
    const socket = this.socket;
    this.rememberInput();
    this.socket = undefined; this.ready = false; this.version++;
    this.discardInput();
    socket?.close(1000, "View detached");
  }
  dispose() {
    this.disposed = true;
    this.onlineTarget?.removeEventListener("online", this.online);
    this.disconnect();
  }
}
