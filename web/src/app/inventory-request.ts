import type { RuntimeState } from "./runtime-state.ts";
import { RequestFailure, type Request } from "../shared/request.ts";

type PreparedResult = { ok: true; data: unknown } | { ok: false; error: unknown };
interface PreparedInventory { epoch: number; controller: AbortController; result: Promise<PreparedResult>; revalidate: boolean }

export class InventoryRequest {
  private readonly state: RuntimeState;
  private readonly request: Request;
  private readonly renderRefresh: () => void;
  private readonly revalidate: () => void;
  private prepared?: PreparedInventory;

  constructor(state: RuntimeState, request: Request, renderRefresh: () => void, revalidate: () => void) {
    this.state = state; this.request = request; this.renderRefresh = renderRefresh; this.revalidate = revalidate;
  }
  prepare() {
    this.clear();
    const controller = new AbortController();
    const prepared: PreparedInventory = {
      epoch: this.state.epoch, controller, revalidate: false,
      result: this.request("/api/sessions", { authorized: false, signal: controller.signal }).then(
        data => ({ ok: true, data }), (error: unknown) => ({ ok: false, error })),
    };
    this.prepared = prepared;
    return () => {
      if (this.prepared === prepared) this.prepared = undefined;
      controller.abort();
    };
  }
  connected() { if (this.prepared) this.prepared.revalidate = true; }
  clear() { this.prepared?.controller.abort(); this.prepared = undefined; }
  async read(epoch: number, signal: AbortSignal) {
    const manual = this.state.manualRefresh === "queued";
    if (manual) { this.state.manualRefresh = "active"; this.renderRefresh(); }
    const prepared = this.prepared;
    this.prepared = undefined;
    const cancel = () => prepared?.controller.abort();
    try {
      if (!this.state.authenticated || signal.aborted || epoch !== this.state.epoch) { cancel(); throw new RequestFailure("cancelled"); }
      if (!prepared || prepared.epoch !== epoch) {
        cancel();
        return await this.request("/api/sessions", { signal });
      }
      signal.addEventListener("abort", cancel, { once: true });
      const result = await prepared.result;
      if (signal.aborted || epoch !== this.state.epoch) throw new RequestFailure("cancelled");
      if (!result.ok) throw result.error;
      if (prepared.revalidate) this.revalidate();
      return result.data;
    } finally {
      signal.removeEventListener("abort", cancel);
      if (manual && epoch === this.state.epoch) { this.state.manualRefresh = ""; this.renderRefresh(); }
    }
  }
}
