import { createEffect, createMemo, createSignal, For, on, onCleanup, Show } from "solid-js";
import { Button, Icon } from "../../components/index.tsx";
import { InventoryRow, InventorySidebar, InventoryToolbar } from "../../components/inventory.tsx";
import { SelectControl } from "../../components/select-control.tsx";
import type { ApplicationActions } from "../../app/contracts.ts";
import { view } from "../../app/state.ts";
import { PaneResize, paneWidth } from "../../shared/pane-resize.tsx";
import { TEAMS_BOT_PACKAGE } from "../../../../src/teams-protocol.ts";
import type { ConnectionsController } from "./controller.ts";
import "./connections.css";

export function ConnectionsPage(props: { actions: () => ApplicationActions }) {
  const [selected, setSelected] = createSignal<string | null>(null);
  const [preferred, setPreferred] = createSignal<number | null>(null);
  let container!: HTMLElement;
  const size = paneWidth(() => container, preferred, 268, 180, 480, 332);
  createEffect(() => { if (!view.signedIn) { setSelected(null); setPreferred(null); } });
  return <section ref={container} id="connections-page" class="page-panel connections-page" role="tabpanel" aria-labelledby="connections-tab"
    style={{ "--connection-sidebar-width": `${size.width()}px` }} data-compact={view.compact} data-detail={Boolean(selected())}
    hidden={view.page !== "connections"}>
    <h1 class="visually-hidden">Connections</h1>
    <Show when={view.signedIn && view.page === "connections"}>
      <ConnectionPanel controller={props.actions().teamsConnection.panel} selected={selected()} select={setSelected}
        size={size} preferred={preferred()} resize={setPreferred} />
    </Show>
  </section>;
}
function accountLabel(controller: ConnectionsController, id: string) {
  return controller.view.accounts?.accounts.find(account => account.id === id)?.name ?? `Account ${id.slice(0, 8)}`;
}
function connectionLabel(controller: ConnectionsController, id: string) {
  const status = controller.status(id);
  return controller.row(id)?.busy ? "Updating…" : status?.status === "connected" ? status.busy ? "Working" : "Connected"
    : status?.status === "connecting" ? "Connecting…" : status?.status === "error" ? "Needs attention" : "Disconnected";
}
function ConnectionPanel(props: {
  controller: ConnectionsController; selected: string | null; select(id: string | null): void;
  size: ReturnType<typeof paneWidth>; preferred: number | null; resize(value: number | null): void;
}) {
  const state = () => props.controller.view;
  const [search, setSearch] = createSignal("");
  createEffect(on(() => view.connection.connected, () => { void props.controller.refresh(); }));
  onCleanup(() => props.controller.cancel());
  const accounts = createMemo(() => {
    const ids = state().accounts?.accounts.filter(account => account.type === "user" && account.id).map(account => account.id!) ?? [];
    return [...new Set([...ids, ...state().statuses.map(status => status.accountId).filter((id): id is string => Boolean(id))])];
  });
  const visible = createMemo(() => accounts().filter(id => `${accountLabel(props.controller, id)} ${id}`.toLowerCase().includes(search().trim().toLowerCase())));
  const selected = createMemo(() => props.selected && accounts().includes(props.selected) && props.controller.row(props.selected) ? props.selected : null);
  createEffect(() => { if (props.selected && !state().loading && !accounts().includes(props.selected)) props.select(null); });
  function select(id: string) {
    props.select(id);
    if (view.compact) queueMicrotask(() => document.getElementById("connection-detail-heading")?.focus({ preventScroll: true }));
  }
  function browse() {
    const id = props.selected;
    props.select(null);
    queueMicrotask(() => (document.getElementById(`connection-account-${id}`) ?? document.getElementById("connection-search"))?.focus({ preventScroll: true }));
  }
  const accountNote = () => state().accounts?.error || (state().accounts?.status === "signed_out" ? "No cached account. Run az login on the abr server."
    : state().accounts?.status === "no_user" ? "No selectable user account. Sign in with your Teams account." : "");
  return <>
    <div class="connections-sidebar-shell">
      <InventorySidebar id="connection-list-panel" class="connections-sidebar" aria-label="Connection browser">
        <InventoryToolbar searchId="connection-search" label="Search connections by account or ID" icon={<Icon name="search" />}
          value={search()} onInput={event => setSearch(event.currentTarget.value)}>
          <Button class="button icon-button" aria-label="Reload connections" title="Reload connections" disabled={state().loading}
            onClick={() => void props.controller.refresh()}><Icon name="refresh" /></Button>
        </InventoryToolbar>
        <div class="registry-scroll">
          <section class="connection-group" aria-labelledby="teams-connector-heading">
            <h2 id="teams-connector-heading" class="connection-group-heading">Teams</h2>
            <div class="connection-list">
              <For each={visible()}>{id => <InventoryRow id={`connection-account-${id}`} class="connection-select" data-account-id={id}
                aria-label={`Open Teams connection ${accountLabel(props.controller, id)}`} title={accountLabel(props.controller, id)}
                tooltip={accountLabel(props.controller, id)} selected={props.selected === id} onClick={() => select(id)}
                avatar={<Icon name="plug" />} indicator={{
                  state: props.controller.status(id)?.status === "connected" ? "working"
                    : props.controller.status(id)?.status === "connecting" ? "waiting" : props.controller.status(id)?.status === "error" ? "attention" : "offline",
                  label: connectionLabel(props.controller, id),
                }} />}</For>
            </div>
            <Show when={!visible().length && !state().loading && !accountNote()}><p class="empty-copy">
              {accounts().length ? "No matching connections" : "No connections"}
            </p></Show>
          </section>
          <Show when={state().loading}><p class="field-help" role="status">Loading connections…</p></Show>
          <Show when={state().error}><p class="connection-error" role="alert">{state().error}</p></Show>
          <Show when={accountNote()}><p class="field-help" role="status">{accountNote()}</p></Show>
        </div>
      </InventorySidebar>
      <PaneResize label="Resize connection list" controls="connection-list-panel connection-detail" width={props.size.width()}
        min={props.size.min} max={props.size.max()} preferred={props.preferred} change={props.resize} disabled={view.compact} />
    </div>
    <section id="connection-detail" class="connection-detail" aria-label="Connection details">
      <Show when={selected()} keyed fallback={<div class="connection-empty"><span class="field-help">Select a connection</span></div>}>
        {id => <TeamsAccount controller={props.controller} id={id} browse={browse} />}
      </Show>
    </section>
  </>;
}
function TeamsAccount(props: { controller: ConnectionsController; id: string; browse(): void }) {
  const state = () => props.controller.view, row = () => props.controller.row(props.id), status = () => props.controller.status(props.id);
  const account = () => state().accounts?.accounts.find(account => account.id === props.id);
  const active = () => ["connecting", "connected"].includes(status()?.status ?? "");
  const changed = () => { const current = row(); return Boolean(current && !current.busy && current.revision !== status()?.revision); };
  const selectionKey = createMemo(() => props.controller.sessionKey(row()?.selected ?? null));
  const availableOptions = createMemo(() => state().sessions.map(session => ({
    value: props.controller.sessionKey(session), label: `${session.title} · ${session.machine}`,
  })));
  const selectionAvailable = () => availableOptions().some(option => option.value === selectionKey());
  const unavailableKey = createMemo(() => selectionKey() && !selectionAvailable() ? selectionKey() : "");
  const sessionOptions = createMemo(() => [
    ...(unavailableKey() ? [{ value: unavailableKey(), label: "Selected session unavailable", disabled: true }] : []),
    ...availableOptions(),
  ]);
  const boundKey = () => status()?.sessionId && status()?.generation
    ? props.controller.sessionKey({ id: status()!.sessionId!, generation: status()!.generation! }) : "";
  const sameTarget = () => Boolean(boundKey()) && selectionKey() === boundKey();
  const disabled = () => state().loading || !row() || row().busy || changed();
  const error = () => row()?.error || (changed() ? "Connection changed. Reload connections before continuing." : status()?.error);
  const label = () => accountLabel(props.controller, props.id);
  return <article class="connection-content" aria-label={`Teams ${label()}`} data-account-id={props.id}>
    <header class="connection-account-heading">
      <Button class="button icon-button connection-back" aria-label="Browse connections" onClick={props.browse}><Icon name="back" /></Button>
      <h2 id="connection-detail-heading" tabIndex={-1} title={label()}>{label()}</h2>
      <span class="connection-state" data-state={status()?.status ?? "disconnected"} role="status">
        <span class="connection-state-dot" aria-hidden="true" />
        {connectionLabel(props.controller, props.id)}
      </span>
    </header>
    <div class="connections-content">
      <Show when={!account()}><p class="connection-error" role="alert">Account unavailable. Disconnect or sign in again.</p></Show>
      <div class="connection-target">
        <label for={`connection-session-${props.id}`}>Session</label>
        <div class="connection-session-setting">
          <SelectControl id={`connection-session-${props.id}`} label={`Session for ${label()}`} disabled={disabled()}
            value={selectionKey() || undefined} options={sessionOptions()}
            placeholder="Select a session" clearable onChange={value => props.controller.select(props.id, value ?? "")}
            popupOwner="connections-page" />
          <Show when={status()?.sessionId && !sameTarget()}><p class="connection-bound-target"><span>Current session</span>
            <strong>{state().sessions.find(session => session.id === status()?.sessionId && session.generation === status()?.generation)?.title ?? status()?.title ?? status()?.sessionId}</strong>
          </p></Show>
          <div class="connection-actions">
            <Button class="button primary" disabled={disabled() || !selectionAvailable() || !account() || active() && sameTarget()}
              onClick={() => void props.controller.change(props.id, "connect")}>{active() ? "Switch session" : "Connect"}</Button>
            <Show when={status()?.sessionId}>
              <Button class="button secondary" disabled={disabled()} onClick={() => void props.controller.change(props.id, "disconnect")}>Disconnect</Button>
            </Show>
            <Button class="button secondary" disabled={disabled()} onClick={() => void props.controller.check(props.id)}>Check</Button>
          </div>
          <Show when={error()}><p class="connection-error" role="alert">{error()}</p></Show>
          <Show when={row()?.health}>{health => <p class="field-help" role="status">
            {health().status === "reachable" ? health().accountMatches === false ? "Account differs from the active connection." : "Teams service reachable."
              : health().error ?? "Teams service unavailable."}
          </p>}</Show>
        </div>
      </div>
      <dl class="connection-metadata">
        <div><dt>Provider</dt><dd>Teams</dd></div>
        <div><dt>Server</dt><dd>{status()?.serverHost}</dd></div>
        <div><dt>Account ID</dt><dd><code>{props.id}</code><Show when={account()?.current}><span class="teams-account-current">Current</span></Show></dd></div>
        <Show when={account()?.tenant}><div><dt>Tenant</dt><dd><code>{account()!.tenant}</code></dd></div></Show>
        <Show when={status()?.sessionId}><div><dt>Session ID</dt><dd><code>{status()!.sessionId}</code></dd></div>
          <div><dt>Generation</dt><dd><code>{status()!.generation}</code></dd></div></Show>
        <Show when={status()?.lastReceivedAt}><div><dt>Last received</dt><dd><time>{status()!.lastReceivedAt}</time></dd></div></Show>
        <div><dt>Revision</dt><dd><code>{status()?.revision}</code></dd></div>
        <div><dt>App</dt><dd><a href={TEAMS_BOT_PACKAGE} target="_blank" rel="noopener noreferrer">Download Teams app</a></dd></div>
      </dl>
    </div>
  </article>;
}
