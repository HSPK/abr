import { createEffect, onCleanup } from "solid-js";
import { createStore, reconcile } from "solid-js/store";
import type { Session } from "../../../../src/protocol.ts";
import { inspectionSnapshotSchema, type InspectionKind, type InspectionSnapshot } from "../../../../src/protocol/session-inspection-protocol.ts";
import { view, setView, type SessionPanelKind } from "../../app/state.ts";
import type { WorkspaceLayout } from "../../app/workspace.ts";
import { RequestFailure, failureMessage, type Request } from "../../shared/request.ts";
import { isRecord } from "../../shared/guards.ts";
import type { AgentSelectionTarget } from "./subagent-store.ts";

interface Slot { data: InspectionSnapshot | null; loading: boolean; error: string; updatedAt: number }
const slot = (): Slot => ({ data: null, loading: false, error: "", updatedAt: 0 });
const slots = (): Record<InspectionKind, Slot> => ({
  todos: slot(), schedules: slot(), tasks: slot(), quota: slot(), mcp: slot(), lsp: slot(), skills: slot(), context: slot(), models: slot(), messages: slot(),
});
export function inspectionForPanel(panel: SessionPanelKind): InspectionKind | "" {
  return panel === "agents" ? "tasks" : panel === "memory" || panel === "files" ? "" : panel;
}
export const [sessionToolsView, setTools] = createStore({
  binding: "", machineId: "", root: "", available: [] as InspectionKind[], online: false, width: 300, maxWidth: 720, singlePanel: false,
  selectedAgent: null as AgentSelectionTarget | null,
  models: [] as readonly { id: string; name: string }[],
  slots: slots(),
});
export class SessionToolsController {
  private lastPanel: SessionPanelKind = "todos";
  private session: Session | null = null;
  private ready = false;
  private epoch = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private pending = new Map<InspectionKind, AbortController>();
  private nextRead = new Map<InspectionKind, number>();
  private failures = new Map<InspectionKind, number>();
  constructor(private request: Request, private layout: WorkspaceLayout,
    private disconnect: (message: string) => void, private notify: (message: string) => void) {
    createEffect(() => {
      view.sessionPanel; view.composerPanel; view.usagePage; view.page; view.signedIn;
      if (view.composerPanel !== "usage" && view.usagePage !== "summary") setView("usagePage", "summary");
      this.sync();
    });
    createEffect(() => { view.sessionPanelWidth; view.sessionPanel; this.applyWidth(); });
    const grid = document.querySelector<HTMLElement>(".operation-grid");
    const observer = new ResizeObserver(() => this.applyWidth());
    if (grid) observer.observe(grid);
    onCleanup(() => { observer.disconnect(); this.clear(); });
  }
  setSession(session: Session | null, ready: boolean) {
    const binding = session ? `${session.id}\0${session.generation}` : "";
    if (binding !== sessionToolsView.binding) {
      this.clear();
      setView("usagePage", "summary");
    }
    this.session = session;
    this.ready = ready;
    setTools({ binding, machineId: session?.machineId ?? "", root: session?.cwd ?? "" });
    setTools("online", Boolean(session?.connected && ready));
    setTools("available", reconcile(session?.capabilities.inspection ?? []));
    setTools("models", reconcile((session?.models ?? []).map(({ id, name }) => ({ id, name })), { key: "id" }));
    this.sync();
  }
  setPanel(kind: SessionPanelKind) {
    if (kind !== "agents") setTools("selectedAgent", null);
    if (kind || view.sessionPanel) this.lastPanel = kind || view.sessionPanel;
    this.layout.changeViewport(() => { setView("sessionPanel", kind); this.layout.resizeComposer(); });
    document.dispatchEvent(new Event("abr:layout"));
    if (sessionToolsView.singlePanel || !kind) queueMicrotask(() => {
      const id = sessionToolsView.singlePanel ? kind ? "session-tools-choice" : "message-panel-choice" : "session-tools-toggle";
      document.getElementById(id)?.focus({ preventScroll: true });
    });
  }
  openAgent(target: AgentSelectionTarget) {
    setTools("selectedAgent", target);
    this.setPanel("agents");
    queueMicrotask(() => {
      const focusTarget = document.querySelector<HTMLElement>("#session-tools-panel .subagent-back")
        ?? document.getElementById("session-tools-panel");
      focusTarget?.focus({ preventScroll: true });
    });
    const tasksSlot = sessionToolsView.slots.tasks;
    if (sessionToolsView.online && sessionToolsView.available.includes("tasks") &&
      (!tasksSlot.data || Date.now() - tasksSlot.updatedAt >= 5000)) {
      this.refresh("tasks");
    }
  }
  selectAgent(target: AgentSelectionTarget | null) {
    setTools("selectedAgent", target);
  }
  togglePanel() {
    const preferred = inspectionForPanel(this.lastPanel);
    this.setPanel(view.sessionPanel ? "" : this.lastPanel === "files" || preferred && sessionToolsView.available.includes(preferred)
      ? this.lastPanel : "files");
  }
  resize(width: number | null) {
    setView("sessionPanelWidth", width === null ? null : Math.max(220, Math.min(sessionToolsView.maxWidth, Math.round(width))));
  }
  private applyWidth() {
    const grid = document.querySelector<HTMLElement>(".operation-grid");
    if (!grid?.clientWidth) return;
    const singlePanel = view.compact || grid.clientWidth <= 620;
    const max = Math.max(220, Math.min(720, singlePanel ? grid.clientWidth : grid.clientWidth - 360));
    const width = Math.max(220, Math.min(max, view.sessionPanelWidth ?? (singlePanel ? 320 : 300)));
    setTools({ width, maxWidth: max, singlePanel });
    const root = document.documentElement, value = `${width}px`;
    if (root.style.getPropertyValue("--session-tools-width") !== value) {
      this.layout.changeViewport(() => { root.style.setProperty("--session-tools-width", value); this.layout.resizeComposer(); });
    }
  }
  private wanted(): InspectionKind[] {
    if (!this.ready || !view.signedIn || view.page !== "sessions" || document.hidden) return [];
    const kinds: (InspectionKind | "")[] = [inspectionForPanel(view.sessionPanel),
      view.composerPanel === "model" ? "models" : view.composerPanel === "usage" ? view.usagePage === "context" ? "context" : "quota" : ""];
    return kinds.filter(
      (kind): kind is InspectionKind => kind !== "" && sessionToolsView.available.includes(kind));
  }
  private sync() {
    clearTimeout(this.timer);
    const wanted = this.wanted();
    if (!wanted.includes("models")) this.nextRead.delete("models");
    for (const [kind, controller] of this.pending) if (!wanted.includes(kind)) {
      controller.abort(); this.pending.delete(kind); setTools("slots", kind, "loading", false);
    }
    for (const kind of wanted) if (!this.pending.has(kind) &&
      performance.now() >= (this.nextRead.get(kind) ?? 0)) void this.read(kind, false);
    if (wanted.some(kind => kind !== "models")) this.timer = setTimeout(() => this.sync(), 5000);
  }
  refresh(kind?: InspectionKind) {
    const target = kind ?? inspectionForPanel(view.sessionPanel);
    if (target && this.wanted().includes(target) && !this.pending.has(target)) void this.read(target, target !== "models");
  }
  private async read(kind: InspectionKind, announce: boolean) {
    const target = this.session;
    if (!target || !this.ready) return;
    const epoch = this.epoch, controller = new AbortController();
    this.pending.set(kind, controller);
    setTools("slots", kind, "loading", true);
    if (kind === "models") setTools("slots", kind, "error", "");
    try {
      const query = new URLSearchParams({ generation: target.generation, kind });
      const reply = await this.request(`/api/sessions/${encodeURIComponent(target.id)}/inspect?${query}`, { signal: controller.signal });
      if (epoch !== this.epoch || controller.signal.aborted) return;
      if (!isRecord(reply) || reply.sessionId !== target.id || reply.generation !== target.generation) throw new RequestFailure("protocol");
      const parsed = inspectionSnapshotSchema.safeParse(reply.snapshot);
      if (!parsed.success || parsed.data.kind !== kind || parsed.data.kind === "models" &&
          new Set(parsed.data.rows.map(row => row.id)).size !== parsed.data.rows.length) throw new RequestFailure("protocol");
      setTools("slots", kind, "data", reconcile(parsed.data));
      setTools("slots", kind, { error: "", updatedAt: Date.now() });
      this.failures.delete(kind);
      this.nextRead.set(kind, kind === "models" ? Infinity : performance.now() + 5000);
    } catch (error) {
      if (epoch !== this.epoch || controller.signal.aborted) return;
      if (error instanceof RequestFailure && error.kind === "auth") { this.disconnect(failureMessage(error)); return; }
      const failures = (this.failures.get(kind) ?? 0) + 1;
      this.failures.set(kind, failures);
      this.nextRead.set(kind, kind === "models" ? Infinity : performance.now() + Math.min(30000, 5000 * 2 ** Math.min(failures - 1, 3)));
      const message = `${failureMessage(error)} ${kind === "models" ? "Use Refresh models to try again." : "Retrying automatically."}`;
      setTools("slots", kind, "error", message);
      if (announce) this.notify(message);
    } finally {
      if (this.pending.get(kind) === controller) {
        this.pending.delete(kind);
        setTools("slots", kind, "loading", false);
      }
    }
  }
  clear() {
    this.epoch++;
    clearTimeout(this.timer);
    for (const controller of this.pending.values()) controller.abort();
    this.pending.clear(); this.nextRead.clear(); this.failures.clear();
    this.session = null; this.ready = false;
    setTools({ binding: "", machineId: "", root: "", available: [], online: false, selectedAgent: null, models: [], slots: slots() });
  }
}
