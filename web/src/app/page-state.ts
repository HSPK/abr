import { draftKey, type Selection } from "./runtime-state.ts";
import { promptDraft } from "../../../src/shared/session-input.ts";
import { isNativeAdapter } from "../domain/model.ts";
import type { UIElements } from "../shared/dom.ts";
import type { WorkspaceLayout } from "./workspace.ts";
import type { InputComposer } from "../features/composer/controller.ts";
import { allowHistoryChange, view, setView, type WorkspacePage } from "./state.ts";
import { PAGE_STATE_KEY, READING_STATE_KEY, PageStateStorage, pageStateSchema, readingStateSchema, mergeReadingState,
  type SavedPageState, type SavedReadingState } from "./page-state-storage.ts";
import { restoreSessionFileStates, savedSessionFileStates } from "../features/session-tools/file-state.ts";
import { restoreBrowsers, savedBrowsers } from "../features/browser/session-state.ts";
import { projectNavigation } from "../features/projects/navigation.ts";
import { bindWorkspaceHistory, type WorkspaceNavigation } from "./workspace-history.ts";

interface PageStateOptions extends WorkspaceNavigation {
  ui: UIElements;
  layout: WorkspaceLayout;
  input: InputComposer;
  setSidebarCollapsed: (collapsed: boolean) => void;
  renderMachines: () => void;
  renderTheme: () => void;
  savedDraftText?: (target: Selection, text: string) => string;
}

export class PageState {
  private readonly navigation: ReturnType<typeof bindWorkspaceHistory>;
  private readonly storage: PageStateStorage;
  private readonly progressStorage: PageStateStorage<SavedReadingState>;
  private progress: SavedReadingState | null = null;
  private scope: string | null = null;
  private ready = false;
  private saved: SavedPageState | null = null;
  private scroll: Pick<SavedPageState, "sidebarScroll" | "machineScroll"> | null = null;
  private reading: SavedPageState["reading"] = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private flushAt = 0;
  private frame = 0;
  private options: PageStateOptions;

