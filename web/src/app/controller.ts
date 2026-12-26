import { isNativeAdapter, sourceLabels, sessionStatus, sessionIndicator, SessionInventory, filterMachines, currentModelName, SESSION_PAGE_SIZE } from "../domain/model.ts";
import { createRenderer } from "../features/timeline/renderer.tsx";
import { view, setView, resetView, updateRows, closeDialog, dialogOpen, notice, isConversationPage } from "./state.ts";
import { BrowserConnection, type SyncChange } from "../shared/connection.ts";
import { getNetworkConstraintReason, isNetworkConstrained } from "../shared/network-profile.ts";
import { TimelineController } from "../features/timeline/controller.ts";
import { ActiveReader } from "../features/timeline/active-reader.ts";
import { supportsSecureIds } from "../shared/command-id.ts";
import { WorkspaceLayout } from "./workspace.ts";
import { InputComposer, inputOptions } from "../features/composer/controller.ts";
import { ImageDrafts } from "../features/composer/images.ts";
import { reconcile, unwrap } from "solid-js/store";
import { batch, createEffect, on } from "solid-js";
import { createReadMarkers } from "../features/sessions/read-markers.ts";
import type { UIElements } from "../shared/dom.ts";
import { createRuntimeState, MAX_PENDING_COMMANDS, modelChangePending, draftKey, restoreDraft, type RuntimeState, type Page, type Selection } from "./runtime-state.ts";
import { createRequest, RequestFailure, failureMessage } from "../shared/request.ts";
import { isRecord as object } from "../shared/guards.ts";
import { validSession, validMachine, inventoryAnnotations, createMachineRequest, createBrowserRequests } from "./api.ts";
import { createCommands } from "./commands.ts";
import { createSessionActions } from "./session-actions.ts";
import { activeDraft, ConversationDrafts, draftMetadata, updateDraftControls } from "../features/sessions/conversation-drafts.ts";
import { machineModels, machineModelSource, watchDraftModels } from "../features/composer/model-catalog.ts";
import { bindEvents } from "./events.ts";
import type { ApplicationActions } from "./contracts.ts";
import { createMessagePins } from "../features/timeline/message-pins.ts";
import { COMPACT_LAYOUT_QUERY } from "../shared/viewport.ts";
import { InteractionController } from "../features/interactions/controller.ts";
import { PageState } from "./page-state.ts";
import { createAuth } from "./auth.ts";
import { InventoryRequest } from "./inventory-request.ts";
import { applySidebarState, bindSidebarPreview, focusNavigationTrigger, setSidebarPinState } from "./sidebar-preview.ts";
import { SessionToolsController, sessionToolsView } from "../features/session-tools/controller.ts";
import { setSubagentConversationHost, setSubagentSnapshot } from "../features/session-tools/subagent-store.ts";
import { MessageImageReader } from "../features/timeline/message-image-cache.ts";
import { avatars } from "../features/timeline/avatar-cache.ts";
import { createGlobalSearchActions } from "../features/global-search/actions.ts";
import { RichInput, dropImageDraftMarkers } from "../features/composer/rich-input.ts";
import { RegistryRenderer } from "./registry.ts";
import { createFavorites } from "../features/sessions/favorites.ts";
import { createSessionNotifications } from "../features/sessions/notifications.ts";
import { createInbox } from "../features/inbox/controller.ts";
import { BrowserPwa } from "../features/pwa/platform.ts";
import { InventoryAliases } from "../features/sessions/inventory-aliases.tsx";
import { createProjectColors } from "../features/sessions/project-colors.ts";
import { createInspectorController } from "./inspector.ts";
import { createProjectRequest, type IssueCreated } from "../features/projects/client.ts";
import { createUpdateRequest } from "../features/settings/updates.ts";
import { createLocalFileLinks } from "./local-file-links.ts";
export type { ApplicationActions } from "./contracts.ts";
export function startApplication(sessionViewport: HTMLElement, confirmSignOut: () => boolean, issueCreated: IssueCreated): ApplicationActions {
  const RETRY_MS = 2000;
  const machineContactTime = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
  const ui = new Proxy({} as UIElements, { get: (_target, id) => typeof id === "string" ? document.getElementById(id) : undefined });
  const mobile = matchMedia(COMPACT_LAYOUT_QUERY);
  const state: RuntimeState = createRuntimeState();
  let sessionIndex = -1;
  let binding: { session: RuntimeState["sessions"][number]; ready: boolean } | undefined;
  const registry = new RegistryRenderer();
  let machineInventory: typeof state.inventory | undefined;
  const request = createRequest(state);
  const renderRefresh = () => setView("refreshing", state.manualRefresh);
  const inventoryRequest = new InventoryRequest(state, request, renderRefresh, () => requestSync({ sessions: true }, 0));
  sessionViewport.addEventListener("scroll", () => inventoryRequest.scrolled(), { passive: true });
  const pwa = new BrowserPwa();
  const favorites = createFavorites({ state, request, notify, disconnect, refresh: () => { rebuildInventory(); renderSessions(); } });
  const projectColors = createProjectColors({ state, request, notify, disconnect });
  const messagePins = createMessagePins({ state, request, notify, disconnect, refresh: () => requestSync({ sessions: true }, 0) });
  const projectRequest = createProjectRequest(request, disconnect, issueCreated);
  const notifications = createSessionNotifications(state, request, notify);
  const inbox = createInbox(request, disconnect);
  const readMarkers = createReadMarkers({ state, request, disconnect, sync: () => requestSync({ sessions: true }, 0),
    render: session => registry.readStatus(session) });
  const aliases = new InventoryAliases({ state, request, disconnect, refresh: () => { rebuildInventory(); renderSessions(); renderMachines(); renderTarget(); } });
  const messageImages = new MessageImageReader(request);
  let toastTimer: ReturnType<typeof setTimeout> | undefined;
  const layout = new WorkspaceLayout(ui);
  const localLink = createLocalFileLinks(state, notify, selectSession, target => sessionTools.openFile(target), (id, href) => sessionTools.openBrowser(id, href));
  let pageState: PageState | undefined;
  const interactions = new InteractionController({ request, onError: error => {
    if (error instanceof RequestFailure && error.kind === "auth") disconnect(failureMessage(error));
  } });
  // API responses redact the server credential; browser requests use an HttpOnly session cookie.
  const render = createRenderer({
    localLink,
    readImage: (entry, image, signal) => messageImages.read(entry, image, timeline.historyEpoch, signal),
    running: () => view.controls.running === true,
    reconnecting: () => view.controls.runReconnecting === true ||
      (view.connection.degraded && view.connection.reason !== "savedata"),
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
    onMessageRetry: (item, offset) => timeline.messageRecovery.load(item, offset),
    onDismissUnconfirmed: (id) => dismissCommand(id),
    onRetryDelivery: (id, delivery) => retryCommand(id, delivery),
  });
  const { safe } = render;
  const input = new InputComposer({
    ui, render,
    onChange: (text, valid) => {
      state.inputVersion++;
      for (const id of ["draft-notice", "image-error"]) if (unwrap(view).notices[id]) notice(id);
      storeDraft(text);
      draftControls(text, valid);
    },
    onResize: () => layout.requestComposerResize(),
  });
  const images = new ImageDrafts(
    () => { state.inputVersion++; storeDraft(); controls(); layout.requestComposerResize(); },
    () => { controls(); layout.requestComposerResize(); }, message => notice("image-error", message),
    (key, names) => dropImageDraftMarkers(state.drafts, key, names, state.selection?.id ?? activeDraft()?.id, ui.message));
  const renderDraftIndicator = (id: string) => registry.draftIndicator(id, state, ui, images);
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
  const sessionVisible = () => state.authenticated && state.viewVisible && isConversationPage(state.page) && Boolean(state.selection);
  const conversationVisible = () => sessionVisible() && (!sessionToolsView.singlePanel || !view.sessionPanel);
  const agentsPanelVisible = () => sessionVisible() && view.sessionPanel === "agents";
  const sessionHistoryActive = () => conversationVisible() || agentsPanelVisible();
  const markCurrentResponseRead = () => state.selection && conversationVisible() && readMarkers.set(state.selection, false, true);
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
  layout.setViewportCoordinator((change) => timeline.preserveLayout(change));
  const browserConnection = new BrowserConnection({
    onStatus: (status) => {
      state.socketStatus = status;
      if (["disconnected", "connecting"].includes(status.state) && state.authenticated && !state.authenticating) {
        timeline.setReconnecting(true);
        state.online = false;
        state.connectionMessage = "Reconnecting";
      } else if (status.state === "connected" || !state.authenticated) timeline.setReconnecting(false);
      renderConnection();
      controls();
    },
    onReady: () => {
      inbox.refresh();
      inventoryRequest.connected(); projectRequest.cancelPreparation();
      requestSync({ sessions: true, events: true, commands: true });
      if (state.page === "project" || view.issueSidebar.active || view.searchingIssues) setView("projectRefresh", n => n + 1); },
    onChange: change => {
      if (change.inbox) inbox.refresh();
      if (change.projects) projectRequest.cancelPreparation();
      if (change.projects && (state.page === "project" || view.issueSidebar.active || view.searchingIssues || view.dialogs["inspector-dialog"])) setView("projectRefresh", n => n + 1);
      if (change.events) sessionTools.notifyLiveActivity();
      if (change.sessions && inventoryRequest.deferNotification()) change = { ...change, sessions: false };
      if (change.sessions || change.events || change.commands) requestSync(change, change.events || change.sessions && state.online && !isNetworkConstrained() ? 0 : undefined);
    },
    onExpired: () => disconnect("Your session expired. Sign in again."),
  });
  const { updateCommand, refreshCommands, dismissCommand, retryCommand, sendCommand, sendFirst, submitModel, modelWaitMessage } = createCommands({
    timeline, state, ui, input, images, layout, request, safe, notice, notify, confirmedTarget,
    controls, storeDraft, renderDraftIndicator, requestSync, disconnect, refreshBinding,
    onCommand: (record, result) => sessionRestart.command(record, result),
  });
  const inspector = createInspectorController({
    state, ui, layout, safe, machineLabel, setSidebar, notice, notify, copy: render.copy,
  });
  const machineRequest = createMachineRequest(request, disconnect);
  const { closeSelection, messageControls, teamsConnection, issueAgent, sessionCreations, sessionRestart, openMode, openModel, toggleUsage, closeComposerPanel, applyMode, applyModel, beginTitleEdit, saveAnnotations, reloadAnnotations, contextFor, contextAction, showSelectedMenu, markSessionRead } = createSessionActions({
    setMessagePinned: messagePins.setPinned,
    state, aliases, setProjectColor: projectColors.save, setRead: readMarkers.set, setStarred: favorites.setStarred, ui, layout, render, request, input, timeline, storeDraft, confirmedTarget, notice, notify, disconnect,
    rebuildInventory, renderSessions, renderMachines, renderTarget, selectSession, manualRefresh, submitModel, updateCommand, openInspector: inspector.open,
    selectEmbedded: (id, restored) => selectSession(id, restored, true),
    refreshEmbedded: () => { input.close(); layout.close(); renderTarget(); },
    syncLifecycle: () => requestSync({ sessions: true, commands: true }, 0),
    restartChanged: () => { rebuildInventory(); renderSessions(); renderTarget(); },
    openSessionFiles: id => { selectSession(id); sessionTools.setPanel("files"); },
    closeSidebar: () => { setView("sidebarPreview", false); setSidebar(false); }, persist: () => pageState?.schedule(),
  });
  watchDraftModels(state, request);
  const conversations = new ConversationDrafts({ state, request, images, input, aliases, machineRequest, notify, selectSession, closeSelection,
    projectRequest, issueAgent, timeline, updateReaders, sendFirst, syncSessions: () => requestSync({ sessions: true }, 0),
    message: ui.message, openWorkspace: () => pageState!.openWorkspace("sessions"),
    refresh: transferredId => { if (transferredId) renderDraftIndicator(transferredId); controls(); layout.resizeComposer(); } });
  pageState = new PageState({ state, ui, input, layout, timeline, sessionTools, notify, selectSession, setPage, setSidebar,
    closeSelection, connections: teamsConnection.panel,
    savedDraftText: (target, text) => images.storageText(target, text),
    setSidebarCollapsed, renderSessions, renderMachines, renderTheme: () => renderTheme() });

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
    if (state.page === "project" || view.issueSidebar.active) setView("projectRefresh", n => n + 1);
    if (state.page === "machines") setView("machineRefresh", value => value + 1);
    renderRefresh();
    requestSync(change, 0);
  }

  const { restoreSession, signIn, signOut } = createAuth({ state, ui, request, disconnect, renderAuth, controls, notice, connection,
    prepare: () => inventoryRequest.prepare(),
    activate: scope => {
      pageState?.activate(scope);
      notifications.activate();
      connection("Connecting"); renderAuth(); browserConnection.start();
      requestSync({ sessions: true, events: true, commands: true }, 0);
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
  }

  function currentSession(id = state.selection?.id) {
    if (id === undefined) return;
    if (state.sessions[sessionIndex]?.id !== id) sessionIndex = state.sessions.findIndex(session => session.id === id);
    return state.sessions[sessionIndex];
  }
  function confirmedTarget(session = currentSession()) {
    return session && session.id === state.selection?.id && session.generation === state.selection.generation ? session : null;
  }
  function storeDraft(text = ui.message.value) {
    if (!state.selection) {
      const draft = activeDraft();
      if (draft) conversations.store(draft, text);
      else if (view.activeCreation) sessionCreations.storeDraft(view.activeCreation, text);
      return;
    }
    const key = draftKey(state.selection), hadText = Boolean(state.drafts.get(key)?.text);
    if (text || input.mode !== input.defaultMode) state.drafts.set(key, { text, mode: input.mode });
    else state.drafts.delete(key);
    if (Boolean(text) !== hadText) renderDraftIndicator(state.selection.id);
    if (!text && hadText) pageState?.flush();
    else pageState?.schedule();
  }

  function setSidebar(open: boolean) {
    applySidebarState(ui, state, mobile, open, () => { layout.close(); timeline.setIndexOpen(false); });
  }
  function setSidebarCollapsed(collapsed: boolean) {
    layout.close();
    layout.changeViewport(() => {
      state.sidebarCollapsed = collapsed;
      setSidebarPinState(ui, collapsed, setSidebar);
      layout.resizeComposer();
    });
    document.dispatchEvent(new Event("abr:layout"));
  }

  function showSidebar() {
    if (mobile.matches) { setSidebar(true); ui["session-panel"].focus({ preventScroll: true }); }
    else if (state.sidebarCollapsed) setSidebarCollapsed(false);
  }
  function showSessions() {
    setView("sidebarGroups", "sessions", true);
    showSidebar();
  }
  function setPage(page: Page, focus = true) {
    if (state.page === page) return;
    if (activeDraft()) state.revision++;
    if (!activeDraft() || activeDraft()?.issue || page !== "settings" && !(state.page === "settings" && page === "sessions")) setView("activeCreation", "");
    if (page === "settings" && state.page !== "settings") setView("settingsReturnPage", state.page);
    storeDraft();
    layout.close();
    input.close();
    const wasConversation = isConversationPage(state.page);
    const wasVisible = conversationVisible();
    const nextConversation = isConversationPage(page);
    if (wasConversation && !nextConversation) { historyReader.clear(); timeline.setVisible(false); browserConnection.subscribe(null); }
    batch(() => {
      setView("composerPanel", "");
      state.page = page;
      setView("page", page);
      setSidebar(false);
      controls();
      if (page === "machines") renderMachines();
      if (page === "project") renderSessions();
    });
    if ((nextConversation && !wasConversation) || (conversationVisible() && !wasVisible)) {
      layout.resizeComposer(); updateReaders(); markCurrentResponseRead(); requestSync({ events: true });
    } else if (wasVisible && !conversationVisible()) updateReaders();
    if (focus && page === "settings") ui["workspace-pages"].querySelector<HTMLElement>(".settings-navigation [aria-current]")?.focus({ preventScroll: true });
    else if (focus) ui[page === "project" ? "project-heading" : `${page}-tab`].focus({ preventScroll: true });
  }

  function closeSettings() {
    setPage(view.settingsReturnPage, false);
    focusNavigationTrigger(ui);
  }

  function updateReaders() {
    const session = currentSession();
    const visible = conversationVisible(), agentsOpen = agentsPanelVisible();
    const active = visible || agentsOpen;
    browserConnection.subscribe(active && session?.capabilities.read ? session.id : null);
    const starting = state.authenticated && state.viewVisible && isConversationPage(state.page) && activeDraft()?.busy;
    timeline.setVisible(Boolean(starting || visible && session?.capabilities.read), {
      retainInteraction: (state.authenticated && !state.viewVisible && isConversationPage(state.page)) || agentsOpen,
      panelActive: agentsOpen && Boolean(session?.capabilities.read),
    });
    if (!active || !session?.capabilities.read) historyReader.clear();
  }

  function draftControls(text: string, valid?: boolean) {
    updateDraftControls(state, input, images, text, valid);
  }
  function controls() {
    if (state.selection) renderDraftIndicator(state.selection.id);
    const session = currentSession(), target = confirmedTarget(session);
    const socketState = state.socketStatus.state;
    const interrupted = target && !target.connected && !target.restarting && target.processState !== "missing" &&
      target.nativeDirectory !== "missing" && (target.activity === "unknown" || target.activity === "running") &&
      timeline.session?.id === target.id && timeline.session.generation === target.generation && !!timeline.runningTurnBinding;
    const running = Boolean(interrupted || target?.connected && target.activity === "running");
    const runReconnecting = Boolean(interrupted || !state.online || socketState === "disconnected" || socketState === "connecting" ||
      timeline.sourceUnavailable && !timeline.sourceMissing);
    const activityChanged = view.controls.running !== running;
    const uuidAvailable = supportsSecureIds();
    const responseReady = Boolean(state.viewVisible && isConversationPage(state.page) && target?.connected && !target.restarting && state.online && socketState === "connected" && !state.authBusy && uuidAvailable);
    const ready = responseReady && !state.sending;
    const changingModel = modelChangePending(state, target), selectedModel = target && state.promptModels.get(draftKey(target));
    const draft = activeDraft(), writing = !!draft && !draft.busy && isConversationPage(state.page) && !state.authBusy && !state.sending && uuidAvailable;
    images.configure(target, writing || Boolean(isConversationPage(state.page) && target?.connected && !target.restarting && !state.sending && !changingModel && session?.capabilities.prompt && uuidAvailable), draft?.busy ? undefined : draft, selectedModel?.model.id ?? target?.model);
    if (!session || session.capabilities !== binding?.session.capabilities || responseReady !== binding.ready || draft) {
      binding = !session || draft ? undefined : { session, ready: responseReady };
      interactions.setSession(session ?? null, responseReady);
      sessionTools.setSession(session ?? null, responseReady);
      // Reconciliation mutates its previous inputs. Keep reusable wire rows isolated.
      setView("usage", reconcile(session?.usage ? structuredClone(session.usage) : null));
      const draftModel = draft?.selection ?? draft?.inherited;
      updateRows("controls", "models", draftModel ? [structuredClone(unwrap(draftModel.option))] : session?.models ? structuredClone(session.models) : []);
    }
    input.setEnabled(writing || Boolean(ready && !changingModel && session?.capabilities.prompt));
    draftControls(ui.message.value);
    notice("composer-target", state.pendingCommands.size >= MAX_PENDING_COMMANDS ? "Too many pending requests. Wait for confirmation." : "");
    setView("controls", {
      modelWait: modelWaitMessage(target),
      sending: Boolean(state.sending), agentMode: session?.agentMode, model: safe(currentModelName(session)), modelId: session?.model, reasoningEffort: session?.reasoningEffort, contextTier: session?.contextTier, ready, running, nextModel: selectedModel ? { ...selectedModel.model, name: selectedModel.name } : undefined,
      runReconnecting, metadataLive: Boolean(session?.connected && state.online),
      readOnly: draft ? !writing : !target || !session?.capabilities.prompt || Boolean(session.restarting) || Boolean(state.sending && state.sending.clearedVersion === undefined),
      interrupt: Boolean(session?.connected && session.capabilities.interrupt),
      userNavigation: isConversationPage(state.page) && isNativeAdapter(session?.adapter),
      canChangeMode: Boolean(session?.capabilities.input?.slashCommands.some(command => command.name === "mode")),
      canChangeModel: Boolean(session?.capabilities.input?.slashCommands.some(command => command.name === "model")),
      modelEnabled: ready && !changingModel && Boolean(session?.capabilities.prompt) && state.pendingCommands.size < MAX_PENDING_COMMANDS,
      ...draft && draftMetadata(draft, writing),
    });
    if (activityChanged) timeline.schedulePaint();
  }

  const shortMachineId = (id: string) => id.length > 16 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id;

  function machineLabel(id: string) {
    const machine = state.inventory.machineById.get(id);
    return machine?.alias || machine?.hostname || `Machine ${shortMachineId(id)}`;
  }

  function renderSessions() {
    registry.render({ state, ui, safe, machineLabel, shortMachineId, hidden: sessionRestart.hasAttempts ? s => sessionRestart.hidden(s) : undefined,
      hasImages: session => images.has(session), sort: favorites.sort });
  }

  function browseMachine(id: string) {
    if (!state.inventory.machineById.has(id)) return;
    setPage("sessions", false);
    setView("issueSidebar", "active", false); clearFilters(id);
    timeline.setIndexOpen(false);
    showSessions();
    (ui["session-list"].querySelector("button") ?? ui["filter-toggle"]).focus();
  }

  function renderMachines() {
    const machines = state.inventory.machineGroups;
    if (machineInventory !== state.inventory) {
      machineInventory = state.inventory;
      setView("machine", "all", reconcile(machines.map(machine => ({
        ...machine, contact: machine.lastSeenAt ? machineContactTime.format(new Date(machine.lastSeenAt)) : "Not recorded",
      })), { key: "id" }));
    }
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

  function renderTarget(inputConfigured = false) {
    const session = currentSession();
    if (dialogOpen("inspector-dialog")) inspector.render();
    setView("selected", Boolean(state.selection));
    setView("selectedId", state.selection?.id ?? "");
    if (!state.selection) { controls(); updateReaders(); return; }
    if (!inputConfigured && (!session || session.capabilities !== binding?.session.capabilities))
      input.configure(draftKey(state.selection), inputOptions(session));
    const status = session ? sessionStatus(session) : { label: "Unavailable", tone: "offline" };
    setView("target", {
      title: safe(session?.title || state.selection.id),
      source: session ? sourceLabels[session.adapter] : "Unavailable",
      machine: safe(session ? machineLabel(session.machineId) : ""), machineId: session?.machineId,
      path: safe(session?.cwd || "No workspace path"), hasPath: Boolean(session?.cwd?.trim()),
      pid: session?.pid ? `PID ${session.pid}` : "PID unavailable",
      capability: session?.capabilities.prompt ? "Messages and interruption" : "Read-only observation",
      generation: state.selection.generation, status: status.label, sdk: isNativeAdapter(session?.adapter),
      statusState: sessionIndicator({ status: status.label, statusTone: status.tone }).state,
    });
    let message = "";
    if (!session) message = "This session is no longer listed. Choose an available session; no instruction will be redirected automatically.";
    else if (!session.capabilities.read) message = "Load the erga extension in this session to read its conversation and send messages.";
    notice("session-notice", message);
    if (session && !session.capabilities.read) ui["history-empty"].textContent = "No conversation available for this source.";
    controls();
    updateReaders();
  }

  function selectSession(id: string, restored?: Selection, embedded = false) {
    const session = state.sessions.find((item) => item.id === id);
    if (!session) return;
    const registering = view.activeCreation === id;
    setView("activeCreation", "");
    if (!restored) {
      state.recentSessions = [id, ...state.recentSessions.filter(item => item !== id)].slice(0, 100);
      pageState?.schedule();
      readMarkers.set(session, false);
    }
    if (!embedded && (!isConversationPage(state.page) || view.issueAgent && view.issueAgent.id !== id)) setPage("sessions", false);
    if (!registering) setView("sidebarPreview", false);
    if (!restored && state.selection?.id === id && state.selection.generation === session.generation) {
      if (embedded) { renderTarget(); layout.resizeComposer(); requestSync({ events: true, commands: true }, 0); }
      markCurrentResponseRead(); setSidebar(false);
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
    browserConnection.subscribe(isConversationPage(state.page) && session.capabilities.read ? session.id : null);
    layout.close();
    notice("action-error");
    if (restored || registering) renderSessions();
    renderTarget(true);
    if (!registering) {
      setSidebar(false);
      ui.events.focus({ preventScroll: true });
    }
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
        if (epoch === state.epoch && signal.aborted) inventoryRequest.clear();
        if (epoch !== state.epoch || signal.aborted) return;
        if (!(object(data) && data.unchanged === true && !state.authenticating)) {
          if (!object(data) || !Array.isArray(data.machines) || !data.machines.every(validMachine)) throw new RequestFailure("protocol");
          const sessions = inventoryRequest.sessions(data, validSession);
          const machineIds = new Set(data.machines.map((machine) => machine.id));
          if (machineIds.size !== data.machines.length || sessions.some(session => !machineIds.has(session.machineId))) throw new RequestFailure("protocol");
          const firstConnection = state.authenticating;
          favorites.receive(data.favorites);
          readMarkers.receive(data.readMarkers);
          aliases.receive(data.aliases);
          projectColors.receive(data.projectColors);
          messagePins.receive(data.messagePins);
          const parsedAnnotations = inventoryAnnotations(data.annotations ?? {});
          state.nativeSessions = sessions.filter(session => isNativeAdapter(session.adapter));
          state.machineRegistry = data.machines;
          state.annotations = parsedAnnotations;
          const previous = state.sessions;
          rebuildInventory();
          if (!firstConnection) notifications.receive(previous);
          if (firstConnection && pageState) messagePins.importLocal(pageState.legacyMessagePins);
          teamsConnection.receive(data.teams, data.teamsConnections);
          if (firstConnection && mobile.matches && !pageState?.hasSaved) setSidebar(true);
          adoptGeneration();
          renderSessions();
          renderMachines();
          renderTarget();
          pageState?.restore();
        }
        sessionRestart.reconcile();
      }
      state.online = true;
      if (refreshInventory) historyReader.request(0, state.authenticating);
      state.authenticating = false;
      setView("signedIn", true);
      renderAuth();
      if (refreshPending) await refreshCommands(epoch, signal);
      if (epoch !== state.epoch || signal.aborted) return;
      await pageState?.afterSync();
      markCurrentResponseRead();
      if (epoch !== state.epoch || signal.aborted) return;
      connection("Connected");
      controls();
      const lowPriority = () => {
        if (epoch !== state.epoch || signal.aborted) return;
        if (isConversationPage(state.page) && state.viewVisible) void interactions.sync(signal);
      };
      if (refreshInventory && isNetworkConstrained()) setTimeout(lowPriority, 350);
      else lowPriority();
    } catch (error) {
      if (epoch !== state.epoch || (error instanceof RequestFailure && error.kind === "cancelled")) return;
      if (error instanceof RequestFailure && error.kind === "auth") { disconnect(failureMessage(error)); return; }
      if (refreshInventory && error instanceof RequestFailure && error.kind === "protocol") inventoryRequest.clear();
      state.online = false;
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
    if (!preservePage && state.authenticated) void notifications.clear();
    registry.clear();
    inventoryRequest.clear();
    historyReader.clear();
    pageState?.deactivate(preservePage);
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
    projectColors.reset();
    messagePins.reset();
    projectRequest.clear();
    state.inventory = new SessionInventory();
    state.selection = null;
    state.revision++;
    state.online = false;
    state.authenticating = false;
    state.sending = null;
    state.syncQueued = false;
    state.manualRefresh = "";
    state.drafts.clear(); state.promptModels.clear();
    images.clear();
    messageImages.clear();
    binding = undefined;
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
    for (const id of ["inspector-dialog", "annotation-dialog", "session-close-dialog", "teams-dialog"]) closeDialog(id);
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
    state, ui, input, layout, timeline, projectRequest, browserConnection, mobile, controls,
    renderSessions, renderMachines, setMachineStatus, signIn, signOut: async () => { if (confirmSignOut()) await signOut(); }, requestSync,
    setSidebar, showSessions, sendPrompt: () => activeDraft() ? conversations.submit() : sendCommand("prompt"), connection, restoreSession,
    onPresence: visible => { state.viewVisible = visible; controls(); updateReaders(); markCurrentResponseRead(); },
    suspend: () => disconnect("", true), closeSettings,
  });
  bindSidebarPreview(ui, () => setSidebar(state.sidebarOpen));
  setSidebar(false);
  renderTheme();
  renderAuth();
  void restoreSession();
  return { images, inbox, sessionTools, notify, pwa, closeSettings, projectRequest, setProjectColor: projectColors.save,
    setMessagePinned: messagePins.setPinned,
    updateRequest: createUpdateRequest(request, disconnect),
    openProject: pageState.openProject, openWorkspace: pageState.openWorkspace, showSidebar,
    aliases, setSessionFilter, toggleSessionPin: () => mobile.matches ? setSidebar(false) : setSidebarCollapsed(!state.sidebarCollapsed), toggleFavorite: favorites.toggle, userNavigation: timeline.navigation, selectSession, markSessionRead, browseMachine, setMachineStatus, showSessions, contextFor, contextAction, showSelectedMenu,
    sessionAvailable: (id, generation) => state.authenticated && state.sessions.some(session => session.id === id && session.connected &&
      (generation === undefined || session.generation === generation)),
    machineRequest, ...createBrowserRequests(request), conversations, interrupt: target => sendCommand("interrupt", target),
    machineModelSource: id => { view.inventoryRevision; return machineModelSource(state, id); },
    machineModels: (source, cached, signal) => machineModels(request, source, cached, signal),
    ...createGlobalSearchActions({ state, timeline, request }),
    messageControls, teamsConnection, issueAgent, sessionCreations, beginTitleEdit, saveAnnotations, reloadAnnotations, copy: render.copy, openMode, openModel, toggleUsage, closeComposerPanel, applyMode, applyModel, copyInspectorField: inspector.copyField,
    respondToInteraction: (item, response) => interactions.respond(item, response), refreshInteractions: () => interactions.refresh() };
}
