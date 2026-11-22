import { sourceLabels, sessionStatus, SessionInventory, filterMachines, readablePath, currentModelName, SESSION_PAGE_SIZE } from "../domain/model.ts";
import { createRenderer } from "../features/timeline/renderer.tsx";
import { view, setView, resetView, updateRows, openDialog, closeDialog, onDialogClose } from "./state.ts";
import { dialogOpen } from "./state.ts";
import { BrowserConnection } from "../shared/connection.ts";
import type { SyncChange } from "../shared/connection.ts";
import { TimelineController } from "../features/timeline/controller.ts";
import { supportsSecureIds } from "../shared/command-id.ts";
import { WorkspaceLayout } from "./workspace.ts";
import { WorkspaceLifecycle } from "../shared/lifecycle.ts";
import { InputComposer, inputOptions } from "../features/composer/controller.ts";
import { ImageDrafts } from "../features/composer/images.ts";
import { reconcile } from "solid-js/store";
import { batch } from "solid-js";
import { markResponseRead, unreadResponse } from "../domain/response-read-state.ts";
import type { UIElements } from "../shared/dom.ts";
import { createRuntimeState, MAX_PENDING_COMMANDS, modelChangePending, draftKey, restoreDraft } from "./runtime-state.ts";
import type { Page, SessionTarget, Selection } from "./runtime-state.ts";
import { createRequest, RequestFailure, failureMessage } from "../shared/request.ts";
import { isRecord as object } from "../shared/guards.ts";
import { validSession, validMachine, validAnnotations, createMachineRequest } from "./api.ts";
import { createCommands } from "./commands.ts";
import { createSessionActions } from "./session-actions.ts";
import { bindEvents } from "./events.ts";
import type { ApplicationActions } from "./contracts.ts";
import type { SessionAnnotations } from "../../../src/protocol.ts";
import { COMPACT_LAYOUT_QUERY } from "../shared/viewport.ts";
import { InteractionController } from "../features/interactions/controller.ts";
import { PageState } from "./page-state.ts";
import { createAuth } from "./auth.ts";
import { bindSidebarPreview } from "./sidebar-preview.ts";
import { SessionToolsController } from "../features/session-tools/controller.ts";
import { MessageImageReader } from "../features/timeline/message-image-cache.ts";
import { createGlobalSearchActions } from "../features/global-search/actions.ts";
import { RichInput, dropImageDraftMarkers } from "../features/composer/rich-input.ts";
import { renderRegistry } from "./registry.ts";
import { createFavorites } from "../features/sessions/favorites.ts";
import { BrowserPwa } from "../features/pwa/platform.ts";
import { CompletionNotifications } from "../features/notifications/controller.ts";
import { ModelCatalog } from "../features/composer/model-catalog.ts";
import { InventoryAliases } from "../features/sessions/inventory-aliases.tsx";
import { createApplicationPanels } from "./panels.ts";
export type { ApplicationActions } from "./contracts.ts";