  constructor(options: PageStateOptions) {
    this.options = options;
    this.navigation = bindWorkspaceHistory(options, () => this.schedule());
    this.storage = new PageStateStorage(() => window.sessionStorage, options.notify, PAGE_STATE_KEY, pageStateSchema);
    this.progressStorage = new PageStateStorage(() => window.localStorage, options.notify, READING_STATE_KEY, readingStateSchema);
    for (const event of ["input", "change", "click", "keydown", "pointerup"]) document.addEventListener(event, () => this.schedule(), true);
    document.addEventListener("abr:layout", () => this.schedule());
    document.addEventListener("abr:page-state", () => this.schedule());
    document.addEventListener("onscrollend" in document ? "scrollend" : "scroll", () => this.schedule(),
      { capture: true, passive: true });
    document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") this.flush(); });
    window.addEventListener("pagehide", () => this.flush());
    for (const event of ["wheel", "pointerdown", "keydown"]) options.ui.events.addEventListener(event, () => {
      if (this.reading && options.timeline.reading.restoring) {
        options.timeline.reading.changed();
        options.timeline.cancelHistory();
      }
      this.reading = null;
    }, { passive: true });
    options.ui.message.addEventListener("keydown", event => {
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing && event.keyCode !== 229 && options.state.canSend) this.reading = null;
    });
    options.ui["message-form"].addEventListener("submit", () => {
      if (options.state.canSend) this.reading = null;
    });
  }
  get hasSaved() { return this.saved !== null || this.progress?.selection != null; }
  get legacyMessagePins() { return this.progress?.messagePins ?? []; }
  openWorkspace = (page: WorkspacePage) => {
    if (view.page === "project" && page !== "project" && !allowHistoryChange()) return false;
    setView("sidebarPreview", false);
    this.options.setPage(page, false);
    this.options.setSidebar(false);
    return true;
  };
  openProject = (id: string, issueId?: number) => {
    if (view.page === "project" && !allowHistoryChange()) return;
    const sameProject = view.page === "project" && view.projectId === id;
    const resume = sameProject ? "" : projectNavigation.peek(id)?.route ?? "";
    setView({ projectId: id, projectRoute: issueId ? `/i/${issueId}` : resume });
    if (view.page === "project" && !sameProject) this.options.renderSessions();
    this.openWorkspace("project");
    this.schedule();
  };
  activate(scope: string) {
    this.scope = scope;
    this.ready = false;
    this.saved = this.storage.read(scope);
    restoreBrowsers(this.saved?.sessionBrowserStates);
    if (this.saved?.theme) document.documentElement.dataset.theme = this.saved.theme;
    else delete document.documentElement.dataset.theme;
    this.options.renderTheme();
    setView("openIssueWindows", this.saved?.openIssueWindows ?? []);
    this.progress = this.progressStorage.read(scope);
    setView("issueSidebar", this.saved?.issueSidebar ?? { active: this.progress?.issueSidebarActive ?? false });
    // A restored tab can differ from the last choice made in another tab.
    if (this.progress) this.progress.issueSidebarActive = view.issueSidebar.active;
    setView("issueWindow", this.progress?.issueWindow ?? { width: null, height: null });
    const restoredExpanded = this.saved
      ? (this.saved.expandedProjects ?? (this.saved.collapsedProjects ? [] : this.progress?.expandedProjects ?? []))
      : (this.progress?.expandedProjects ?? []);
    setView("expandedProjects", [...restoredExpanded]);
    setView("projectOrder", [...(this.progress?.projectOrder ?? this.saved?.projectOrder ?? [])]);
    setView("sessionOrder", [...(this.progress?.sessionOrder ?? this.saved?.sessionOrder ?? [])]);
    this.options.state.recentSessions = this.saved?.recentSessions ?? [];
    restoreSessionFileStates(this.progress?.sessionFileStates ?? this.saved?.sessionFileStates ?? []);
    const panels = this.progress?.sessionPanelStates ?? this.saved?.sessionPanelStates;
    const legacy = this.saved ?? this.progress;
    this.options.sessionTools.restorePanels(panels ?? (legacy?.selection && legacy.sessionPanel !== undefined
      ? [[legacy.selection.id, { panel: legacy.sessionPanel, lastPanel: legacy.sessionPanel || "files",
        width: legacy.sessionPanelWidth ?? null, side: legacy.sessionPanelSide ?? "right" }]] : []));
    this.scroll = this.saved && { sidebarScroll: this.saved.sidebarScroll, machineScroll: this.saved.machineScroll };
    this.reading = this.saved ? this.saved.reading : this.progress?.reading ?? null;
  }
  restore() {
    if (!this.scope || this.ready) return;
    const saved = this.saved, o = this.options, { state, ui, layout, timeline } = o;
    this.saved = null;
    if (saved) {
      state.drafts = new Map(saved.drafts.map(draft => [draftKey(draft), { text: draft.text, mode: draft.mode }]));
      state.status = saved.status;
      state.starredOnly = saved.starredOnly ?? false;
      state.sessionAge = saved.sessionAge ?? "all";
      state.sessionSort = saved.sessionSort ?? "manual";
      state.visibleSessions = saved.visibleSessions; state.visibleMachines = saved.visibleMachines;
      if (saved.sidebarGroups) setView("sidebarGroups", saved.sidebarGroups);
      else if (saved.page === "machines" || saved.page === "connections") setView("sidebarGroups", saved.page, true);
      setView("selectedMachine", saved.selectedMachine ?? null);
      setView("selectedAccount", saved.selectedAccount ?? null);
      setView({ sessionQuery: saved.query, sessionScroll: saved.sidebarScroll });
      state.machineFilter = saved.machine; state.tagFilter = saved.tag;
      ui["machine-search"].value = saved.machineQuery; setView("machine", "status", saved.machineStatus);
      layout.composer.manualHeight = saved.composerHeight;
      layout.setSidebarWidth(saved.sidebarWidth);
    }
    const selection = saved ? saved.selection : this.progress?.selection;
    const linked = location.pathname !== "/";
    const sessionResource = location.pathname.startsWith("/s/") && location.pathname.split("/").length > 3;
    if (sessionResource) this.reading = null;
    const samePage = !linked || (saved && this.navigation.matches(saved));
    if (selection && (!linked || (samePage && saved?.page !== "sessions"))) {
      if (state.sessions.some(session => session.id === selection.id)) o.selectSession(selection.id, selection);
      else if (!saved) o.setSidebar(true);
    }
    if (linked) this.navigation.open();
    if (state.selection && state.selection.id === selection?.id) {
      if (saved) ui.message.setSelectionRange(...saved.caret);
      if (!sessionResource) timeline.setIndexOpen(saved?.userIndexOpen ?? false, { focus: false });
    } else this.reading = null;
    if (saved) {
      if (!linked) {
        setView("projectId", saved.projectId ?? "");
        o.setPage(saved.page === "project" && !saved.projectId ? "sessions" : saved.page, false);
      }
      const sidebarOpen = samePage && state.page === saved.page ? saved.sidebarOpen : state.sidebarOpen;
      o.setSidebarCollapsed(saved.sidebarCollapsed);
      o.setSidebar(sidebarOpen);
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
    this.navigation.replace();
    this.ready = true;
    this.schedule();
  }
  prepareReading() {
    const reading = this.reading, { state, timeline } = this.options;
    if (!reading) return;
    if (state.selection?.id !== reading.id || (state.selection.generation !== reading.generation && !isNativeAdapter(timeline.session?.adapter))) { this.reading = null; return; }
    timeline.reading.restore(reading);
  }
  afterSync() {
    if (this.reading && !this.options.timeline.reading.restoring) this.reading = null;
    this.schedule();
  }
  schedule() {
    if (!this.ready || !this.scope || !this.options.state.authenticated) return;
    this.flushAt = performance.now() + 100;
    if (this.timer === undefined) this.timer = setTimeout(this.flushWhenIdle, 100);
  }
  private flushWhenIdle = () => {
    const remaining = this.flushAt - performance.now();
    if (remaining > 0) this.timer = setTimeout(this.flushWhenIdle, Math.ceil(remaining));
    else this.flush();
  };
  flush() {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.ready || !this.scope || !this.options.state.authenticated) return;
    const snapshot = this.capture(this.scope);
    this.scroll = { sidebarScroll: snapshot.sidebarScroll, machineScroll: snapshot.machineScroll };
    this.storage.write(snapshot);
    const progress: SavedReadingState = { version: snapshot.version, scope: snapshot.scope, selection: snapshot.selection,
      reading: snapshot.reading,
      issueSidebarActive: snapshot.issueSidebar?.active,
      issueWindow: { ...view.issueWindow },
      expandedProjects: snapshot.expandedProjects,
      projectOrder: snapshot.projectOrder, sessionOrder: snapshot.sessionOrder,
      sessionFileStates: snapshot.sessionFileStates, sessionPanelStates: snapshot.sessionPanelStates };
    this.progressStorage.write(mergeReadingState(this.progress, this.progressStorage.read(this.scope), progress));
    this.progress = progress;
  }
  deactivate(preserve = false) {
    if (preserve) this.flush();
    if (this.options.state.signingOut) history.replaceState(null, "", "/");
    clearTimeout(this.timer);
    this.timer = undefined;
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.ready = false; this.scope = null; this.saved = this.scroll = null; this.reading = null; this.progress = null;
    restoreSessionFileStates([]);
    restoreBrowsers();
    projectNavigation.clear();
    this.options.sessionTools.restorePanels([]);
    if (!preserve) { setView("expandedProjects", []); setView("projectOrder", []); setView("sessionOrder", []); this.storage.clear(); this.progressStorage.clear(); }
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
      if (record.status !== "sending" || record.clearedVersion !== undefined || record.preserveDraft || record.command.kind === "interrupt") continue;
      const key = draftKey({ id: record.command.sessionId, generation: record.command.generation });
      const draft = drafts.get(key);
      const text = record.command.kind === "prompt" ? promptDraft(record.command) : record.command.text;
      if (draft?.text === text) drafts.set(key, { text: "", mode: draft.mode });
    }
    let reading = this.reading;
    if (!reading && state.selection && timeline.historyEpoch && timeline.windowReady) {
      const { follow, anchor, sequence, eventId, epoch } = timeline.reading.capture();
      if (!follow && anchor && sequence !== undefined && epoch) reading = {
        id: state.selection.id, generation: state.selection.generation, epoch, eventId,
        sequence, key: anchor.key, offset: anchor.offset, ...(anchor.inset === undefined ? {} : { inset: anchor.inset }),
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
      recentSessions: state.recentSessions,
      sessionFileStates: savedSessionFileStates(),
      sessionBrowserStates: savedBrowsers(),
      sessionPanelStates: this.options.sessionTools.savedPanels(),
      page: state.page, projectId: view.projectId, sidebarOpen: state.sidebarOpen, sidebarCollapsed: state.sidebarCollapsed,
      openIssueWindows: view.openIssueWindows,
      sidebarGroups: { ...view.sidebarGroups },
      selectedMachine: view.selectedMachine, selectedAccount: view.selectedAccount,
      filtersOpen: layout.filtersOpen, expandedProjects: [...view.expandedProjects], projectOrder: [...view.projectOrder], sessionOrder: [...view.sessionOrder],
      sidebarWidth: layout.sidebarWidth, composerHeight: layout.composer.manualHeight,
      theme: theme === "light" || theme === "dark" ? theme : null,
      query: view.sessionQuery, issueSidebar: { ...view.issueSidebar }, machine: state.machineFilter, tag: state.tagFilter, status: state.status,
      starredOnly: state.starredOnly, sessionAge: state.sessionAge, sessionSort: state.sessionSort,
      machineQuery: ui["machine-search"].value, machineStatus: machineStatus === "online" || machineStatus === "offline" ? machineStatus : "all",
      visibleSessions: state.visibleSessions, visibleMachines: state.visibleMachines,
      sidebarScroll: sidebar?.getClientRects().length ? sidebar.scrollTop : view.sessionScroll,
      machineScroll: ui["machine-tree-scroll"].getClientRects().length ? ui["machine-tree-scroll"].scrollTop : this.scroll?.machineScroll ?? 0,
      userIndexOpen: timeline.savedView?.indexOpen ?? Boolean(timeline.indexOpen),
      caret: [ui.message.selectionStart, ui.message.selectionEnd], reading,
    };
  }
}
