import { For, Show, createEffect, createMemo, createSignal, on, onCleanup, type JSX } from "solid-js";
import { Dynamic } from "solid-js/web";
import { textHint } from "../../shared/text-hint.ts";
import { DropdownMenu } from "@kobalte/core/dropdown-menu";
import { createStore, reconcile } from "solid-js/store";
import { Button, EmptyState, Icon } from "../../components/index.ts";
import { InventorySidebar, InventoryToolbar } from "../../components/inventory.tsx";
import { PaneResize } from "../../components/pane-resize.tsx";
import { view } from "../../app/state.ts";
import type { ApplicationActions } from "../../app/contracts.ts";
import { sessionToolsView, inspectionForPanel } from "./controller.ts";
import { formatDuration } from "../../shared/format.ts";
import { AgentsPanel } from "./agents-panel.tsx";
import { TaskDetails, type BackgroundTask } from "./task-details.tsx";
import { SessionFiles } from "./files.tsx";
import { subagentSnapshot } from "./subagent-store.ts";
import { TodoGraphList, TodoStatusIcon } from "./todos.tsx";
import "./panel.css";
import { stabilizeMenuPointer } from "../../shared/menu-pointer.ts";
import { startPanelDrag } from "../../shared/panel-drag.ts";

const panels = [{ id: "", label: "Messages", icon: "messages" }, { id: "files", label: "Files", icon: "folder" }, { id: "todos", label: "Plan", icon: "check" }, { id: "schedules", label: "Scheduled", icon: "clock" },
  { id: "tasks", label: "Background", icon: "terminal" }, { id: "agents", label: "Agents", icon: "agents" },
  { id: "mcp", label: "MCP", icon: "plug" }, { id: "lsp", label: "LSP", icon: "code" },
  { id: "memory", label: "Memory", icon: "memory" }, { id: "skills", label: "Skills", icon: "skills" }] as const;
