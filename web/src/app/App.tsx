import { For, Show, createMemo, getOwner, onMount, runWithOwner } from "solid-js";
import { render } from "solid-js/web";
import { BrandMark, Button, EmptyState, Icon, Notice } from "../components/index.ts";
import { SessionList } from "../features/sessions/list.tsx";
import { InventorySidebar, InventoryToolbar } from "../components/inventory.tsx";
import { view, isConversationPage } from "./state.ts";
import { startApplication } from "./controller.ts";
import type { ApplicationActions } from "./contracts.ts";
import type { ContextAction, ContextTarget } from "./context-types.ts";
import { ContextSurface } from "./context-menu.tsx";
import { SessionDialogs } from "../features/sessions/dialogs.tsx";
import { SettingsPage } from "../features/settings/page.tsx";
import { ConnectionsPage } from "../features/connections/page.tsx";
import { MachinesPage } from "../features/machines/page.tsx";
import { SpacesPage } from "../features/spaces/page.tsx";
import { FocusAllOverview, FocusDetailPanel, FocusSidebar, FocusWorkspaceBar } from "../features/focus/page.tsx";
import { MessageRecovery } from "../features/messages/panel.tsx";
import { SessionFilters } from "../features/sessions/filters.tsx";
import { NewSessionDialog, openNewSessionDialog } from "../features/sessions/create.tsx";
import { SessionToolsToggle, SessionToolsPanel, SessionPanelChoice } from "../features/session-tools/panel.tsx";
import { sessionToolsView } from "../features/session-tools/controller.ts";
import { ComposerMetadata } from "../features/composer/details.tsx";
import { CameraCapture, ImagePicker } from "../features/composer/images.tsx";
import { imageView } from "../features/composer/images.ts";
import { InteractionPanel } from "../features/interactions/panel.tsx";
import { GlobalSearch } from "../features/global-search/panel.tsx";
import { UserNavigation } from "../features/timeline/navigation-panel.tsx";
import { ScrollToBottom } from "../features/timeline/scroll-to-bottom.tsx";
import "../styles/style.css";
import "../styles/console.css";
import "../components/control-surfaces.css";
import "../components/form.css";
import "../features/machines/machines.css";
import "../features/machines/explorer.css";
import "../features/sessions/favorites.css";

