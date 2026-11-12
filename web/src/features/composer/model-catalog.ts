import { createEffect, onCleanup, untrack } from "solid-js";
import { createStore, reconcile } from "solid-js/store";
import type { Session } from "../../../../src/protocol.ts";
import { inspectionSnapshotSchema } from "../../../../src/session-inspection-protocol.ts";
import { view, type ModelOption } from "../../app/state.ts";
import { RequestFailure, failureMessage, type Request } from "../../shared/request.ts";
import { isRecord } from "../../shared/guards.ts";

export const [modelCatalogView, setCatalog] = createStore({
  binding: "", rows: [] as ModelOption[], loading: false, error: "", supported: false, online: false, loaded: false, truncated: false,
});
export class ModelCatalog {
  private session: Session | null = null;
  private epoch = 0;
  private pending: AbortController | null = null;
  private opened = false;
  private ready = false;
  constructor(private readonly request: Request, private readonly disconnect: (message: string) => void) {
    createEffect(() => {
      const visible = view.composerPanel === "model" && view.page === "sessions" && view.signedIn;
      untrack(() => this.visibility(visible));
    });
    onCleanup(() => this.clear());
  }
  private visibility(open: boolean) {
    const changed = open && !this.opened;
    this.opened = open;
    if (!open) this.cancel();
    else if (changed) void this.refresh();
  }
  setSession(session: Session | null, ready: boolean) {
    const binding = session ? `${session.id}\0${session.generation}` : "";
    if (binding !== modelCatalogView.binding) {
      this.epoch++; this.cancel();
      setCatalog({ binding, rows: [], loaded: false, error: "", truncated: false });
    }
    const supported = Boolean(session?.capabilities.inspection?.includes("models"));
    const becameReady = ready && supported && (!this.ready || !modelCatalogView.supported);
    this.session = session; this.ready = ready;
    setCatalog({ supported, online: ready && Boolean(session?.connected) });
    if (!modelCatalogView.loaded) setCatalog("rows", reconcile(session?.models ?? [], { key: "id" }));
    if (!ready) this.cancel();
    else if (this.opened && becameReady) void this.refresh();
  }
  async refresh() {
    const session = this.session;
    if (!this.opened || !this.ready || !session?.connected || !modelCatalogView.supported || this.pending) return;
    const epoch = this.epoch, controller = new AbortController();
    this.pending = controller;
    setCatalog({ loading: true, error: "" });
    try {
      const query = new URLSearchParams({ generation: session.generation, kind: "models" });
      const reply = await this.request(`/api/sessions/${encodeURIComponent(session.id)}/inspect?${query}`, { signal: controller.signal });
      if (epoch !== this.epoch || controller.signal.aborted) return;
      if (!isRecord(reply) || reply.sessionId !== session.id || reply.generation !== session.generation) throw new RequestFailure("protocol");
      const parsed = inspectionSnapshotSchema.safeParse(reply.snapshot);
      if (!parsed.success || parsed.data.kind !== "models" ||
          new Set(parsed.data.rows.map(row => row.id)).size !== parsed.data.rows.length) throw new RequestFailure("protocol");
      setCatalog("rows", reconcile(parsed.data.rows, { key: "id" }));
      setCatalog({ loaded: true, truncated: parsed.data.truncated });
    } catch (error) {
      if (epoch !== this.epoch || controller.signal.aborted) return;
      if (error instanceof RequestFailure && error.kind === "auth") { this.disconnect(failureMessage(error)); return; }
      setCatalog("error", "Could not load models. Refresh to try again.");
    } finally {
      if (this.pending === controller) { this.pending = null; setCatalog("loading", false); }
    }
  }
  private cancel() { this.pending?.abort(); this.pending = null; setCatalog("loading", false); }
  clear() {
    this.epoch++; this.cancel(); this.session = null; this.ready = false; this.opened = false;
    setCatalog({ binding: "", rows: [], loaded: false, error: "", supported: false, online: false, truncated: false });
  }
}
