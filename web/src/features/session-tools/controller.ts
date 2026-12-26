import { createEffect, onCleanup, untrack } from "solid-js";
import { createStore, reconcile, unwrap } from "solid-js/store";
import type { Session } from "../../../../src/protocol.ts";
import { inspectionSnapshotSchema, matchesInspection, type InspectionKind, type InspectionSnapshot, type ShellTarget } from "../../../../src/protocol/session-inspection-protocol.ts";
import { view, setView, isConversationPage, type SessionPanelKind } from "../../app/state.ts";
import type { WorkspaceLayout } from "../../app/workspace.ts";
import type { SessionPanelSettings } from "../../app/page-state-storage.ts";
import { RequestFailure, failureMessage, type Request } from "../../shared/request.ts";
import { isRecord } from "../../shared/guards.ts";
import type { TimelineEntry } from "../../domain/model.ts";
import type { AgentSelectionTarget } from "./subagent-store.ts";
import { SubagentHistoryController, type SubagentHistoryTarget } from "./subagent-history.ts";
import { setSessionFileTarget } from "./file-state.ts";
import type { MachineFileTarget } from "../machines/file-navigation.ts";
import { BoundedCache, estimatedBytes } from "../timeline/state.ts";

export async function readInspection(request: Request, target: Pick<Session, "id" | "generation">, kind: InspectionKind, signal: AbortSignal) {
  const query = new URLSearchParams({ generation: target.generation, kind });
  const reply = await request(`/api/sessions/${encodeURIComponent(target.id)}/inspect?${query}`, { signal });
  if (!isRecord(reply) || reply.sessionId !== target.id || reply.generation !== target.generation) throw new RequestFailure("protocol");
  const parsed = inspectionSnapshotSchema.safeParse(reply.snapshot);
  if (!parsed.success || !matchesInspection(parsed.data, kind) || parsed.data.kind === "models" &&
      new Set(parsed.data.rows.map(row => row.id)).size !== parsed.data.rows.length) throw new RequestFailure("protocol");
  return parsed.data;
}

const LIVE_DEBOUNCE_MS = 600;
const LIVE_COOLDOWN_MS = 1200;

