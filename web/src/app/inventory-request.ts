import type { RuntimeState } from "./runtime-state.ts";
import { RequestFailure, type Request } from "../shared/request.ts";
import { isRecord } from "../shared/guards.ts";

type PreparedResult = { ok: true; data: unknown } | { ok: false; error: unknown };
interface PreparedInventory { epoch: number; controller: AbortController; result: Promise<PreparedResult>; revalidate: boolean }

export class InventoryRequest {
  private readonly state: RuntimeState;
  private readonly request: Request;
  private readonly renderRefresh: () => void;
  private readonly revalidate: () => void;
  private prepared?: PreparedInventory;
  private lastVersion: string | null = null;
  private versionEpoch = -1;
  private revision = 0;
  private scrollUntil = 0;
  private deferred?: ReturnType<typeof setTimeout>;

  constructor(state: RuntimeState, request: Request, renderRefresh: () => void, revalidate: () => void) {
    this.state = state; this.request = request; this.renderRefresh = renderRefresh; this.revalidate = revalidate;
  }
  prepare() {
    this.clear();
    const controller = new AbortController();
    const prepared: PreparedInventory = {
      epoch: this.state.epoch, controller, revalidate: false,
      result: this.request("/api/sessions", { authorized: false, signal: controller.signal, retry: 1, headers: { "X-Abr-Project-Icons": "1" } }).then(
        data => ({ ok: true, data }), (error: unknown) => ({ ok: false, error })),
    };
    this.prepared = prepared;
    return () => {
      if (this.prepared === prepared) this.prepared = undefined;
      controller.abort();
    };
  }
  connected() { if (this.prepared) this.prepared.revalidate = true; }
  scrolled() { this.scrollUntil = performance.now() + 100; }
  deferNotification() {
    if (!this.state.online || this.state.authenticating || this.state.manualRefresh) return false;
    if (this.deferred) return true;
    const now = performance.now();
    if (now >= this.scrollUntil) return false;
    // Coalesce whole-inventory reads during a fling, but keep live status fresh on long scrolls.
    const deadline = now + 750;
    const resume = () => {
      const remaining = Math.min(deadline, this.scrollUntil) - performance.now();
      if (remaining > 0) this.deferred = setTimeout(resume, Math.ceil(remaining));
      else { this.deferred = undefined; this.revalidate(); }
    };
    resume();
    return true;
  }
  private cancelDeferred() {
    clearTimeout(this.deferred);
    this.deferred = undefined;
  }
  clear() {
    this.cancelDeferred();
    this.scrollUntil = 0;
    this.prepared?.controller.abort(); this.prepared = undefined; this.lastVersion = null; this.revision++;
  }
  async read(epoch: number, signal: AbortSignal) {
    const manual = this.state.manualRefresh === "queued";
    if (manual) { this.lastVersion = null; this.state.manualRefresh = "active"; this.renderRefresh(); }
    const prepared = this.prepared;
    this.prepared = undefined;
    const cancel = () => prepared?.controller.abort();
    try {
      if (!this.state.authenticated || signal.aborted || epoch !== this.state.epoch) { cancel(); throw new RequestFailure("cancelled"); }
      this.cancelDeferred();
      if (this.versionEpoch !== epoch) { this.lastVersion = null; this.versionEpoch = epoch; }
      const revision = this.revision;
      let data: unknown;
      if (!prepared || prepared.epoch !== epoch || manual) {
        cancel();
        const path = !manual && !this.state.authenticating && this.lastVersion
          ? `/api/sessions?version=${encodeURIComponent(this.lastVersion)}` : "/api/sessions";
        data = await this.request(path, { signal, retry: 1, headers: { "X-Abr-Project-Icons": "1" } });
      } else {
        signal.addEventListener("abort", cancel, { once: true });
        const result = await prepared.result;
        if (signal.aborted || epoch !== this.state.epoch || revision !== this.revision) throw new RequestFailure("cancelled");
        if (!result.ok) throw result.error;
        data = result.data;
        if (prepared.revalidate) this.revalidate();
      }
      if (!this.state.authenticated || signal.aborted || epoch !== this.state.epoch || revision !== this.revision) throw new RequestFailure("cancelled");
      if (isRecord(data) && typeof data.version === "string") this.lastVersion = data.version;
      return data;
    } finally {
      signal.removeEventListener("abort", cancel);
      if (manual && epoch === this.state.epoch) { this.state.manualRefresh = ""; this.renderRefresh(); }
    }
  }
}
