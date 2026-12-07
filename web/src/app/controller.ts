import { sourceLabels, sessionStatus, sessionIndicator, SessionInventory, filterMachines, currentModelName, SESSION_PAGE_SIZE } from "../domain/model.ts";
import { createRenderer } from "../features/timeline/renderer.tsx";
import { view, setView, resetView, updateRows, closeDialog, dialogOpen, notice } from "./state.ts";
import { BrowserConnection } from "../shared/connection.ts";
import { getNetworkConstraintReason, isNetworkConstrained } from "../shared/network-profile.ts";
import type { SyncChange } from "../shared/connection.ts";
import { TimelineController } from "../features/timeline/controller.ts";
import { ActiveReader } from "../features/timeline/active-reader.ts";
import { supportsSecureIds } from "../shared/command-id.ts";
import { WorkspaceLayout } from "./workspace.ts";
import { InputComposer, inputOptions } from "../features/composer/controller.ts";
import { ImageDrafts } from "../features/composer/images.ts";
import { reconcile } from "solid-js/store";
import { batch, createEffect, on } from "solid-js";
import { createReadMarkers } from "../features/sessions/read-markers.ts";
import type { UIElements } from "../shared/dom.ts";
import { createRuntimeState, MAX_PENDING_COMMANDS, modelChangePending, draftKey, restoreDraft, type RuntimeState } from "./runtime-state.ts";
import type { Page, Selection } from "./runtime-state.ts";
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
import { InventoryRequest } from "./inventory-request.ts";
import { bindSidebarPreview } from "./sidebar-preview.ts";
import { SessionToolsController, sessionToolsView } from "../features/session-tools/controller.ts";
import { setSubagentConversationHost, setSubagentSnapshot } from "../features/session-tools/subagent-store.ts";
import { MessageImageReader } from "../features/timeline/message-image-cache.ts";
import { avatars } from "../features/timeline/avatar-cache.ts";
import { createGlobalSearchActions } from "../features/global-search/actions.ts";
import { RichInput, dropImageDraftMarkers } from "../features/composer/rich-input.ts";
import { RegistryRenderer } from "./registry.ts";
import { createFavorites } from "../features/sessions/favorites.ts";
import { BrowserPwa } from "../features/pwa/platform.ts";
import { CompletionNotifications } from "../features/notifications/controller.ts";
import { InventoryAliases } from "../features/sessions/inventory-aliases.tsx";
import { createApplicationPanels } from "./panels.ts";
import { createInspectorController } from "./inspector.ts";
import { bindSpaceApi } from "../features/spaces/api.ts";
import { bindSpaceHandoffs } from "../features/spaces/handoff.ts";
import { createLocalFileLinks } from "./local-file-links.ts";
export type { ApplicationActions } from "./contracts.ts";
export function startApplication(): ApplicationActions {
  const RETRY_MS = 2000;
  const machineContactTime = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
  const ui = new Proxy({} as UIElements, { get: (_target, id) => typeof id === "string" ? document.getElementById(id) : undefined });
  const mobile = matchMedia(COMPACT_LAYOUT_QUERY);
  const state: RuntimeState = createRuntimeState();
  const registry = new RegistryRenderer();
  let machineInventory: typeof state.inventory | undefined;
  const request = createRequest(state);
  bindSpaceApi(request, disconnect);
  const inventoryRequest = new InventoryRequest(state, request, renderRefresh, () => requestSync({ sessions: true }, 0));
  const pwa: BrowserPwa = new BrowserPwa(target => completions.open(target), notify);
  const completions: CompletionNotifications = new CompletionNotifications({ state, pwa, notify, select: selectSession,
    persist: () => pageState?.schedule() });
  let settingsReturnPage: Exclude<Page, "settings"> = "sessions";
  const favorites = createFavorites({ state, request, notify, disconnect, refresh: () => { rebuildInventory(); renderSessions(); } });
  const readMarkers = createReadMarkers({ state, request, notify, disconnect, sync: () => requestSync({ sessions: true }, 0),
    render: () => { rebuildInventory(); renderSessions(); renderMachines(); renderTarget(); } });
  const aliases = new InventoryAliases({ state, request, disconnect, refresh: () => { rebuildInventory(); renderSessions(); renderMachines(); renderTarget(); } });
  const messageImages = new MessageImageReader(request);
  let toastTimer: ReturnType<typeof setTimeout> | undefined;
  const layout = new WorkspaceLayout(ui);
  const localLink = createLocalFileLinks(state, notify, selectSession, target => sessionTools.openFile(target));
  let pageState: PageState | undefined;
  const interactions = new InteractionController({ request, onError: error => {
    if (error instanceof RequestFailure && error.kind === "auth") disconnect(failureMessage(error));
  } });
  // API responses redact the server credential; browser requests use an HttpOnly session cookie.
  const render = createRenderer(notify, {
    localLink,
    readImage: (entry, image, signal) => messageImages.read(entry, image, timeline.historyEpoch, signal),
    running: () => view.controls.running === true,
    liveProgress: () => view.usage?.turn,
    onToolOpen: (item, force) => timeline.openTool(item, force),
    onToolRead: (item, force) => timeline.openTool(item, force, true),
    onToolClose: () => timeline.closeTool(),
    onAgentOpen: (item) => {
      closeComposerPanel();
      sessionTools.openAgent({
        key: item.agentTask?.key,
        id: item.agentTask?.id,
        toolCallId: item.agentTask?.toolCallId,
        label: item.agentTask?.label,
      });
    },
    onMessageRetry: (item) => timeline.messageRecovery.load(item),
  });
  const { safe } = render;
  const input = new InputComposer({
    ui, render,
    onChange: () => { state.inputVersion++; notice("draft-notice"); storeDraft(); draftControls(); },
    onResize: () => layout.requestComposerResize(),
  });
  const images = new ImageDrafts(
    () => { state.inputVersion++; storeDraft(); controls(); layout.requestComposerResize(); },
    () => { controls(); layout.requestComposerResize(); }, message => notice("action-error", message),
    (key, names) => dropImageDraftMarkers(state.drafts, key, names));
  new RichInput(ui.message, document.getElementById("message-rich")!, images, layout, notify);
  const sessionTools = new SessionToolsController(request, layout, disconnect, notify);
  const timeline = new TimelineController({
    ui, request, render, notify, onChange: () => { controls(); pageState?.schedule(); },
    onAgentsChange: snapshot => {
      setSubagentSnapshot(snapshot);
      sessionTools.setSubagentHistoryContext(snapshot.historyEpoch, snapshot.liveCursor);
    },
    onLiveCursorChange: (cursor, epoch) => sessionTools.setSubagentHistoryContext(epoch, cursor),
    onHistoryReset: () => historyReader.request(),
    onError: (error, { handledLocally = false } = {}) => {
      if (error instanceof RequestFailure && error.kind === "auth") disconnect(failureMessage(error));
      else if (timeline.handleSourceError(error)) return;
      else if (!handledLocally) notice("action-error", error instanceof RequestFailure ? failureMessage(error) : "Conversation data could not be loaded. Retry the operation.");
    },
  });
  sessionTools.setSubagentHooks({
    onEventsLoaded: entries => timeline.observeSubagentToolEvents(entries),
    onHistoryChanged: () => { timeline.handleSourceError({ code: "history_changed" }); },
  });
  setSubagentConversationHost({
    openTool: (item) => {
      render.openToolDialog(item, document.activeElement instanceof HTMLElement ? document.activeElement : null, item.key);
    },
    renderEvent: render.event,
    disposeEvent: (element) => render.disposeEvent(element),
    setEventActive: (element, active) => render.setEventActive(element, active),
    anchorElement: (item, element) => render.anchorElement(item, element),
    decorate: (item) => timeline.decorate(item),
    onMount: (item) => { if (timeline.visible || timeline.panelActive) timeline.messageRecovery.ensureItem(item); },
  });
  const historyReader = new ActiveReader({
    current: () => {
      const session = currentSession();
      return sessionHistoryActive() && session?.capabilities.read ? session : null;
    },
    read: (session, signal) => timeline.sync(session, signal),
    more: () => timeline.moreSync && !timeline.reading.pending,
    pending: value => timeline.setSyncPending(value),
    settled: () => { pageState?.afterSync(); controls(); },
    error: error => {
      if (error instanceof RequestFailure && error.kind === "auth") disconnect(failureMessage(error));
      else if (!timeline.handleSourceError(error)) timeline.handleSourceError({
        code: "history_unavailable", sourceMessage: failureMessage(error),
      });
    },
  });
  const panels = createApplicationPanels({ state, request, timeline, ui, input, notify, disconnect, persist: () => pageState?.schedule(),
    localLink,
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
    onReady: () => { inventoryRequest.connected(); panels.invalidate(); requestSync({ sessions: true, events: true, commands: true });
      if (state.page === "spaces") document.dispatchEvent(new Event("abr:spaces-changed")); },
    onChange: change => {
      if (change.spaces && state.page === "spaces") document.dispatchEvent(new Event("abr:spaces-changed"));
      if (change.events && (!change.sessionIds || change.sessionIds.includes(state.selection?.id ?? ""))) sessionTools.notifyLiveActivity();
      if (panels.receive(change)) requestSync(change);
    },
    onExpired: () => disconnect("Your session expired. Sign in again."),
  });
  pageState = new PageState({ state, ui, input, layout, timeline, notify, selectSession, setPage, setSidebar,
    savedDraftText: (target, text) => images.storageText(target, text),
    setSidebarCollapsed, renderSessions, renderMachines, renderTheme: () => renderTheme() });

  const { updateCommand, refreshCommands, sendCommand, submitModel } = createCommands({
    timeline, state, ui, input, images, layout, request, safe, notice, notify, confirmedTarget,
    controls, storeDraft, renderDraftIndicator, requestSync, disconnect, refreshBinding,
    onCommand: (record, result) => { panels.command(record, result); sessionUserSwitch.command(record, result); sessionRestart.command(record, result); },
  });
  bindSpaceHandoffs(state, request, updateCommand, () => requestSync({ commands: true }, 0));
  const inspector = createInspectorController({
    state, ui, layout, safe, machineLabel, setSidebar, notice, notify, copy: render.copy,
  });
  const { messageControls, teamsConnection, sessionCreations, sessionRestart, sessionUserSwitch, openModel, toggleUsage, closeComposerPanel, applyModel, saveAnnotations, reloadAnnotations, contextFor, contextAction, showSelectedMenu, markSessionRead } = createSessionActions({
    state, aliases, setRead: readMarkers.set, setStarred: favorites.setStarred, ui, layout, render, request, input, images, timeline, storeDraft, confirmedTarget, notice, notify, disconnect,
    rebuildInventory, renderSessions, renderMachines, renderTarget, selectSession, manualRefresh, submitModel, updateCommand, openInspector: inspector.open,
    syncLifecycle: () => requestSync({ sessions: true, commands: true }, 0),
    restartChanged: () => { rebuildInventory(); renderSessions(); renderTarget(); panels.invalidate({ sessions: true }); },
    openSessionFiles: id => { selectSession(id); sessionTools.setPanel("files"); },
    refreshAccount: target => {
      if (target) sessionTools.invalidateAccount(target);
      requestSync({ sessions: true, events: true, commands: true }, 0);
    },
    closeSidebar: () => { setView("sidebarPreview", false); setSidebar(false); }, persist: () => pageState?.schedule(),
  });

  function notify(message: string) {
    clearTimeout(toastTimer);
    setView("toast", message);
    toastTimer = setTimeout(() => setView("toast", ""), 3500);
  }

  function connection(message: string) {
    state.connectionMessage = message;
    renderConnection();
  }

  function renderConnection() {
    const socket = state.socketStatus;
    const fresh = socket.measuredAt && Date.now() - socket.measuredAt < 35000;
    const connected = state.authenticated && state.online && socket.state === "connected" && fresh;
    const profileReason = getNetworkConstraintReason();
    const reason = !connected ? ""
      : profileReason === "timeout" ? "timeout"
        : (socket.quality === "degraded" || profileReason === "latency") ? "latency"
          : profileReason ?? "";
    const degraded = Boolean(reason);
    const latency = socket.latencyMs === null ? "" : `WebSocket latency: ${Math.round(socket.latencyMs)} ms`;
    const slow = socket.latencyMs === null
      ? `Slow connection (${reason})`
      : `Slow connection (${reason}, ${Math.round(socket.latencyMs)} ms)`;
    const label = !state.authenticated ? state.restoring ? "Connecting" : "Sign in to connect"
      : connected ? degraded ? slow : latency : socket.state === "checking" ? "Checking server connection"
        : state.connectionMessage === "Connected" ? "Reconnecting" : state.connectionMessage;
    setView("connection", { connected: Boolean(connected), reconnecting: state.authenticated && !connected, degraded, reason, label });
  }

  function renderAuth() {
    setView("auth", {
      busy: state.authBusy || state.restoring || state.authenticating,
      required: state.authRequired,
      signingOut: state.signingOut,
      signout: state.signingOut ? "Signing out…" : state.authenticated ? "Sign out" : "Sign in",
      label: state.restoring ? "Connecting" : state.authBusy || state.authenticating ? "Signing in..." : "Sign in",
    });
    renderConnection();
    renderRefresh();
  }

  function renderRefresh() {
    setView("refreshing", state.manualRefresh);
  }

  function manualRefresh(change: SyncChange) {
    if (!state.authenticated || state.manualRefresh) return;
    if (state.page === "connections") {
      const epoch = state.epoch;
      state.manualRefresh = "active";
      void teamsConnection.panel.refresh().finally(() => {
        if (epoch !== state.epoch) return;
        state.manualRefresh = "";
        renderRefresh();
      });
    } else state.manualRefresh = "queued";
    if (state.page === "spaces") { panels.invalidate(); document.dispatchEvent(new Event("abr:spaces-refresh")); }
    if (state.page === "machines") setView("machineRefresh", value => value + 1);
    renderRefresh();
    requestSync(change, 0);
  }

  const { restoreSession, signIn, signOut } = createAuth({ state, ui, request, disconnect, renderAuth, controls, notice, connection,
    prepare: () => inventoryRequest.prepare(),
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
      return { ...session, restarting: sessionRestart.restarting(session), nativeTitle: session.title, title: annotation?.name || session.title, tags: annotation?.tags ?? [], starred: favorites.isStarred(session.id),
        projectAlias: aliases.name({ kind: "project", machineId: session.machineId, cwd: session.cwd }), machineName: aliases.name({ kind: "machine", machineId: session.machineId }),
        ...readMarkers.status(session) };
    });
    state.inventory = new SessionInventory(state.sessions, state.machineRegistry.map(machine => ({ ...machine, alias: aliases.name({ kind: "machine", machineId: machine.id }) })));
    sessionUserSwitch.syncSessions();
  }

  function markCurrentResponseRead() {
    if (state.selection && conversationVisible()) readMarkers.set(state.selection, false, true);
  }

  function currentSession() { return state.sessions.find((session) => session.id === state.selection?.id); }
  function confirmedTarget() {
    const session = currentSession();
    return session && state.selection && session.generation === state.selection.generation ? session : null;
  }
  function storeDraft() {
    if (!state.selection) {
      if (view.activeCreation) sessionCreations.storeDraft(view.activeCreation, ui.message.value);
      return;
    }
    const key = draftKey(state.selection);
    const text = ui.message.value, hadText = Boolean(state.drafts.get(key)?.text);
    if (text || input.mode !== input.defaultMode) state.drafts.set(key, { text, mode: input.mode });
    else state.drafts.delete(key);
    if (Boolean(text) !== hadText) renderDraftIndicator(state.selection.id);
    if (!text) pageState?.flush();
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
    setView("activeCreation", "");
    if (page === "settings" && state.page !== "settings") settingsReturnPage = state.page;
    storeDraft();
    layout.close();
    input.close();
    if (page !== "sessions") { historyReader.clear(); timeline.setVisible(false); browserConnection.subscribe(null); }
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

  function conversationVisible() {
    return state.authenticated && state.viewVisible && state.page === "sessions" && Boolean(state.selection) &&
      (!sessionToolsView.singlePanel || !view.sessionPanel);
  }
  function agentsPanelVisible() {
    return state.authenticated && state.viewVisible && state.page === "sessions" && Boolean(state.selection) &&
      view.sessionPanel === "agents";
  }
  function sessionHistoryActive() {
    return conversationVisible() || agentsPanelVisible();
  }
  function updateReaders() {
    const session = currentSession();
    const visible = conversationVisible();
    const active = sessionHistoryActive();
    const agentsOpen = agentsPanelVisible();
    browserConnection.subscribe(active && session?.capabilities.read ? session.id : null);
    timeline.setVisible(visible && Boolean(session?.capabilities.read), {
      retainInteraction: (state.authenticated && !state.viewVisible && state.page === "sessions") || agentsOpen,
      panelActive: agentsOpen && Boolean(session?.capabilities.read),
    });
    if (!active || !session?.capabilities.read) historyReader.clear();
  }

  function draftControls() {
    const text = ui.message.value, showCharacters = text.length >= 60000;
    state.canSend = Boolean(input.enabled && (text.trim() || state.selection && images.has(state.selection)) && images.canSend && input.valid && text.length <= 65536 && state.pendingCommands.size < MAX_PENDING_COMMANDS);
    setView("controls", { canSend: state.canSend, showCharacters, charactersLeft: showCharacters ? (65536 - text.length).toLocaleString() : "" });
  }
  function controls() {
    if (state.selection) renderDraftIndicator(state.selection.id);
    const session = currentSession();
    const running = Boolean(session?.connected && session.activity === "running" && state.online && state.socketStatus.state === "connected" && state.viewVisible && state.page === "sessions");
    const activityChanged = view.controls.running !== running;
    const target = confirmedTarget();
    const uuidAvailable = supportsSecureIds();
    const responseReady = Boolean(state.viewVisible && state.page === "sessions" && target?.connected && !target.restarting && state.online && state.socketStatus.state === "connected" && !state.authBusy && uuidAvailable);
    const ready = responseReady && !state.sending;
    const changingModel = modelChangePending(state, target);
    images.configure(target, Boolean(ready && !changingModel && session?.capabilities.prompt));
    interactions.setSession(session ?? null, responseReady);
    sessionTools.setSession(session ?? null, responseReady);
    const model = safe(currentModelName(session));
    setView("usage", reconcile(session?.usage ?? null));
    updateRows("controls", "models", session?.models ?? []);
    input.setEnabled(Boolean(ready && !changingModel && session?.capabilities.prompt));
    draftControls();
    notice("composer-target", state.pendingCommands.size >= MAX_PENDING_COMMANDS ? "Too many pending requests. Wait for confirmation." : "");
    const userNavigation = state.page === "sessions" && session?.adapter === "extension";
    setView("controls", {
      sending: state.sending, model, modelId: session?.model, reasoningEffort: session?.reasoningEffort, contextTier: session?.contextTier, ready, running,
      metadataLive: Boolean(session?.connected && state.online),
      readOnly: !target || !session?.capabilities.prompt || Boolean(session.restarting) || state.sending,
      interrupt: Boolean(session?.capabilities.interrupt),
      userNavigation: Boolean(userNavigation),
      canChangeModel: Boolean(session?.capabilities.input?.slashCommands.some(command => command.name === "model")),
      modelEnabled: ready && !changingModel && Boolean(session?.capabilities.prompt) && state.pendingCommands.size < MAX_PENDING_COMMANDS,
    });
    if (activityChanged) timeline.schedulePaint();
  }

  function shortMachineId(id: string) {
    return id.length > 16 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id;
  }

  function machineLabel(id: string) {
    const machine = state.inventory.machineById.get(id);
    return machine?.alias || machine?.hostname || `Machine ${shortMachineId(id)}`;
  }

  function renderSessions() {
    registry.render({ state, ui, safe, machineLabel, shortMachineId, hidden: sessionRestart.hasAttempts ? s => sessionRestart.hidden(s) : undefined,
      hasImages: session => images.has(session), sort: favorites.sort });
  }

  function browseMachine(id: string) {
    if (!state.inventory.machineById.has(id)) {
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
    if (dialogOpen("inspector-dialog")) inspector.render();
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
      statusState: sessionIndicator({ status: status.label, statusTone: status.tone }).state,
    });
    let message = "";
    if (!session) message = "This session is no longer listed. Choose an available session; no instruction will be redirected automatically.";
    else if (!session.capabilities.read) message = "Load the abr extension in this session to read its conversation and send messages.";
    notice("session-notice", message);
    if (session && !session.capabilities.read) ui["history-empty"].textContent = "No conversation available for this source.";
    controls();
    updateReaders();
  }

  function selectSession(id: string, restored?: Selection) {
    const session = state.sessions.find((item) => item.id === id);
    if (!session) { notify("That session is no longer available."); return; }
    const keepTyping = view.activeCreation === id && document.activeElement === ui.message;
    setView("activeCreation", "");
    if (!restored) {
      state.recentSessions = [id, ...state.recentSessions.filter(item => item !== id)].slice(0, 100);
      pageState?.schedule();
    }
    if (!restored) readMarkers.set(session, false);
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
    state.inputVersion++;
    const draft = restoreDraft(state.drafts, state.selection, previous);
    if (ui.message.value !== (draft?.text ?? "")) ui.message.value = draft?.text ?? "";
    input.configure(draftKey(state.selection), inputOptions(session), draft?.mode);
    notice("draft-notice");
    notice("command-feedback");
    state.feedbackCommandId = null;
    if (session.capabilities.read) timeline.select(session);
    else timeline.clear();
    pageState?.prepareReading();
    const openingHistory = !restored && session.capabilities.read && sessionHistoryActive();
    if (openingHistory) historyReader.request(0, true);
    browserConnection.subscribe(session.capabilities.read ? session.id : null);
    layout.close();
    notice("action-error");
    renderSessions();
    renderTarget();
    setSidebar(false);
    if (!keepTyping) ui.events.focus({ preventScroll: true });
    layout.resizeComposer();
    if (restored) return;
    requestSync({ events: !openingHistory, commands: true }, 0);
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
    const refreshPending = state.syncCommands;
    state.forceSessions = state.syncCommands = false;
    try {
      if (refreshInventory) {
        const data = await inventoryRequest.read(epoch, signal);
        if (epoch !== state.epoch || signal.aborted) return;
        if (!(object(data) && data.unchanged === true && !state.authenticating)) {
          if (!object(data) || !Array.isArray(data.sessions) || !data.sessions.every(validSession) ||
              new Set(data.sessions.map((session) => session.id)).size !== data.sessions.length ||
              !Array.isArray(data.machines) || !data.machines.every(validMachine)) throw new RequestFailure("protocol");
          const machineIds = new Set(data.machines.map((machine) => machine.id));
          if (machineIds.size !== data.machines.length || data.sessions.some((session) => !machineIds.has(session.machineId))) throw new RequestFailure("protocol");
          const firstConnection = state.authenticating;
          favorites.receive(data.favorites);
          readMarkers.receive(data.readMarkers);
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
          if (firstConnection && location.hash.startsWith("#space=")) setPage("spaces", false);
        }
        sessionRestart.reconcile();
      }
      state.online = true;
      state.authenticating = false;
      pwa.flushNavigation();
      setView("signedIn", true);
      renderAuth();
      if (refreshInventory) historyReader.request();
      if (refreshPending) await refreshCommands(epoch, signal);
      if (epoch !== state.epoch || signal.aborted) return;
      await pageState?.afterSync();
      markCurrentResponseRead();
      if (epoch !== state.epoch || signal.aborted) return;
      connection("Connected");
      controls();
      const lowPriority = () => {
        if (epoch !== state.epoch || signal.aborted) return;
        if (state.page === "sessions" && state.viewVisible) void interactions.sync(signal);
        if (refreshInventory) panels.invalidate({ sessions: true });
      };
      if (refreshInventory && isNetworkConstrained()) setTimeout(lowPriority, 350);
      else lowPriority();
    } catch (error) {
      if (epoch !== state.epoch || (error instanceof RequestFailure && error.kind === "cancelled")) return;
      if (error instanceof RequestFailure && error.kind === "auth") { disconnect(failureMessage(error)); return; }
      state.online = false;
      completions.tracker.clear();
      state.forceSessions ||= refreshInventory;
      state.syncCommands ||= refreshPending;
      connection(`Reconnecting: ${failureMessage(error)}`);
      if (state.authenticating) notice("auth-error", `${failureMessage(error)} Retrying your saved session.`);
      controls();
    }
  }

  function requestSync(change: SyncChange = {}, delay = 40) {
    if (!state.authenticated) return;
    state.forceSessions ||= change.sessions === true;
    if (change.events || change.sessions) historyReader.request(delay);
    state.syncCommands ||= change.commands === true || change.events === true && timeline.outbox.awaitingNative(currentSession() ?? null);
    if (change.events && !state.forceSessions && !state.syncCommands && state.online) return;
    state.syncQueued = true;
    if (state.syncPromise || state.sending) return;
    if (state.timer) {
      if (delay !== 0) return;
      clearTimeout(state.timer);
    }
    state.timer = setTimeout(() => {
      state.timer = null;
      state.syncQueued = false;
      const controller = new AbortController();
      state.syncController = controller;
      const promise = runSync(state.epoch, controller.signal);
      state.syncPromise = promise;
      void promise.finally(() => {
        if (state.syncPromise === promise) { state.syncPromise = null; state.syncController = null; }
        if (state.authenticated && !state.sending && (state.syncQueued || !state.online)) requestSync({}, state.online ? timeline.syncDelay : RETRY_MS);
      });
    }, delay);
  }

  function disconnect(message = "", preservePage = false) {
    registry.clear();
    inventoryRequest.clear();
    historyReader.clear();
    panels.clear();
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
    readMarkers.reset();
    aliases.reset();
    state.inventory = new SessionInventory();
    state.selection = null;
    state.revision++;
    state.online = false;
    state.authenticating = false;
    state.sending = false;
    state.syncQueued = false;
    state.manualRefresh = "";
    state.drafts.clear();
    images.clear();
    messageImages.clear();
    interactions.clear();
    sessionTools.clear();
    setSubagentSnapshot(null);
    input.close();
    state.pendingCommands.clear();
    state.feedbackCommandId = null;
    state.sidebarCollapsed = false;
    inspector.clear();
    state.visibleMachines = SESSION_PAGE_SIZE;
    timeline.clear();
    avatars.clear();
    render.clearMarkdown();
    setPage("sessions", false);
    state.syncCommands = false;
    state.forceSessions = true;
    layout.close();
    ui.token.value = "";
    ui.message.value = "";
    ui["event-announcement"].textContent = "";
    ui["machine-search"].value = "";
    setView("signedIn", false);
    for (const id of ["inspector-dialog", "annotation-dialog", "session-close-dialog", "teams-dialog", "user-switch-dialog"]) closeDialog(id);
    resetView();
    state.status = "all"; state.starredOnly = false; state.sessionAge = "all"; state.sessionSort = "manual";
    ui["session-search"].value = "";
    state.machineFilter = "all"; state.tagFilter = "";
    setSidebar(false);
    renderAuth();
    notice("auth-error", message);
    notice("action-error");
    notice("signout-notice");
    connection(message ? "Access required" : "Signed out");
    ui.token.focus();
  }

  createEffect(on(
    () => [sessionToolsView.singlePanel && Boolean(view.sessionPanel), view.sessionPanel === "agents"] as const,
    ([hidden, agents], previous) => {
      if (previous && hidden === previous[0] && agents === previous[1]) return;
      updateReaders();
      if (conversationVisible()) markCurrentResponseRead();
      if (sessionHistoryActive()) historyReader.request();
    },
    { defer: true },
  ));
  const { clearFilters, setSessionFilter, renderTheme } = bindEvents({
    state, ui, input, layout, timeline, browserConnection, mobile, controls,
    renderSessions, renderMachines, setMachineStatus, signIn, signOut, requestSync,
    setPage, setSidebar, showSessions, sendCommand, connection, restoreSession,
    onPresence: visible => { state.viewVisible = visible; controls(); updateReaders(); markCurrentResponseRead(); },
    suspend: () => disconnect("", true), closeSettings,
  });
  bindSidebarPreview(ui, () => setSidebar(state.sidebarOpen));
  setSidebar(false);
  renderTheme();
  renderAuth();
  void restoreSession();
  return { panels, images, sessionTools, notify, pwa, closeSettings, openCompletion: notice => { completions.open(notice, notice.key); }, dismissCompletion: key => completions.dismiss(key),
    aliases, setSessionFilter, toggleSessionPin: () => setSidebarCollapsed(!state.sidebarCollapsed), toggleFavorite: favorites.toggle, userNavigation: timeline.navigation, selectSession, markSessionRead, browseMachine, setMachineStatus, showSessions, contextFor, contextAction, showSelectedMenu,
    sessionAvailable: (id, generation) => state.authenticated && state.sessions.some(session => session.id === id && session.connected &&
      (generation === undefined || session.generation === generation)),
    machineRequest: createMachineRequest(request, disconnect),
    ...createGlobalSearchActions({ state, timeline, request }),
    messageControls, teamsConnection, sessionCreations, sessionUserSwitch, saveAnnotations, reloadAnnotations, copy: render.copy, openModel, toggleUsage, closeComposerPanel, applyModel, copyInspectorField: inspector.copyField,
    respondToInteraction: (item, response) => interactions.respond(item, response), refreshInteractions: () => interactions.refresh() };
}
