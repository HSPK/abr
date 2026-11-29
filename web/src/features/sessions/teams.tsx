import { createEffect, onCleanup, For, Show } from "solid-js";
import { createStore, reconcile } from "solid-js/store";
import { teamsStatusSchema, teamsAccountsSchema, TEAMS_BOT_PACKAGE, type TeamsStatus, type TeamsAccounts } from "../../../../src/protocol/teams-protocol.ts";
import type { RuntimeState, SessionTarget, NamedSession } from "../../app/runtime-state.ts";
import { view, openDialog, closeDialog, onDialogClose } from "../../app/state.ts";
import { commandId } from "../../shared/command-id.ts";
import { RequestFailure, failureMessage, type Request } from "../../shared/request.ts";
import { Modal, Button, Icon } from "../../components/index.ts";
import { ConnectionsController } from "../connections/controller.ts";
import "./teams.css";

interface Context {
  state: RuntimeState;
  request: Request;
  disconnect: (message?: string) => void;
}
export class TeamsConnection {
  readonly panel: ConnectionsController;
  private readonly context: Context;
  private readonly store = createStore<{ status: TeamsStatus | null; target: SessionTarget | null; title: string;
    revision: string; loading: boolean; busy: boolean; error: string; accounts: TeamsAccounts | null; accountsLoading: boolean; accountsError: string;
    selectedAccountId: string; accountsInitialized: boolean }>({
    status: null, target: null, title: "", revision: "", loading: false, busy: false, error: "",
    accounts: null, accountsLoading: false, accountsError: "",
    selectedAccountId: "", accountsInitialized: false,
  });
  private controller: AbortController | undefined;
  private accountController: AbortController | undefined;
  private supported = false;
  get view() { return this.store[0]; }
  constructor(context: Context) {
    this.context = context;
    this.panel = new ConnectionsController(context);
    onDialogClose("teams-dialog", () => {
      this.controller?.abort();
      this.accountController?.abort();
      this.store[1]({ target: null, title: "", revision: "", loading: false, busy: false, error: "",
        accounts: null, accountsLoading: false, accountsError: "", selectedAccountId: "", accountsInitialized: false });
    });
    createEffect(() => { if (!view.signedIn) {
      this.controller?.abort(); this.accountController?.abort();
      this.store[1]({ status: null, accounts: null, accountsLoading: false, accountsError: "", selectedAccountId: "", accountsInitialized: false });
    } });
    onCleanup(() => { this.controller?.abort(); this.accountController?.abort(); });
  }
  receive(value: unknown, connections?: unknown) {
    this.supported = value !== undefined;
    if (value === undefined) { this.store[1]("status", null); return; }
    const parsed = teamsStatusSchema.safeParse(value);
    if (!parsed.success) throw new RequestFailure("protocol");
    const statuses = connections === undefined ? [parsed.data] : teamsStatusSchema.array().max(64).parse(connections);
    this.panel.receive(statuses, this.context.state.sessions);
    const selected = this.view.selectedAccountId;
    const status = selected ? this.panel.status(selected) : parsed.data;
    if (status) this.receiveStatus(status);
  }
  private receiveStatus(status: TeamsStatus) {
    this.panel.receiveStatus(status);
    if (status.revision === this.view.status?.revision && status.sequence < this.view.status.sequence) return;
    this.store[1]("status", reconcile(status));
  }
  isTarget(target: SessionTarget) {
    return this.panel.view.statuses.some(status => status.sessionId === target.id && status.generation === target.generation &&
      ["connecting", "connected"].includes(status.status));
  }
  available(session: NamedSession) {
    return this.context.state.authenticated && this.context.state.online && !this.context.state.authBusy &&
      this.supported && (this.panel.view.statuses.some(status => status.sessionId === session.id) ||
      session.connected && session.capabilities.prompt && session.capabilities.read);
  }
  open(target: SessionTarget) {
    const session = this.context.state.sessions.find(item => item.id === target.id && item.generation === target.generation);
    if (!session) return;
    this.controller?.abort();
    this.accountController?.abort();
    this.store[1]({ target: { ...target }, title: session.nativeTitle, revision: "", busy: false, error: "",
      accounts: null, accountsLoading: false, accountsError: "", selectedAccountId: "", accountsInitialized: false });
    openDialog("teams-dialog");
    void this.refresh();
  }
  private failure(error: unknown) {
    if (error instanceof RequestFailure && error.kind === "auth") this.context.disconnect(failureMessage(error));
    else this.store[1]("error", failureMessage(error));
  }
  selectAccount(id: string) {
    if (this.view.busy || this.view.accountsLoading) return;
    if (this.view.accounts?.accounts.some(account => account.id === id && account.type === "user")) {
      this.store[1]({ selectedAccountId: id, accountsInitialized: true, revision: "" });
      void this.refreshStatus();
    }
  }
  async refreshAccounts() {
    const target = this.view.target, epoch = this.context.state.epoch;
    if (!target) return;
    this.accountController?.abort();
    const controller = new AbortController();
    this.accountController = controller;
    this.store[1]({ accounts: null, accountsLoading: true, accountsError: "" });
    try {
      const result = await this.context.request("/api/teams/accounts", { signal: controller.signal, timeoutMs: 12000 });
      if (epoch !== this.context.state.epoch || controller.signal.aborted || this.view.target !== target) return;
      const parsed = teamsAccountsSchema.safeParse(result);
      if (!parsed.success) throw new RequestFailure("protocol");
      const users = parsed.data.accounts.filter(account => account.type === "user" && account.id);
      const proposed = this.view.accountsInitialized ? this.view.selectedAccountId
        : this.panel.view.statuses.find(status => status.sessionId === target.id && status.generation === target.generation &&
          ["connecting", "connected"].includes(status.status))?.accountId ?? users.find(account => account.current)?.id;
      this.store[1]({ selectedAccountId: users.some(account => account.id === proposed) ? proposed! : "", accountsInitialized: true });
      this.store[1]("accounts", reconcile(parsed.data));
      await this.refreshStatus();
    } catch (error) {
      if (epoch !== this.context.state.epoch || controller.signal.aborted || this.view.target !== target) return;
      if (error instanceof RequestFailure && error.kind === "auth") this.context.disconnect(failureMessage(error));
      else this.store[1]("accountsError", failureMessage(error));
    } finally {
      if (epoch === this.context.state.epoch && this.view.target === target && !controller.signal.aborted) this.store[1]("accountsLoading", false);
    }
  }
  async refresh() {
    this.store[1]("error", "");
    await this.refreshAccounts();
  }
  private async refreshStatus() {
    const target = this.view.target;
    if (!target) return;
    this.controller?.abort();
    const controller = new AbortController(), epoch = this.context.state.epoch;
    const accountId = this.view.selectedAccountId;
    if (!accountId) { this.store[1]({ status: null, revision: "", loading: false }); return; }
    const previousRevision = this.panel.status(accountId)?.revision;
    this.controller = controller;
    this.store[1]({ loading: true, error: "" });
    try {
      const result = await this.context.request(`/api/teams?accountId=${encodeURIComponent(accountId)}`, { signal: controller.signal });
      if (epoch !== this.context.state.epoch || controller.signal.aborted || this.view.target !== target || accountId !== this.view.selectedAccountId) return;
      const parsed = teamsStatusSchema.parse(result);
      if (parsed.accountId !== accountId) throw new RequestFailure("protocol");
      const current = this.panel.status(accountId);
      this.receiveStatus(!current || current.revision === previousRevision || current.revision === parsed.revision ? parsed : current);
      this.store[1]("revision", this.view.status!.revision);
    } catch (error) {
      if (!controller.signal.aborted && epoch === this.context.state.epoch && this.view.target === target) this.failure(error);
    } finally { if (this.view.target === target && !controller.signal.aborted) this.store[1]("loading", false); }
  }
  async change(action: "connect" | "disconnect") {
    const { state, request } = this.context, target = this.view.target;
    if (!target || this.view.busy || this.view.loading || !this.view.status || this.view.revision !== this.view.status.revision) return;
    const session = state.sessions.find(item => item.id === target.id && item.generation === target.generation);
    if (!state.authenticated || !state.online || !session || action === "connect" && (!session.connected || !session.capabilities.prompt)) {
      this.store[1]("error", "The session or connection changed. Reopen Connect Teams."); return;
    }
    const accountId = this.view.selectedAccountId;
    if (action === "connect" && (this.view.accountsLoading ||
        !this.view.accounts?.accounts.some(account => account.id === accountId && account.type === "user"))) {
      this.store[1]("error", "Select a signed-in Azure user account before connecting."); return;
    }
    const epoch = state.epoch, controller = new AbortController(), id = commandId(), expectedRevision = this.view.revision;
    this.controller?.abort(); this.controller = controller;
    this.store[1]({ busy: true, error: "" });
    try {
      const result = await request("/api/teams", { method: "POST", signal: controller.signal,
        body: { action, id, expectedRevision, sessionId: target.id, accountId,
          ...(action === "connect" ? { generation: target.generation } : {}) } });
      if (epoch !== state.epoch || controller.signal.aborted || this.view.target !== target) return;
      if (this.view.status.revision !== expectedRevision && this.view.status.operationId !== id) return;
      const parsed = teamsStatusSchema.parse(result);
      if (parsed.accountId !== accountId || parsed.operationId !== id) throw new RequestFailure("protocol");
      this.receiveStatus(parsed);
      this.store[1]("revision", this.view.status!.revision);
    } catch (error) {
      if (epoch === state.epoch && !controller.signal.aborted && this.view.target === target) {
        this.failure(error);
        this.store[1]("revision", "");
      }
    } finally {
      if (epoch === state.epoch && !controller.signal.aborted && this.view.target === target) this.store[1]("busy", false);
    }
  }
}

