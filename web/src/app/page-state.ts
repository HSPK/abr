import { draftKey, type RuntimeState, type Page, type Selection } from "./runtime-state.ts";
import type { UIElements } from "../shared/dom.ts";
import type { WorkspaceLayout } from "./workspace.ts";
import type { InputComposer } from "../features/composer/controller.ts";
import type { TimelineController } from "../features/timeline/controller.ts";
import { view, setView } from "./state.ts";
import { PageStateStorage, type SavedPageState } from "./page-state-storage.ts";
import { restoreSessionFileStates, savedSessionFileStates } from "../features/session-tools/file-state.ts";

interface PageStateOptions {
  state: RuntimeState;
  ui: UIElements;
  layout: WorkspaceLayout;
  input: InputComposer;
  timeline: TimelineController;
  notify: (message: string) => void;
  selectSession: (id: string, restored?: Selection) => void;
  setPage: (page: Page, focus?: boolean) => void;
  setSidebar: (open: boolean) => void;
  setSidebarCollapsed: (collapsed: boolean) => void;
  renderSessions: () => void;
  renderMachines: () => void;
  renderTheme: () => void;
  savedDraftText?: (target: Selection, text: string) => string;
}

export class PageState {
  private readonly storage: PageStateStorage;
  private scope: string | null = null;
  private ready = false;
  private saved: SavedPageState | null = null;
  private previous: SavedPageState | null = null;
  private reading: SavedPageState["reading"] = null;
  private restoringReading: SavedPageState["reading"] = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private frame = 0;
  private options: PageStateOptions;

