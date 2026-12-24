import { Worker } from "node:worker_threads";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MetadataChange, RealtimeSnapshot, ResultWrite, ResultWriteOutcome, StoreCall, StoreCalls } from "./store-protocol.js";
import { isReceiptRead } from "./store-protocol.js";
import { StoreReader } from "./store-reader.js";

export interface PersistenceOptions {
  timeoutMs?: number;
  startupTimeoutMs?: number;
  maxQueueBytes?: number;
  maxQueueWrites?: number;
  /** Isolated-test gate: hold a worker transaction before commit. */
  writeGate?: SharedArrayBuffer;
  /** Isolated-test gate: hold receipt reads without blocking the writer. */
  readGate?: SharedArrayBuffer;
}
export class PersistenceError extends Error {
  constructor(message: string, readonly status: 400 | 403 | 404 | 409 | 429 | 503 = 503) { super(message); }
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
const writeCall = (call: StoreCall) => call.method !== "flush" &&
  call.method !== "getProject" && call.method !== "syncProject" && call.method !== "readProject" && !isReceiptRead(call.method);

export class StorePersistence {
  private readonly worker: Worker;
  private reader: StoreReader | undefined;
  private readonly queue = new Set<Job>();
  private readonly observations = new Map<string, MetadataJob>();
  private flight: Flight | undefined;
  private bytes = 0;
  private writes = 0;
  private inputBytes = 0;
  private queuedCalls = 0;
  private stagingProject = false;
  private nextId = 0;
  private scheduled = false;
  private metadataTimer: NodeJS.Timeout | undefined;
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

