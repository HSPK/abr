import { For, Show, batch, createEffect, createMemo, createSignal, getOwner, on, onCleanup, onMount, runWithOwner } from "solid-js";
import { render } from "solid-js/web";
import { projectKey } from "../../../src/protocol/favorites.ts";
import { BrandMark, Button, EmptyState, Icon, LoadingPlaceholder, Notice } from "../components/index.ts";
import { projectFolderName } from "../domain/project-groups.ts";
import { SessionList } from "../features/sessions/list.tsx";
import { SessionTitle } from "../features/sessions/session-title.tsx";
import { animateDisclosure, cancelDisclosure, InventorySidebar, InventoryToolbar, inventoryScrollEdges } from "../components/inventory.tsx";
import { view, setView, isConversationPage, issueAgentOpen, pendingIssueWindow, notice } from "./state.ts";
import { startApplication } from "./controller.ts";
import type { ApplicationActions } from "./contracts.ts";
import type { ContextAction, ContextTarget } from "./context-types.ts";
import { ContextSurface } from "./context-menu.tsx";
import { Navigation, NavigationGroup, SidebarToggle } from "./navigation.tsx";
import { SessionDialogs } from "../features/sessions/dialogs.tsx";
import { SettingsPage } from "../features/settings/page.tsx";
import { ConnectionBrowser, ConnectionsPage } from "../features/connections/page.tsx";
import { MachineBrowser, MachinesPage } from "../features/machines/page.tsx";
import { ProjectPage } from "../features/projects/page.tsx";
import { newSidebarIssue } from "../features/projects/session-issues.tsx";
import { ProjectCrumb } from "../features/projects/identity.tsx";
import { SessionWindowResize } from "./session-window-resize.tsx";
import { createDocumentWorkspace } from "../features/projects/document-draft.ts";
import { MessageRecovery } from "../features/messages/panel.tsx";
import { SessionFilters } from "../features/sessions/filters.tsx";
import { createIssueInventory, IssueInventory, issueScopes } from "../features/sessions/issue-inventory.tsx";
import { NewSessionDialog } from "../features/sessions/create.tsx";
import { activeDraft } from "../features/sessions/conversation-drafts.ts";
import { DraftActions, DraftFeedback, DraftOptions } from "../features/sessions/draft-options.tsx";
import { SessionToolsPanel, SessionPanelHeading } from "../features/session-tools/panel.tsx";
import { sessionToolsView } from "../features/session-tools/controller.ts";
import { ComposerMetadata } from "../features/composer/details.tsx";
import { CameraCapture, ImagePicker } from "../features/composer/images.tsx";
import { imageView } from "../features/composer/images.ts";
import { InteractionPanel } from "../features/interactions/panel.tsx";
import { GlobalSearch } from "../features/global-search/panel.tsx";
import { UserNavigation } from "../features/timeline/navigation-panel.tsx";
import { ScrollToBottom } from "../features/timeline/scroll-to-bottom.tsx";
import "../styles/typography.css";
import "../styles/style.css";
import "../styles/console.css";
import "../styles/auth.css";
import "../components/control-surfaces.css";
import "../components/form.css";
import "../features/machines/machines.css";
import "../features/machines/explorer.css";
import "../features/sessions/favorites.css";
import "../styles/workspace.css";
import "../components/chip.css";

function workspaceTitle() {
  if (!view.signedIn) return;
  switch (view.page) {
    case "sessions": return view.activeCreation ? "New session" : view.selected ? view.target.title : undefined;
    case "project": {
      const project = view.projectSessions[0];
      return project ? project.projectAlias || projectFolderName(project.cwd) : "Projects";
    }
    case "machines": {
      const machine = view.machine.all.find(item => item.id === view.selectedMachine);
      return machine ? machine.alias || machine.hostname || "Unnamed machine" : "Machines";
    }
    case "connections": return "Connections";
    case "settings": return "Settings";
  }
}

