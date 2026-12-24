import { createEffect, createMemo, createSignal, For, on, onCleanup, Show } from "solid-js";
import { textHint } from "../../shared/text-hint.ts";
import { shortId } from "../../shared/short-id.ts";
import { Button, EmptyState, Icon } from "../../components/index.ts";
import { CopyButton } from "../../components/copy-button.tsx";
import { InventoryRow, InventoryToolbar, inventoryScrollEdges, toggleInventorySection } from "../../components/inventory.tsx";
import { SelectControl } from "../../components/select-control.tsx";
import { sessionChoice, SessionDot } from "../sessions/session-choice.tsx";
import type { ApplicationActions } from "../../app/contracts.ts";
import { setView, view, visibleWorkspacePage } from "../../app/state.ts";
import { TEAMS_BOT_PACKAGE } from "../../../../src/protocol/teams-protocol.ts";
import type { ConnectionsController } from "./controller.ts";
import "./connections.css";

export function ConnectionsPage(props: { actions: () => ApplicationActions }) {
  const controller = () => props.actions().teamsConnection.panel;
  return <section id="connections-page" class="page-panel connections-page" aria-labelledby="connections-tab"
    data-compact={view.compact} data-detail={Boolean(view.selectedAccount)} hidden={visibleWorkspacePage() !== "connections"}>
    <h1 class="visually-hidden">Connections</h1>
    <Show when={view.signedIn && visibleWorkspacePage() === "connections"}>
      <section id="connection-detail" class="connection-detail" aria-label="Connection details">
        <Show when={view.selectedAccount && controller().row(view.selectedAccount) && view.selectedAccount} keyed
          fallback={<EmptyState class="connection-empty" icon="plug" message="Select a connection" />}>
          {id => <TeamsAccount controller={controller()} id={id} />}
        </Show>
      </section>
    </Show>
  </section>;
}

