import { For, Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import { DropdownMenu } from "@kobalte/core/dropdown-menu";
import { createStore, reconcile } from "solid-js/store";
import { Button, Icon } from "../../components/index.tsx";
import { InventorySidebar, InventoryToolbar } from "../../components/inventory.tsx";
import { view } from "../../app/state.ts";
import type { ApplicationActions } from "../../app/contracts.ts";
import { sessionToolsView, inspectionForPanel } from "./controller.ts";
import { formatDuration } from "../../shared/format.ts";
import { SessionFiles } from "./files.tsx";
import "./panel.css";

const panels = [{ id: "files", label: "Files", icon: "folder" }, { id: "todos", label: "TODO", icon: "check" }, { id: "schedules", label: "Scheduled tasks", icon: "clock" },
  { id: "tasks", label: "Tasks", icon: "terminal" }, { id: "agents", label: "Agents", icon: "agents" },
  { id: "mcp", label: "MCP", icon: "plug" }, { id: "lsp", label: "LSP", icon: "code" },
  { id: "memory", label: "Memory", icon: "memory" }, { id: "skills", label: "Skills", icon: "skills" }] as const;
const time = (value?: string) => value && Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString() : "";
export function SessionToolsToggle(props: { actions: () => ApplicationActions }) {
  return <Button id="session-tools-toggle" class="button composer-meta-control session-tools-button" aria-label="Session tools" title="Session tools"
    disabled={!view.selected} data-active={Boolean(view.sessionPanel)} aria-expanded={Boolean(view.sessionPanel)}
    aria-controls="session-tools-panel" onClick={() => {
      props.actions().closeComposerPanel();
      props.actions().sessionTools.togglePanel();
      if (view.sessionPanel && sessionToolsView.overlay) queueMicrotask(() => document.getElementById("session-tools-panel")?.focus({ preventScroll: true }));
    }}><Icon name="ellipsis" /></Button>;
}
interface Row { id: string; title: string; status: string; subtitle: string; description?: string | undefined }
function progress(status: string) {
  const value = status.toLowerCase().replaceAll(/[\s-]+/g, "_");
  if (["done", "completed", "complete", "succeeded", "success", "connected", "enabled", "configured"].includes(value)) return "completed";
  if (["running", "in_progress", "connecting", "loading", "starting"].includes(value)) return "running";
  if (["failed", "error", "blocked", "needs_auth"].includes(value)) return "failed";
  return "pending";
}
export function SessionToolsPanel(props: { actions: () => ApplicationActions }) {
  const [query, setQuery] = createSignal("");
  const [searchOpen, setSearchOpen] = createSignal(false);
  const kind = () => inspectionForPanel(view.sessionPanel);
  const slot = () => { const selected = kind(); return selected ? sessionToolsView.slots[selected] : undefined; };
  const title = () => panels.find(panel => panel.id === view.sessionPanel)?.label ?? "";
  const available = () => { const selected = kind(); return selected !== "" && sessionToolsView.available.includes(selected); };
  const status = () => view.sessionPanel === "memory" || view.sessionPanel === "files" ? "" : !sessionToolsView.online ? "Offline" : !available() ? "Unavailable"
    : slot()?.error || (!slot()?.data && slot()?.loading ? "Loading…" : "");
  const notice = () => { const data = slot()?.data; return data?.kind === "lsp" ? data.notice : undefined; };
  createEffect(() => { view.sessionPanel; sessionToolsView.binding; setQuery(""); setSearchOpen(false); });
  function toggleSearch() {
    const open = !searchOpen();
    setSearchOpen(open);
    if (!open) setQuery("");
    queueMicrotask(() => document.getElementById(open ? "session-tools-search" : "session-tools-search-toggle")?.focus({ preventScroll: true }));
  }
  createEffect(() => {
    const column = document.getElementById("conversation-column");
    if (column) column.inert = Boolean(view.sessionPanel && sessionToolsView.overlay);
  });
  function close() {
    props.actions().sessionTools.setPanel("");
    queueMicrotask(() => document.getElementById("session-tools-toggle")?.focus({ preventScroll: true }));
  }
  const rows = createMemo<Row[]>(() => {
    const data = slot()?.data;
    if (!data) return [];
    if (data.kind === "todos") return data.rows.map((row, index) => ({
      id: `todo:${row.id ?? `row-${index}`}`, title: row.title || row.id || "Untitled TODO", status: row.status ?? "unknown",
      subtitle: "", description: row.description,
    }));
    if (data.kind === "schedules") return data.rows.map(row => ({
      id: `schedule:${row.id}`, title: row.displayPrompt || `Schedule #${row.id}`, status: "scheduled", description: row.prompt,
      subtitle: [row.selfPaced ? "Self-paced" : row.cron ? `${row.cron}${row.tz ? ` · ${row.tz}` : ""}` :
        row.recurring && row.intervalMs !== undefined ? `Every ${formatDuration(row.intervalMs)}` : "Once",
      time(row.nextRunAt) ? `Next: ${time(row.nextRunAt)}` : ""].filter(Boolean).join(" · "),
    }));
    if (data.kind === "tasks") return data.rows.filter(row => view.sessionPanel !== "agents" || row.type === "agent").map(row => ({
      id: `task:${row.id}`, title: row.displayName || (row.type === "agent" ? row.agentType || "Agent" : row.description || "Task"),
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
  let drag: { id: number; x: number; width: number; previous: number | null } | undefined;
  let frame = 0, pendingWidth = 0;
  createEffect(() => {
    if (!view.sessionPanel) {
      cancelAnimationFrame(frame); frame = 0; drag = undefined;
      document.documentElement.classList.remove("session-tools-resizing");
    }
  });
  function finish(element: HTMLElement, cancelled: boolean) {
    if (!drag) return;
    const current = drag; drag = undefined;
    cancelAnimationFrame(frame); frame = 0;
    props.actions().sessionTools.resize(cancelled ? current.previous : pendingWidth);
    document.documentElement.classList.remove("session-tools-resizing");
    if (element.hasPointerCapture(current.id)) element.releasePointerCapture(current.id);
  }
  onCleanup(() => { cancelAnimationFrame(frame); document.documentElement.classList.remove("session-tools-resizing"); });
  return <Show when={view.sessionPanel}>
    <button class="session-tools-backdrop" aria-label="Close session tools backdrop" onClick={close} />
    <InventorySidebar id="session-tools-panel" class="session-tools-panel" aria-label={title()} tabIndex={-1}
      onKeyDown={event => { if (!event.defaultPrevented && event.key === "Escape" && !drag) {
        event.preventDefault(); event.stopPropagation();
        if (searchOpen()) toggleSearch(); else close();
      } }}>
      <header class="session-tools-heading"><h2><DropdownMenu placement="bottom-start">
        <DropdownMenu.Trigger class="button session-panel-choice" aria-label="Choose session panel" title={title()}><span>{title()}</span><Icon name="chevron" /></DropdownMenu.Trigger>
        <DropdownMenu.Portal><DropdownMenu.Content class="context-menu" aria-label="Session panels">
          <For each={panels}>{panel => <DropdownMenu.Item class="context-item" onSelect={() => props.actions().sessionTools.setPanel(panel.id)}>
            <Icon name={panel.icon} />{panel.label}
          </DropdownMenu.Item>}</For>
        </DropdownMenu.Content></DropdownMenu.Portal>
      </DropdownMenu></h2>
        <div class="session-tools-actions">
          <Button id="session-tools-search-toggle" class="button icon-button" aria-label="Search session tools" hidden={view.sessionPanel === "files"}
            aria-expanded={searchOpen()} aria-controls="session-tools-searchbar" data-active={searchOpen()} disabled={view.sessionPanel === "memory"} onClick={toggleSearch}><Icon name="search" /></Button>
          <Button class="button icon-button" aria-label="Refresh session tools" hidden={view.sessionPanel === "files"} disabled={!available() || !sessionToolsView.online || slot()?.loading}
            onClick={() => props.actions().sessionTools.refresh()}><Icon name="refresh" /></Button>
          <Button class="button icon-button" aria-label="Close session tools" onClick={close}><Icon name="close" /></Button>
        </div>
      </header>
      <Show when={status()}><p class="session-tools-status" role="status">{status()}</p></Show>
      <Show when={notice()}><p class="session-tools-status" role="alert">{notice()}</p></Show>
      <Show when={searchOpen()}><div id="session-tools-searchbar">
        <InventoryToolbar searchId="session-tools-search" label={`Search ${title()}`} icon={<Icon name="search" />} value={query()}
          onInput={event => setQuery(event.currentTarget.value)} />
      </div></Show>
      <Show when={view.sessionPanel === "files" && sessionToolsView.binding} keyed>{binding =>
        <SessionFiles actions={props.actions} binding={binding} />
      }</Show>
      <div class="registry-scroll session-tools-list" hidden={view.sessionPanel === "files"}>
        <Show when={available()} fallback={<p class="empty-copy">{view.sessionPanel === "memory"
          ? "This Copilot SDK does not expose memory entries yet."
          : "This session does not expose this panel. Update the CLI or reload the updated abr extension."}</p>}>
          <For each={matches()}>{row => <details class="session-tool-row" data-tool-status={row.status} data-progress={progress(row.status)}>
            <summary><span class="session-tool-dot" role="img" aria-label={row.status.replaceAll("_", " ")} />
              <span class="session-tool-label"><strong title={row.title}>{row.title}</strong><Show when={row.subtitle}><span title={row.subtitle}>{row.subtitle}</span></Show></span></summary>
            <Show when={row.description}><pre>{row.description}</pre></Show>
          </details>}</For>
          <Show when={slot()?.data && !matches().length}><p class="empty-copy">{query().trim() ? "No matching items" : `No ${title().toLowerCase()} reported`}</p></Show>
        </Show>
      </div>
      <div class="session-tools-resize" role="separator" aria-label="Resize session tools" aria-orientation="vertical"
        aria-controls="session-tools-panel conversation-column" aria-valuemin={220} aria-valuemax={sessionToolsView.maxWidth}
        aria-valuenow={sessionToolsView.width} tabIndex={0}
        onPointerDown={event => {
          if (!event.isPrimary || event.button !== 0) return;
          event.preventDefault();
          drag = { id: event.pointerId, x: event.clientX, width: sessionToolsView.width, previous: view.sessionPanelWidth };
          pendingWidth = drag.width;
          event.currentTarget.setPointerCapture(event.pointerId);
          document.documentElement.classList.add("session-tools-resizing");
        }}
        onPointerMove={event => {
          if (!drag || drag.id !== event.pointerId) return;
          pendingWidth = drag.width + drag.x - event.clientX;
          if (!frame) frame = requestAnimationFrame(() => { frame = 0; props.actions().sessionTools.resize(pendingWidth); });
        }}
        onPointerUp={event => finish(event.currentTarget, false)} onPointerCancel={event => finish(event.currentTarget, true)}
        onLostPointerCapture={event => finish(event.currentTarget, true)}
        onDblClick={() => props.actions().sessionTools.resize(null)}
        onKeyDown={event => {
          const step = event.shiftKey ? 50 : 10;
          if (event.key === "Escape" && drag) finish(event.currentTarget, true);
          else if (event.key === "ArrowLeft") props.actions().sessionTools.resize(sessionToolsView.width + step);
          else if (event.key === "ArrowRight") props.actions().sessionTools.resize(sessionToolsView.width - step);
          else if (event.key === "Home") props.actions().sessionTools.resize(220);
          else if (event.key === "End") props.actions().sessionTools.resize(sessionToolsView.maxWidth);
          else if (event.key === "Enter") props.actions().sessionTools.resize(null);
          else return;
          event.preventDefault();
        }} />
    </InventorySidebar>
  </Show>;
}
