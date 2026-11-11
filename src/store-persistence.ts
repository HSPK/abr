import { Worker } from "node:worker_threads";
import type { MetadataChange, RealtimeSnapshot, StoreCall, StoreCalls } from "./store-protocol.js";

export interface PersistenceOptions {
  timeoutMs?: number;
  startupTimeoutMs?: number;
  maxQueueBytes?: number;
  maxQueueWrites?: number;
  /** Isolated-test gate: hold a worker transaction before commit. */
  writeGate?: SharedArrayBuffer;
}
export class PersistenceError extends Error {
  constructor(message: string, readonly status: 409 | 429 | 503 = 503) { super(message); }
}
interface BaseJob { id: number; bytes: number }
interface MetadataJob extends BaseJob { kind: "metadata"; key: string; value: MetadataChange; notify: boolean; committed(): void }
interface CallJob extends BaseJob {
  kind: "call"; call: StoreCall; deadline: number; timer: NodeJS.Timeout; expired: boolean;
  resolve(value: unknown): void; reject(error: Error): void; apply?: ((value: unknown) => void) | undefined;
  settled?: (() => void) | undefined;
}
type Job = MetadataJob | CallJob;
interface Flight { id: number; jobs: Job[]; startedAt: number }
const writeCall = (call: StoreCall) => !["command", "connectionDelivery", "resultPage", "flush"].includes(call.method);

export class StorePersistence {
  private readonly worker: Worker;
  private queue: Job[] = [];
  private flight: Flight | undefined;
  private bytes = 0;
  private nextId = 0;
  private scheduled = false;
  private failure: PersistenceError | undefined;
  private closing = false;
  private stopped = false;
  private readonly timeoutMs: number;
  private readonly maxBytes: number;
  private readonly maxJobs: number;
  private ready!: (snapshot: RealtimeSnapshot) => void;
  private rejectReady!: (error: Error) => void;
  private readonly initialized: Promise<RealtimeSnapshot>;
  private closeReply: (() => void) | undefined;
  pendingBytes = 0;
  onCommandsChanged: (() => void) | undefined;

