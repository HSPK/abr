import { createHash } from "node:crypto";
import headless from "@xterm/headless";
import { SerializeAddon } from "@xterm/addon-serialize";
import type { IPty } from "node-pty";
import { HttpError } from "../shared/service.js";
import type { TerminalControl, TerminalSink } from "../protocol/machine-terminal-protocol.js";

const HIGH = 256 * 1024;
const LOW = 64 * 1024;
const WINDOW = 32 * 1024;
const SNAPSHOT_LIMIT = 2 * 1024 * 1024;

// WeTTY's consumed-output commits and xterm's watermarks, adapted to erga's two-hop transport.
export class MachineTerminal {
  readonly screen: headless.Terminal;
  private readonly serializer = new SerializeAddon();
  private channel: OutputChannel | undefined;
  private buffered = 0;
  private paused = false;
  private disposed = false;
  private inputHash = "";
  private readonly listeners: { dispose(): void }[] = [];
  exited = false;
  exitCode: number | null = null;
  inputSequence = 0;
  lastUsed = Date.now();

  constructor(readonly process: IPty, readonly cwd: string, readonly signature: string, readonly login = false) {
    this.screen = new headless.Terminal({ cols: process.cols, rows: process.rows, scrollback: 200, allowProposedApi: true });
    this.screen.loadAddon(this.serializer);
    this.listeners.push(this.screen.onData(data => {
      if (!this.channel && !this.exited && !this.disposed) this.process.write(data);
    }));
    this.listeners.push(process.onData(data => {
      if (this.disposed) return;
      this.buffered += data.length;
      if (this.buffered > 1024 * 1024) { this.channel?.fail("Terminal output exceeded its processing budget"); this.close(); return; }
      this.flow();
      this.screen.write(data, () => {
        if (this.disposed) return;
        this.buffered -= data.length;
        this.channel?.enqueue(data);
        this.flow();
      });
    }));
    this.listeners.push(process.onExit(event => {
      this.screen.write("", () => {
        if (this.disposed) return;
        this.exited = true; this.exitCode = event.exitCode;
        this.channel?.pump();
      });
    }));
  }
  attach(send: TerminalSink, cols: number, rows: number, detached: () => void) {
    if (this.disposed) throw new HttpError(404, "Terminal is closed");
    if (this.channel) throw new HttpError(409, "Terminal is already attached in another window");
    this.lastUsed = Date.now();
    this.resize(cols, rows);
    const channel = new OutputChannel(this, send, () => {
      if (this.channel === channel) { this.channel = undefined; this.flow(); }
      detached();
    });
    this.channel = channel;
    this.screen.write("", () => {
      if (this.disposed || this.channel !== channel) return;
      try {
        const snapshot = this.serializer.serialize();
        if (snapshot.length > SNAPSHOT_LIMIT) { channel.fail("Terminal screen exceeds the restore budget"); return; }
        channel.start(snapshot);
      } catch { channel.fail("Terminal screen could not be restored"); }
    });
    return channel;
  }
  input(sequence: number, data: string, binary = false) {
    if (this.exited || this.disposed) throw new HttpError(409, "Terminal process has exited");
    const hash = createHash("sha256").update(JSON.stringify([data, binary])).digest("hex");
    if (sequence === this.inputSequence && hash === this.inputHash) return;
    if (sequence !== this.inputSequence + 1) throw new HttpError(409, "Terminal input sequence changed; input was not replayed");
    this.inputSequence = sequence; this.inputHash = hash; this.lastUsed = Date.now();
    this.process.write(binary ? Buffer.from(data, "binary") : data);
  }
  resize(cols: number, rows: number) {
    if (this.disposed) return;
    if (this.process.cols === cols && this.process.rows === rows && this.screen.cols === cols && this.screen.rows === rows) return;
    if (!this.exited) this.process.resize(cols, rows);
    this.screen.resize(cols, rows);
  }
  flow() {
    if (this.disposed || this.exited) return;
    const pending = this.buffered + (this.channel?.pending ?? 0);
    if (!this.paused && pending >= HIGH) { this.paused = true; this.process.pause(); }
    else if (this.paused && pending <= LOW) { this.paused = false; this.process.resume(); }
  }
  close() {
    if (this.disposed) return;
    this.disposed = true;
    this.channel?.fail("Terminal closed");
    for (const listener of this.listeners) listener.dispose();
    if (!this.exited) { try { this.process.kill(); } catch {} }
    this.screen.dispose();
  }
}