  constructor(options: PageStateOptions) {
    this.options = options;
    this.storage = new PageStateStorage(() => window.sessionStorage, options.notify);
    for (const event of ["input", "change", "click", "keydown", "pointerup"]) document.addEventListener(event, () => this.schedule(), true);
    document.addEventListener("abr:layout", () => this.schedule());
    document.addEventListener("abr:page-state", () => this.schedule());
    document.addEventListener("scroll", () => this.schedule(), true);
    document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") this.flush(); });
    for (const event of ["wheel", "pointerdown", "keydown"]) options.ui.events.addEventListener(event, () => {
      this.reading = null;
      if (this.restoringReading) { this.restoringReading = null; options.timeline.cancelHistory(); }
    });
    options.ui.message.addEventListener("keydown", event => {
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing && event.keyCode !== 229 && options.state.canSend) this.reading = null;
    });
  }
  get hasSaved() { return this.saved !== null; }
  activate(scope: string) {
    this.scope = scope;
    this.ready = false;
    this.saved = this.storage.read(scope);
    this.options.state.readResponses = new Map(this.saved?.readResponses ?? []);
    this.options.state.manualUnread = new Set(this.saved?.manualUnread ?? []);
    this.options.state.recentSessions = this.saved?.recentSessions ?? [];
    restoreSessionFileStates(this.saved?.sessionFileStates ?? []);
    this.options.state.completionNotices = this.saved?.completionNotices ?? [];
    this.previous = this.saved;
    this.reading = this.saved?.reading ?? null;
  }
  restore() {
    if (!this.scope || this.ready) return;
    const saved = this.saved, o = this.options, { state, ui, layout, timeline } = o;
    this.saved = null;
    if (saved) {
      state.drafts = new Map(saved.drafts.map(draft => [draftKey(draft), { text: draft.text, mode: draft.mode }]));
      state.status = saved.status;
      state.starredOnly = saved.starredOnly ?? false;
      state.visibleSessions = saved.visibleSessions; state.visibleMachines = saved.visibleMachines;
      setView("collapsedProjects", saved.collapsedProjects);
      setView("machinePinned", saved.machinePinned ?? true);
      setView("machinePanelWidth", saved.machinePanelWidth ?? null);
      setView("sessionPanel", saved.sessionPanel ?? "");
      setView("sessionPanelWidth", saved.sessionPanelWidth ?? null);
      ui["session-search"].value = saved.query; state.machineFilter = saved.machine; state.tagFilter = saved.tag;
      ui["machine-search"].value = saved.machineQuery; setView("machine", "status", saved.machineStatus);
      if (saved.theme) document.documentElement.dataset.theme = saved.theme;
      else delete document.documentElement.dataset.theme;
      o.renderTheme();
      layout.composer.manualHeight = saved.composerHeight;
      layout.setSidebarWidth(saved.sidebarWidth);
      if (saved.selection && state.sessions.some(session => session.id === saved.selection!.id)) {
        o.selectSession(saved.selection.id, saved.selection);
        ui.message.setSelectionRange(...saved.caret);
        timeline.setIndexOpen(saved.userIndexOpen, { focus: false });
      } else if (saved.selection) {
        this.reading = null;
        o.notify("The saved session is no longer listed. Its draft was not sent or moved to another session.");
      }
      o.setPage(saved.page, false);
      o.setSidebarCollapsed(saved.sidebarCollapsed);
      o.setSidebar(saved.sidebarOpen);
      layout.setFilters(saved.filtersOpen, false);
      o.renderSessions(); o.renderMachines(); layout.resizeComposer();
      document.querySelector<HTMLElement>(".registry-scroll")?.scrollTo({ top: saved.sidebarScroll });
      ui["machine-tree-scroll"].scrollTop = saved.machineScroll;
      this.frame = requestAnimationFrame(() => {
        this.frame = 0;
        if (!this.ready || !state.authenticated) return;
        layout.updateViewport();
        document.querySelector<HTMLElement>(".registry-scroll")?.scrollTo({ top: saved.sidebarScroll });
        ui["machine-tree-scroll"].scrollTop = saved.machineScroll;
      });
    }
    this.ready = true;
    this.schedule();
  }
  async afterSync() {
    const reading = this.reading, { state, timeline, notify } = this.options;
    if (!reading) return;
    if (state.selection?.id !== reading.id || (state.selection.generation !== reading.generation && timeline.session?.adapter !== "extension")) { this.reading = null; return; }
    if (!timeline.visible || !timeline.booted || timeline.sourceUnavailable || timeline.loading || timeline.filling) return;
    this.reading = null;
    if (timeline.historyEpoch !== reading.epoch) {
      notify("The native history source changed. Showing current messages instead of an outdated reading position.");
      return;
    }
    const anchor = { key: reading.key, offset: reading.offset, ...(reading.inset === undefined ? {} : { inset: reading.inset }) };
    this.restoringReading = reading;
    try {
      timeline.mainTail = false;
      if (timeline.list.positions.has(reading.key)) timeline.paint(false, anchor);
      else await timeline.loadHistory(null, reading.sequence, { readingAnchor: anchor });
    } finally {
      if (this.restoringReading === reading) this.restoringReading = null;
      this.schedule();
    }
  }
  schedule() {
    if (!this.ready || !this.scope || !this.options.state.authenticated) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), 100);
  }
  flush() {
    clearTimeout(this.timer);
    if (!this.ready || !this.scope || !this.options.state.authenticated) return;
    const snapshot = this.capture(this.scope);
    this.previous = snapshot;
    this.storage.write(snapshot);
  }
  deactivate(preserve = false) {
    if (preserve) this.flush();
    clearTimeout(this.timer);
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.ready = false; this.scope = null; this.saved = this.previous = null; this.reading = this.restoringReading = null;
    this.options.state.readResponses.clear();
    this.options.state.manualUnread.clear();
    if (!preserve) this.storage.clear();
  }
  private capture(scope: string): SavedPageState {
    const { state, ui, input, layout, timeline } = this.options;
    const drafts = new Map(state.drafts);
    if (state.selection) {
      const key = draftKey(state.selection);
      if (ui.message.value || input.mode !== input.defaultMode) drafts.set(key, { text: ui.message.value, mode: input.mode });
      else drafts.delete(key);
    }
    for (const record of state.pendingCommands.values()) {
      if (record.status !== "sending" || record.preserveDraft || record.command.kind === "interrupt") continue;
      const key = draftKey({ id: record.command.sessionId, generation: record.command.generation });
      const draft = drafts.get(key);
      if (draft?.text === record.command.text) drafts.set(key, { text: "", mode: draft.mode });
    }
    let reading = this.reading ?? this.restoringReading;
    if (!reading && state.selection && timeline.historyEpoch && timeline.booted && !timeline.sourceUnavailable) {
      const saved = timeline.savedView, follow = saved?.follow ?? (timeline.mainTail && timeline.list.following);
      const anchor = saved?.anchor ?? timeline.list.anchor();
      const index = anchor ? timeline.list.positions.get(anchor.key) : undefined;
      const item = index === undefined ? undefined : timeline.list.items[index];
      if (!follow && anchor && item && !item.localCommandId) reading = {
        id: state.selection.id, generation: state.selection.generation, epoch: timeline.historyEpoch,
        sequence: item.sequence, key: anchor.key, offset: anchor.offset, ...(anchor.inset === undefined ? {} : { inset: anchor.inset }),
      };
    }
    const sidebar = document.querySelector<HTMLElement>(".registry-scroll");
    const theme = document.documentElement.dataset.theme;
    const machineStatus = view.machine.status;
    return {
      version: 1, scope, selection: state.selection ? { ...state.selection } : null,
      drafts: [...drafts].map(([key, draft]) => {
        const separator = key.lastIndexOf("\0");
        const target = { id: key.slice(0, separator), generation: key.slice(separator + 1) };
        return { ...target, ...draft, text: this.options.savedDraftText?.(target, draft.text) ?? draft.text };
      }),
      readResponses: [...state.readResponses],
      manualUnread: [...state.manualUnread],
      recentSessions: state.recentSessions,
      sessionFileStates: savedSessionFileStates(),
      completionNotices: state.completionNotices,
      sessionPanel: view.sessionPanel, sessionPanelWidth: view.sessionPanelWidth,
      page: state.page, sidebarOpen: state.sidebarOpen, sidebarCollapsed: state.sidebarCollapsed,
      machinePinned: view.machinePinned,
      machinePanelWidth: view.machinePanelWidth,
      filtersOpen: layout.filtersOpen, collapsedProjects: [...view.collapsedProjects],
      sidebarWidth: layout.sidebarWidth, composerHeight: layout.composer.manualHeight,
      theme: theme === "light" || theme === "dark" ? theme : null,
      query: ui["session-search"].value, machine: state.machineFilter, tag: state.tagFilter, status: state.status,
      starredOnly: state.starredOnly,
      machineQuery: ui["machine-search"].value, machineStatus: machineStatus === "online" || machineStatus === "offline" ? machineStatus : "all",
      visibleSessions: state.visibleSessions, visibleMachines: state.visibleMachines,
      sidebarScroll: sidebar?.getClientRects().length ? sidebar.scrollTop : this.previous?.sidebarScroll ?? 0,
      machineScroll: ui["machine-tree-scroll"].getClientRects().length ? ui["machine-tree-scroll"].scrollTop : this.previous?.machineScroll ?? 0,
      userIndexOpen: timeline.savedView?.indexOpen ?? Boolean(timeline.indexOpen),
      caret: [ui.message.selectionStart, ui.message.selectionEnd], reading,
    };
  }
}