export function App() {
  let actions: ApplicationActions;
  let sessionViewport!: HTMLDivElement;
  const toastText = createMemo<string>(previous => view.signedIn ? view.toast || previous : "", "");
  const statusState = () => view.activeCreation ? "creating" : view.target.statusState;
  const statusText = () => view.activeCreation ? "Creating" : view.target.status;
  const showStatus = () => statusState() === "creating" || statusState() === "restarting";
  const showingFocusTask = () => view.page === "focus" && Boolean(view.focusTaskId);
  const showingFocusTaskOverview = () => showingFocusTask() && view.focusTab === "overview";
  const showingFocusAllOverview = () => view.page === "focus" && !view.focusTaskId && view.focusTab === "overview";
  const showingFocusOverview = () => showingFocusTaskOverview() || showingFocusAllOverview();
  const mobileMergedHeader = () => view.compact && isConversationPage(view.page) && (view.selected || Boolean(view.activeCreation)) && !showingFocusOverview();
  const owner = getOwner();
  onMount(() => queueMicrotask(() => runWithOwner(owner, () => { actions = startApplication(sessionViewport); })));
  const callbacks: Pick<ApplicationActions, "setSessionFilter" | "toggleFavorite" | "selectSession" | "browseMachine" | "setMachineStatus" | "machineRequest" | "copy" | "notify" | "contextFor" | "contextAction"> = {
    setSessionFilter: (kind, value) => actions.setSessionFilter(kind, value),
    toggleFavorite: target => actions.toggleFavorite(target),
    selectSession: (id: string) => actions.selectSession(id),
    browseMachine: (id: string) => actions.browseMachine(id),
    setMachineStatus: (status: string | undefined) => actions.setMachineStatus(status),
    machineRequest: (id, query, signal) => actions.machineRequest(id, query, signal),
    copy: (value: unknown, label?: string) => actions.copy(value, label),
    notify: (message: string) => actions.notify(message),
    contextFor: (target: Element | null) => actions.contextFor(target),
    contextAction: (action: ContextAction, context: ContextTarget) => actions.contextAction(action, context),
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
          <code id="server-origin" class="auth-origin">{location.host}</code>
          <label for="token" class="visually-hidden">Server access token</label>
          <div class="auth-entry">
            <input id="token" type="password" required autocomplete="off" autocapitalize="none" spellcheck={false} placeholder="Access token" disabled={view.auth.busy} />
            <Button id="connect" class="button primary icon-button" type="submit" disabled={view.auth.busy} aria-label={view.auth.label}>
              <span class="visually-hidden" data-label>{view.auth.label}</span><Icon name="arrow" />
            </Button>
          </div>
          <Show when={view.auth.busy}><p class="auth-status" role="status">{view.auth.label}</p></Show>
          <Notice id="auth-error" class="notice danger" alert />
        </form>
      </section>
      <ContextSurface actions={callbacks} class={`app-shell app-layout${!isConversationPage(view.page) ? " single-page" : ""}${mobileMergedHeader() ? " mobile-merged-header" : ""}${view.sidebar ? " sidebar-open" : ""}${view.sidebarCollapsed ? " sidebar-collapsed" : ""}${view.sidebarPreview ? " sidebar-preview" : ""}`} hidden={!view.signedIn}>
          <aside id="navigation-rail" class="navigation-rail" aria-label="Navigation" inert={mobileMergedHeader() && !view.sidebar}>
            <span class="rail-brand" aria-label="abr"><BrandMark /></span>
            <div id="workspace-tabs" class="workspace-tabs" role="tablist" aria-label="Workspace" aria-orientation={view.compact ? "horizontal" : "vertical"}>
              <For each={["sessions", "focus", "spaces", "machines", "connections"]}>{page =>
                <Button id={`${page}-tab`} class="workspace-tab button icon-button" role="tab" aria-label={page[0].toUpperCase() + page.slice(1)}
                  aria-expanded={isConversationPage(page) ? view.page === page && view.sidebarExpanded : page === "machines" && !view.compact ? view.page === page && (view.machinePinned || view.machinePreview) : undefined}
                  aria-selected={view.page === page} aria-controls={page === "focus" ? "sessions-page" : `${page}-page`} tabIndex={view.page === page || view.page === "settings" && page === "sessions" ? 0 : -1} data-page={page}>
                  <Icon name={page === "sessions" ? "messages" : page === "connections" ? "plug" : page} />
                </Button>
              }</For>
            </div>
            <div class="system-bar">
              <button type="button" id="connection-status" class={`connection-dot${view.connection.connected ? " connected" : view.connection.reconnecting ? " reconnecting" : ""}${view.connection.degraded ? " degraded" : ""}`}
                hidden={view.connection.connected && !view.connection.degraded} aria-description="Reconnect to the server"
                title={view.connection.degraded ? view.connection.reason : view.connection.label}
                aria-label={view.connection.degraded ? view.connection.reason : view.connection.label}><span class="connection-light" aria-hidden="true" /></button>
              <Button id="workspace-menu-toggle" class="button icon-button" aria-label="Settings" aria-pressed={view.page === "settings"} aria-controls="settings-page"><Icon name="settings" /></Button>
            </div>
          </aside>
          <div id="sidebar-backdrop" aria-hidden="true" />
          <InventorySidebar id="session-panel" class={`session-panel${view.sidebar ? " is-open" : ""}`} aria-label={view.page === "focus" ? "Task browser" : "Session browser"} tabIndex="-1"
            hidden={!isConversationPage(view.page)} loading={view.page === "sessions" && Boolean(view.refreshing)}>
            <InventoryToolbar searchId="session-search" label="Search sessions" icon={<Icon name="search" />} hidden={view.page !== "sessions"}>
              <Button id="filter-toggle" class="button icon-button" aria-label={view.registry.activeFilters ? `Filter sessions (${view.registry.activeFilters} active)` : "Filter sessions"}
                aria-expanded={view.filtersOpen} aria-haspopup="dialog" aria-controls="registry-options" data-active={Boolean(view.registry.activeFilters) || view.registry.sort === "updated"}><Icon name="filter-lines" /></Button>
              <Button id="session-add" class="button icon-button" aria-label="New session"
                onClick={openNewSessionDialog}><Icon name="plus" /></Button>
              <Button id="session-pin" class="button icon-button pin-button" hidden={view.compact}
                aria-label={view.sidebarCollapsed ? "Pin sessions" : "Unpin sessions"}
                aria-pressed={!view.sidebarCollapsed} onClick={() => actions.toggleSessionPin()}><Icon name="pin" /></Button>
            </InventoryToolbar>
            <div id="session-browser" class="session-browser" hidden={view.page !== "sessions"}>
              <SessionFilters onChange={callbacks.setSessionFilter} />
              <div id="active-filters" class="active-filters" role="group" aria-label="Active session filters" hidden={!view.registry.activeFilters}>
                <For each={["status", "starred", "age", "machine", "tag"]}>{name =>
                  <div id={`${name}-scope`} class={`filter-scope ${name}-scope`} hidden={!view.registry.scopes[name]} title={name === "machine" ? view.registry.machineId : undefined}>
                    <Button id={`clear-${name}-filter`} class="button active-filter-chip" aria-label={`Clear ${name} filter`}>
                      <Show when={name === "status"}><Icon name={view.registry.status === "attention" ? "notifications" : view.registry.status} /></Show>
                      <Show when={name === "starred"}><Icon name="star" /></Show>
                      <span id={`${name}-scope-label`}>{view.registry.scopes[name]}</span><Icon name="close" />
                    </Button>
                  </div>
                }</For>
              </div>
              <div class="registry-scroll" ref={sessionViewport}>
                <div id="session-list" class="session-list" aria-label="Available sessions">
                  <SessionList viewport={sessionViewport} actions={callbacks} selectCreation={id => actions.sessionCreations.select(id)} />
                </div>
                <EmptyState id="no-sessions" hidden={view.registry.matches > 0 || view.creations.length > 0} loading={view.page === "sessions" && Boolean(view.refreshing)}
                  role="status" title="No sessions found" />
                <Button id="more-sessions" class="button secondary load-sessions" hidden={view.registry.sessions.length >= view.registry.matches}>Show more sessions</Button>
              </div>
              <div id="registry-footer" class="registry-footer" hidden={!view.registry.matches || view.registry.sessions.length === view.registry.total && view.registry.matches === view.registry.total}>
                <span id="session-matches">{view.registry.sessions.length} of {view.registry.matches} sessions</span>
              </div>
            </div>
            <FocusSidebar actions={() => actions} hidden={view.page !== "focus"} />
            <div id="sidebar-resize" class="sidebar-resize pane-resize" role="separator" aria-label="Resize sidebar" aria-orientation="vertical" aria-controls="session-panel" aria-valuemin="220" aria-valuemax="480" aria-valuenow="268" tabIndex="0" />
          </InventorySidebar>
          <div id="workspace-pages" class="workspace-pages">
          <SettingsPage actions={() => actions} />
          <ConnectionsPage actions={() => actions} />
          <section id="sessions-page" class="session-page" data-focus-task={showingFocusTask() || undefined} role="tabpanel" aria-labelledby={view.page === "focus" ? "focus-tab" : "sessions-tab"} hidden={!isConversationPage(view.page)}>
          <FocusWorkspaceBar actions={() => actions} hidden={!showingFocusTask()} />
          <FocusAllOverview actions={() => actions} hidden={!showingFocusAllOverview()} />
          <FocusDetailPanel actions={() => actions} hidden={!showingFocusTaskOverview()} />
          <section id="workspace" class="workspace" aria-label="Session workspace" hidden={showingFocusOverview()}>
            <Show when={!view.selected}><Notice id="action-error" class="notice danger" alert /></Show>
            <div id="choose-session" class="empty-workspace" hidden={view.selected || Boolean(view.activeCreation)}>
              <Show when={view.compact || view.sidebarCollapsed} fallback={<p>{view.page === "focus" ? "Select a task or session from the sidebar." : "Select a session from the sidebar."}</p>}>
                <Button class="button text-button" onClick={() => actions.showSessions()}>{view.page === "focus" ? "Browse tasks" : "Browse sessions"}</Button>
              </Show>
            </div>
            <div id="selected-workspace" class="selected-workspace" hidden={!view.selected && !view.activeCreation} data-creating={view.activeCreation ? true : undefined}>
              <div class="operation-grid" data-session-panel={Boolean(view.sessionPanel)} data-single-panel={sessionToolsView.singlePanel} data-panel-side={view.sessionPanelSide}><div id="conversation-column" class="conversation-column"
                data-narrow={sessionToolsView.narrowConversation || undefined} inert={sessionToolsView.collapsedConversation}>
                <section class="history-panel" data-has-history="false" aria-labelledby="history-heading">
                  <div class="panel-header conversation-heading">
                    <Button id="conversation-nav-toggle" class="button icon-button mobile-nav-toggle" hidden={!mobileMergedHeader()}
                      aria-label={view.page === "focus" ? "Browse tasks" : "Browse sessions"} aria-expanded={view.sidebar} aria-controls="session-panel"
                      onClick={() => actions.showSessions()}><Icon name="menu" /></Button>
                    <div class="conversation-identity">
                      <h1 title={sessionToolsView.singlePanel || view.activeCreation ? undefined : view.target.path}><Show when={sessionToolsView.singlePanel && !view.activeCreation} fallback={view.activeCreation ? "New session" : view.target.title}>
                        <SessionPanelChoice actions={() => actions} id="message-panel-choice" />
                      </Show></h1>
                      <span class="conversation-status" title={statusText()}>
                        <Show when={sessionToolsView.singlePanel || showStatus()}>
                          <span class="session-indicator" data-state={statusState()} aria-hidden="true" />
                        </Show>
                        <span role="status" aria-label="Session status" classList={{ "visually-hidden": !showStatus() }}>{statusText()}</span>
                      </span>
                    </div>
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
                    <Button id="session-actions-toggle" class="button icon-button" aria-label="Session actions" title="Session actions" aria-haspopup="menu" aria-expanded="false" hidden={!view.selected} onClick={event => actions.showSelectedMenu(event.currentTarget)}><Icon name="ellipsis" /></Button>
                  </div>
                  <h2 id="history-heading" class="visually-hidden">Session timeline</h2>
                  <section id="history-state" class="history-state" aria-label="Conversation status">
                    <div class="history-first-message" role="status"><Icon name="messages" /><p>Send a message to start</p></div>
                    <Notice id="session-notice" class="history-session-status" />
                    <div id="history-source-notice" class="history-source-notice" role="status" hidden>
                      <p id="history-source-message" />
                      <Button id="history-source-retry" class="button secondary">Reload</Button>
                    </div>
                  </section>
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
                  <Show when={view.selected}><Notice id="action-error" class="notice danger" alert /></Show>
                  <p id="input-help" class="field-help" role="status" hidden />
                  <Notice id="draft-notice" /><Notice id="composer-target" />
                  <Notice id="command-feedback" class="field-help command-feedback" />
                  <p id="character-count" class="field-help" hidden={!view.controls.showCharacters}>{view.controls.charactersLeft} characters left</p>
                </aside>
                <form id="message-form" class="composer" data-can-send={Boolean(view.controls.canSend)} aria-busy={Boolean(view.controls.sending)} aria-label={view.selected ? `Message ${view.target.title}` : undefined}
                  onKeyDown={event => {
                    if (!event.defaultPrevented && event.key === "Escape" && view.composerPanel) {
                      event.preventDefault(); event.stopPropagation(); actions.closeComposerPanel();
                    }
                  }}>
                  <div id="composer-resize" class="composer-resize" role="separator" aria-label="Resize message input"
                    aria-orientation="horizontal" aria-controls="message" aria-valuemin="44" aria-valuemax="420" aria-valuenow="44" tabIndex={0} />
                  <label for="message" class="visually-hidden">Instruction</label>
                  <div class="compose-row"><textarea id="message" rows="1" maxLength="65536" placeholder="Message Copilot..." enterkeyhint="send" hidden={imageView.items.length > 0}
                    readOnly={!view.activeCreation && view.controls.readOnly} onPaste={event => actions.images.paste(event)}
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
                    <CameraCapture actions={() => actions.images} visible={view.compact && !view.activeCreation} />
                    <Button id="input-mode" class="button icon-button queue-control" aria-label="Queue next prompt" title="Queue next prompt" aria-pressed="false" aria-describedby="input-help"
                      aria-description="When selected, queue the next prompt. Otherwise send immediately.">
                      <Icon name="queue" />
                    </Button>
                    <Button id="input-mode-reset" class="button text-button compact" hidden>Reset mode</Button>
                    <ComposerMetadata actions={() => actions} />
                    <SessionToolsToggle actions={() => actions} />
                    </div>
                    <div class="composer-actions">
                      <Button id="interrupt" class="button icon-button stop-button" aria-label="Interrupt session" hidden={!view.controls.interrupt || !view.controls.running} disabled={!view.controls.ready}><Icon name="stop" /></Button>
                      <Show when={!view.compact || view.controls.canSend}>
                        <Button id="send" class="button icon-button send-button" type="submit" aria-label="Send message" disabled={!view.controls.canSend}><Icon name="arrow-up" /></Button>
                      </Show>
                    </div>
                  </div>
                </form>
              </div><SessionToolsPanel actions={() => actions} /></div>
            </div>
          </section>
        </section>
        <MachinesPage actions={callbacks} />
        <SpacesPage actions={() => actions} />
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