export function startApplication(): ApplicationActions {
  const RETRY_MS = 2000;
  const machineContactTime = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
  const ui = new Proxy({} as UIElements, { get: (_target, id) => typeof id === "string" ? document.getElementById(id) : undefined });
  const mobile = matchMedia(COMPACT_LAYOUT_QUERY);
  const state = createRuntimeState();
  let machineInventory: typeof state.inventory | undefined;
  const request = createRequest(state);
  const modelCatalog = new ModelCatalog(request, disconnect);
  const pwa: BrowserPwa = new BrowserPwa(target => completions.open(target), notify);
  const completions: CompletionNotifications = new CompletionNotifications({ state, request, pwa, notify, disconnect, select: selectSession,
    persist: () => pageState?.schedule(), refresh: () => { rebuildInventory(); renderSessions(); } });
  let settingsReturnPage: Exclude<Page, "settings"> = "sessions";
  const favorites = createFavorites({ state, request, notify, disconnect, refresh: () => { rebuildInventory(); renderSessions(); } });
  const aliases = new InventoryAliases({ state, request, disconnect, refresh: () => { rebuildInventory(); renderSessions(); renderMachines(); renderTarget(); } });
  const messageImages = new MessageImageReader(request);
  let toastTimer: ReturnType<typeof setTimeout> | undefined;
  let inspectorCopyVersion = 0;
  let inspectorCopyBinding = "";
  let inspectorId: string | null = null;
  let inspectorOpener: HTMLElement | null = null;
  const layout = new WorkspaceLayout(ui);
  let pageState: PageState | undefined;
  const interactions = new InteractionController({ request, onError: error => {
    if (error instanceof RequestFailure && error.kind === "auth") disconnect(failureMessage(error));
  } });
  // API responses redact the server credential; browser requests use an HttpOnly session cookie.
  const render = createRenderer(() => "", notify, {
    localLink: (id, href) => {
      const session = state.sessions.find(item => item.id === id);
      return state.authenticated && session ? `/local-report?${new URLSearchParams({ session: id, generation: session.generation, href, origin: location.origin })}` : null;
    },
    readImage: (entry, image, signal) => messageImages.read(entry, image, timeline.historyEpoch, signal),
    running: () => view.controls.running === true,
    onToolOpen: (item, force) => timeline.openTool(item, force),
    onToolRead: (item, force) => timeline.openTool(item, force, true),
    onToolClose: () => timeline.closeTool(),
    onMessageRetry: (item) => timeline.loadMessage(item),
  });
  const { safe } = render;
  const input = new InputComposer({
    ui, render,
    onChange: () => { state.inputVersion++; notice("draft-notice"); storeDraft(); controls(); },
    onResize: () => layout.resizeComposer(),
  });
  const images = new ImageDrafts(
    () => { state.inputVersion++; storeDraft(); controls(); layout.resizeComposer(); },
    () => { controls(); layout.resizeComposer(); }, message => notice("action-error", message),
    (key, names) => dropImageDraftMarkers(state.drafts, key, names));
  new RichInput(ui.message, document.getElementById("message-rich")!, images, layout, notify);
  const sessionTools = new SessionToolsController(request, layout, disconnect, notify);
  const timeline = new TimelineController({
    ui, request, render, notify, onChange: () => { controls(); pageState?.schedule(); },
    onHistoryReset: () => requestSync({ events: true }, 0),
    onError: (error, { handledLocally = false } = {}) => {
      if (error instanceof RequestFailure && error.kind === "auth") disconnect(failureMessage(error));
      else if (timeline.handleSourceError(error)) return;
      else if (!handledLocally) notice("action-error", error instanceof RequestFailure ? failureMessage(error) : "Conversation data could not be loaded. Retry the operation.");
    },
  });
  const panels = createApplicationPanels({ state, request, timeline, ui, input, notify, disconnect, persist: () => pageState?.schedule(),
    subscribe: ids => browserConnection.watch(ids), refresh: () => requestSync({ sessions: true, events: true, commands: true }, 0),
    update: (record, status, result) => updateCommand(record, status, result) });
  layout.setViewportCoordinator((change) => timeline.preserveLayout(change));
  const browserConnection = new BrowserConnection({
    onStatus: (status) => {
      state.socketStatus = status;
      if (["disconnected", "connecting"].includes(status.state) && state.authenticated && !state.authenticating) {
        timeline.setReconnecting(true);
        completions.tracker.clear();
        state.online = false;
        state.connectionMessage = "Reconnecting";
      } else if (status.state === "connected" || !state.authenticated) timeline.setReconnecting(false);
      renderConnection();
      controls();
    },
    onReady: () => { panels.invalidate(); requestSync({ sessions: true, events: true, commands: true }); },
    onChange: change => { if (panels.receive(change)) requestSync(change); },
    onExpired: () => disconnect("Your session expired. Sign in again."),
  });
  const lifecycle = new WorkspaceLifecycle({
    layout, connection: browserConnection, authenticated: () => state.authenticated,
    onPresence: (visible) => { state.viewVisible = visible; controls(); updateReaders(); markCurrentResponseRead(); },
    refresh: () => requestSync({ sessions: true, events: true, commands: true }, 0),
  });
  pageState = new PageState({ state, ui, input, layout, timeline, notify, selectSession, setPage, setSidebar,
    savedDraftText: (target, text) => images.storageText(target, text),
    setSidebarCollapsed, renderSessions, renderMachines, renderTheme: () => renderTheme() });

  const { updateCommand, refreshCommands, sendCommand, submitModel } = createCommands({
    timeline, state, ui, input, images, layout, request, safe, notice, notify, currentSession, confirmedTarget,
    controls, storeDraft, renderDraftIndicator, requestSync, disconnect, refreshBinding, connection, draftKey,
    onCommand: (record, result) => panels.command(record, result),
  });
  const { messageControls, teamsConnection, sessionRestart, openModel, toggleUsage, closeComposerPanel, applyModel, saveAnnotations, reloadAnnotations, contextFor, contextAction, showSelectedMenu } = createSessionActions({
    state, aliases, ui, layout, render, request, input, images, timeline, storeDraft, confirmedTarget, notice, notify, disconnect,
    rebuildInventory, renderSessions, renderMachines, renderTarget, selectSession, showSessions, setPage, manualRefresh, submitModel, updateCommand, openInspector,
    openSessionFiles: id => { selectSession(id); sessionTools.setPanel("files"); },
    toggleFinishNotification: id => completions.toggle(id),
    persist: () => pageState?.schedule(),
  });

  function notify(message: string) {
    clearTimeout(toastTimer);
    setView("toast", message);
    toastTimer = setTimeout(() => setView("toast", ""), 3500);
  }

  function notice(id: string, message = "") {
    setView("notices", id, message);
  }

  function connection(message: string, _tone = "") {
    state.connectionMessage = message;
    renderConnection();
  }

  function renderConnection() {
    const socket = state.socketStatus;
    const fresh = socket.measuredAt && Date.now() - socket.measuredAt < 15000;
    const connected = state.authenticated && state.online && socket.state === "connected" && fresh;
    const latency = socket.latencyMs === null ? "" : `WebSocket latency: ${Math.round(socket.latencyMs)} ms`;
    const label = !state.authenticated ? state.restoring ? "Checking saved session" : "Sign in to connect"
      : connected ? latency : socket.state === "checking" ? "Checking server connection"
        : state.connectionMessage === "Connected" ? "Reconnecting" : state.connectionMessage;
    setView("connection", { connected: Boolean(connected), reconnecting: state.authenticated && !connected, label });
  }

  function renderAuth() {
    setView("auth", {
      busy: state.authBusy || state.restoring || state.authenticating,
      required: state.authRequired,
      restoreLabel: state.restoring ? "Restoring session…" : state.authenticated ? "Connecting…" : "Waiting for server…",
      signingOut: state.signingOut,
      signout: state.signingOut ? "Signing out…" : state.authenticated ? "Sign out" : "Sign in",
      label: state.restoring ? "Checking session..." : state.authBusy || state.authenticating ? "Signing in..." : "Sign in",
    });
    renderConnection();
    renderRefresh();
  }

  function renderRefresh() {
    setView("refreshing", state.manualRefresh);
  }

  function manualRefresh(change: SyncChange) {
    if (!state.authenticated || state.manualRefresh) return;
    state.manualRefresh = "queued";
    if (state.page === "boards") panels.invalidate();
    if (state.page === "machines") setView("machineRefresh", value => value + 1);
    if (state.page === "connections") void teamsConnection.panel.refresh();
    renderRefresh();
    requestSync(change, 0);
  }

  async function requestInventory(epoch: number, signal: AbortSignal) {
    const manual = state.manualRefresh === "queued";
    if (manual) {
      state.manualRefresh = "active";
      renderRefresh();
    }
    try { return await request("/api/sessions", { signal }); }
    finally {
      if (manual && epoch === state.epoch) {
        state.manualRefresh = "";
        renderRefresh();
      }
    }
  }

  const { restoreSession, signIn, signOut } = createAuth({ state, ui, request, disconnect, renderAuth, controls, notice, connection,
    activate: scope => {
      pageState?.activate(scope);
      pwa.activate(scope);
      connection("Connecting"); renderAuth(); browserConnection.start();
      requestSync({ sessions: true, events: true, commands: true });
    },
  });

  function rebuildInventory() {
    state.sessions = state.nativeSessions.map(session => {
      const annotation = state.annotations[session.id];
      if (!state.authenticating && state.authenticated && state.viewVisible && state.page === "sessions" && state.selection?.id === session.id) {
        if (markResponseRead(session, state.readResponses, state.manualUnread)) pageState?.schedule();
      }
      return { ...session, nativeTitle: session.title, title: annotation?.name || session.title, tags: annotation?.tags ?? [], starred: favorites.isStarred(session.id),
        projectAlias: aliases.name({ kind: "project", machineId: session.machineId, cwd: session.cwd }), machineName: aliases.name({ kind: "machine", machineId: session.machineId }),
        unread: unreadResponse(session, state.readResponses, state.manualUnread), manualUnread: state.manualUnread.has(session.id) };
    });
    state.inventory = new SessionInventory(state.sessions, state.machineRegistry.map(machine => ({ ...machine, alias: aliases.name({ kind: "machine", machineId: machine.id }) })));
  }

  function markCurrentResponseRead() {
    const session = currentSession();
    if (!session || !state.authenticated || state.authenticating || !state.viewVisible || state.page !== "sessions" ||
        !markResponseRead(session, state.readResponses, state.manualUnread)) return;
    rebuildInventory();
    renderSessions();
    renderTarget();
    pageState?.schedule();
  }

  function currentSession() { return state.sessions.find((session) => session.id === state.selection?.id); }
  function confirmedTarget() {
    const session = currentSession();
    return session && state.selection && session.generation === state.selection.generation ? session : null;
  }
  function storeDraft() {
    if (!state.selection) return;
    const key = draftKey(state.selection);
    if (ui.message.value || input.mode !== input.defaultMode) state.drafts.set(key, { text: ui.message.value, mode: input.mode });
    else state.drafts.delete(key);
    renderDraftIndicator(state.selection.id);
    if (!ui.message.value) pageState?.flush();
    else pageState?.schedule();
  }

  function renderDraftIndicator(id: string) {
    const index = view.registry.sessions.findIndex(session => session.id === id);
    if (index < 0) return;
    const card = view.registry.sessions[index];
    const selected = state.selection?.id === id;
    const text = selected ? ui.message.value : state.drafts.get(draftKey({ id, generation: card.generation }))?.text;
    setView("registry", "sessions", index, { draftState: text || images.has(card) ? "draft" : "" });
  }

  function setSidebar(open: boolean) {
    open = Boolean(open);
    if (open) closeDialog("inspector-dialog");
    state.sidebarOpen = open;
    const drawer = open && mobile.matches;
    if (drawer) { setView("composerPanel", ""); layout.close(); timeline.setIndexOpen(false); }
    const expanded = mobile.matches ? open : !state.sidebarCollapsed || view.sidebarPreview;
    if (!expanded && ui["session-panel"].contains(document.activeElement)) ui["sessions-tab"].focus({ preventScroll: true });
    setView("sidebar", drawer);
    setView("sidebarExpanded", expanded);
    ui["session-panel"].inert = !expanded;
    ui["session-browser"].inert = !expanded;
    ui.workspace.inert = drawer;
    ui["workspace-pages"].inert = drawer;
  }

  function setSidebarCollapsed(collapsed: boolean) {
    layout.close();
    layout.changeViewport(() => {
      state.sidebarCollapsed = collapsed;
      setView("sidebarPreview", false);
      setView("sidebarCollapsed", collapsed);
      setSidebar(false);
      layout.resizeComposer();
    });
    document.dispatchEvent(new Event("abr:layout"));
  }

  function showSessions() {
    setPage("sessions", false);
    if (mobile.matches) { setSidebar(true); ui["session-panel"].focus({ preventScroll: true }); }
    else { setView("sidebarPreview", state.sidebarCollapsed); setSidebar(false); }
  }

  function setPage(page: Page, focus = true) {
    if (state.page === page) return;
    if (page === "settings" && state.page !== "settings") settingsReturnPage = state.page;
    storeDraft();
    layout.close();
    input.close();
    if (page !== "sessions") { timeline.setVisible(false); browserConnection.subscribe(null); }
    batch(() => {
      setView("composerPanel", "");
      state.page = page;
      setView("page", page);
      setSidebar(false);
      controls();
      if (page === "machines") renderMachines();
    });
    if (page === "sessions") { layout.resizeComposer(); updateReaders(); markCurrentResponseRead(); requestSync({ events: true }); }
    if (focus) ui[page === "settings" ? "workspace-menu-toggle" : `${page}-tab`].focus({ preventScroll: true });
  }

  function closeSettings() {
    setPage(settingsReturnPage, false);
    ui["workspace-menu-toggle"].focus({ preventScroll: true });
  }

  function openInspector(id?: string) {
    id ??= state.selection?.id;
    if (!id || !state.sessions.some(session => session.id === id)) { notify("This session is no longer available."); return; }
    inspectorOpener = ui["session-actions-toggle"];
    inspectorId = id;
    resetInspectorCopy();
    renderInspector();
    setSidebar(false);
    layout.close();
    openDialog("inspector-dialog");
    ui["session-inspector"].scrollTop = 0;
    ui["inspector-close"].focus();
  }

  function inspectedSession() { return state.sessions.find(session => session.id === inspectorId); }
  function inspectorCopyIdentity(session = inspectedSession()) {
    return JSON.stringify([inspectorId, session?.generation, session?.cwd]);
  }
  function renderInspector() {
    const session = inspectedSession();
    const binding = inspectorCopyIdentity(session);
    if (binding !== inspectorCopyBinding) { inspectorCopyBinding = binding; resetInspectorCopy(); }
    setView("inspector", {
      id: inspectorId ?? undefined, title: safe(session?.title || inspectorId || "Unavailable"),
      source: session ? sourceLabels[session.adapter] : "Unavailable", status: session ? sessionStatus(session).label : "Unavailable",
      machine: safe(session ? machineLabel(session.machineId) : "Unavailable"),
      path: safe(session?.cwd || "No workspace path"), hasPath: Boolean(session?.cwd?.trim()),
      pid: session?.pid ? `PID ${session.pid}` : "PID unavailable",
      capability: session ? Object.entries(session.capabilities).filter(([key, enabled]) => ["read", "prompt", "interrupt"].includes(key) && enabled).map(([key]) => key).join(" · ") : "Unavailable",
      generation: session?.generation ?? "Unavailable",
      extensionVersion: session?.extensionVersion ?? "Not reported",
    });
  }

  function resetInspectorCopy() {
    inspectorCopyVersion++;
    notice("session-copy-feedback");
    notice("workspace-copy-feedback");
  }

  function copyInspectorField(field: "workspace" | "session") {
    const session = inspectedSession();
    const value = field === "session" ? inspectorId : session?.cwd;
    const feedback = field === "session" ? "session-copy-feedback" : "workspace-copy-feedback";
    if (!value) {
      notice(feedback, field === "session" ? "No session is selected." : "Workspace path is unavailable.");
      return;
    }
    resetInspectorCopy();
    const version = inspectorCopyVersion;
    const binding = inspectorCopyIdentity(session);
    void render.copy(value, field === "session" ? "Session ID copied" : "Workspace path copied", message => {
      if (!dialogOpen("inspector-dialog") || version !== inspectorCopyVersion || binding !== inspectorCopyIdentity()) return;
      notice(feedback, message);
    });
  }

  function updateReaders() {
    const session = currentSession();
    const visible = state.authenticated && state.viewVisible && state.page === "sessions" && Boolean(state.selection);
    browserConnection.subscribe(visible && session?.capabilities.read ? session.id : null);
    timeline.setVisible(visible && Boolean(session?.capabilities.read), {
      retainInteraction: state.authenticated && !state.viewVisible && state.page === "sessions",
    });
  }

  function controls() {
    if (state.selection) renderDraftIndicator(state.selection.id);
    const session = currentSession();
    const running = Boolean(session?.connected && session.activity === "running" && state.online && state.socketStatus.state === "connected" && state.viewVisible && state.page === "sessions");
    const activityChanged = view.controls.running !== running;
    const target = confirmedTarget();
    const uuidAvailable = supportsSecureIds();
    const responseReady = Boolean(state.viewVisible && state.page === "sessions" && target?.connected && state.online && state.socketStatus.state === "connected" && !state.authBusy && uuidAvailable);
    const ready = responseReady && !state.sending;
    const changingModel = modelChangePending(state, target);
    images.configure(target, Boolean(ready && !changingModel && session?.capabilities.prompt));
    interactions.setSession(session ?? null, responseReady);
    sessionTools.setSession(session ?? null, responseReady);
    modelCatalog.setSession(session ?? null, responseReady);
    state.canSend = Boolean(ready && !changingModel && session?.capabilities.prompt && (ui.message.value.trim() || target && images.has(target)) && images.canSend && input.valid && ui.message.value.length <= 65536 && state.pendingCommands.size < MAX_PENDING_COMMANDS);
    const model = safe(currentModelName(session));
    setView("usage", reconcile(session?.usage ?? null));
    updateRows("controls", "models", session?.models ?? []);
    input.setEnabled(Boolean(ready && !changingModel && session?.capabilities.prompt));
    notice("composer-target", state.pendingCommands.size >= MAX_PENDING_COMMANDS ? "Too many pending requests. Wait for confirmation." : "");
    const userNavigation = state.page === "sessions" && session?.adapter === "extension";
    const canInterrupt = Boolean(state.confirmation && ready && state.confirmation.id === target?.id && state.confirmation.generation === target?.generation);
    setView("controls", {
      canSend: state.canSend, sending: state.sending, model, modelId: session?.model, reasoningEffort: session?.reasoningEffort, contextTier: session?.contextTier, ready, running,
      metadataLive: Boolean(session?.connected && state.online),
      readOnly: !target || !session?.capabilities.prompt || state.sending,
      interrupt: Boolean(session?.capabilities.interrupt),
      showCharacters: ui.message.value.length >= 60000,
      charactersLeft: (65536 - ui.message.value.length).toLocaleString(),
      userNavigation: Boolean(userNavigation), canInterrupt,
      canChangeModel: Boolean(session?.capabilities.input?.slashCommands.some(command => command.name === "model")),
      modelEnabled: ready && !changingModel && Boolean(session?.capabilities.prompt) && state.pendingCommands.size < MAX_PENDING_COMMANDS,
    });
    if (activityChanged && timeline.visible) timeline.schedulePaint();
    if (state.confirmation) {
      notice("interrupt-error", canInterrupt ? "" : "The session or connection changed. Close this dialog and reopen Stop.");
    }
  }

  function shortMachineId(id: string) {
    return id.length > 16 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id;
  }

  function machineLabel(id: string) {
    const hostname = state.inventory.machineById.get(id)?.hostname;
    return aliases.name({ kind: "machine", machineId: id }) || hostname || `Machine ${shortMachineId(id)}`;
  }

  function renderSessions() {
    renderRegistry({ state, ui, safe, machineLabel, shortMachineId, hasImages: session => images.has(session), sort: favorites.sort });
  }

  function browseMachine(id: string) {
    if (!state.inventory.machines.includes(id)) {
      notify("That machine is no longer listed.");
      return;
    }
    const selected = currentSession();
    setPage("sessions", false);
    clearFilters(id);
    timeline.setIndexOpen(false);
    if (mobile.matches) setSidebar(true);
    else { setView("sidebarPreview", state.sidebarCollapsed); setSidebar(false); }
    (ui["session-list"].querySelector("button") ?? ui["filter-toggle"]).focus({ preventScroll: true });
    if (selected && selected.machineId !== id) notify("Session list filtered; the current conversation and draft are unchanged.");
  }

  function renderMachines() {
    const machines = state.inventory.machineGroups;
    if (machineInventory !== state.inventory) {
      machineInventory = state.inventory;
      setView("machine", "all", reconcile(machines.map(machine => ({
        ...machine, contact: machine.lastSeenAt ? machineContactTime.format(new Date(machine.lastSeenAt)) : "Not recorded",
      })), { key: "id" }));
    }
    if (state.page !== "machines") return;
    const query = ui["machine-search"].value;
    const status = view.machine.status;
    const matches = filterMachines(machines, { query, status });
    const visible = matches.slice(0, state.visibleMachines);
    const focusedAction = ui["machine-list"].contains(document.activeElement) ? document.activeElement : null;
    updateRows("machine", "rows", visible.map(machine => ({
      ...machine, contact: machine.lastSeenAt ? machineContactTime.format(new Date(machine.lastSeenAt)) : "Not recorded",
    })));
    if (focusedAction instanceof HTMLElement && focusedAction.isConnected && document.activeElement !== focusedAction) focusedAction.focus({ preventScroll: true });
    setView("machine", { matches: matches.length, total: machines.length, online: state.inventory.onlineMachines,
      filtered: Boolean(query.trim() || status !== "all") });
  }

  function setMachineStatus(status: string | undefined) {
    if (status !== "all" && status !== "online" && status !== "offline") throw new Error("Invalid machine status filter");
    setView("machine", "status", status);
    state.visibleMachines = SESSION_PAGE_SIZE;
    renderMachines();
    ui["machine-tree-scroll"].scrollTop = 0;
    pageState?.schedule();
  }

  function renderTarget() {
    const session = currentSession();
    if (dialogOpen("inspector-dialog")) renderInspector();
    setView("selected", Boolean(state.selection));
    if (!state.selection) { controls(); updateReaders(); return; }
    input.configure(draftKey(state.selection), inputOptions(session));
    const status = session ? sessionStatus(session) : { label: "Unavailable", tone: "offline" };
    setView("target", {
      title: safe(session?.title || state.selection.id),
      source: session ? sourceLabels[session.adapter] : "Unavailable",
      machine: safe(session ? machineLabel(session.machineId) : ""), machineId: session?.machineId,
      path: safe(session?.cwd || "No workspace path"), hasPath: Boolean(session?.cwd?.trim()),
      pid: session?.pid ? `PID ${session.pid}` : "PID unavailable",
      capability: session?.capabilities.prompt ? "Messages and interruption" : "Read-only observation",
      generation: state.selection.generation, status: status.label, sdk: session?.adapter === "extension",
    });
    let message = "";
    if (!session) message = "This session is no longer listed. Choose an available session; no instruction will be redirected automatically.";
    else if (!session.capabilities.read) message = "Process discovery only. Load the abr extension to read the conversation and send instructions.";
    notice("session-notice", message);
    if (session && !session.capabilities.read) ui["history-empty"].textContent = "No conversation available for this source.";
    controls();
    updateReaders();
  }

  function selectSession(id: string, restored?: Selection) {
    const session = state.sessions.find((item) => item.id === id);
    if (!session) { notify("That session is no longer available."); return; }
    if (!restored) {
      state.recentSessions = [id, ...state.recentSessions.filter(item => item !== id)].slice(0, 100);
      pageState?.schedule();
    }
    if (!restored && state.manualUnread.delete(id)) { rebuildInventory(); renderSessions(); pageState?.schedule(); }
    setPage("sessions", false);
    setView("sidebarPreview", false);
    if (!restored && state.selection?.id === id && state.selection.generation === session.generation) {
      markCurrentResponseRead();
      setSidebar(false);
      return;
    }
    const previous = restored ?? (state.selection?.id === id ? state.selection : undefined);
    setView("composerPanel", "");
    storeDraft();
    state.revision++;
    state.selection = { id, generation: session.generation };
    if (!restored && markResponseRead(session, state.readResponses)) rebuildInventory();
    state.inputVersion++;
    const draft = restoreDraft(state.drafts, state.selection, previous);
    ui.message.value = draft?.text ?? "";
    input.configure(draftKey(state.selection), inputOptions(session), draft?.mode);
    notice("draft-notice");
    notice("command-feedback");
    state.feedbackCommandId = null;
    if (session.capabilities.read) timeline.select(session);
    else timeline.clear();
    pageState?.prepareReading();
    browserConnection.subscribe(session.capabilities.read ? session.id : null);
    layout.close();
    notice("action-error");
    renderSessions();
    renderTarget();
    setSidebar(false);
    ui.events.focus({ preventScroll: true });
    layout.resizeComposer();
    primeConversation(session);
    requestSync({ events: true, commands: true });
  }

  function primeConversation(session: NonNullable<ReturnType<typeof currentSession>>) {
    if (timeline.booted || !session.capabilities.read || state.sending) return;
    const version = timeline.version, epoch = state.epoch;
    const signal = timeline.contextController.signal;
    const release = timeline.publication.hold();
    void (async () => {
      try {
        await timeline.sync(session);
        if (epoch === state.epoch && version === timeline.version && timeline.outbox.awaitingNative(session)) {
          await refreshCommands(epoch, signal);
        }
      } catch (error) {
        if (epoch !== state.epoch || version !== timeline.version || signal.aborted) return;
        if (error instanceof RequestFailure && error.kind === "auth") disconnect(failureMessage(error));
        else if (!timeline.handleSourceError(error)) notice("action-error", failureMessage(error));
      } finally {
        release();
        if (epoch === state.epoch && version === timeline.version && !signal.aborted) requestSync({ events: true, commands: true });
      }
    })();
  }

  function refreshBinding() {
    state.online = false;
    requestSync({ sessions: true, events: true }, 0);
    controls();
  }

  function adoptGeneration() {
    const session = currentSession();
    if (!session || !state.selection || session.generation === state.selection.generation) return;
    const mode = input.mode;
    state.drafts.delete(draftKey(state.selection));
    state.selection = { id: session.id, generation: session.generation };
    state.revision++;
    state.inputVersion++;
    setView("composerPanel", "");
    input.configure(draftKey(state.selection), inputOptions(session), mode);
    storeDraft();
  }

  async function runSync(epoch: number, signal: AbortSignal) {
    const refreshInventory = state.forceSessions || state.authenticating;
    const refreshEvents = state.syncEvents || refreshInventory;
    const refreshPending = state.syncCommands;
    state.forceSessions = state.syncEvents = state.syncCommands = false;
    try {
      if (refreshInventory) {
        const data = await requestInventory(epoch, signal);
        if (epoch !== state.epoch || signal.aborted) return;
        if (!object(data) || !Array.isArray(data.sessions) || !data.sessions.every(validSession) ||
            new Set(data.sessions.map((session) => session.id)).size !== data.sessions.length ||
            !Array.isArray(data.machines) || !data.machines.every(validMachine)) throw new RequestFailure("protocol");
        const machineIds = new Set(data.machines.map((machine) => machine.id));
        if (machineIds.size !== data.machines.length || data.sessions.some((session) => !machineIds.has(session.machineId))) throw new RequestFailure("protocol");
        const firstConnection = state.authenticating;
        favorites.receive(data.favorites);
        aliases.receive(data.aliases);
        const annotations = data.annotations ?? {};
        if (!object(annotations)) throw new RequestFailure("protocol");
        const parsedAnnotations: Record<string, SessionAnnotations> = {};
        for (const [id, annotation] of Object.entries(annotations)) {
          if (!validAnnotations(annotation)) throw new RequestFailure("protocol");
          parsedAnnotations[id] = annotation;
        }
        state.nativeSessions = data.sessions.filter(session => session.adapter === "extension");
        state.machineRegistry = data.machines;
        state.annotations = parsedAnnotations;
        rebuildInventory();
        teamsConnection.receive(data.teams, data.teamsConnections);
        completions.observe();
        if (firstConnection && mobile.matches && !pageState?.hasSaved) setSidebar(true);
        adoptGeneration();
        renderSessions();
        renderMachines();
        renderTarget();
        pageState?.restore();
      }
      state.online = true;
      state.authenticating = false;
      pwa.flushNavigation();
      setView("signedIn", true);
      renderAuth();
      const selected = currentSession();
      const reconcileDelivery = timeline.visible && timeline.outbox.awaitingNative(selected ?? null);
      const release = reconcileDelivery ? timeline.publication.hold() : () => {};
      try {
        if (selected && refreshEvents && (timeline.visible || reconcileDelivery)) {
          try { await timeline.sync(selected, signal); }
          catch (error) { if (!timeline.handleSourceError(error)) throw error; }
        }
        if (epoch !== state.epoch || signal.aborted) return;
        if (refreshPending || reconcileDelivery) await refreshCommands(epoch, signal);
      } finally { release(); }
      if (timeline.moreSync && timeline.visible) { state.syncQueued = true; state.syncEvents = true; }
      if (refreshEvents && !state.syncEvents && !state.forceSessions && !timeline.busy && !timeline.sourcePending &&
          (!selected || timeline.session?.id === selected.id && timeline.session.generation === selected.generation)) {
        timeline.setSyncPending(false);
      }
      if (epoch !== state.epoch || signal.aborted) return;
      await pageState?.afterSync();
      markCurrentResponseRead();
      if (state.page === "sessions" && state.viewVisible) void interactions.sync(signal);
      if (epoch !== state.epoch || signal.aborted) return;
      connection("Connected", "good");
      controls();
      if (refreshInventory) panels.invalidate({ sessions: true });
    } catch (error) {
      if (epoch !== state.epoch || (error instanceof RequestFailure && error.kind === "cancelled")) return;
      if (error instanceof RequestFailure && error.kind === "auth") { disconnect(failureMessage(error)); return; }
      state.online = false;
      completions.tracker.clear();
      state.forceSessions ||= refreshInventory;
      state.syncEvents ||= refreshEvents;
      state.syncCommands ||= refreshPending;
      connection(`Reconnecting: ${failureMessage(error)}`, "bad");
      if (state.authenticating) notice("auth-error", `${failureMessage(error)} Retrying your saved session.`);
      controls();
    }
  }

  function requestSync(change: SyncChange = {}, delay = 40) {
    if (!state.authenticated) return;
    state.forceSessions ||= change.sessions === true;
    state.syncEvents ||= change.events === true;
    state.syncCommands ||= change.commands === true;
    if (state.syncEvents || state.forceSessions) timeline.setSyncPending(true);
    state.syncQueued = true;
    if (state.syncPromise || state.sending || state.timer) return;
    state.timer = setTimeout(() => {
      state.timer = null;
      state.syncQueued = false;
      const controller = new AbortController();
      state.syncController = controller;
      const promise = runSync(state.epoch, controller.signal);
      state.syncPromise = promise;
      void promise.finally(() => {
        if (state.syncPromise === promise) { state.syncPromise = null; state.syncController = null; }
        if (state.authenticated && !state.sending && (state.syncQueued || !state.online)) requestSync({}, state.online ? 40 : RETRY_MS);
      });
    }, delay);
  }

  function disconnect(message = "", preservePage = false) {
    panels.clear();
    modelCatalog.clear();
    pageState?.deactivate(preservePage);
    pwa.deactivate(preservePage); completions.clear();
    state.completionNotices = [];
    state.epoch++;
    clearTimeout(state.timer ?? undefined);
    state.timer = null;
    clearTimeout(state.restoreTimer);
    browserConnection.stop();
    browserConnection.subscribe(null);
    for (const controller of state.controllers) controller.abort();
    state.syncController?.abort();
    state.authenticated = false;
    state.authRequired = !preservePage;
    state.restoring = false;
    state.authBusy = false;
    state.signingOut = false;
    state.sessions = [];
    state.nativeSessions = [];
    state.machineRegistry = [];
    state.annotations = {};
    favorites.reset();
    aliases.reset();
    state.inventory = new SessionInventory();
    state.selection = null;
    state.revision++;
    state.online = false;
    state.authenticating = false;
    state.sending = false;
    state.syncQueued = false;
    state.manualRefresh = "";
    state.confirmation = null;
    state.drafts.clear();
    images.clear();
    messageImages.clear();
    interactions.clear();
    sessionTools.clear();
    input.close();
    state.pendingCommands.clear();
    state.feedbackCommandId = null;
    state.sidebarCollapsed = false;
    inspectorId = null;
    state.visibleMachines = SESSION_PAGE_SIZE;
    timeline.clear();
    render.clearAvatars();
    setPage("sessions", false);
    state.syncEvents = state.syncCommands = false;
    state.forceSessions = true;
    layout.close();
    ui.token.value = "";
    ui.message.value = "";
    ui["event-announcement"].textContent = "";
    ui["machine-search"].value = "";
    setView("signedIn", false);
    for (const id of ["interrupt-dialog", "inspector-dialog", "annotation-dialog", "restart-dialog", "teams-dialog"]) closeDialog(id);
    resetView();
    state.status = "all"; state.starredOnly = false;
    ui["session-search"].value = "";
    state.machineFilter = "all"; state.tagFilter = "";
    setSidebar(false);
    renderAuth();
    notice("auth-error", message);
    notice("action-error");
    notice("signout-notice");
    connection(message ? "Access required" : "Signed out", message ? "warn" : "");
    ui.token.focus();
  }

  const { clearFilters, setSessionFilter, renderTheme, cancelInterrupt, confirmInterrupt } = bindEvents({
    state, ui, input, layout, timeline, browserConnection, mobile, safe, notice, controls,
    renderSessions, renderMachines, setMachineStatus, signIn, signOut, manualRefresh, requestSync,
    setPage, setSidebar, showSessions, selectSession,
    openInspector, storeDraft, sendCommand, confirmedTarget, connection, disconnect, restoreSession,
    suspend: () => disconnect("", true), closeSettings,
  });
  onDialogClose("inspector-dialog", () => {
    resetInspectorCopy();
    if (!state.authenticated) return;
    const target = inspectorOpener?.isConnected && !inspectorOpener.closest("[inert]") && inspectorOpener.getClientRects().length ? inspectorOpener : ui["sessions-tab"];
    target.focus({ preventScroll: true });
  });
  bindSidebarPreview(ui, () => setSidebar(state.sidebarOpen));
  setSidebar(false);
  renderTheme();
  renderAuth();
  void restoreSession();
  return { panels, images, sessionTools, notify, refreshModels: () => modelCatalog.refresh(), pwa, closeSettings, openCompletion: notice => { completions.open(notice, notice.key); }, dismissCompletion: key => completions.dismiss(key),
    aliases, setSessionFilter, toggleSessionPin: () => setSidebarCollapsed(!state.sidebarCollapsed), toggleFavorite: favorites.toggle, userNavigation: timeline.navigation, selectSession, browseMachine, setMachineStatus, showSessions, contextFor, contextAction, showSelectedMenu,
    sessionAvailable: (id, generation) => state.authenticated && state.sessions.some(session => session.id === id && session.connected &&
      (generation === undefined || session.generation === generation)),
    machineRequest: createMachineRequest(request, disconnect),
    ...createGlobalSearchActions({ state, timeline, request, ui, currentSession }),
    messageControls, teamsConnection, sessionRestart, saveAnnotations, reloadAnnotations, copy: render.copy, openModel, toggleUsage, closeComposerPanel, applyModel, copyInspectorField, cancelInterrupt, confirmInterrupt,
    respondToInteraction: (item, response) => interactions.respond(item, response), refreshInteractions: () => interactions.refresh() };
}