export function TeamsDialog(props: { controller: TeamsConnection }) {
  const state = () => props.controller.view;
  const status = () => state().status;
  const current = () => Boolean(state().target && status()?.sessionId === state().target?.id && status()?.generation === state().target?.generation);
  const connectionStatus = () => current() ? status()?.status ?? "disconnected" : "disconnected";
  const active = () => ["connecting", "connected"].includes(connectionStatus());
  const changed = () => !state().busy && Boolean(state().revision && state().revision !== status()?.revision);
  const disabled = () => state().loading || state().busy || !state().revision || changed() ||
    !active() && (state().accountsLoading || !state().accounts?.accounts.some(account => account.id === state().selectedAccountId && account.type === "user"));
  const accountNote = () => state().accountsLoading ? "Checking Azure accounts…"
    : state().accountsError || state().accounts?.error ||
      (state().accounts?.status === "signed_out" ? "No cached account. Run az login."
        : state().accounts?.status === "no_user" ? "No selectable user account. Sign in with your Teams account."
          : state().accounts?.accounts.length && !state().selectedAccountId ? "Select the account to use for Teams." : "");
  const error = () => state().error || (changed() ? "Teams connection changed. Reload status before continuing." : current() ? status()?.error : undefined);
  return <Modal id="teams-dialog" title="Connect Teams" class="confirmation-dialog teams-dialog" initialFocus="teams-close">
    <div class="teams-status" role="status" data-state={connectionStatus()}>
      <span class="teams-status-dot" aria-hidden="true" />
      <span class="teams-status-text">{state().loading ? "Loading…" : connectionStatus() === "connecting" ? "Connecting…"
        : connectionStatus() === "connected" ? "Connected"
          : connectionStatus() === "error" ? "Connection needs attention" : "Disconnected"}</span>
    </div>
    <Show when={error()}><p class="teams-connection-error" role="alert">{error()}</p></Show>
    <ol class="teams-steps">
      <li><div class="teams-step-heading"><h3>Install the Teams bot</h3>
        <a class="button text-button teams-install" aria-label="Get Teams app package" href={TEAMS_BOT_PACKAGE} target="_blank" rel="noopener noreferrer">
          Download app<Icon name="arrow" />
        </a></div>
        <p>Upload the ZIP as a custom app in Teams, then send the bot a message.</p>
      </li>
      <li><div class="teams-step-heading"><h3>Sign in on the server</h3>
        <Button class="button icon-button" aria-label="Refresh Azure accounts" title="Refresh accounts" disabled={state().accountsLoading} aria-busy={state().accountsLoading}
          onClick={() => void props.controller.refreshAccounts()}><Icon name="refresh" /></Button>
        </div>
        <p>Use the same work account as Teams. Server requires CorpNet/VPN.</p>
        <pre class="teams-login-command"><code>az login</code></pre>
        <div class="teams-accounts" role="region" aria-label="Azure CLI accounts" aria-live="polite">
          <For each={state().accounts?.accounts}>{account => <label class="teams-account" data-current={account.current}>
            <input type="radio" name="teams-account" aria-label={`${account.name}${account.tenant ? ` (${account.tenant})` : ""}`}
              checked={Boolean(account.id && state().selectedAccountId === account.id)}
              disabled={!account.id || account.type !== "user" || state().busy || state().accountsLoading}
              onChange={() => { if (account.id) props.controller.selectAccount(account.id); }} />
            <Icon name={account.type === "user" ? "agents" : "machines"} />
            <span class="teams-account-name" title={account.name}>{account.name}</span>
            <span class="teams-account-type">{account.type === "user" ? "User" : account.type === "service" ? "Service" : "Unknown"}</span>
            <Show when={account.current}><span class="teams-account-current">Current</span></Show>
            <Show when={account.tenant && state().accounts!.accounts.filter(item => item.name.toLowerCase() === account.name.toLowerCase()).length > 1}>
              <span class="teams-account-tenant" title={account.tenant}>Tenant {account.tenant}</span>
            </Show>
          </label>}</For>
          <Show when={accountNote()}><p class="teams-account-note">{accountNote()}</p></Show>
        </div>
        <p class="teams-account-note">Select an account without changing the Azure CLI default.</p>
      </li>
      <li><h3>Connect this session</h3></li>
    </ol>
    <div class="dialog-actions">
      <Button class="button icon-button" aria-label="Reload status" title="Reload status" disabled={state().busy || state().loading} aria-busy={state().loading} onClick={() => void props.controller.refresh()}><Icon name="refresh" /></Button>
      <Button id="teams-close" class="button secondary" onClick={() => closeDialog("teams-dialog")}>Close</Button>
      <Button class="button primary" aria-description={state().title} disabled={disabled()} onClick={() => void props.controller.change(active() ? "disconnect" : "connect")}>
        {state().busy ? "Updating…" : active() ? "Disconnect Teams" : "Connect Teams"}
      </Button>
    </div>
  </Modal>;
}