const time = (value?: string) => value && Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString() : "";
const panelTitle = () => view.sessionPanel ? panels.find(panel => panel.id === view.sessionPanel)?.label ?? "" : view.target.title ?? "Messages";
function hasObservedAgents() {
  const snapshot = subagentSnapshot();
  if (!snapshot?.agents.length) return false;
  const sessionId = sessionToolsView.binding.split("\0")[0];
  return !sessionId || snapshot.sessionId === sessionId;
}
export function SessionToolsToggle(props: { actions: () => ApplicationActions }) {
  return <Button id="session-tools-toggle" class="button icon-button session-tools-button" aria-label="Session tools" title="Session tools"
    hidden={sessionToolsView.singlePanel} disabled={!view.selected} data-active={Boolean(view.sessionPanel)} aria-expanded={Boolean(view.sessionPanel)}
    aria-controls="session-tools-panel" onClick={() => {
      props.actions().closeComposerPanel();
      props.actions().sessionTools.togglePanel();
    }}><Icon name="ellipsis" /></Button>;
}
export function SessionPanelHeading(props: {
  actions: () => ApplicationActions;
  kind: "conversation" | "tools";
  label?: string;
  path?: string;
  showPicker?: boolean;
  children: JSX.Element;
  trailing?: JSX.Element;
}) {
  const conversation = props.kind === "conversation";
  return <div class="session-panel-identity" classList={{ "conversation-identity": conversation }}>
    <Dynamic component={conversation ? "h1" : "h2"} class="session-panel-title" title={props.path} aria-label={props.label}
      ref={element => { if (!conversation) textHint(element); }}>{props.children}</Dynamic>
    <Show when={props.showPicker !== false}>
      <SessionPanelChoice actions={props.actions} id={conversation ? "message-panel-choice" : "session-tools-choice"} />
    </Show>
    {props.trailing}
  </div>;
}
function SessionPanelChoice(props: { actions: () => ApplicationActions; id: string }) {
  return <DropdownMenu placement="bottom-start" gutter={10} modal={false}>
    <DropdownMenu.Trigger id={props.id} class="session-panel-choice" aria-label="Choose session panel">
      <Icon name="chevron" />
    </DropdownMenu.Trigger>
    <DropdownMenu.Portal><DropdownMenu.Content ref={stabilizeMenuPointer} class="context-menu session-panel-menu" aria-label="Session panels"
      onEscapeKeyDown={event => event.stopPropagation()} onCloseAutoFocus={event => {
      event.preventDefault();
      const focused = document.activeElement;
      if (view.contextOpen || (focused instanceof HTMLElement && focused !== document.body && !focused.closest(".context-menu[data-closed]"))) return;
      document.getElementById(view.sessionPanel ? "session-tools-choice" : "message-panel-choice")?.focus({ preventScroll: true });
    }}>
      <For each={panels.filter(panel => panel.id
        ? panel.id === "files"
          || (panel.id === "agents" && (sessionToolsView.available.includes("tasks") || hasObservedAgents() || view.sessionPanel === "agents"))
          || sessionToolsView.available.some(kind => kind === inspectionForPanel(panel.id))
        : sessionToolsView.singlePanel)}>{panel =>
        <DropdownMenu.Item class="context-item" onSelect={() => {
          props.actions().closeComposerPanel();
          props.actions().sessionTools.setPanel(panel.id);
        }}><Icon name={panel.icon} />{panel.label}</DropdownMenu.Item>
      }</For>
    </DropdownMenu.Content></DropdownMenu.Portal>
  </DropdownMenu>;
}
interface Row { id: string; title: string; status: string; subtitle: string; description?: string | undefined; task?: BackgroundTask }
function progress(status: string) {
  const value = status.toLowerCase().replaceAll(/[\s-]+/g, "_");
  if (["done", "completed", "complete", "succeeded", "success", "connected", "enabled", "configured"].includes(value)) return "completed";
  if (["running", "in_progress", "connecting", "loading", "starting"].includes(value)) return "running";
  if (["failed", "error", "blocked", "needs_auth"].includes(value)) return "failed";
  return "pending";
}
export function SessionToolsPanel(props: { actions: () => ApplicationActions }) {
  const [dragging, setDragging] = createSignal(false);
  let cancelDrag: (() => void) | undefined;
  createEffect(on(() => [view.page, view.sessionPanel, sessionToolsView.binding, sessionToolsView.singlePanel] as const, () => {
    cancelDrag?.(); cancelDrag = undefined;
  }));
  onCleanup(() => cancelDrag?.());
  const [query, setQuery] = createSignal("");
  const [searchOpen, setSearchOpen] = createSignal(false);
  const kind = () => inspectionForPanel(view.sessionPanel);
  const slot = () => { const selected = kind(); return selected ? sessionToolsView.slots[selected] : undefined; };
  const available = () => { const selected = kind(); return selected !== "" && sessionToolsView.available.includes(selected); };
  const agentDetailOpen = () => view.sessionPanel === "agents" && Boolean(sessionToolsView.selectedAgent);
  const refreshing = () => Boolean(slot()?.loading || (agentDetailOpen() && props.actions().sessionTools.subagentHistory.state().loading));
  const panelLoading = () => {
    if (agentDetailOpen()) return props.actions().sessionTools.subagentHistory.state().loading;
    if (view.sessionPanel === "memory" || view.sessionPanel === "files" || !sessionToolsView.online || !available()) return false;
    const current = slot();
    if (!current) return false;
    if (current.refreshing) return true;
    if (view.sessionPanel === "agents" && hasObservedAgents()) return false;
    return !current.data && current.loading;
  };
  const status = () => {
    if (view.sessionPanel === "memory" || view.sessionPanel === "files") return "";
    if (view.sessionPanel === "agents" && hasObservedAgents()) return "";
    return !sessionToolsView.online ? "Offline" : !available() ? "Unavailable" : slot()?.error || "";
  };
  const notice = () => { const data = slot()?.data; return data?.kind === "lsp" ? data.notice : undefined; };
  createEffect(() => { view.sessionPanel; sessionToolsView.binding; setQuery(""); setSearchOpen(false); });
  function toggleSearch() {
    const open = !searchOpen();
    setSearchOpen(open);
    if (!open) setQuery("");
    queueMicrotask(() => document.getElementById(open ? "session-tools-search" : "session-tools-search-toggle")?.focus({ preventScroll: true }));
  }
  const todoRows = createMemo(() => {
    const data = slot()?.data;
    return data?.kind === "todos" ? data.rows : null;
  });
  const rows = createMemo<Row[]>(() => {
    const data = slot()?.data;
    if (!data || data.kind === "todos") return [];
    if (data.kind === "schedules") return data.rows.map(row => ({
      id: `schedule:${row.id}`, title: row.displayPrompt || `Schedule #${row.id}`, status: "scheduled", description: row.prompt,
      subtitle: [row.selfPaced ? "Self-paced" : row.cron ? `${row.cron}${row.tz ? ` · ${row.tz}` : ""}` :
        row.recurring && row.intervalMs !== undefined ? `Every ${formatDuration(row.intervalMs)}` : "Once",
      time(row.nextRunAt) ? `Next: ${time(row.nextRunAt)}` : ""].filter(Boolean).join(" · "),
    }));
    if (data.kind === "tasks") return data.rows.filter(row => view.sessionPanel !== "agents" || row.type === "agent").map(row => ({
      id: JSON.stringify([sessionToolsView.binding, row.type, row.id, row.startedAt]), task: row,
      title: row.displayName || (row.type === "agent" ? row.agentType || "Agent" : row.description || "Task"),
      status: row.status, subtitle: row.resolvedModel ?? (row.model ? `Requested: ${row.model}` : row.type),
      description: [row.description, row.agentType, row.startedAt ? `Started: ${time(row.startedAt)}` : "",
        row.completedAt ? `Finished: ${time(row.completedAt)}` : "", `ID: ${row.id}`].filter(Boolean).join("\n"),
    }));
    if (data.kind === "mcp") return data.rows.map(row => ({
      id: `mcp:${row.id}`, title: row.displayName || row.name, status: row.enabled ? row.status : "disabled",
      subtitle: [row.source, row.sourcePlugin].filter(Boolean).join(" · "),
      description: [`Server: ${row.name}`, `State: ${row.enabled ? row.status.replaceAll("_", " ") : "Disabled"}`,
        row.toolsLoaded === undefined ? "" : `Tools: ${row.toolsLoaded ? "Loaded" : "Not loaded"}`, row.error ?? ""].filter(Boolean).join("\n"),
    }));
    if (data.kind === "lsp") return data.rows.map(row => ({
      id: `lsp:${row.id}`, title: row.name, status: row.enabled ? "configured" : "disabled",
      subtitle: row.languages.join(", ") || row.extensions.join(", "),
      description: [`Configuration: ${row.enabled ? "Enabled" : "Disabled"}`, row.sourcePlugin ? `Plugin: ${row.sourcePlugin}` : "",
        row.extensions.length ? `Extensions: ${row.extensions.join(", ")}` : "",
        "Configuration only; this view does not start or probe language servers."].filter(Boolean).join("\n"),
    }));
    if (data.kind === "skills") return data.rows.map(row => ({
      id: `skill:${row.id}`, title: row.name, status: row.enabled ? "enabled" : "disabled",
      subtitle: [row.source, row.pluginName].filter(Boolean).join(" · "),
      description: [row.description, row.userInvocable && row.commandName ? `/${row.commandName}` : "",
        `Availability: ${row.enabled ? "Enabled" : "Disabled"}`].filter(Boolean).join("\n"),
    }));
    return [];
  });
  const [stableRows, setRows] = createStore<Row[]>([]);
  createEffect(() => setRows(reconcile(rows(), { key: "id" })));
  const matches = createMemo(() => {
    const search = query().trim().toLowerCase();
    return stableRows.filter(row => !search || `${row.title} ${row.status} ${row.description ?? ""}`.toLowerCase().includes(search));
  });
  return <Show when={view.sessionPanel}>
    <InventorySidebar id="session-tools-panel" class="session-tools-panel" aria-label={panelTitle()} tabIndex={-1} data-dragging={dragging() || undefined}
      loading={panelLoading()} loadingLabel={`Loading ${panelTitle()}`}
      onKeyDown={event => { if (!event.defaultPrevented && event.key === "Escape") {
        if (!searchOpen() && !agentDetailOpen()) return;
        if (document.querySelector(".subagent-details-popover") || (event.target instanceof Element
          && event.target.closest('[aria-haspopup="menu"][aria-expanded="true"]'))) return;
        event.preventDefault(); event.stopPropagation();
        if (!agentDetailOpen()) toggleSearch();
        else {
          props.actions().sessionTools.selectAgent(null);
          queueMicrotask(() => {
            const panel = document.getElementById("session-tools-panel");
            if (panel && !panel.contains(document.activeElement)) panel.focus({ preventScroll: true });
          });
        }
      } }}>
      <header class="panel-header session-tools-heading" role="group" aria-label="Session panel header" tabIndex={sessionToolsView.singlePanel ? undefined : 0}
        aria-description="Drag the header left or right, or focus it and use the arrow keys to position this panel."
        onPointerDown={event => {
          if (sessionToolsView.singlePanel || !(event.target instanceof Element)
            || event.target.closest("button,a,input,textarea,select,[contenteditable]")) return;
          const panel = event.currentTarget.closest<HTMLElement>("#session-tools-panel");
          if (!panel) return;
          cancelDrag?.();
          cancelDrag = startPanelDrag(event, panel, {
            side: () => view.sessionPanelSide, change: side => props.actions().sessionTools.setSide(side), dragging: setDragging,
          });
        }}
        onKeyDown={event => {
          if (event.target !== event.currentTarget || sessionToolsView.singlePanel
            || (event.key !== "ArrowLeft" && event.key !== "ArrowRight")) return;
          event.preventDefault(); props.actions().sessionTools.setSide(event.key === "ArrowLeft" ? "left" : "right");
        }}>
        <Button id="session-tools-nav-toggle" class="button icon-button mobile-nav-toggle" hidden={!view.compact || !sessionToolsView.singlePanel || view.page !== "sessions"}
          aria-label="Open sidebar" aria-expanded={view.sidebar} aria-controls="session-panel"
          onClick={() => props.actions().showSidebar()}><Icon name="sidebar" /></Button>
        <SessionPanelHeading actions={props.actions} kind="tools">{panelTitle()}</SessionPanelHeading>
        <div class="session-tools-actions">
          <Show when={view.compact && sessionToolsView.singlePanel && (!view.connection.connected || view.connection.degraded)}>
            <button type="button" class={`connection-dot header-connection-dot${view.connection.reconnecting ? " reconnecting" : ""}${view.connection.degraded ? " degraded" : ""}`}
              aria-description="Reconnect to the server"
              title={view.connection.degraded ? view.connection.reason : view.connection.label}
              aria-label={view.connection.degraded ? view.connection.reason : view.connection.label}><span class="connection-light" aria-hidden="true" /></button>
          </Show>
          <Button id="session-tools-search-toggle" class="button icon-button" aria-label="Search session tools" hidden={view.sessionPanel === "files" || view.sessionPanel === "memory" || agentDetailOpen()}
            aria-expanded={searchOpen()} aria-controls="session-tools-searchbar" data-active={searchOpen()} disabled={view.sessionPanel === "memory"} onClick={toggleSearch}><Icon name="search" /></Button>
          <Button class="button icon-button" aria-label="Refresh session tools" hidden={view.sessionPanel === "files"}
            disabled={refreshing() || (!agentDetailOpen() && (!available() || !sessionToolsView.online))}
            aria-busy={refreshing()}
            onClick={() => {
              if (agentDetailOpen()) props.actions().sessionTools.subagentHistory.retry();
              if (available() && sessionToolsView.online) props.actions().sessionTools.refresh();
            }}><Icon name="refresh" /></Button>
          <Button class="button icon-button" aria-label="Close session tools" hidden={sessionToolsView.singlePanel} onClick={() => props.actions().sessionTools.setPanel("")}><Icon name="close" /></Button>
        </div>
      </header>
      <Show when={status()}><p class="session-tools-status" role="status">{status()}</p></Show>
      <Show when={notice()}><p class="session-tools-status" role="alert">{notice()}</p></Show>
      <Show when={searchOpen() && !agentDetailOpen()}><div id="session-tools-searchbar">
        <InventoryToolbar searchId="session-tools-search" label={`Search ${panelTitle()}`} icon={<Icon name="search" />} value={query()}
          onInput={event => setQuery(event.currentTarget.value)} />
      </div></Show>
      <Show when={view.sessionPanel === "files" && sessionToolsView.binding} keyed>{binding =>
        <SessionFiles actions={props.actions} binding={binding} />
      }</Show>
      <Show when={view.sessionPanel === "agents"}>
        <AgentsPanel query={query()} actions={props.actions} />
      </Show>
      <div class="registry-scroll session-tools-list" hidden={view.sessionPanel === "files" || view.sessionPanel === "agents"}>
        <Show when={available()} fallback={<EmptyState message={view.sessionPanel === "memory"
          ? "This Copilot SDK does not expose memory entries yet."
          : "This session does not expose this panel. Update the CLI or reload the updated abr extension."} />}>
          <Show when={view.sessionPanel === "todos"} fallback={<>
            <For each={matches()}>{row => {
              const rowProgress = () => progress(row.status);
              const [expanded, setExpanded] = createSignal(false);
              return <details class="session-tool-row" data-tool-status={row.status} data-progress={rowProgress()} data-task-row={view.sessionPanel === "tasks" || undefined}
                onToggle={event => setExpanded(event.currentTarget.open)}>
                <summary><Show when={view.sessionPanel === "tasks"} fallback={<span class="session-tool-dot" role="img" aria-label={row.status.replaceAll("_", " ")} />}>
                    <TodoStatusIcon status={row.status} progress={rowProgress()} />
                  </Show>
                  <span class="session-tool-label"><strong ref={textHint}>{row.title}</strong><Show when={row.subtitle}><span ref={textHint}>{row.subtitle}</span></Show></span></summary>
                <Show when={expanded() && row.task}>{task => <TaskDetails task={task()} actions={props.actions} />}</Show>
                <Show when={row.description}><pre>{row.description}</pre></Show>
              </details>;
            }}</For>
            <Show when={slot()?.data && !matches().length}><EmptyState loading={panelLoading()} message={query().trim() ? "No matching items" :
              view.sessionPanel === "tasks" ? "No background tasks reported" : view.sessionPanel === "schedules" ? "No scheduled tasks reported" : `No ${panelTitle().toLowerCase()} reported`} /></Show>
          </>}>
            <Show when={todoRows()}>{items => <TodoGraphList rows={items()} query={query()} />}</Show>
          </Show>
        </Show>
      </div>
      <PaneResize label="Resize session tools" controls="session-tools-panel conversation-column" direction={view.sessionPanelSide === "left" ? "right" : "left"}
        width={sessionToolsView.width} min={220} max={sessionToolsView.maxWidth} preferred={view.sessionPanelWidth}
        disabled={sessionToolsView.singlePanel} change={value => props.actions().sessionTools.resize(value)} />
    </InventorySidebar>
  </Show>;
}