  constructor(private readonly path: string, private readonly options: PersistenceOptions = {}) {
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
      error?: { status: PersistenceError["status"]; message: string }; expired?: boolean; reason?: string; commandsChanged?: boolean; results?: ResultWriteOutcome[];
    }) => {
      if (this.failure && message.type !== "closed") return;
      if (typeof message.pendingBytes === "number") this.pendingBytes = message.pendingBytes;
      if (message.commandsChanged) this.onCommandsChanged?.();
      if (message.type === "ready" && message.snapshot) {
        clearTimeout(timer); this.pendingBytes = message.snapshot.pendingBytes; this.ready(message.snapshot);
      } else if (message.type === "result" && this.flight && this.flight.id === message.id) {
        const flight = this.flight;
        const outcomes = new Map(message.results?.map(outcome => [outcome.id, outcome]));
        if (flight.jobs[0]?.kind === "call" && flight.jobs.length > 1 &&
            (outcomes.size !== flight.jobs.length || flight.jobs.some(job => !outcomes.has(job.id)))) {
          this.fail("Invalid receipt batch response."); return;
        }
        this.flight = undefined;
        for (const job of flight.jobs) {
          this.account(job, -1);
          if (job.kind === "metadata") { if (job.notify) job.committed(); }
          else {
            const outcome = outcomes.get(job.id) ?? message;
            clearTimeout(job.timer);
            job.settled?.();
            if (!outcome.error) job.apply?.(outcome.result);
            const expired = job.expired || outcome.expired || Date.now() >= job.deadline;
            this.worker.postMessage({ type: expired ? "cancel" : "ack", id: job.id });
            if (!job.expired) {
              if (expired) job.reject(this.timeoutError());
              else if (outcome.error) job.reject(new PersistenceError(outcome.error.message, outcome.error.status));
              else job.resolve(outcome.result);
            }
          }
        }
        this.schedule();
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
  /** Start the WAL reader only after schema migration and pending recovery commit. */
  async snapshot() {
    const snapshot = await this.initialized;
    if (this.path !== ":memory:" && !this.reader) {
      this.reader = new StoreReader(this.path, this.options);
      await this.reader.initialized();
    }
    return snapshot;
  }
  status() {
    return { pendingWrites: this.writes,
      pendingBytes: this.bytes, blocked: Boolean(this.flight && Date.now() - this.flight.startedAt >= this.timeoutMs), failed: Boolean(this.failure),
      ...this.reader?.status() };
  }
  pendingCommandBytes() { return this.inputBytes; }
  /** Account for queued and in-flight jobs without rescanning either collection. */
  private account(job: Job, delta: 1 | -1) {
    this.bytes += delta * job.bytes;
    this.writes += delta * Number(job.kind === "metadata" || writeCall(job.call));
    if (job.kind === "call" && (job.call.method === "claimCommand" || job.call.method === "addCommand")) {
      this.inputBytes += delta * job.bytes;
    }
  }
  /** Remove a queued job in constant time without releasing in-flight accounting. */
  private remove(job: Job) {
    if (!this.queue.delete(job)) return false;
    if (job.kind === "call") this.queuedCalls--;
    else if (this.observations.get(job.key) === job) this.observations.delete(job.key);
    return true;
  }
  private check(bytes: number, replaces?: Job, closing = false) {
    if (this.failure) throw this.failure;
    if (this.closing && !closing) throw new PersistenceError("Metadata storage is closing.");
    if (this.bytes + bytes - (replaces?.bytes ?? 0) > this.maxBytes ||
        !replaces && this.queue.size + (this.flight?.jobs.length ?? 0) >= this.maxJobs) {
      throw new PersistenceError("Metadata storage is busy. Nothing new was dispatched; wait for disk recovery.");
    }
  }
  observe(key: string, value: MetadataChange, committed: () => void, notify = true): number {
    const previous = this.observations.get(key);
    const bytes = Buffer.byteLength(JSON.stringify(value));
    this.check(bytes, previous);
    if (previous) { notify ||= previous.notify; this.remove(previous); this.account(previous, -1); }
    const id = ++this.nextId;
    const job: MetadataJob = { kind: "metadata", id, key, value, bytes, committed, notify };
    this.queue.add(job); this.observations.set(key, job); this.account(job, 1);
    this.schedule();
    return id;
  }
  call<K extends keyof StoreCalls>(method: K, args: StoreCalls[K]["args"], apply?: (value: StoreCalls[K]["result"]) => void, settled?: () => void): Promise<StoreCalls[K]["result"]> {
    if (this.reader && isReceiptRead(method) && !this.closing) return this.reader.call(method, args);
    const call = { method, args } as StoreCall;
    const serialized = JSON.stringify(call), bytes = Buffer.byteLength(serialized);
    if ((call.method === "setProject" || call.method === "patchProject") && bytes > this.maxBytes) {
      return this.stageProject(serialized, file => {
        const staged: StoreCall = { method: "setProjectFile", args: [file] };
        return this.enqueue<K>(staged, Buffer.byteLength(JSON.stringify(staged)), apply, settled);
      });
    }
    return this.enqueue<K>(call, bytes, apply, settled);
  }
  // Keep large project snapshots out of the bounded writer queue without imposing a project quota.
  private async stageProject<T>(serialized: string, submit: (file: string) => Promise<T>): Promise<T> {
    if (this.stagingProject) throw new PersistenceError("Another large project is being saved.", 429);
    this.stagingProject = true;
    try {
      const directory = await mkdtemp(join(tmpdir(), "abr-project-"));
      try {
        const file = join(directory, "snapshot.json");
        await writeFile(file, serialized, { mode: 0o600, flag: "wx" });
        return await submit(file);
      } finally { await rm(directory, { recursive: true, force: true }); }
    } finally { this.stagingProject = false; }
  }
  private enqueue<K extends keyof StoreCalls>(call: StoreCall, bytes: number, apply?: (value: StoreCalls[K]["result"]) => void, settled?: () => void): Promise<StoreCalls[K]["result"]> {
    try { this.check(bytes, undefined, call.method === "flush"); } catch (error) { settled?.(); return Promise.reject(error); }
    return new Promise((resolve, reject) => {
      const job: CallJob = { kind: "call", id: ++this.nextId, call, bytes, deadline: Date.now() + this.timeoutMs, expired: false,
        resolve: value => resolve(value as StoreCalls[K]["result"]), reject, settled,
        apply: apply ? value => apply(value as StoreCalls[K]["result"]) : undefined,
        timer: setTimeout(() => {
          job.expired = true;
          if (this.remove(job)) { this.account(job, -1); job.settled?.(); }
          else this.worker.postMessage({ type: "cancel", id: job.id });
          reject(this.timeoutError());
        }, this.timeoutMs),
      };
      this.observations.clear();
      this.queue.add(job); this.queuedCalls++; this.account(job, 1); this.schedule();
    });
  }
  private timeoutError() {
    const active = this.flight?.jobs[0];
    console.error(`[erga-store] writer timed out: active=${active?.kind === "call" ? active.call.method : active?.kind ?? "none"} queued=${this.queue.size}`);
    return new PersistenceError("Metadata persistence timed out. No automatic dispatch or retry will occur.");
  }
  private schedule() {
    if (this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      if (this.failure || this.flight || !this.queue.size) return;
      if (this.queuedCalls) {
        clearTimeout(this.metadataTimer); this.metadataTimer = undefined;
        this.pump();
      } else {
        // Coalesce observation bursts without delaying durable command barriers.
        this.metadataTimer ??= setTimeout(() => {
          this.metadataTimer = undefined;
          this.pump();
        }, 16);
      }
    });
  }
  private pump() {
    if (this.failure || this.flight || !this.queue.size) return;
    const first = this.queue.values().next().value!;
    this.remove(first);
    const jobs = [first];
    let bytes = first.bytes;
    if (first.kind === "metadata") for (const next of this.queue) {
      if (next.kind !== "metadata" || jobs.length >= 256 || bytes + next.bytes > 1024 * 1024) break;
      this.remove(next); jobs.push(next); bytes += next.bytes;
    }
    const writes: ResultWrite[] = [];
    if (first.kind === "call" && first.call.method === "setResult") {
      const write = { id: first.id, deadline: first.deadline, result: first.call.args[0] };
      writes.push(write); bytes = Buffer.byteLength(JSON.stringify(write)) + 2;
      for (const next of this.queue) {
        if (next.kind !== "call" || next.call.method !== "setResult" || jobs.length >= 256) break;
        const write = { id: next.id, deadline: next.deadline, result: next.call.args[0] };
        const size = Buffer.byteLength(JSON.stringify(write)) + 1;
        if (bytes + size > 1024 * 1024) break;
        this.remove(next); jobs.push(next); writes.push(write); bytes += size;
      }
    }
    const id = jobs.at(-1)!.id;
    this.flight = { id, jobs, startedAt: Date.now() };
    try {
      this.worker.postMessage(first.kind === "call" ? jobs.length > 1 ? { type: "results", id, writes }
        : { type: "call", id, call: first.call, deadline: first.deadline }
        : { type: "metadata", id, changes: jobs.flatMap(job => job.kind === "metadata" ? [job.value] : []) });
    } catch { this.fail("Could not queue metadata operations."); }
  }
  private fail(message: string) {
    if (this.failure) return;
    clearTimeout(this.metadataTimer); this.metadataTimer = undefined;
    this.failure = new PersistenceError(message); console.error(`[erga-store] ${message}`);
    this.rejectReady(this.failure);
    for (const job of [...this.queue, ...(this.flight?.jobs ?? [])]) if (job.kind === "call") {
      clearTimeout(job.timer); job.settled?.(); if (!job.expired) job.reject(this.failure);
    }
    this.queue.clear(); this.observations.clear(); this.flight = undefined;
    this.bytes = this.writes = this.inputBytes = this.queuedCalls = 0;
  }
  async close() {
    if (this.closing) return;
    this.closing = true;
    try {
      await this.reader?.close();
      await this.call("flush", []);
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new PersistenceError("Metadata worker shutdown timed out.")), this.timeoutMs);
        this.closeReply = () => { clearTimeout(timer); resolve(); };
        this.worker.postMessage({ type: "close" });
      });
    } finally { this.stopped = true; this.worker.unref(); void this.worker.terminate(); }
  }
}
