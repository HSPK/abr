import { For, Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import { textHint } from "../../shared/text-hint.ts";
import type { ApplicationActions } from "../../app/contracts.ts";
import { DropdownMenu } from "@kobalte/core/dropdown-menu";
import { stabilizeMenuPointer } from "../../shared/menu-pointer.ts";
import { Button, EmptyState, Icon, Modal } from "../../components/index.ts";
import { InventoryToolbar, inventoryScrollEdges } from "../../components/inventory.tsx";
import { SelectControl } from "../../components/select-control.tsx";
import { view, setView, openDialog, closeDialog } from "../../app/state.ts";
import { commandId } from "../../shared/command-id.ts";
import type { WorkspaceReply } from "../../../../src/protocol/machine-workspace-protocol.ts";
import { MachineList } from "./list.tsx";
import { MachineHeading, MachineOverview } from "./overview.tsx";
import { MachineFiles } from "./files.tsx";
import { MachineTerminal } from "./terminal.tsx";
import { SessionLaunchSettingsPanel } from "../sessions/launch-settings.tsx";
import { machineError, machineTabLabel, type MachineActions, type MachineSettings, type MachineTab } from "./types.ts";

type Info = Extract<WorkspaceReply, { operation: "info" }>;
const defaults: MachineSettings = { directory: "", fontSize: 14, showHidden: true };
const tabLimitMessage = "Close an existing tab before opening another.";
export function MachineBrowser(props: { actions: () => ApplicationActions }) {
  function select(id: string) {
    setView("selectedMachine", id);
    props.actions().openWorkspace("machines");
  }
  return <div id="machine-panel" class="machine-browser">
    <InventoryToolbar searchId="machine-search" label="Search machines by name or ID" icon={<Icon name="search" />}>
      <Button class="button icon-button" aria-label="Filter machines" aria-expanded={view.machine.filtersOpen} data-active={view.machine.status !== "all"}
        onClick={() => setView("machine", "filtersOpen", open => !open)}><Icon name="filter-lines" /></Button>
    </InventoryToolbar>
    <div class="machine-filters" hidden={!view.machine.filtersOpen}>
      <SelectControl id="machine-status-filter" label="Machine status" value={view.machine.status}
        onChange={status => props.actions().setMachineStatus(status)} disabled={!view.signedIn}
        options={[{ value: "all", label: "All states" }, { value: "online", label: "Online" }, { value: "offline", label: "Offline" }]} />
    </div>
    <div id="machine-tree-scroll" class="registry-scroll machine-tree-scroll" ref={inventoryScrollEdges}>
      <MachineList selected={view.page === "machines" ? view.selectedMachine : null} select={select} />
      <EmptyState hidden={view.machine.matches > 0} loading={Boolean(view.refreshing)}
        messageId="no-machines" message={view.machine.total ? "No machines match these filters." : "No machines recorded. Connect an abr daemon to this server."}
        actions={<Button id="clear-machine-search" class="button secondary" hidden={view.machine.matches > 0 || !view.machine.filtered}>Clear machine filters</Button>} />
      <Button id="more-machines" class="button load-sessions" hidden={view.machine.rows.length >= view.machine.matches}>Show more machines</Button>
    </div>
  </div>;
}

export function MachinesPage(props: { actions: MachineActions }) {
  const selected = () => view.selectedMachine;
  const [tabs, setTabs] = createSignal<MachineTab[]>([]);
  const [activeTabs, setActiveTabs] = createSignal(new Map<string, string>());
  const [settings, setSettings] = createSignal(new Map<string, MachineSettings>());
  const [info, setInfo] = createSignal<{ id: string; data: Info }>();
  const [error, setError] = createSignal("");
  const [loading, setLoading] = createSignal(false);
  const [newTabOpen, setNewTabOpen] = createSignal(false);
  const [closing, setClosing] = createSignal<{ machineId: string; id: string; label: string }>();
  const [closingBusy, setClosingBusy] = createSignal(false);
  const [closingError, setClosingError] = createSignal("");
  let version = 0, infoController: AbortController | undefined;
  const machine = createMemo(() => view.machine.all.find(item => item.id === selected()));
  const details = createMemo(() => info()?.id === selected() ? info()?.data : undefined);
  const currentTab = () => activeTabs().get(selected() ?? "") ?? "overview";
  const machineSettings = (id: string) => settings().get(id) ?? defaults;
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
      if (requestVersion === version && reply.operation === "info") setInfo({ id, data: reply });
    } catch (failure) { if (requestVersion === version && !infoController.signal.aborted) setError(machineError(failure)); }
    finally { if (requestVersion === version) setLoading(false); }
  }
  function addTab(kind: MachineTab["kind"]) {
    const id = selected();
    if (!id || !machine()?.connected || !details()) return;
    if (tabs().length >= 12 || tabs().filter(tab => tab.machineId === id).length >= 8) { setError(tabLimitMessage); return; }
    const tab: MachineTab = { id: commandId(), machineId: id, kind,
      path: machineSettings(id).directory.trim() || details()?.root, homePath: details()?.root };
    setTabs(previous => [...previous, tab]); selectTab(tab.id);
  }
  function closeTab(tab: MachineTab) {
    if (tab.kind === "terminal") { requestTerminalClose(tab.machineId, tab.id); return; }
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
    const id = selected(), page = view.page, online = machine()?.connected;
    view.machineRefresh;
    if (id && online && page === "machines") void loadInfo(id);
    else { version++; infoController?.abort(); setLoading(false); }
  });
  createEffect(() => {
    if (!view.signedIn) { version++; infoController?.abort(); setTabs([]); setActiveTabs(new Map()); setSettings(new Map()); setInfo(undefined); setError(""); setClosing(undefined); setClosingBusy(false); setClosingError(""); closeDialog("close-terminal-dialog"); }
    if (view.page !== "machines" || !view.signedIn) setNewTabOpen(false);
  });
  onCleanup(() => { version++; infoController?.abort(); });
  function keyboardTabs(event: KeyboardEvent) {
    const list = event.currentTarget as HTMLElement;
    const elements = [...list.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
    const index = elements.indexOf(event.target as HTMLButtonElement);
    if (index < 0) return;
    const next = event.key === "ArrowRight" ? (index + 1) % elements.length : event.key === "ArrowLeft" ? (index + elements.length - 1) % elements.length
      : event.key === "Home" ? 0 : event.key === "End" ? elements.length - 1 : -1;
    if (next >= 0) { event.preventDefault(); elements[next]!.click(); elements[next]!.focus(); }
  }
  return <section id="machines-page" class="page-panel machine-workspace" aria-labelledby="machines-tab"
    hidden={view.page !== "machines"} data-compact={view.compact} data-detail={Boolean(selected())}>
    <h1 class="visually-hidden">Machines</h1>
    <section id="machine-detail" class="machine-detail" aria-label="Machine details" data-active-kind={tabs().find(tab => tab.id === currentTab())?.kind ?? currentTab()}>
      <Show when={machine()} fallback={<div class="machine-empty"><Icon name="machines" /><span class="field-help">Select a machine</span></div>}>
        <header class="panel-header machine-detail-heading machine-tabbar">
          <div class="machine-tabs" role="tablist" aria-label="Machine tabs" onKeyDown={keyboardTabs}>
            <For each={["overview", "settings"]}>{id => <Button id={`machine-${id}-tab`} class="machine-tab" role="tab" aria-selected={currentTab() === id}
              aria-controls={`machine-${id}`} tabIndex={currentTab() === id ? 0 : -1} onClick={() => selectTab(id)}><Icon name={id === "overview" ? "machines" : "settings"} />{id === "overview" ? "Overview" : "Settings"}</Button>}</For>
            <For each={tabs().filter(tab => tab.machineId === selected())}>{tab =>
              <span class="machine-tab-item" data-active={currentTab() === tab.id} data-tab-id={tab.id} data-tab-kind={tab.kind}>
                <Button id={`machine-tab-${tab.id}`} class="machine-tab" role="tab" aria-controls={`machine-panel-${tab.id}`}
                  aria-selected={currentTab() === tab.id} title={tab.path} tabIndex={currentTab() === tab.id ? 0 : -1} onClick={() => selectTab(tab.id)}><Icon name={tab.kind === "files" ? "folder" : "terminal"} />{machineTabLabel(tab.kind)}</Button>
                <Button class="machine-tab-close" aria-label={`Close ${machineTabLabel(tab.kind)}`} onClick={() => closeTab(tab)}><Icon name="close" /></Button>
              </span>
            }</For>
          </div>
          <div class="machine-tab-actions">
            <DropdownMenu modal={false} placement="bottom-end" open={newTabOpen()} onOpenChange={setNewTabOpen}>
              <DropdownMenu.Trigger class="button icon-button" aria-label="New tab" disabled={!machine()?.connected || !details()}><Icon name="plus" /></DropdownMenu.Trigger>
              <DropdownMenu.Portal><DropdownMenu.Content ref={stabilizeMenuPointer} class="context-menu machine-new-tab-menu">
                <DropdownMenu.Item class="context-item" onSelect={() => addTab("files")}><Icon name="folder" />Files</DropdownMenu.Item>
                <DropdownMenu.Item class="context-item" onSelect={() => addTab("terminal")}><Icon name="terminal" />Terminal</DropdownMenu.Item>
              </DropdownMenu.Content></DropdownMenu.Portal>
            </DropdownMenu>
          </div>
        </header>
        <Show when={error() && currentTab() !== "overview"}><p class="machine-error" role="alert">{error()}</p></Show>
        <section id="machine-overview" class="machine-overview" role="tabpanel" aria-labelledby="machine-overview-tab" hidden={currentTab() !== "overview"}>
          <MachineOverview machine={machine()!} info={details()} loading={loading()} error={error()} actions={props.actions}
            restore={restoreTerminal} stop={id => { const machineId = selected(); if (machineId) requestTerminalClose(machineId, id); }} />
        </section>
        <section id="machine-settings" class="machine-settings" role="tabpanel" aria-labelledby="machine-settings-tab" hidden={currentTab() !== "settings"}>
          <div class="machine-body">
            <MachineHeading machine={machine()!} />
            <section class="machine-preferences" aria-label="Machine settings">
              <h3>Files and terminals</h3>
              <div class="machine-directory">
                <label for="machine-default-directory">Default directory</label>
                <input id="machine-default-directory" aria-describedby="machine-directory-help" value={machineSettings(selected()!).directory}
                  placeholder={details()?.root ?? "Workspace root"} spellcheck={false} onInput={event => updateSettings({ directory: event.currentTarget.value })} />
                <p id="machine-directory-help" class="field-help">New file browsers and terminals start here in this tab.</p>
              </div>
              <label class="machine-preference">Show hidden files<input type="checkbox" checked={machineSettings(selected()!).showHidden}
                onChange={event => updateSettings({ showHidden: event.currentTarget.checked })} /></label>
              <div class="machine-preference">
                <label for="terminal-font-size">Terminal font size</label>
                <SelectControl id="terminal-font-size" label="Terminal font size" value={String(machineSettings(selected()!).fontSize)}
                  options={[12, 13, 14, 16].map(size => ({ value: String(size), label: `${size} px` }))}
                  onChange={value => { if (value) updateSettings({ fontSize: Number(value) }); }} />
              </div>
              <p class="field-help">Files are read-only. You can browse any path the daemon user can access. Terminals run as that user, outside Copilot and without a sandbox.</p>
            </section>
            <section class="machine-launch-settings">
              <h3>New sessions</h3>
              <SessionLaunchSettingsPanel machineId={selected()!} online={machine()!.connected} actions={props.actions}
                active={view.page === "machines" && currentTab() === "settings"} />
            </section>
          </div>
        </section>
      </Show>
      <For each={tabs()}>{tab => <div id={`machine-panel-${tab.id}`} class="machine-tab-panel" role="tabpanel"
        aria-labelledby={`machine-tab-${tab.id}`} hidden={tab.machineId !== selected() || currentTab() !== tab.id}>
        <Show when={tab.kind === "files"} fallback={<MachineTerminal tab={tab} actions={props.actions} existing={tab.existing}
          active={view.page === "machines" && selected() === tab.machineId && currentTab() === tab.id}
          online={view.machine.all.find(machine => machine.id === tab.machineId)?.connected ?? false} settings={machineSettings(tab.machineId)} />}>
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
      <p>Closing this terminal ends its shell and any running process. It does not close Copilot sessions.</p>
      <div class="dialog-target">{closing()?.label}</div>
      <Show when={closingError()}><p class="notice danger" role="alert">{closingError()}</p></Show>
      <div class="dialog-actions">
        <Button id="keep-terminal" class="button" disabled={closingBusy()} onClick={() => closeDialog("close-terminal-dialog")}>Keep open</Button>
        <Button class="button destructive" disabled={closingBusy()} onClick={() => { if (view.dialogs["close-terminal-dialog"]) void stopTerminal(); }}>{closingBusy() ? "Closing…" : "Close terminal"}</Button>
      </div>
    </Modal>
  </section>;
}