interface Slot { data: InspectionSnapshot | null; loading: boolean; refreshing: boolean; error: string; updatedAt: number }
const slot = (): Slot => ({ data: null, loading: false, refreshing: false, error: "", updatedAt: 0 });
const slots = (): Record<InspectionKind, Slot> => ({
  todos: slot(), schedules: slot(), tasks: slot(), quota: slot(), mcp: slot(), lsp: slot(), skills: slot(), context: slot(), models: slot(), messages: slot(), accounts: slot(),
});
export function inspectionForPanel(panel: SessionPanelKind): InspectionKind | "" {
  return panel === "agents" ? "tasks" : panel === "memory" || panel === "files" || panel === "browser" ? "" : panel;
}
export const [sessionToolsView, setTools] = createStore({
  binding: "", machineId: "", root: "", available: [] as InspectionKind[], online: false, width: 300, maxWidth: 720, singlePanel: false,
  stacked: false, height: 320, minHeight: 160, maxHeight: 640,
  browserLink: null as { binding: string; href: string } | null,
  browserExpanded: false,
  narrowConversation: false, collapsedConversation: false,
  shellDetails: false, selectedAgent: null as AgentSelectionTarget | null,
  models: [] as readonly { id: string; name: string }[],
  slots: slots(),
});
export class SessionToolsController {
  private snapshots = new BoundedCache<string, Pick<Slot, "data" | "updatedAt">>(36, {
    maxWeight: 4 * 1024 * 1024, weigh: estimatedBytes,
  });
  private panels = new Map<string, SessionPanelSettings>();
  private lastPanel: SessionPanelKind = "files";
  private session: Session | null = null;
  private ready = false;
  private epoch = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private liveTimer: ReturnType<typeof setTimeout> | undefined;
  private liveKind: InspectionKind | undefined;
  private lastRead = new Map<InspectionKind, number>();
  private pending = new Map<InspectionKind, AbortController>();
  private nextRead = new Map<InspectionKind, number>();
  private failures = new Map<InspectionKind, number>();
  declare private request: Request;
  declare private layout: WorkspaceLayout;
  declare private disconnect: (message: string) => void;
  declare private notify: (message: string) => void;
  readonly subagentHistory: SubagentHistoryController;
  private onSubagentEvents?: (entries: readonly TimelineEntry[]) => void;
  private onSubagentHistoryChanged?: () => void;
  constructor(request: Request, layout: WorkspaceLayout,
    disconnect: (message: string) => void, notify: (message: string) => void) {
    this.request = request; this.layout = layout;
    this.disconnect = disconnect; this.notify = notify;
    this.subagentHistory = new SubagentHistoryController({
      request,
      disconnect,
      onEventsLoaded: entries => this.onSubagentEvents?.(entries),
      onHistoryChanged: () => this.onSubagentHistoryChanged?.(),
    });
    createEffect(() => {
      view.sessionPanel; view.composerPanel; view.usagePage; view.page; view.signedIn;
      if (view.composerPanel !== "usage" && view.usagePage !== "summary") setView("usagePage", "summary");
      // setSession already synchronizes binding and capability changes.
      untrack(() => this.sync());
    });
    onCleanup(() => this.clear());
    const grid = document.querySelector<HTMLElement>(".operation-grid");
    if (!grid) return;
    const portrait = matchMedia("(orientation: portrait)");
    const resize = () => {
      const expanded = view.sessionPanel === "browser" && sessionToolsView.browserExpanded;
      if (grid.clientWidth) this.applySize(grid, portrait.matches && !!view.sessionPanel && !expanded, expanded);
    };
    createEffect(() => {
      view.sessionPanelWidth; view.sessionPanelHeight; view.sessionPanel; view.compact;
      sessionToolsView.browserExpanded;
      if (view.sessionPanel !== "browser") setTools("browserExpanded", false);
      untrack(resize);
    });
    const observer = new ResizeObserver(resize);
    observer.observe(grid);
    observer.observe(layout.ui["interaction-slot"]);
    observer.observe(layout.ui["composer-feedback"]);
    portrait.addEventListener("change", resize);
    onCleanup(() => { portrait.removeEventListener("change", resize); observer.disconnect(); });
  }
  restorePanels(entries: [string, SessionPanelSettings][]) {
    this.panels = new Map(entries);
    this.lastPanel = "files";
  }
  savedPanels() { return [...this.panels]; }
  private rememberPanel() {
    const id = this.session?.id;
    if (!id) return;
    this.panels.delete(id);
    this.panels.set(id, { panel: view.sessionPanel, lastPanel: this.lastPanel, width: view.sessionPanelWidth,
      height: view.sessionPanelHeight ?? undefined, side: view.sessionPanelSide });
    if (this.panels.size > 100) this.panels.delete(this.panels.keys().next().value!);
  }
  setSession(session: Session | null, ready: boolean) {
    const binding = session ? `${session.id}\0${session.generation}` : "";
    const current = unwrap(sessionToolsView);
    if (binding !== current.binding) {
      const changed = session?.id !== this.session?.id;
      // Keep only read-only panel data, never account state or command inputs.
      for (const kind of ["todos", "tasks", "schedules", "skills", "mcp", "lsp"] as const) {
        const { data, updatedAt } = current.slots[kind];
        if (data) this.snapshots.set(`${current.binding}\0${kind}`, { data, updatedAt });
      }
      this.resetSession();
      setTools("browserExpanded", false);
      setTools("browserLink", null);
      setView("usagePage", "summary");
      if (changed) {
        const saved = session && this.panels.get(session.id);
        const panel = saved?.panel ?? (session && view.sessionPanel !== "files" && view.sessionPanel !== "browser" ? view.sessionPanel : "");
        this.lastPanel = saved?.lastPanel ?? (panel || "files");
        setView({ sessionPanel: panel, sessionPanelWidth: saved?.width ?? null, sessionPanelHeight: saved?.height ?? null,
          sessionPanelSide: saved?.side ?? "right" });
      }
    }
    this.session = session;
    this.ready = ready;
    const machineId = session?.machineId ?? "", root = session?.cwd ?? "";
    const online = Boolean(session?.connected && ready), shellDetails = Boolean(session?.capabilities.shellDetails);
    if (binding !== current.binding || machineId !== current.machineId || root !== current.root ||
      online !== current.online || shellDetails !== current.shellDetails) {
      setTools({ binding, machineId, root, online, shellDetails });
    }
    const available = session?.capabilities.inspection ?? [];
    if (available.length !== current.available.length || available.some((kind, i) => kind !== current.available[i])) {
      setTools("available", reconcile(available));
    }
    const models = session?.models ?? [];
    if (models.length !== current.models.length || models.some(({ id, name }, i) => id !== current.models[i]?.id || name !== current.models[i]?.name)) {
      setTools("models", reconcile(models.map(({ id, name }) => ({ id, name })), { key: "id" }));
    }
    this.subagentHistory.setSession(session);
    this.sync();
  }
  setSubagentHooks(hooks: {
    onEventsLoaded?: (entries: readonly TimelineEntry[]) => void;
    onHistoryChanged?: () => void;
  }) {
    this.onSubagentEvents = hooks.onEventsLoaded;
    this.onSubagentHistoryChanged = hooks.onHistoryChanged;
  }
  setSubagentHistoryContext(epoch: string | null, liveCursor: number) {
    this.subagentHistory.setHistoryContext(epoch, liveCursor);
  }
  setActiveSubagent(target: SubagentHistoryTarget | null, active: boolean) {
    this.subagentHistory.setActiveTarget(target, active);
  }
  setPanel(kind: SessionPanelKind) {
    if (kind !== "agents") setTools("selectedAgent", null);
    if (kind || view.sessionPanel) this.lastPanel = kind || view.sessionPanel;
    this.layout.changeViewport(() => { setView("sessionPanel", kind); this.layout.resizeComposer(); });
    this.rememberPanel();
    document.dispatchEvent(new Event("abr:layout"));
    if (sessionToolsView.singlePanel || sessionToolsView.stacked || !kind) queueMicrotask(() => {
      const id = kind ? "session-tools-choice" : "message-panel-choice";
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
      (!tasksSlot.data || Date.now() - tasksSlot.updatedAt >= 5000) && !this.pending.has("tasks")) {
      void this.read("tasks", { announce: false, manual: false });
    }
  }
  openFile(target: MachineFileTarget) {
    if (target.machineId !== sessionToolsView.machineId || !sessionToolsView.binding) return;
    setSessionFileTarget({ binding: sessionToolsView.binding, target });
    this.setPanel("files");
  }
  openBrowser(machineId: string, href: string) {
    if (machineId !== sessionToolsView.machineId || !sessionToolsView.binding) return;
    setTools("browserLink", null);
    setTools("browserLink", { binding: sessionToolsView.binding, href });
    this.setPanel("browser");
  }
  setSide(side: "left" | "right") {
    this.layout.changeViewport(() => { setView("sessionPanelSide", side); this.layout.resizeComposer(); });
    this.rememberPanel();
    document.dispatchEvent(new Event("abr:layout"));
  }
  selectAgent(target: AgentSelectionTarget | null) {
    setTools("selectedAgent", target);
  }
  resize(width: number | null) {
    setView("sessionPanelWidth", width === null ? null : Math.max(220, Math.min(sessionToolsView.maxWidth, Math.round(width))));
    this.rememberPanel();
  }
  resizeHeight(height: number | null) {
    setView("sessionPanelHeight", height);
    this.rememberPanel();
  }
  private applySize(grid: HTMLElement, stacked: boolean, expanded: boolean) {
    if (stacked) {
      const { ui } = this.layout;
      const space = grid.clientHeight - ui["interaction-slot"].offsetHeight - ui["composer-feedback"].offsetHeight;
      // Reserve the conversation header, a reading line and the composer as the keyboard opens.
      const minHeight = Math.max(1, Math.min(160, Math.floor(space * .38)));
      const maxHeight = Math.max(minHeight, space - 220);
      const height = Math.max(minHeight, Math.min(maxHeight, view.sessionPanelHeight ?? Math.round(space * .45)));
      if (sessionToolsView.stacked && sessionToolsView.height === height &&
          sessionToolsView.minHeight === minHeight && sessionToolsView.maxHeight === maxHeight) return;
      this.layout.changeViewport(() => {
        setTools({ stacked, height, minHeight, maxHeight, singlePanel: false, narrowConversation: false, collapsedConversation: false });
        this.layout.resizeComposer();
      });
      return;
    }
    const available = grid.clientWidth, singlePanel = expanded || view.compact || available <= 620;
    const filesSplit = !singlePanel && (view.sessionPanel === "files" || view.sessionPanel === "browser");
    const style = filesSplit ? getComputedStyle(grid) : null;
    // Keep the two resize targets separate even when Files hides the conversation.
    const max = style ? available - (parseFloat(style.columnGap) || 0) - parseFloat(style.getPropertyValue("--resize-hitbox"))
      : Math.max(220, Math.min(720, singlePanel ? available : available - 360));
    const initial = singlePanel ? 320 : filesSplit ? Math.min(600, available - 360) : 300;
    const width = Math.max(220, Math.min(max, view.sessionPanelWidth ?? initial));
    setTools({ stacked, width, maxWidth: max, singlePanel, narrowConversation: filesSplit && max - width < 320,
      collapsedConversation: filesSplit && width === max });
    const root = document.documentElement, value = `${width}px`;
    if (root.style.getPropertyValue("--session-tools-width") !== value) {
      this.layout.changeViewport(() => { root.style.setProperty("--session-tools-width", value); this.layout.resizeComposer(); });
    }
  }
  private canInspect() {
    return this.ready && view.signedIn && isConversationPage(view.page) && !document.hidden;
  }
  private wanted(): InspectionKind[] {
    if (!this.canInspect()) return [];
    const kinds: (InspectionKind | "")[] = [inspectionForPanel(view.sessionPanel),
      view.composerPanel === "model" ? "models" : view.composerPanel === "usage" ? view.usagePage === "context" ? "context" : "quota" : ""];
    return kinds.filter(
      (kind): kind is InspectionKind => kind !== "" && sessionToolsView.available.includes(kind));
  }
  private sync() {
    clearTimeout(this.timer);
    const wanted = this.wanted();
    if (this.liveKind && this.liveKind !== this.livePanel()) this.clearLiveActivity();
    if (!wanted.includes("models")) this.nextRead.delete("models");
    for (const [kind, controller] of this.pending) if (!wanted.includes(kind)) {
      controller.abort(); this.pending.delete(kind); setTools("slots", kind, { loading: false, refreshing: false });
    }
    for (const kind of wanted) if (!this.pending.has(kind) &&
      performance.now() >= (this.nextRead.get(kind) ?? 0)) void this.read(kind, { announce: false, manual: false });
    if (wanted.some(kind => kind !== "models")) this.timer = setTimeout(() => this.sync(), 5000);
  }
  refresh(kind?: InspectionKind) {
    const target = kind ?? inspectionForPanel(view.sessionPanel);
    if (target && this.wanted().includes(target) && !this.pending.has(target)) void this.read(target, { announce: target !== "models", manual: true });
  }
  async readShellDetail(shell: ShellTarget, signal: AbortSignal) {
    const target = this.session, epoch = this.epoch;
    if (!target?.capabilities.shellDetails || this.livePanel() !== "tasks") return;
    const query = new URLSearchParams({ generation: target.generation, kind: "tasks", taskId: shell.id });
    if (shell.startedAt) query.set("startedAt", shell.startedAt);
    try {
      const reply = await this.request(`/api/sessions/${encodeURIComponent(target.id)}/inspect?${query}`, { signal });
      if (signal.aborted || epoch !== this.epoch || !isRecord(reply) || reply.sessionId !== target.id || reply.generation !== target.generation) return;
      const snapshot = inspectionSnapshotSchema.parse(reply.snapshot);
      if (snapshot.kind === "tasks" && matchesInspection(snapshot, { kind: "tasks", shell })) return snapshot.detail;
    } catch (error) {
      if (!signal.aborted && epoch === this.epoch && error instanceof RequestFailure && error.kind === "auth") this.disconnect(failureMessage(error));
    }
  }
  invalidateAccount(target: Pick<Session, "id" | "generation">) {
    if (target.id !== this.session?.id || target.generation !== this.session.generation) return;
    for (const kind of ["models", "quota"] as const) {
      this.pending.get(kind)?.abort(); this.pending.delete(kind);
      this.nextRead.delete(kind); this.failures.delete(kind);
      setTools("slots", kind, slot());
    }
    this.sync();
  }
  notifyLiveActivity() {
    this.subagentHistory.notifyLiveActivity();
    const kind = this.livePanel();
    if (!kind) { this.clearLiveActivity(); return; }
    this.liveKind = kind;
    this.scheduleLiveActivity();
  }
  private livePanel(): InspectionKind | "" {
    const kind = inspectionForPanel(view.sessionPanel);
    return (kind === "todos" || kind === "tasks") && this.canInspect() && sessionToolsView.available.includes(kind) ? kind : "";
  }
  private clearLiveActivity() {
    clearTimeout(this.liveTimer);
    this.liveTimer = undefined;
    this.liveKind = undefined;
  }
  private scheduleLiveActivity() {
    clearTimeout(this.liveTimer);
    this.liveTimer = undefined;
    const kind = this.liveKind;
    if (!kind || kind !== this.livePanel()) { this.clearLiveActivity(); return; }
    if (this.pending.has(kind)) return;
    const now = performance.now();
    const cooldown = (this.lastRead.get(kind) ?? -Infinity) + LIVE_COOLDOWN_MS - now;
    const backoff = this.failures.has(kind) ? (this.nextRead.get(kind) ?? 0) - now : 0;
    this.liveTimer = setTimeout(() => {
      this.liveTimer = undefined;
      if (kind !== this.livePanel()) { this.clearLiveActivity(); return; }
      if (this.pending.has(kind)) return;
      if (performance.now() - (this.lastRead.get(kind) ?? -Infinity) < LIVE_COOLDOWN_MS) {
        this.scheduleLiveActivity();
        return;
      }
      this.clearLiveActivity();
      void this.read(kind, { announce: false, manual: false });
    }, Math.max(LIVE_DEBOUNCE_MS, cooldown, backoff));
  }
  private async read(kind: InspectionKind, options: { announce: boolean; manual: boolean }) {
    const target = this.session;
    if (!target || !this.ready) return;
    if (this.liveKind === kind) this.clearLiveActivity();
    const epoch = this.epoch, controller = new AbortController();
    let saved: Pick<Slot, "data" | "updatedAt"> | undefined;
    if (!this.lastRead.has(kind)) {
      const key = `${unwrap(sessionToolsView).binding}\0${kind}`;
      saved = this.snapshots.peek(key);
      this.snapshots.delete(key);
    }
    this.lastRead.set(kind, performance.now());
    this.pending.set(kind, controller);
    setTools("slots", kind, { ...saved, loading: true, refreshing: options.manual, ...(kind === "models" && { error: "" }) });
    let result: Slot | undefined, message: string | undefined;
    try {
      const snapshot = await readInspection(this.request, target, kind, controller.signal);
      if (epoch !== this.epoch || controller.signal.aborted) return;
      result = { data: snapshot, error: "", updatedAt: Date.now(), loading: false, refreshing: false };
      this.failures.delete(kind);
      this.nextRead.set(kind, kind === "models" ? Infinity : performance.now() + 5000);
    } catch (error) {
      if (epoch !== this.epoch || controller.signal.aborted) return;
      if (error instanceof RequestFailure && error.kind === "auth") { this.disconnect(failureMessage(error)); return; }
      const failures = (this.failures.get(kind) ?? 0) + 1;
      this.failures.set(kind, failures);
      this.nextRead.set(kind, kind === "models" ? Infinity : performance.now() + Math.min(30000, 5000 * 2 ** Math.min(failures - 1, 3)));
      message = kind === "models" ? "Could not load models. Reopen the picker to try again." : `${failureMessage(error)} Retrying automatically.`;
    } finally {
      if (this.pending.get(kind) === controller) {
        this.pending.delete(kind);
        if (result) setTools("slots", kind, reconcile(result));
        else setTools("slots", kind, { loading: false, refreshing: false, ...(message && { error: message }) });
        if (this.liveKind === kind) this.scheduleLiveActivity();
      }
    }
  }
  clear() {
    this.snapshots.clear();
    this.resetSession();
  }
  private resetSession() {
    this.epoch++;
    clearTimeout(this.timer);
    this.clearLiveActivity();
    this.lastRead.clear();
    for (const controller of this.pending.values()) controller.abort();
    this.pending.clear(); this.nextRead.clear(); this.failures.clear();
    this.session = null; this.ready = false;
    this.subagentHistory.clear();
    setTools({ binding: "", machineId: "", root: "", available: [], online: false, selectedAgent: null, models: [], slots: slots() });
  }
}