export function App() {
  let actions: ApplicationActions;
  const issues = createIssueInventory(() => actions);
  const issueMode = () => view.issueSidebar.active;
  const filterCount = () => issueMode() ? issueScopes().length : view.registry.activeFilters;
  const filterLabel = () => issueMode() ? "Filter sidebar issues" : "Filter sessions";
  const title = createMemo(workspaceTitle);
  createEffect(() => { document.title = title() || "Agent Bridge"; });
  const documents = createDocumentWorkspace();
  let sessionViewport!: HTMLDivElement;
  createEffect(on(() => !issueMode() && view.sidebarExpanded && view.sidebarGroups.sessions, shown => {
    if (shown) sessionViewport.scrollTop = view.sessionScroll;
  }, { defer: true }));
  const toastText = createMemo<string>(previous => view.signedIn ? view.toast || previous : "", "");
  const statusState = () => view.activeCreation ? "creating" : view.target.statusState;
  const statusText = () => view.activeCreation ? "Creating" : view.target.status;
  const expandedIssue = () => issueAgentOpen() && view.issueAgent?.maximized ? view.issueAgent : null;
  const preview = createMemo(pendingIssueWindow);
  const maximized = () => !!expandedIssue() || !!preview()?.target.maximized;
  let sessionPage!: HTMLElement;
  const windowVisible = createMemo(() => !!preview() || isConversationPage(view.page));
  const windowMode = createMemo(() => {
    if (!view.signedIn || view.page !== "project" || maximized()) return "other";
    return windowVisible() ? "floating" : "closed";
  });
  const [leaving, setLeaving] = createSignal(false);
  let lastTarget: { id: string; generation: string } | undefined;
  onCleanup(() => cancelDisclosure(sessionPage));
  // Close the logical window immediately. Only its inert surface may outlive the dismissal.
  createEffect(on([windowMode, () => view.projectId, () => view.projectRoute], ([mode, project, route], previous) => {
    const open = mode === "floating";
    const sameIssue = previous?.[1] === project && previous[2] === route;
    if (open) {
      const target = preview()?.target ?? view.issueAgent;
      lastTarget = target ? { id: target.id, generation: target.generation } : undefined;
    }
    const closing = mode === "closed" && previous?.[0] === "floating" && sameIssue;
    if (closing || open && !(sameIssue && previous?.[0] === "other")) {
      const animating = animateDisclosure(sessionPage, open, { settled: () => setLeaving(false) });
      setLeaving(closing && animating);
    } else {
      cancelDisclosure(sessionPage);
      setLeaving(false);
    }
  }));
  function setMaximized(maximized: boolean) {
    if (view.issueAgent) setView("issueAgent", "maximized", maximized);
  }
  const sessionProject = createMemo(() => {
    const agent = expandedIssue();
    if (agent) return view.inventorySessions.find(row => projectKey(row.machineId, row.cwd) === agent.projectId);
    if (view.page !== "sessions") return;
    const draft = activeDraft();
    if (draft) return view.inventorySessions.find(row => row.machineId === draft.machineId && row.cwd === draft.cwd);
    const id = view.activeCreation || view.selectedId;
    const session = view.activeCreation ? view.creations.find(row => row.id === id) : view.inventorySessions.find(row => row.id === id);
    return session?.cwd ? session : undefined;
  });
  function compose() {
    if (!issueMode()) return actions.conversations.open();
    const session = sessionProject();
    const preferred = view.page === "project" ? view.projectId : session && projectKey(session.machineId, session.cwd);
    const current = preferred ? issues.groups().get(preferred) : undefined;
    const machine = view.issueSidebar.machine;
    const group = current && (machine === "all" || current.machineId === machine) ? current : issues.groups().get(issues.targets()[0]);
    if (!group) return actions.notify("No project available for a new issue.");
    const target = { machineId: group.machineId, cwd: group.path };
    newSidebarIssue(target, view.page === "project" && projectKey(target.machineId, target.cwd) === view.projectId
      ? view.projectRoute : undefined);
  }
  const showStatus = () => statusState() === "creating" || statusState() === "restarting";
  const mobileMergedHeader = () => view.compact && view.page === "sessions" && (view.selected || Boolean(view.activeCreation));
  const controlsOnTools = () => !!view.sessionPanel &&
    (sessionToolsView.singlePanel || sessionToolsView.collapsedConversation || view.sessionPanelSide === "right");
  function closeWindow() {
    const trigger = document.querySelector<HTMLElement>('.issue-session-pill[aria-expanded="true"]');
    actions.issueAgent.close();
    trigger?.focus({ preventScroll: true });
  }
  function WindowControls() {
    const label = () => maximized() ? "Restore session window" : "Maximize session window";
    return <>
      <Button class="button icon-button" aria-label={label()} title={label()} onClick={() => setMaximized(!maximized())}>
        <Icon name={maximized() ? "shrink" : "expand"} />
      </Button>
      <Button class="button icon-button" aria-label="Close agent" title="Return to issue" onClick={closeWindow}>
        <Icon name="close" />
      </Button>
    </>;
  }
  const owner = getOwner();
  onMount(() => queueMicrotask(() => runWithOwner(owner, () => { actions = startApplication(sessionViewport, documents.confirmSignOut); })));
  const callbacks: Pick<ApplicationActions, "aliases" | "setSessionFilter" | "toggleFavorite" | "selectSession" | "openProject" | "browseMachine" | "setMachineStatus" | "machineRequest" | "copy" | "notify" | "contextFor" | "contextAction"> = {
    get aliases() { return actions.aliases; },
    openProject: id => {
      const draft = view.page === "project" && view.projectId === id && documents.get(id);
      if (draft) return draft.requestReturn();
      actions.openProject(id);
    },
    setSessionFilter: (kind, value) => actions.setSessionFilter(kind, value),
    toggleFavorite: target => actions.toggleFavorite(target),
    selectSession: (id: string) => { if (actions.openWorkspace("sessions")) actions.selectSession(id); },
    browseMachine: (id: string) => actions.browseMachine(id),
    setMachineStatus: (status: string | undefined) => actions.setMachineStatus(status),
    machineRequest: (id, query, signal) => actions.machineRequest(id, query, signal),
    copy: (value, onError) => actions.copy(value, onError),
    notify: (message: string) => actions.notify(message),
    contextFor: (target: Element | null) => actions.contextFor(target),
    contextAction: (action: ContextAction, context: ContextTarget) => actions.contextAction(action, context),
  };
  const selectCreation = (id: string) => {
    if (id.startsWith("draft:")) actions.conversations.select(id);
    else if (actions.openWorkspace("sessions")) actions.sessionCreations.select(id);
  };
  return <>
    <a class="skip-link" href="#main">Skip to workspace</a>
    <main id="main">
      <section id="auth-restore" class="auth-restore" aria-label="Connecting" aria-busy={view.auth.busy}
        hidden={view.signedIn || view.auth.required}>
        <BrandMark />
        <p role="status">Connecting</p>
        <p class="auth-restore-error" role="alert" hidden={!view.notices["auth-error"]}>{view.notices["auth-error"]}</p>
      </section>
      <section id="auth-screen" class="auth-screen" aria-labelledby="auth-title" hidden={view.signedIn || !view.auth.required}>
        <form id="auth-form" class="auth-card" method="post">
          <div class="auth-brand"><BrandMark /><span>abr</span></div>
          <h1 id="auth-title" class="visually-hidden">Sign in to abr</h1>
          <span id="server-origin" class="auth-origin">{location.host}</span>
          <label for="token" class="visually-hidden">Server access token</label>
          <div class="auth-entry">
            <input id="token" type="password" required autocomplete="off" autocapitalize="none" spellcheck={false}
              placeholder="Access token" disabled={view.auth.busy} aria-describedby={view.notices["auth-error"] ? "auth-error" : undefined}
              onInput={() => notice("auth-error")} />
            <Button id="connect" class="button icon-button" type="submit" disabled={view.auth.busy} aria-label={view.auth.label}>
              <span class="visually-hidden" data-label>{view.auth.label}</span><Icon name="arrow" />
            </Button>
          </div>
          <div class="auth-feedback">
            <Show when={view.auth.busy}><p role="status">{view.auth.label}</p></Show>
            <Notice id="auth-error" class="auth-error" alert />
          </div>
        </form>
      </section>
      <ContextSurface actions={callbacks} class={`app-shell app-layout${view.theme === "dark" ? " dark-workspace" : ""}${view.compact ? " mobile-merged-header" : ""}${view.sidebar ? " sidebar-open" : ""}${view.sidebarCollapsed ? " sidebar-collapsed" : ""}${view.sidebarPreview ? " sidebar-preview" : ""}`} hidden={!view.signedIn}>
          <SidebarToggle id="sidebar-trigger" actions={() => actions}
            hidden={mobileMergedHeader() || !(view.compact || view.sidebarCollapsed)} />
          <div id="sidebar-backdrop" aria-hidden="true" />
          <InventorySidebar id="session-panel" class={`session-panel${view.sidebar ? " is-open" : ""}`} aria-label="Navigation" tabIndex="-1">
          <Navigation actions={() => actions}>
            <NavigationGroup name="sessions" label={issueMode() ? "Issues" : "Projects"} compose={compose}>
            <InventoryToolbar searchId="session-search" label={issueMode() ? "Search issues" : "Search sessions"} icon={<Icon name="search" />}
              placeholder={issueMode() ? "Search issues" : "Search"} value={issueMode() ? view.issueSidebar.query : view.sessionQuery}>
              <Button id="filter-toggle" class="button icon-button" aria-label={filterCount() ? `${filterLabel()} (${filterCount()} active)` : filterLabel()}
                aria-expanded={view.filtersOpen} aria-haspopup="dialog" aria-controls="registry-options"
                data-active={Boolean(filterCount()) || (issueMode() ? view.issueSidebar.sort !== "Priority" : view.registry.sort === "updated")}><Icon name="filter-lines" /></Button>
            </InventoryToolbar>
            <div id="session-browser" class="session-browser">
              <SessionFilters onChange={callbacks.setSessionFilter} labels={issues.labels()} />
              <div id="active-filters" class="active-filters" role="group" aria-label="Active session filters" hidden={issueMode() || !view.registry.activeFilters}>
                <For each={["status", "starred", "age", "machine", "tag"]}>{name =>
                  <div id={`${name}-scope`} class={`filter-scope ${name}-scope`} hidden={!view.registry.scopes[name]}>
                    <Button id={`clear-${name}-filter`} class="button chip chip-hit-area active-filter-chip" aria-label={`Clear ${name} filter`}>
                      <Show when={name === "status"}><Icon name={view.registry.status === "attention" ? "notifications" : view.registry.status} /></Show>
                      <Show when={name === "starred"}><Icon name="star" /></Show>
                      <span id={`${name}-scope-label`}>{view.registry.scopes[name]}</span><Icon name="close" />
                    </Button>
                  </div>
                }</For>
              </div>
              <div class="registry-scroll" hidden={issueMode()} ref={el => {
                sessionViewport = el;
                inventoryScrollEdges(el, offset => setView("sessionScroll", offset));
              }}>
                <div id="session-list" class="session-list" aria-label="Available sessions">
                  <SessionList actions={callbacks} selectCreation={selectCreation} />
                </div>
                <EmptyState id="no-sessions" hidden={view.registry.matches > 0 || view.creations.length > 0} loading={view.page === "sessions" && Boolean(view.refreshing)}
                  role="status" title="No sessions found" />
                <Button id="more-sessions" class="button secondary load-sessions" hidden={view.registry.sessions.length >= view.registry.matches}>Show more sessions</Button>
              </div>
              <div id="registry-footer" class="registry-footer" hidden={issueMode() || !view.registry.matches || view.registry.sessions.length === view.registry.total && view.registry.matches === view.registry.total}>
                <span id="session-matches">{view.registry.sessions.length} of {view.registry.matches} sessions</span>
              </div>
              <Show when={issueMode()}>
                <IssueInventory inventory={issues} open={(id, issue, assigned) => batch(() => {
                  const expanded = maximized();
                  actions.openProject(id, issue);
                  if (expanded && issue && assigned) actions.issueAgent.switchMaximized(id, issue, assigned);
                })} />
              </Show>
            </div>
            </NavigationGroup>
            <NavigationGroup name="machines" label="Machines"><MachineBrowser actions={() => actions} /></NavigationGroup>
            <NavigationGroup name="connections" label="Connections"><ConnectionBrowser actions={() => actions} /></NavigationGroup>
          </Navigation>
            <div id="sidebar-resize" class="sidebar-resize pane-resize" role="separator" aria-label="Resize sidebar" aria-orientation="vertical" aria-controls="session-panel" aria-valuemin="220" aria-valuemax="480" aria-valuenow="268" tabIndex="0" />
          </InventorySidebar>
          <div id="workspace-pages" class="workspace-pages" classList={{ "with-issue-agent": issueAgentOpen() || !!preview() || leaving(), "agent-maximized": maximized() }}>
          <SettingsPage actions={() => actions} />
          <ConnectionsPage actions={() => actions} />
          <Show keyed when={view.signedIn && view.page === "project" && view.projectId}>{id =>
            <ProjectPage id={id} app={actions} documents={documents} actions={callbacks} selectCreation={selectCreation} />
          }</Show>
          <section ref={sessionPage} id="sessions-page" class="session-page" aria-labelledby="sessions-tab" hidden={!windowVisible() && !leaving()}
            inert={!windowVisible()}
            style={{
              "--agent-width": view.issueWindow.width ? `${view.issueWindow.width}px` : undefined,
              "--agent-height": view.issueWindow.height ? `${view.issueWindow.height}px` : undefined,
            }}
            onKeyDown={event => {
              if ((!issueAgentOpen() && !preview()) || event.key !== "Escape" || event.defaultPrevented || event.isComposing ||
                !event.currentTarget.contains(event.target) || event.target.closest("[aria-expanded=true], input, [contenteditable=true]")) return;
              event.preventDefault();
              if (preview()) actions.issueAgent.dismissPreview();
              else if (maximized()) setMaximized(false);
              else closeWindow();
            }}>
          <Show when={preview()}>{pending => <>
            <div class="panel-header conversation-heading">
              <h1 class="issue-crumb-summary">{pending().session.title}</h1>
              <Button class="button icon-button" aria-label="Close agent" title="Return to issue" onClick={() => actions.issueAgent.dismissPreview()}>
                <Icon name="close" />
              </Button>
            </div>
            <LoadingPlaceholder label="Loading session" variant="sidebar" />
          </>}</Show>
          <section id="workspace" class="workspace" aria-label="Session workspace" hidden={!!preview() ||
            leaving() && (!lastTarget?.generation || view.selectedId !== lastTarget.id || view.target.generation !== lastTarget.generation)}>
            <Show when={!view.selected}><Notice id="action-error" class="notice danger" alert /></Show>
            <div id="choose-session" class="empty-workspace" hidden={view.selected || Boolean(view.activeCreation)}>
              <Icon name="messages" />
              <Show when={view.compact || view.sidebarCollapsed} fallback={<p>Select a project or session from the sidebar.</p>}>
                <Button class="button text-button" onClick={() => actions.showSessions()}>Browse projects</Button>
              </Show>
            </div>
            <div id="selected-workspace" class="selected-workspace" hidden={!view.selected && !view.activeCreation}
              data-draft={activeDraft() ? true : undefined} data-creating={view.activeCreation && (!activeDraft() || activeDraft()?.busy) ? true : undefined}>
              <div class="operation-grid" data-session-panel={Boolean(view.sessionPanel)} data-single-panel={sessionToolsView.singlePanel} data-panel-side={view.sessionPanelSide}><div id="conversation-column" class="conversation-column"
                data-narrow={sessionToolsView.narrowConversation || undefined} inert={sessionToolsView.collapsedConversation}>
                <section class="history-panel" data-has-history="false" aria-labelledby="history-heading">
                  <div class="panel-header conversation-heading">
                    <SidebarToggle id="conversation-nav-toggle" actions={() => actions} hidden={!mobileMergedHeader()} />
                    <SessionPanelHeading actions={() => actions} kind="conversation" path={view.activeCreation ? undefined : view.target.path}
                      label={view.activeCreation ? "New session" : view.target.title}
                      leading={<>
                        <div class="session-project-trail">
                          <Show when={sessionProject()}>{session => <>
                            <ProjectCrumb session={session()} open={callbacks.openProject} />
                            <Show when={!expandedIssue()}><Icon name="forward" /></Show>
                          </>}</Show>
                          <div id="session-issue-header" class="issue-header-host" />
                        </div>
                        <Show when={expandedIssue()}><Icon name="forward" /></Show>
                      </>}
                      showPicker={!view.activeCreation && (sessionToolsView.singlePanel || !view.sessionPanel)}
                      trailing={<span class="conversation-status" hidden={!!activeDraft() && !activeDraft()?.busy} title={statusText()}>
                        <Show when={expandedIssue() || sessionToolsView.singlePanel || showStatus()}>
                          <span class="session-indicator" data-state={statusState()} aria-hidden="true" />
                        </Show>
                        <span role="status" aria-label="Session status" classList={{ "visually-hidden": !showStatus() }}>{statusText()}</span>
                      </span>}>
                      <Show keyed when={!view.activeCreation && view.target.sdk && view.selectedId} fallback={view.activeCreation ? "New session" : view.target.title}>
                        {id => <SessionTitle id={id} actions={() => actions} />}
                      </Show>
                    </SessionPanelHeading>
                    <div class="history-status-slot">
                      <div id="history-loading" class="history-loading" role="status" hidden><span class="visually-hidden">Loading conversation…</span></div>
                      <span id="history-syncing" class="history-syncing" role="status" aria-live="off" aria-label="Syncing messages" title="Syncing messages" hidden />
                    </div>
                    <Show when={mobileMergedHeader() && (!view.connection.connected || view.connection.degraded)}>
                      <button type="button" class={`connection-dot header-connection-dot${view.connection.reconnecting ? " reconnecting" : ""}${view.connection.degraded ? " degraded" : ""}`}
                        aria-description="Reconnect to the server"
                        title={view.connection.degraded ? view.connection.reason : view.connection.label}
                        aria-label={view.connection.degraded ? view.connection.reason : view.connection.label}><span class="connection-light" aria-hidden="true" /></button>
                    </Show>
                    <Button id="history-status-retry" class="button icon-button" aria-label="Reload" hidden><Icon name="refresh" /></Button>
                    <div id="issue-agent-actions" hidden={!issueAgentOpen()} />
                    <Show when={activeDraft() && !issueAgentOpen()}><DraftActions settings={() => actions.openWorkspace("settings")} /></Show>
                    <Button id="session-actions-toggle" class="button icon-button" aria-label="Session actions" title="Session actions" aria-haspopup="menu" aria-expanded="false" hidden={!view.selected} onClick={event => actions.showSelectedMenu(event.currentTarget)}><Icon name="ellipsis" /></Button>
                    <Show when={issueAgentOpen() && !controlsOnTools()}><WindowControls /></Show>
                  </div>
                  <h2 id="history-heading" class="visually-hidden">Session timeline</h2>
                  <section id="history-state" class="history-state" aria-label="Conversation status">
                    <div class="history-first-message" role="status"><Icon name="messages" /><p>{activeDraft() ? "What can I help with?" : "Send a message to start"}</p></div>
                    <Notice id="session-notice" class="history-session-status" />
                    <div id="history-source-notice" class="history-source-notice" role="status" hidden>
                      <p id="history-source-message" />
                      <Button id="history-source-retry" class="button secondary">Reload</Button>
                    </div>
                  </section>
                  <Show keyed when={activeDraft()?.busy && activeDraft()}>{draft =>
                    <div class="draft-outgoing" role="status" aria-label="Starting session">
                      <article class="event user">
                        <div class="event-content">{actions.images.storageText(draft, draft.text)}
                          <For each={imageView.items}>{image => <img src={image.url} alt={image.name} />}</For>
                        </div>
                      </article>
                    </div>
                  }</Show>
                  <div id="conversation-view" class="timeline-scroll">
                    <div id="events" class="events" role="log" aria-live="off" aria-label="Session event history" tabIndex="0"><div id="history-empty" class="empty-copy" role="status">Loading conversation…</div></div>
                    <UserNavigation actions={() => actions.userNavigation} hidden={!view.controls.userNavigation} />
                    <ScrollToBottom />
                  </div>
                  <div id="history-footer" class="history-footer" hidden><span id="history-progress" class="field-help" hidden /></div>
                  <p id="event-announcement" class="visually-hidden" role="status" aria-live="polite" />
                </section>
                <div id="interaction-slot" class="interaction-slot">
                  <InteractionPanel respond={(item, response) => actions.respondToInteraction(item, response)} refresh={() => actions.refreshInteractions()} />
                </div>
                <aside id="composer-feedback" class="composer-feedback" aria-label="Input feedback">
                  <MessageRecovery actions={() => actions} />
                  <Show keyed when={issueAgentOpen() && activeDraft()}>{draft => <DraftFeedback draft={draft} actions={actions} />}</Show>
                  <Show when={view.selected}><Notice id="action-error" class="notice danger" alert /></Show>
                  <p id="input-help" class="field-help" role="status" hidden />
                  <Notice id="draft-notice" /><Notice id="composer-target" />
                  <Notice id="command-feedback" class="field-help command-feedback" />
                  <p id="character-count" class="field-help" hidden={!view.controls.showCharacters}>{view.controls.charactersLeft} characters left</p>
                </aside>
                <form id="message-form" class="composer" autocomplete="off" data-can-send={Boolean(view.controls.canSend)} aria-busy={Boolean(view.controls.sending)} aria-label={view.selected ? `Message ${view.target.title}` : undefined}
                  onKeyDown={event => {
                    if (!event.defaultPrevented && event.key === "Escape" && view.composerPanel) {
                      event.preventDefault(); event.stopPropagation(); actions.closeComposerPanel();
                    }
                  }}>
                  <div id="composer-resize" class="composer-resize" role="separator" aria-label="Resize message input"
                    aria-orientation="horizontal" aria-controls="message" aria-valuemin="44" aria-valuemax="420" aria-valuenow="44" tabIndex={0} />
                  <label for="message" class="visually-hidden">Instruction</label>
                  <div class="compose-row"><textarea id="message" rows="1" maxLength="65536" placeholder="Message..." enterkeyhint="send" hidden={imageView.items.length > 0}
                    readOnly={(!view.activeCreation || !!activeDraft()) && view.controls.readOnly} onPaste={event => actions.images.paste(event)}
                    onDragOver={event => { if (!event.currentTarget.readOnly && [...(event.dataTransfer?.types ?? [])].includes("Files")) event.preventDefault(); }}
                    onDrop={event => { if (!event.currentTarget.readOnly) actions.images.drop(event); }} aria-describedby="draft-notice input-help character-count"
                    aria-controls="slash-suggestions" aria-expanded="false" aria-keyshortcuts="Enter Shift+Enter Control+Enter Meta+Enter" autocomplete="off" />
                    <div id="message-rich" class="rich-message" role="textbox" aria-label="Instruction" aria-multiline="true" enterkeyhint="send"
                      contentEditable={!view.controls.readOnly} hidden={!imageView.items.length}
                      aria-describedby="draft-notice character-count" spellcheck={false} />
                  </div>
                  <div class="composer-footer">
                    <div class="composer-controls">
                    <ImagePicker actions={() => actions.images} />
                    <CameraCapture actions={() => actions.images} visible={view.compact && (!view.activeCreation || !!activeDraft())} />
                    <Button id="input-mode" class="button icon-button queue-control" aria-label="Queue next prompt" title="Queue next prompt" aria-pressed="false" aria-describedby="input-help"
                      aria-description="When selected, queue the next prompt. Otherwise send immediately.">
                      <Icon name="queue" />
                    </Button>
                    <Button id="input-mode-reset" class="button text-button compact" hidden>Reset mode</Button>
                    <ComposerMetadata actions={() => actions} />
                    </div>
                    <div class="composer-actions">
                      <Button id="interrupt" class="button icon-button stop-button" aria-label="Interrupt session" hidden={!view.controls.interrupt || !view.controls.running} disabled={!view.controls.ready}><Icon name="stop" /></Button>
                      <Show when={view.compact ? view.controls.canSend : view.controls.hasDraft}>
                        <Button id="send" class="button icon-button send-button" type="submit" aria-label="Send message" disabled={!view.controls.canSend}><Icon name="arrow-up" /></Button>
                      </Show>
                    </div>
                  </div>
                </form>
                <Show keyed when={!issueAgentOpen() && activeDraft()}>{draft => <DraftOptions draft={draft} actions={actions} />}</Show>
              </div><SessionToolsPanel actions={() => actions}>
                <Show when={issueAgentOpen() && controlsOnTools()}><WindowControls /></Show>
              </SessionToolsPanel></div>
            </div>
          </section>
          <Show when={issueAgentOpen() && !maximized()}><SessionWindowResize /></Show>
        </section>
        <MachinesPage actions={callbacks} />
      </div>
      </ContextSurface>
    </main>
    <SessionDialogs actions={() => actions} />
    <GlobalSearch actions={() => actions} />
    <NewSessionDialog actions={() => actions} />
    <div id="toast" class="toast" role="status" aria-live="polite" hidden={!view.signedIn || !view.toast}>{toastText()}</div>
    <div class="global-notices">
      <div id="signout-notice" class="notice signout-notice" role="alert" hidden={!view.notices["signout-notice"]}><p>Sign out could not be confirmed. This browser may still be signed in.</p><Button id="signout-retry" class="button secondary" disabled={view.auth.busy}>{view.auth.signingOut ? "Signing out…" : "Retry sign out"}</Button></div></div>
    <aside id="user-message-preview" class="user-message-preview" role="tooltip" hidden><time id="user-preview-time" /><div id="user-preview-text" /></aside>
    <section id="slash-suggestions" class="slash-suggestions" aria-label="Slash commands" hidden><div id="slash-list" role="listbox" aria-label="Available slash commands" /></section>
  </>;
}

const root = document.getElementById("root");
if (root) render(() => <App />, root);
