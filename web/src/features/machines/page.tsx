import { For, Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import { textHint } from "../../shared/text-hint.ts";
import type { ApplicationActions } from "../../app/contracts.ts";
import { DropdownMenu } from "@kobalte/core/dropdown-menu";
import { stabilizeMenuPointer } from "../../shared/menu-pointer.ts";
import { nextTabIndex } from "../../shared/tab-navigation.ts";
import { Button, EmptyState, Icon, Modal } from "../../components/index.ts";
import { ActiveFilterChips, RemovableChip } from "../../components/chips.tsx";
import { InventoryToolbar, inventoryScrollEdges } from "../../components/inventory.tsx";
import { FilterMenu } from "../../components/filter-menu.tsx";
import { view, setView, openDialog, closeDialog, visibleWorkspacePage } from "../../app/state.ts";
import { commandId } from "../../shared/command-id.ts";
import type { WorkspaceReply } from "../../../../src/protocol/machine-workspace-protocol.ts";
import { MachineList } from "./list.tsx";
import { MachineOverview, OpenTerminals } from "./overview.tsx";
import { MachineFiles } from "./files.tsx";
import { MachineTerminal } from "./terminal.tsx";
import { MachineBrowserPage } from "../browser/local-browser.tsx";
import { SessionLaunchSettingsPanel } from "../sessions/launch-settings.tsx";
import { BoundedCache, estimatedBytes } from "../timeline/state.ts";
import { machineError, machineTabLabel, type MachineActions, type MachineSettings, type MachineTab } from "./types.ts";

type Info = Extract<WorkspaceReply, { operation: "info" }>;
const defaults: MachineSettings = { directory: "", fontSize: 14, showHidden: true };
const tabLimitMessage = "Close an existing tab before opening another.";
const machineStates = [{ value: "all", label: "All states" }, { value: "online", label: "Online" }, { value: "offline", label: "Offline" }];
export function MachineBrowser(props: { actions: () => ApplicationActions }) {
  const dismiss = () => setView("machine", "filtersOpen", false);
  function setStatus(status: string) {
    props.actions().setMachineStatus(status);
    dismiss();
  }
  function changeStatus(status: string) {
    setStatus(status);
    document.getElementById("machine-filter-toggle")?.focus({ preventScroll: true });
  }
  createEffect(() => {
    if (!view.signedIn || !view.sidebarExpanded || !view.sidebarGroups.machines) dismiss();
  });
  function select(id: string) {
    setView("selectedMachine", id);
    props.actions().openWorkspace("machines");
  }
  return <div id="machine-panel" class="machine-browser">
    <InventoryToolbar searchId="machine-search" label="Search machines by name or ID" icon={<Icon name="search" />}>
      <Button id="machine-filter-toggle" class="button icon-button" aria-label="Filter machines" aria-expanded={view.machine.filtersOpen}
        aria-haspopup="dialog" aria-controls="machine-options" data-active={view.machine.status !== "all"}
        onClick={() => setView("machine", "filtersOpen", open => !open)}><Icon name="filter-lines" /></Button>
    </InventoryToolbar>
    <FilterMenu id="machine-options" triggerId="machine-filter-toggle" label="Machine filters"
      open={view.machine.filtersOpen} dismiss={dismiss} filtered={view.machine.status !== "all"} reset={() => changeStatus("all")}
      fields={[{ id: "machine-status-filter", name: "Status", label: "Machine status", icon: "filter-status",
        value: view.machine.status, options: machineStates, change: changeStatus, keywords: machineStates.map(item => item.label) }]} />
    <Show when={view.machine.status !== "all"}>
      <ActiveFilterChips label="Active machine filters">
        <RemovableChip variant="filter" label="Clear machine status filter" returnFocusId="machine-filter-toggle" onRemove={() => setStatus("all")}>
          <span>{machineStates.find(item => item.value === view.machine.status)?.label}</span>
        </RemovableChip>
      </ActiveFilterChips>
    </Show>
    <div id="machine-tree-scroll" class="registry-scroll machine-tree-scroll" ref={inventoryScrollEdges}>
      <MachineList selected={view.page === "machines" ? view.selectedMachine : null} select={select} />
      <EmptyState hidden={view.machine.matches > 0} loading={Boolean(view.refreshing)}
        messageId="no-machines" message={view.machine.total ? "No machines match these filters." : "No machines recorded. Connect an erga daemon to this server."}
        actions={<Button id="clear-machine-search" class="button secondary" hidden={view.machine.matches > 0 || !view.machine.filtered}>Clear machine filters</Button>} />
      <Button id="more-machines" class="button load-sessions" hidden={view.machine.rows.length >= view.machine.matches}>Show more machines</Button>
    </div>
  </div>;
}

export function MachinesPage(props: { actions: MachineActions }) {
  const selected = () => view.selectedMachine;
  const [tabs, setTabs] = createSignal<MachineTab[]>([]);
  const [addresses, setAddresses] = createSignal(new Map<string, string>());
  function tabLabel(tab: MachineTab) {
    const href = addresses().get(tab.id);
    if (!href || !tabs().some(item => item !== tab && item.machineId === tab.machineId && item.kind === "browser")) {
      return machineTabLabel(tab.kind);
    }
    return new URL(href).host;
  }
  const [activeTabs, setActiveTabs] = createSignal(new Map<string, string>());
  const [settings, setSettings] = createSignal(new Map<string, MachineSettings>());
  const [info, setInfo] = createSignal<{ id: string; data: Info }>();
  const summaries = new BoundedCache<string, Info>(24, { maxWeight: 512 * 1024, weigh: estimatedBytes });
  const [error, setError] = createSignal("");
  const [loading, setLoading] = createSignal(false);
  const [newTabOpen, setNewTabOpen] = createSignal(false);
  const [closing, setClosing] = createSignal<{ machineId: string; id: string; label: string }>();
  const [closingBusy, setClosingBusy] = createSignal(false);
  const [closingError, setClosingError] = createSignal("");
  let version = 0, infoController: AbortController | undefined;
  const machine = createMemo(() => view.machine.all.find(item => item.id === selected()));
  const onlineId = createMemo(() => view.signedIn && view.page === "machines" && machine()?.connected ? selected() : undefined);
  const details = createMemo(() => info()?.id === selected() ? info()?.data : undefined);
  const summary = createMemo(() => details() ?? (view.signedIn && selected() ? summaries.get(selected()!) : undefined));
  const currentTab = () => activeTabs().get(selected() ?? "") ?? "overview";
  const machineSettings = (id: string) => settings().get(id) ?? defaults;
  const fontSize = () => machineSettings(selected()!).fontSize;
  function revealTab(machineId: string, focus = false) {
    queueMicrotask(() => {
      if (view.page !== "machines" || selected() !== machineId) return;
      const tab = document.querySelector<HTMLElement>('.machine-tabs [aria-selected="true"]');
      if (!tab) return;
      if (focus) tab.focus({ preventScroll: true });
      (tab.closest(".machine-tab-item") ?? tab).scrollIntoView({ block: "nearest", inline: "nearest" });
    });
  }
  function selectTab(id: string) {
    const machineId = selected();
    if (!machineId) return;
    setActiveTabs(previous => new Map(previous).set(machineId, id));
    revealTab(machineId);
  }
  createEffect(() => {
    const id = selected();
    if (id && view.page === "machines") revealTab(id);
  });
  function updateSettings(update: Partial<MachineSettings>) {
    const id = selected();
    if (!id) return;
    setSettings(previous => new Map(previous).set(id, { ...machineSettings(id), ...update }));
  }
  async function loadInfo(id: string) {
    const requestVersion = ++version;
    infoController?.abort(); infoController = new AbortController();
    setError(""); setLoading(true);
    try {
      const reply = await props.actions.machineRequest(id, { operation: "info" }, infoController.signal);
      if (requestVersion === version && reply.operation === "info") {
        // Only live info can supply terminal actions and new tab paths.
        summaries.set(id, { ...reply, terminals: [] });
        setInfo({ id, data: reply });
      }
    } catch (failure) { if (requestVersion === version && !infoController.signal.aborted) setError(machineError(failure)); }
    finally { if (requestVersion === version) setLoading(false); }
  }
  function addTab(kind: MachineTab["kind"], href?: string) {
    const id = selected();
    if (!id || !machine()?.connected || !details()) return;
    const existing = href && tabs().find(item => item.machineId === id && addresses().get(item.id) === href);
    if (existing) { selectTab(existing.id); return; }
    if (tabs().length >= 12 || tabs().filter(tab => tab.machineId === id).length >= 8) { setError(tabLimitMessage); return; }
    const tab: MachineTab = { id: commandId(), machineId: id, kind,
      path: kind === "browser" ? href ?? "" : machineSettings(id).directory.trim() || details()?.root, homePath: details()?.root };
    setTabs(previous => [...previous, tab]); selectTab(tab.id);
  }
  function closeTab(tab: MachineTab) {
    if (tab.kind === "terminal") { requestTerminalClose(tab.machineId, tab.id); return; }
    if (tab.kind === "browser") setAddresses(previous => { const next = new Map(previous); next.delete(tab.id); return next; });
    if (activeTabs().get(tab.machineId) === tab.id) setActiveTabs(previous => new Map(previous).set(tab.machineId, "overview"));
    setTabs(previous => previous.filter(item => item.id !== tab.id));
    if (error() === tabLimitMessage) setError("");
    revealTab(tab.machineId, true);
  }
  function restoreTerminal(terminal: Info["terminals"][number]) {
    const id = selected();
    if (!id) return;
    if (!tabs().some(tab => tab.id === terminal.id)) {
      if (tabs().length >= 12) { setError(tabLimitMessage); return; }
      setTabs(previous => [...previous, { id: terminal.id, machineId: id, kind: "terminal", path: terminal.cwd, existing: true }]);
    }
    selectTab(terminal.id);
  }
  /** Keep the exact target through confirmation and exit; dismissing never dispatches. */
  function requestTerminalClose(machineId: string, id: string) {
    if (closingBusy()) return;
    const owner = view.machine.all.find(item => item.id === machineId);
    const cwd = (info()?.id === machineId ? info()?.data.terminals.find(terminal => terminal.id === id)?.cwd : undefined)
      ?? tabs().find(tab => tab.machineId === machineId && tab.id === id)?.path;
    setClosing({ machineId, id, label: `${owner?.alias || owner?.hostname || machineId} · ${id.slice(0, 8)}${cwd ? `\n${cwd}` : ""}` }); setClosingError("");
    if (info()?.id === machineId && info()?.data.terminals.find(terminal => terminal.id === id)?.exited) void stopTerminal();
    else openDialog("close-terminal-dialog");
  }
  async function stopTerminal() {
    const target = closing();
    if (!target || closingBusy() || !view.signedIn) return;
    const { machineId, id } = target;
    setClosingBusy(true); setClosingError("");
    try {
      await props.actions.machineRequest(machineId, { operation: "terminal-close", id });
      if (closing() !== target) return;
      const restoreFocus = view.dialogs["close-terminal-dialog"] && selected() === machineId && view.page === "machines";
      if (activeTabs().get(machineId) === id) setActiveTabs(previous => new Map(previous).set(machineId, "overview"));
      setTabs(previous => previous.filter(tab => tab.id !== id));
      closeDialog("close-terminal-dialog"); setClosingBusy(false);
      revealTab(machineId, restoreFocus);
      if (selected() === machineId) await loadInfo(machineId);
    } catch (failure) {
      if (closing() === target) {
        setClosingError(machineError(failure));
        if (!view.dialogs["close-terminal-dialog"] && selected() === machineId) setError(machineError(failure));
      }
    } finally { if (closing() === target || !closing()) setClosingBusy(false); }
  }
  createEffect(() => {
    const id = onlineId();
    view.machineRefresh;
    if (id) void loadInfo(id);
    else { version++; infoController?.abort(); setInfo(undefined); setLoading(false); }
  });
  createEffect(() => {
    if (!view.signedIn) {
      version++; infoController?.abort(); summaries.clear();
      setTabs([]); setAddresses(new Map()); setActiveTabs(new Map()); setSettings(new Map()); setInfo(undefined); setError("");
      setClosing(undefined); setClosingBusy(false); setClosingError(""); closeDialog("close-terminal-dialog");
    }
    if (view.page !== "machines" || !view.signedIn) setNewTabOpen(false);
  });
  onCleanup(() => { version++; infoController?.abort(); });
  function keyboardTabs(event: KeyboardEvent) {
    const list = event.currentTarget as HTMLElement;
    const elements = [...list.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
    const index = elements.indexOf(event.target as HTMLButtonElement);
    if (index < 0) return;
    const next = nextTabIndex(event.key, index, elements.length);
    if (next >= 0) { event.preventDefault(); elements[next]!.click(); elements[next]!.focus(); }
  }
  return <section id="machines-page" class="page-panel machine-workspace" aria-labelledby="machines-tab"
    hidden={visibleWorkspacePage() !== "machines"} data-compact={view.compact} data-detail={Boolean(selected())}>
    <h1 class="visually-hidden">Machines</h1>
    <section id="machine-detail" class="machine-detail" aria-label="Machine details" data-active-kind={tabs().find(tab => tab.id === currentTab())?.kind ?? currentTab()}>
      <Show when={machine()} fallback={<div class="machine-empty"><Icon name="machines" /><span class="field-help">Select a machine</span></div>}>
        <header class="panel-header machine-detail-heading machine-tabbar">
          <div class="machine-tabs" role="tablist" aria-label="Machine tabs" onKeyDown={keyboardTabs}>
            <Button id="machine-overview-tab" class="machine-tab" role="tab" aria-selected={currentTab() === "overview"}
              aria-controls="machine-overview" tabIndex={currentTab() === "overview" ? 0 : -1} onClick={() => selectTab("overview")}>
              <Icon name="machines" />Overview
            </Button>
            <For each={tabs().filter(tab => tab.machineId === selected())}>{tab =>
              <span class="machine-tab-item" data-active={currentTab() === tab.id} data-tab-id={tab.id} data-tab-kind={tab.kind}>
                <Button id={`machine-tab-${tab.id}`} class="machine-tab" role="tab" aria-controls={`machine-panel-${tab.id}`}
                  aria-selected={currentTab() === tab.id} title={addresses().get(tab.id) ?? tab.path} tabIndex={currentTab() === tab.id ? 0 : -1} onClick={() => selectTab(tab.id)}>
                  <Icon name={tab.kind === "files" ? "folder" : tab.kind === "browser" ? "preview" : "terminal"} />{tabLabel(tab)}</Button>
                <Button class="machine-tab-close" aria-label={`Close ${tabLabel(tab)}`} onClick={() => closeTab(tab)}><Icon name="close" /></Button>
              </span>
            }</For>
          </div>
          <div class="machine-tab-actions">
            <DropdownMenu modal={false} placement="bottom-end" open={newTabOpen()} onOpenChange={setNewTabOpen}>
              <DropdownMenu.Trigger class="button icon-button" aria-label="New tab" disabled={!machine()?.connected || !details()}><Icon name="plus" /></DropdownMenu.Trigger>
              <DropdownMenu.Portal><DropdownMenu.Content ref={stabilizeMenuPointer} class="context-menu machine-new-tab-menu">
                <DropdownMenu.Item class="context-item" onSelect={() => addTab("files")}><Icon name="folder" />Files</DropdownMenu.Item>
                <DropdownMenu.Item class="context-item" onSelect={() => addTab("terminal")}><Icon name="terminal" />Terminal</DropdownMenu.Item>
                <DropdownMenu.Item class="context-item" onSelect={() => addTab("browser")}><Icon name="preview" />Browser</DropdownMenu.Item>
              </DropdownMenu.Content></DropdownMenu.Portal>
            </DropdownMenu>
          </div>
        </header>
        <Show when={error() && currentTab() !== "overview"}><p class="machine-error" role="alert">{error()}</p></Show>
        <section id="machine-overview" class="machine-overview" role="tabpanel" aria-labelledby="machine-overview-tab" hidden={currentTab() !== "overview"}>
          <div class="machine-body">
            <MachineOverview machine={machine()!} info={summary()} loading={loading()} error={error()} actions={props.actions} />
            <section class="machine-preferences" aria-label="Files and terminals">
              <h3>Files and terminals</h3>
              <div class="machine-preference machine-directory">
                <label for="machine-default-directory">Default directory</label>
                <input id="machine-default-directory" autocomplete="off" value={machineSettings(selected()!).directory}
                  placeholder="Workspace root" spellcheck={false} onInput={event => updateSettings({ directory: event.currentTarget.value })}
                  onKeyDown={event => { if (event.key === "Enter" && !event.isComposing) event.currentTarget.blur(); }} />
              </div>
              <label class="machine-preference">Show hidden files<input type="checkbox" role="switch" checked={machineSettings(selected()!).showHidden}
                onChange={event => updateSettings({ showHidden: event.currentTarget.checked })} /></label>
              <div class="machine-preference">
                <span id="terminal-font-label">Terminal font size</span>
                <div class="machine-font-stepper" role="group" aria-labelledby="terminal-font-label">
                  <Button class="button" aria-label="Decrease terminal font size" disabled={fontSize() <= 12}
                    onClick={() => updateSettings({ fontSize: fontSize() - 1 })}><Icon name="minus" /></Button>
                  <output id="terminal-font-size" aria-labelledby="terminal-font-label">{fontSize()} px</output>
                  <Button class="button" aria-label="Increase terminal font size" disabled={fontSize() >= 16}
                    onClick={() => updateSettings({ fontSize: fontSize() + 1 })}><Icon name="plus" /></Button>
                </div>
              </div>
            </section>
            <section class="machine-launch-settings">
              <h3>New sessions</h3>
              <SessionLaunchSettingsPanel machineId={selected()!} online={machine()!.connected} actions={props.actions}
                active={view.signedIn && view.page === "machines" && currentTab() === "overview"} />
            </section>
            <OpenTerminals info={details()} restore={restoreTerminal}
              stop={id => { const machineId = selected(); if (machineId) requestTerminalClose(machineId, id); }} />
          </div>
        </section>
      </Show>
      <For each={tabs()}>{tab => <div id={`machine-panel-${tab.id}`} class="machine-tab-panel" role="tabpanel"
        aria-labelledby={`machine-tab-${tab.id}`} hidden={tab.machineId !== selected() || currentTab() !== tab.id}>
        <Show when={tab.kind === "browser"}>
          <MachineBrowserPage machineId={tab.machineId} request={props.actions.browserRequest} href={tab.path ?? ""}
            change={href => setAddresses(previous => new Map(previous).set(tab.id, href))} />
        </Show>
        <Show when={tab.kind === "terminal"}><MachineTerminal tab={tab} actions={props.actions} existing={tab.existing}
          preview={href => { if (selected() === tab.machineId && currentTab() === tab.id) addTab("browser", href); }}
          active={view.page === "machines" && selected() === tab.machineId && currentTab() === tab.id}
          online={view.machine.all.find(machine => machine.id === tab.machineId)?.connected ?? false} settings={machineSettings(tab.machineId)} /></Show>
        <Show when={tab.kind === "files"}>
          <MachineFiles tab={tab} actions={props.actions} active={view.page === "machines" && selected() === tab.machineId && currentTab() === tab.id}
            online={view.machine.all.find(machine => machine.id === tab.machineId)?.connected ?? false} settings={machineSettings(tab.machineId)} />
        </Show>
      </div>}</For>
      <Show when={machine()}>{item => <footer class="machine-target-footer" aria-label="Current machine" data-machine-id={item().id}
        hidden={!tabs().some(tab => tab.id === currentTab() && tab.kind === "files")}>
        <span class="machine-target-name" ref={el => textHint(el, () => item().hostname || item().id)}>{item().alias || item().hostname || "Unnamed machine"}</span>
        <span class="machine-target-status" data-online={item().connected}><span aria-hidden="true" />{item().connected ? "Online" : "Offline"}</span>
      </footer>}</Show>
    </section>
    <Modal id="close-terminal-dialog" title="Close terminal?" class="confirmation-dialog" initialFocus="keep-terminal">
      <p>Stops terminal processes, not Copilot sessions.</p>
      <div class="dialog-target">{closing()?.label}</div>
      <Show when={closingError()}><p class="notice danger" role="alert">{closingError()}</p></Show>
      <div class="dialog-actions">
        <Button id="keep-terminal" class="button chip chip-quiet" disabled={closingBusy()} onClick={() => closeDialog("close-terminal-dialog")}>Keep open</Button>
        <Button class="button chip destructive" disabled={closingBusy()} onClick={() => { if (view.dialogs["close-terminal-dialog"]) void stopTerminal(); }}>{closingBusy() ? "Closing…" : "Close terminal"}</Button>
      </div>
    </Modal>
  </section>;
}