  constructor(path: string, options: PersistenceOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? 5000;
    this.maxBytes = options.maxQueueBytes ?? 32 * 1024 * 1024;
    this.maxJobs = options.maxQueueWrites ?? 4096;
    for (const limit of [this.timeoutMs, this.maxBytes, this.maxJobs, options.startupTimeoutMs ?? 30000]) {
      if (!Number.isSafeInteger(limit) || limit <= 0) throw new Error("Invalid persistence limit");
    }
    this.initialized = new Promise((resolve, reject) => { this.ready = resolve; this.rejectReady = reject; });
    const timer = setTimeout(() => this.fail("Metadata storage initialization timed out."), options.startupTimeoutMs ?? 30000);
    this.worker = new Worker(new URL("./store-worker.js", import.meta.url), {
      workerData: { path, ...(options.writeGate ? { writeGate: options.writeGate } : {}) },
    });
    this.worker.on("message", (message: {
      type: string; id?: number; snapshot?: RealtimeSnapshot; result?: unknown; pendingBytes?: number;
      error?: { status: 409 | 429 | 503; message: string }; expired?: boolean; reason?: string; commandsChanged?: boolean;
    }) => {
      if (this.failure && message.type !== "closed") return;
      if (typeof message.pendingBytes === "number") this.pendingBytes = message.pendingBytes;
      if (message.commandsChanged) this.onCommandsChanged?.();
      if (message.type === "ready" && message.snapshot) {
        clearTimeout(timer); this.pendingBytes = message.snapshot.pendingBytes; this.ready(message.snapshot);
      } else if (message.type === "result" && this.flight && this.flight.id === message.id) {
        const flight = this.flight; this.flight = undefined;
        for (const job of flight.jobs) {
          this.bytes -= job.bytes;
          if (job.kind === "metadata") { if (job.notify) job.committed(); }
          else {
            clearTimeout(job.timer);
            job.settled?.();
            if (!message.error) job.apply?.(message.result);
            const expired = job.expired || message.expired || Date.now() >= job.deadline;
            this.worker.postMessage({ type: expired ? "cancel" : "ack", id: job.id });
            if (!job.expired) {
              if (expired) job.reject(this.timeoutError());
              else if (message.error) job.reject(new PersistenceError(message.error.message, message.error.status));
              else job.resolve(message.result);
            }
          }
        }
        this.pump();
      } else if (message.type === "notice") {
        return;
      } else if (message.type === "closed") {
        this.stopped = true; this.closeReply?.();
      } else if (message.type === "failed") {
        clearTimeout(timer);
        this.fail(message.reason === "writer_busy" ? "Metadata database already has a running writer. Stop its service before starting another instance."
          : "Metadata persistence failed. Check disk health and permissions; commands were not retried.");
      } else this.fail("Invalid metadata worker response.");
    });
    this.worker.on("error", () => { clearTimeout(timer); this.fail("Metadata worker failed. No automatic command retry."); });
    this.worker.on("exit", () => { clearTimeout(timer); if (!this.stopped) this.fail("Metadata worker stopped before persistence was confirmed."); });
  }
  snapshot() { return this.initialized; }
  status() {
    const jobs = [...(this.flight?.jobs ?? []), ...this.queue];
    return { pendingWrites: jobs.filter(job => job.kind === "metadata" || writeCall(job.call)).length,
      pendingBytes: this.bytes, blocked: Boolean(this.flight && Date.now() - this.flight.startedAt >= this.timeoutMs), failed: Boolean(this.failure) };
  }
  pendingCommandBytes() {
    return [...(this.flight?.jobs ?? []), ...this.queue].reduce((sum, job) =>
      sum + (job.kind === "call" && ["claimCommand", "addCommand"].includes(job.call.method) ? job.bytes : 0), 0);
  }
  private check(bytes: number, replaces?: Job, closing = false) {
    if (this.failure) throw this.failure;
    if (this.closing && !closing) throw new PersistenceError("Metadata storage is closing.");
    if (this.bytes + bytes - (replaces?.bytes ?? 0) > this.maxBytes ||
        !replaces && this.queue.length + (this.flight?.jobs.length ?? 0) >= this.maxJobs) {
      throw new PersistenceError("Metadata storage is busy. Nothing new was dispatched; wait for disk recovery.");
    }
  }
  observe(key: string, value: MetadataChange, committed: () => void, notify = true): number {
    const barrier = this.queue.findLastIndex(job => job.kind === "call");
    const index = this.queue.findIndex((job, position) => position > barrier && job.kind === "metadata" && job.key === key);
    const bytes = Buffer.byteLength(JSON.stringify(value));
    this.check(bytes, this.queue[index]);
    const previous = this.queue[index];
    if (previous?.kind === "metadata") notify ||= previous.notify;
    if (index >= 0) this.bytes -= this.queue.splice(index, 1)[0]!.bytes;
    const id = ++this.nextId;
    this.queue.push({ kind: "metadata", id, key, value, bytes, committed, notify }); this.bytes += bytes;
    this.schedule();
    return id;
  }
  call<K extends keyof StoreCalls>(method: K, args: StoreCalls[K]["args"], apply?: (value: StoreCalls[K]["result"]) => void, settled?: () => void): Promise<StoreCalls[K]["result"]> {
    const call = { method, args } as StoreCall, bytes = Buffer.byteLength(JSON.stringify(call));
    try { this.check(bytes, undefined, method === "flush"); } catch (error) { settled?.(); return Promise.reject(error); }
    return new Promise((resolve, reject) => {
      const job: CallJob = { kind: "call", id: ++this.nextId, call, bytes, deadline: Date.now() + this.timeoutMs, expired: false,
        resolve: value => resolve(value as StoreCalls[K]["result"]), reject, settled,
        apply: apply ? value => apply(value as StoreCalls[K]["result"]) : undefined,
        timer: setTimeout(() => {
          job.expired = true;
          const index = this.queue.indexOf(job);
          if (index >= 0) { this.queue.splice(index, 1); this.bytes -= job.bytes; job.settled?.(); }
          else this.worker.postMessage({ type: "cancel", id: job.id });
          reject(this.timeoutError());
        }, this.timeoutMs),
      };
      this.queue.push(job); this.bytes += bytes; this.schedule();
    });
  }
  private timeoutError() { return new PersistenceError("Metadata persistence timed out. No automatic dispatch or retry will occur."); }
  private schedule() {
    if (this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(() => { this.scheduled = false; this.pump(); });
  }
  private pump() {
    if (this.failure || this.flight || !this.queue.length) return;
    const first = this.queue.shift()!, jobs = [first];
    let bytes = first.bytes;
    if (first.kind === "metadata") while (this.queue[0]?.kind === "metadata" && jobs.length < 256 && bytes + this.queue[0].bytes <= 1024 * 1024) {
      const next = this.queue.shift()!; jobs.push(next); bytes += next.bytes;
    }
    const id = jobs.at(-1)!.id;
    this.flight = { id, jobs, startedAt: Date.now() };
    try {
      this.worker.postMessage(first.kind === "call" ? { type: "call", id, call: first.call, deadline: first.deadline }
        : { type: "metadata", id, changes: jobs.flatMap(job => job.kind === "metadata" ? [job.value] : []) });
    } catch { this.fail("Could not queue metadata operations."); }
  }
  private fail(message: string) {
    if (this.failure) return;
    this.failure = new PersistenceError(message); console.error(`[abr-store] ${message}`);
    this.rejectReady(this.failure);
    for (const job of [...this.queue, ...(this.flight?.jobs ?? [])]) if (job.kind === "call") {
      clearTimeout(job.timer); job.settled?.(); if (!job.expired) job.reject(this.failure);
    }
    this.queue = []; this.flight = undefined; this.bytes = 0;
  }
  async close() {
    if (this.closing) return;
    this.closing = true;
    try {
      await this.call("flush", []);
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new PersistenceError("Metadata worker shutdown timed out.")), this.timeoutMs);
        this.closeReply = () => { clearTimeout(timer); resolve(); };
        this.worker.postMessage({ type: "close" });
      });
    } finally { this.stopped = true; this.worker.unref(); void this.worker.terminate(); }
  }
}
