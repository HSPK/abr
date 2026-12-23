import { Worker } from "node:worker_threads";
import { isReceiptRead, type StoreCall, type StoreCalls } from "./store-protocol.js";
import { PersistenceError, type PersistenceOptions } from "./store-persistence.js";

interface ReadJob {
  id: number;
  call: StoreCall;
  bytes: number;
  deadline: number;
  timer: NodeJS.Timeout;
  expired: boolean;
  resolve(value: unknown): void;
  reject(error: Error): void;
}

/** Keep WAL receipt reads responsive without bypassing any durable mutation. */
export class StoreReader {
  private readonly worker: Worker;
  private readonly ready: Promise<void>;
  private readonly queue = new Set<ReadJob>();
  private flight: ReadJob | undefined;
  private bytes = 0;
  private nextId = 0;
  private failure: PersistenceError | undefined;
  private closed = false;
  private readonly timeoutMs: number;
  private readonly maxBytes: number;
  private readonly maxJobs: number;

  /** Start the read-only worker with independent queue and initialization limits. */
  constructor(path: string, options: PersistenceOptions) {
    this.timeoutMs = options.timeoutMs ?? 5000;
    this.maxBytes = options.maxQueueBytes ?? 32 * 1024 * 1024;
    this.maxJobs = options.maxQueueWrites ?? 4096;
    this.worker = new Worker(new URL("./store-worker.js", import.meta.url), {
      workerData: { path, readOnly: true, ...(options.readGate ? { writeGate: options.readGate } : {}) },
    });
    let resolveReady!: () => void, rejectReady!: (error: Error) => void;
    this.ready = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
    const timer = setTimeout(() => this.fail("Receipt reader initialization timed out."), options.startupTimeoutMs ?? 30000);
    this.worker.on("message", (message: {
      type: string; id?: number; result?: unknown; expired?: boolean; error?: { message: string };
    }) => {
      if (this.closed || this.failure) return;
      if (message.type === "ready") { clearTimeout(timer); resolveReady(); }
      else if (message.type === "result" && this.flight && this.flight.id === message.id) {
        const job = this.flight;
        this.flight = undefined; this.bytes -= job.bytes; clearTimeout(job.timer);
        if (!job.expired) {
          if (message.error) job.reject(new PersistenceError(message.error.message));
          else if (message.expired || Date.now() >= job.deadline) job.reject(this.timeoutError(job));
          else job.resolve(message.result);
        }
        this.pump();
      } else this.fail("Receipt reader failed. Delivery confirmation will resume after storage recovers.");
    });
    this.worker.on("error", () => this.fail("Receipt reader worker failed."));
    this.worker.on("exit", () => {
      clearTimeout(timer);
      if (!this.closed) this.fail("Receipt reader stopped before its response was confirmed.");
    });
    this.rejectReady = error => { clearTimeout(timer); rejectReady(error); };
  }
  private rejectReady: (error: Error) => void;

  /** Finish startup before exposing independent reads to the runtime store. */
  initialized(): Promise<void> { return this.ready; }

  /** Submit a bounded, deadline-controlled read of committed SQLite state. */
  call<K extends keyof StoreCalls>(method: K, args: StoreCalls[K]["args"]): Promise<StoreCalls[K]["result"]> {
    if (!isReceiptRead(method)) return Promise.reject(new PersistenceError("Receipt reader does not accept mutations."));
    if (this.failure || this.closed) return Promise.reject(this.failure ?? new PersistenceError("Receipt reader is closing."));
    const call = { method, args } as StoreCall, bytes = Buffer.byteLength(JSON.stringify(call));
    if (this.bytes + bytes > this.maxBytes || this.queue.size + Number(Boolean(this.flight)) >= this.maxJobs) {
      return Promise.reject(new PersistenceError("Receipt read queue is full; delivery confirmation is delayed."));
    }
    return new Promise((resolve, reject) => {
      const job: ReadJob = {
        id: ++this.nextId, call, bytes, deadline: Date.now() + this.timeoutMs, expired: false,
        resolve: value => resolve(value as StoreCalls[K]["result"]), reject,
        timer: setTimeout(() => {
          job.expired = true;
          if (this.queue.delete(job)) this.bytes -= job.bytes;
          reject(this.timeoutError(job));
        }, this.timeoutMs),
      };
      this.queue.add(job); this.bytes += bytes; this.pump();
    });
  }

  /** Report read pressure independently from writer health. */
  status() {
    return { pendingReads: this.queue.size + Number(Boolean(this.flight)), readBytes: this.bytes,
      readBlocked: Boolean(this.flight && Date.now() >= this.flight.deadline), readFailed: Boolean(this.failure) };
  }

  /** Dispatch at most one read so timeouts cannot accumulate worker messages. */
  private pump(): void {
    if (this.closed || this.failure || this.flight) return;
    const job = this.queue.values().next().value;
    if (!job) return;
    this.queue.delete(job);
    this.flight = job;
    try { this.worker.postMessage({ type: "call", id: job.id, call: job.call, deadline: job.deadline }); }
    catch { this.fail("Could not queue receipt reads."); }
  }

  /** Log only operation identity and queue state, never command content. */
  private timeoutError(job: ReadJob): PersistenceError {
    console.error(`[erga-store] receipt read timed out: method=${job.call.method} queued=${this.queue.size}`);
    return new PersistenceError("Receipt read timed out. Delivery is still being confirmed; nothing was resent.");
  }

  /** Reject outstanding reads explicitly when the worker becomes unavailable. */
  private fail(message: string): void {
    if (this.failure || this.closed) return;
    this.failure = new PersistenceError(message);
    console.error(`[erga-store] ${message}`);
    this.rejectPending(this.failure);
  }

  /** Release the same initialization, timers and accounting on failure or shutdown. */
  private rejectPending(error: PersistenceError): void {
    this.rejectReady(error);
    for (const job of [...this.queue, ...(this.flight ? [this.flight] : [])]) {
      clearTimeout(job.timer);
      if (!job.expired) job.reject(error);
    }
    this.queue.clear(); this.flight = undefined; this.bytes = 0;
  }

  /** Close the reader before releasing the database writer. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.rejectPending(new PersistenceError("Receipt reader is closing."));
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        this.worker.terminate(),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new PersistenceError("Receipt reader shutdown timed out.")), this.timeoutMs);
        }),
      ]);
    } finally { clearTimeout(timer); this.worker.unref(); }
  }
}