export function ConnectionBrowser(props: { actions: () => ApplicationActions }) {
  return <Show when={view.signedIn && (view.page === "connections" || view.sidebarGroups.connections && view.sidebarExpanded)}>
    <ConnectionList controller={props.actions().teamsConnection.panel} select={id => {
      setView("selectedAccount", id);
      props.actions().openWorkspace("connections");
      if (view.compact) queueMicrotask(() => document.getElementById("connection-detail-heading")?.focus({ preventScroll: true }));
    }} />
  </Show>;
}
function connectionLabel(controller: ConnectionsController, id: string) {
  const status = controller.status(id);
  return status?.status === "connected" ? status.busy ? "Working" : "Connected"
    : status?.status === "connecting" ? "Connecting…" : status?.status === "error" ? "Needs attention" : "Disconnected";
}
function ConnectionList(props: { controller: ConnectionsController; select(id: string): void }) {
  const state = () => props.controller.view;
  const [search, setSearch] = createSignal("");
  createEffect(on(() => view.connection.connected, () => { void props.controller.refresh(); }));
  onCleanup(() => props.controller.cancel());
  const accounts = createMemo(() => props.controller.accountIds());
  const visible = createMemo(() => search() ? props.controller.accountIds(search()) : accounts());
  createEffect(() => {
    const current = state();
    if (view.selectedAccount && current.accounts && !current.loading && !current.error && !current.accounts.error &&
        !accounts().includes(view.selectedAccount)) setView("selectedAccount", null);
  });
  const accountNote = () => state().accounts?.error || (state().accounts?.status === "signed_out" ? "No cached account. Run az login on the erga server."
    : state().accounts?.status === "no_user" ? "No selectable user account. Sign in with your Teams account." : "");
  return <div id="connection-list-panel" class="connection-browser" aria-busy={state().loading}>
    <InventoryToolbar searchId="connection-search" label="Search connections by account or ID" icon={<Icon name="search" />}
      value={search()} onInput={event => setSearch(event.currentTarget.value)} />
    <div class="registry-scroll" ref={inventoryScrollEdges}>
      <div class="inventory-list connection-list">
        <For each={visible()}>{id => <InventoryRow id={`connection-account-${id}`} class="connection-select" data-account-id={id}
          aria-label={`Open Teams connection ${props.controller.accountLabel(id)}`} title={props.controller.accountLabel(id)}
          selected={view.page === "connections" && view.selectedAccount === id} onClick={() => props.select(id)}
          indicator={{
            state: props.controller.status(id)?.status === "connected" ? "working"
              : props.controller.status(id)?.status === "connecting" ? "waiting" : props.controller.status(id)?.status === "error" ? "attention" : "offline",
            label: connectionLabel(props.controller, id),
          }} />}</For>
      </div>
      <Show when={!visible().length && !accountNote()}>
        <EmptyState loading={state().loading} message={accounts().length ? "No matching connections" : "No connections"} />
      </Show>
      <Show when={state().error}><p class="connection-error" role="alert">{state().error}</p></Show>
      <Show when={accountNote()}><p class="field-help" role="status">{accountNote()}</p></Show>
    </div>
  </div>;
}
function TeamsAccount(props: { controller: ConnectionsController; id: string }) {
  const state = () => props.controller.view, row = () => props.controller.row(props.id), status = () => props.controller.status(props.id);
  const account = () => state().accounts?.accounts.find(account => account.id === props.id);
  const active = () => ["connecting", "connected"].includes(status()?.status ?? "");
  const changed = () => { const current = row(); return Boolean(current && !current.busy && current.revision !== status()?.revision); };
  const selectionKey = createMemo(() => props.controller.sessionKey(row()?.selected ?? null));
  const availableOptions = createMemo(() => state().sessions.map(session => ({
    ...sessionChoice(session), value: props.controller.sessionKey(session),
    hint: [session.status, session.machine].filter(Boolean).join(" · "),
  })));
  const selectionAvailable = () => availableOptions().some(option => option.value === selectionKey());
  const unavailableKey = createMemo(() => selectionKey() && !selectionAvailable() ? selectionKey() : "");
  const sessionOptions = createMemo(() => [
    ...(unavailableKey() ? [{ value: unavailableKey(), label: "Selected session unavailable", disabled: true, icon: () => <SessionDot /> }] : []),
    ...availableOptions(),
  ]);
  const boundKey = () => status()?.sessionId && status()?.generation
    ? props.controller.sessionKey({ id: status()!.sessionId!, generation: status()!.generation! }) : "";
  const sameTarget = () => Boolean(boundKey()) && selectionKey() === boundKey();
  const disabled = () => state().loading || !row() || row().busy || changed();
  const error = () => row()?.error || (changed() ? "Connection changed. Reload connections before continuing." : status()?.error);
  const label = () => props.controller.accountLabel(props.id);
  const [showDetails, setShowDetails] = createSignal(false);
  let details!: HTMLDListElement;
  const identifiers = createMemo(() => [
    { name: "Account ID", value: props.id },
    { name: "Tenant", value: account()?.tenant },
    { name: "Session ID", value: status()?.sessionId && shortId(status()!.sessionId!) },
    { name: "Generation", value: status()?.generation },
    { name: "Revision", value: status()?.revision },
  ].filter(item => item.value));
  return <article class="connection-content" aria-label={`Teams ${label()}`} data-account-id={props.id}>
    <header class="panel-header connection-account-heading">
      <h2 id="connection-detail-heading" tabIndex={-1} ref={textHint}>{label()}</h2>
      <span class="connection-state" data-state={status()?.status ?? "disconnected"} role="status">
        <span class="connection-state-dot" aria-hidden="true" />
        {connectionLabel(props.controller, props.id)}
      </span>
    </header>
    <div class="connections-content">
      <div class="connection-body" aria-busy={state().loading || row()?.busy}>
        <Show when={state().accounts && !account()}><p class="connection-error" role="alert">Account unavailable. Disconnect or sign in again.</p></Show>
        <div class="connection-target">
          <label for={`connection-session-${props.id}`}>Session</label>
          <SelectControl id={`connection-session-${props.id}`} label={`Session for ${label()}`} disabled={disabled()}
            value={selectionKey() || undefined} options={sessionOptions()}
            placeholder="Select a session" clearable onChange={value => props.controller.select(props.id, value ?? "")}
            popupOwner="connections-page" />
          <div class="connection-actions">
            <Show when={!active() || !sameTarget()}>
              <Button class="button primary" disabled={disabled() || !selectionAvailable() || !account()}
                onClick={() => void props.controller.change(props.id, "connect")}>{active() ? "Switch session" : "Connect"}</Button>
            </Show>
            <Show when={status()?.sessionId}>
              <Button class="button secondary" disabled={disabled()} onClick={() => void props.controller.change(props.id, "disconnect")}>Disconnect</Button>
            </Show>
          </div>
          <Show when={status()?.sessionId && !sameTarget()}><p class="connection-bound-target"><span>Current session</span>
            <strong>{state().sessions.find(session => session.id === status()?.sessionId && session.generation === status()?.generation)?.title ?? status()?.title ?? "Unavailable session"}</strong>
          </p></Show>
        </div>
        <Show when={error()}><p class="connection-error" role="alert">{error()}</p></Show>
        <div class="connection-server">
          <span>Server</span>
          <span ref={textHint}>{status()?.serverHost}</span>
          <Button class="button text-button" disabled={disabled()}
            onClick={() => void props.controller.check(props.id)}>Check</Button>
        </div>
        <div class="connection-footer">
          <Button class="button text-button" aria-expanded={showDetails()} aria-controls="connection-identifiers"
            onClick={event => toggleInventorySection(details, event, () => setShowDetails(!showDetails()))}>Details<Icon name="caret" /></Button>
          <a class="button text-button" href={TEAMS_BOT_PACKAGE} target="_blank" rel="noopener noreferrer">
            <Icon name="download" />Download Teams app
          </a>
        </div>
        <dl ref={details} id="connection-identifiers" class="connection-metadata fold-body" inert={!showDetails()}>
          <div><dt>Provider</dt><dd>Teams<Show when={account()?.current}><span class="teams-account-current">Current account</span></Show></dd></div>
          <For each={identifiers()}>{item => <div>
            <dt>{item.name}</dt>
            <dd><code ref={textHint}>{item.value}</code>
              <CopyButton label={`Copy ${item.name}`} value={() => item.value ?? ""} />
            </dd>
          </div>}</For>
          <Show when={status()?.lastReceivedAt}><div><dt>Last received</dt><dd><time>{status()!.lastReceivedAt}</time></dd></div></Show>
        </dl>
      </div>
    </div>
  </article>;
}