export class OutputChannel {
  private queue: string[] = [];
  private queued = 0;
  private sent = 0;
  private acknowledged = 0;
  private snapshotEnd = 0;
  private started = false;
  private ready = false;
  private exitSent = false;
  private closed = false;
  private timer: NodeJS.Timeout | undefined;
  constructor(private readonly terminal: MachineTerminal, private readonly send: TerminalSink, private readonly detached: () => void) {}
  get pending() { return this.queued + this.sent - this.acknowledged; }
  start(snapshot: string) {
    if (this.closed) return;
    // Output parsed before this barrier is already represented by the snapshot.
    this.queue = []; this.queued = 0;
    if (!this.emit({ type: "reset", cols: this.terminal.screen.cols, rows: this.terminal.screen.rows })) return;
    this.started = true; this.snapshotEnd = snapshot.length;
    this.enqueue(snapshot);
  }
  enqueue(data: string) {
    if (this.closed) return;
    if (data) { this.queue.push(data); this.queued += data.length; }
    if (this.pending > SNAPSHOT_LIMIT + HIGH) { this.fail("Terminal client stopped consuming output"); return; }
    this.pump();
    this.terminal.flow();
  }
  pump() {
    if (this.closed || !this.started) return;
    while (this.queue.length && this.sent - this.acknowledged < WINDOW) {
      const first = this.queue[0]!;
      let length = Math.min(8192, WINDOW - (this.sent - this.acknowledged), first.length);
      if (length < first.length && /[\uD800-\uDBFF]/.test(first[length - 1]!)) length--;
      if (!length) break;
      const data = first.slice(0, length);
      if (length === first.length) this.queue.shift(); else this.queue[0] = first.slice(length);
      this.queued -= length; this.sent += length;
      if (!this.emit({ type: "data", data, cursor: this.sent })) return;
      this.armDeadline();
    }
    if (!this.ready && this.acknowledged >= this.snapshotEnd) {
      this.ready = true;
      if (!this.emit({ type: "ready", inputSequence: this.terminal.inputSequence })) return;
    }
    if (this.terminal.exited && !this.pending && !this.exitSent) {
      this.exitSent = true;
      this.emit({ type: "exit", exitCode: this.terminal.exitCode });
    }
  }
  control(command: Exclude<TerminalControl, { type: "attach" }>) {
    if (this.closed) return;
    this.terminal.lastUsed = Date.now();
    if (command.type === "detach") { this.close(); return; }
    if (command.type === "ack") {
      if (command.cursor < this.acknowledged || command.cursor > this.sent) throw new HttpError(400, "Invalid terminal output acknowledgement");
      if (command.cursor === this.acknowledged) return;
      this.acknowledged = command.cursor;
      clearTimeout(this.timer); this.timer = undefined;
      this.pump();
      if (this.sent > this.acknowledged) this.armDeadline();
      this.terminal.flow();
    } else if (command.type === "input") {
      if (!this.ready) throw new HttpError(409, "Wait for terminal restoration before sending input");
      this.terminal.input(command.sequence, command.data, command.binary);
      this.emit({ type: "input-ack", sequence: command.sequence });
    } else {
      this.terminal.resize(command.cols, command.rows);
    }
  }
  private emit(event: Parameters<TerminalSink>[0]) {
    if (this.closed) return false;
    if (!this.send(event)) { this.close(); return false; }
    return true;
  }
  private armDeadline() {
    this.timer ??= setTimeout(() => this.fail("Terminal output acknowledgement timed out"), 20000);
    this.timer.unref();
  }
  fail(message: string) {
    if (this.closed) return;
    this.emit({ type: "error", message });
    this.close();
  }
  close() {
    if (this.closed) return;
    this.closed = true; clearTimeout(this.timer);
    this.queue = []; this.queued = 0;
    this.detached();
  }
}
