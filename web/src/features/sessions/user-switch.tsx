import { createEffect, For, onCleanup, Show } from "solid-js";
import { createStore } from "solid-js/store";
import type { CommandResult } from "../../../../src/protocol.ts";
import { inspectionSnapshotSchema, type AccountOption } from "../../../../src/protocol/session-inspection-protocol.ts";
import { postCommand, rejectedCommand } from "../../app/command-response.ts";
import { MAX_PENDING_COMMANDS, pendingCommand, type NamedSession, type PendingCommand, type RuntimeState, type SessionTarget } from "../../app/runtime-state.ts";
import { closeDialog, dialogOpen, onDialogClose, openDialog, setView, view } from "../../app/state.ts";
import { Button, Icon, Modal, Notice } from "../../components/index.ts";
import { commandId, supportsSecureIds } from "../../shared/command-id.ts";
import { isRecord } from "../../shared/guards.ts";
import { failureMessage, RequestFailure, type Request } from "../../shared/request.ts";
import "./user-switch.css";

interface Context {
  state: RuntimeState;
  request: Request;
  notify: (message: string) => void;
  disconnect: (message: string) => void;
  refresh: (switched?: SessionTarget) => void;
  updateCommand: (record: PendingCommand, status: PendingCommand["status"], result?: Partial<CommandResult>) => void;
}

interface SwitchAttempt {
  record: PendingCommand;
  accountId: string;
  login: string;
  host: string;
  epoch: number;
  notified?: boolean;
  awaitingReconnect?: boolean;
  verifyingGeneration?: string;
  reconnectTimer?: ReturnType<typeof setTimeout>;
  pollTimer?: ReturnType<typeof setTimeout>;
}

const dialog = "user-switch-dialog", notice = "user-switch-notice";
const unconfirmed = "Account switch unconfirmed. Nothing was resent.";
const confirming = "Confirming switch…";
const RECONNECT_CONFIRM_TIMEOUT_MS = 8000;
const RECONNECT_POLL_DELAY_MS = 2000;
const selectable = (row: AccountOption) => row.supportsInference && row.switchable !== false;
const userCommand = (session: NamedSession) => session.capabilities.input?.slashCommands.find(command => command.name === "user");
const normalizeHost = (host?: string) => (host ?? "").trim().replace(/^https?:\/\//i, "").replace(/\/+$/, "").toLowerCase();
const displayHost = (host?: string) => { const normalized = normalizeHost(host); return normalized && normalized !== "github.com" ? normalized : ""; };
const isDisconnectError = (error?: string) => /extension disconnected|acceptance is unconfirmed/i.test(error ?? "");
const matchesSessionUser = (session: NamedSession, attempt: Pick<SwitchAttempt, "login" | "host">) => {
  if (!session.connected || !session.user) return false;
  if (session.user.login.toLowerCase() !== attempt.login.toLowerCase()) return false;
  const expectedHost = normalizeHost(attempt.host), actualHost = normalizeHost(session.user.host);
  return !expectedHost || !actualHost || expectedHost === actualHost;
};
const initial = () => ({
  target: null as SessionTarget | null, epoch: 0, accounts: [] as AccountOption[],
  selectedAccountId: "", readOnly: false, loading: false, loadError: "", busy: false, attemptId: "",
});

export class SessionUserSwitch {
  private readonly context: Context;
  private readonly store = createStore(initial());
  private readonly attempts = new Map<string, SwitchAttempt>();
  private controller?: AbortController;
  get view() { return this.store[0]; }
  constructor(context: Context) {
    this.context = context;
    const resetDialog = () => {
      this.controller?.abort();
      this.store[1](initial());
      setView("notices", notice, "");
    };
    const clearAttempts = () => {
      for (const attempt of this.attempts.values()) this.clearTimers(attempt);
      this.attempts.clear();
    };
    const unregister = onDialogClose(dialog, resetDialog);
    createEffect(() => {
      if (!view.signedIn) {
        clearAttempts();
        resetDialog();
      }
    });
    onCleanup(() => {
      this.controller?.abort();
      clearAttempts();
      unregister();
    });
  }
  private clearTimers(attempt: SwitchAttempt) {
    if (attempt.reconnectTimer) { clearTimeout(attempt.reconnectTimer); attempt.reconnectTimer = undefined; }
    if (attempt.pollTimer) { clearTimeout(attempt.pollTimer); attempt.pollTimer = undefined; }
  }
  available(session: NamedSession) {
    const { state } = this.context;
    return state.authenticated && state.online && state.socketStatus.state === "connected" && !state.authBusy &&
      session.connected && session.adapter === "extension" && session.capabilities.prompt &&
      Boolean(session.capabilities.inspection?.includes("accounts")) && Boolean(userCommand(session)) &&
      supportsSecureIds() && state.pendingCommands.size < MAX_PENDING_COMMANDS;
  }
  private session(target: SessionTarget) {
    return this.context.state.sessions.find(session => session.id === target.id && session.generation === target.generation);
  }
  open(target: SessionTarget) {
    const session = this.session(target);
    if (!session || !this.available(session)) { this.context.notify("The session or connection changed. Reopen the session menu."); return; }
    const pending = [...this.attempts.values()].find(entry =>
      entry.epoch === this.context.state.epoch && entry.record.command.sessionId === target.id &&
      (entry.record.command.generation === target.generation || entry.awaitingReconnect));
    this.store[1]({ ...initial(), target: { id: target.id, generation: target.generation }, epoch: this.context.state.epoch,
      busy: Boolean(pending?.awaitingReconnect), attemptId: pending?.record.command.id ?? "",
      readOnly: userCommand(session)?.usage === "/user [list]" });
    setView("notices", notice, pending
      ? pending.awaitingReconnect ? confirming : pending.record.status === "delivery_unknown" ? unconfirmed : confirming
      : "");
    openDialog(dialog);
    void this.refresh();
  }
  async refresh() {
    const { target, epoch, busy } = this.view;
    if (!target || busy || epoch !== this.context.state.epoch) return;
    this.controller?.abort();
    const controller = this.controller = new AbortController();
    const current = () => !controller.signal.aborted && dialogOpen(dialog) && this.view.target === target && epoch === this.context.state.epoch;
    this.store[1]({ loading: true, loadError: "" });
    try {
      const query = new URLSearchParams({ generation: target.generation, kind: "accounts" });
      const reply = await this.context.request(`/api/sessions/${encodeURIComponent(target.id)}/inspect?${query}`, { signal: controller.signal });
      if (!current()) return;
      if (!isRecord(reply) || reply.sessionId !== target.id || reply.generation !== target.generation) throw new RequestFailure("protocol");
      const snapshot = inspectionSnapshotSchema.safeParse(reply.snapshot);
      if (!snapshot.success || snapshot.data.kind !== "accounts") throw new RequestFailure("protocol");
      const rows = snapshot.data.rows;
      if (new Set(rows.map(row => row.accountId)).size !== rows.length) throw new RequestFailure("protocol");
      const selected = rows.find(row => row.accountId === this.view.selectedAccountId && selectable(row)) ?? rows.find(row => row.active);
      this.store[1]({ accounts: rows, selectedAccountId: selected?.accountId ?? "" });
    } catch (error) {
      if (!current()) return;
      if (error instanceof RequestFailure && error.kind === "auth") this.context.disconnect(failureMessage(error));
      else this.store[1]({ accounts: [], loadError: failureMessage(error) });
    } finally { if (current()) this.store[1]("loading", false); }
  }
  select(id: string) {
    if (!this.view.busy && !this.view.loading && !this.view.attemptId) this.store[1]("selectedAccountId", id);
  }
  get candidate() {
    return !this.view.readOnly && this.view.accounts.find(row => row.accountId === this.view.selectedAccountId && !row.active && selectable(row));
  }
  async confirm() {
    const { state, request, updateCommand, disconnect } = this.context;
    const { target, epoch, loading, busy, attemptId } = this.view, selected = this.candidate;
    if (!selected || !target || loading || busy || attemptId || epoch !== state.epoch) return;
    const session = this.session(target);
    if (!session || !this.available(session) || userCommand(session)?.usage === "/user [list]") {
      setView("notices", notice, "The session or connection changed. Reopen Switch user."); return;
    }
    const command = { id: commandId(), sessionId: target.id, generation: target.generation, kind: "slash" as const, text: `/user switch ${selected.accountId}` };
    const record = pendingCommand(command, { preserveDraft: true });
    this.attempts.set(command.id, { record, accountId: selected.accountId, login: selected.login, host: selected.host ?? "", epoch });
    state.pendingCommands.set(command.id, record);
    this.store[1]({ busy: true, attemptId: command.id });
    setView("notices", notice, "");
    try {
      const result = await postCommand(request, command);
      if (epoch === state.epoch) updateCommand(record, result.status, result);
    } catch (error) {
      if (epoch !== state.epoch) return;
      if (error instanceof RequestFailure && error.kind === "auth") { disconnect(failureMessage(error)); return; }
      updateCommand(record, rejectedCommand(error) ? "rejected" : "delivery_unknown", { error: failureMessage(error) });
    } finally {
      if (epoch === state.epoch && state.pendingCommands.has(command.id)) this.context.refresh();
    }
  }
  private completeAttempt(attempt: SwitchAttempt, target: SessionTarget) {
    const id = attempt.record.command.id;
    if (this.attempts.get(id) !== attempt) return;
    this.clearTimers(attempt);
    this.attempts.delete(id);
    this.context.state.pendingCommands.delete(id);
    if (dialogOpen(dialog) && this.view.attemptId === id) closeDialog(dialog);
    this.context.notify(`Switched user: ${attempt.login}`);
    this.context.refresh(target);
  }
  private markUnconfirmed(attempt: SwitchAttempt) {
    const id = attempt.record.command.id;
    if (this.attempts.get(id) !== attempt || attempt.epoch !== this.context.state.epoch) return;
    this.clearTimers(attempt);
    attempt.awaitingReconnect = false;
    const current = dialogOpen(dialog) && this.view.attemptId === id;
    if (current) {
      this.store[1]({ busy: false, attemptId: id });
      setView("notices", notice, unconfirmed);
    } else if (!attempt.notified) this.context.notify(unconfirmed);
    attempt.notified = true;
  }
  private async verifyReconnectedAccounts(attempt: SwitchAttempt, session: NamedSession) {
    const { state, request } = this.context;
    const generation = session.generation;
    attempt.verifyingGeneration = generation;
    try {
      const query = new URLSearchParams({ generation, kind: "accounts" });
      const reply = await request(`/api/sessions/${encodeURIComponent(session.id)}/inspect?${query}`);
      if (attempt.epoch !== state.epoch || this.attempts.get(attempt.record.command.id) !== attempt) return;
      if (!isRecord(reply) || reply.sessionId !== session.id || reply.generation !== generation) return;
      const snapshot = inspectionSnapshotSchema.safeParse(reply.snapshot);
      if (!snapshot.success || snapshot.data.kind !== "accounts") return;
      const active = snapshot.data.rows.find(row => row.active);
      if (active?.accountId === attempt.accountId) {
        this.completeAttempt(attempt, { id: session.id, generation });
      } else if (active && attempt.awaitingReconnect) {
        this.markUnconfirmed(attempt);
      }
    } catch {
      // Leave reconnect timeout to settle if inspection fails while extension initializes.
    }
  }
  syncSessions() {
    const { state } = this.context;
    for (const attempt of [...this.attempts.values()]) {
      if (attempt.epoch !== state.epoch) {
        this.clearTimers(attempt);
        this.attempts.delete(attempt.record.command.id);
        continue;
      }
      if (attempt.record.status !== "delivery_unknown" && !attempt.awaitingReconnect) continue;
      const session = state.sessions.find(entry => entry.id === attempt.record.command.sessionId);
      if (!session || !session.connected || session.generation === attempt.record.command.generation) continue;
      if (matchesSessionUser(session, attempt)) {
        this.completeAttempt(attempt, { id: session.id, generation: session.generation });
        continue;
      }
      if (attempt.verifyingGeneration !== session.generation && session.capabilities.inspection?.includes("accounts")) {
        void this.verifyReconnectedAccounts(attempt, session);
      }
    }
  }
  command(record: PendingCommand, result: Partial<CommandResult>) {
    const attempt = this.attempts.get(record.command.id);
    if (!attempt || attempt.epoch !== this.context.state.epoch) return;
    const current = dialogOpen(dialog) && this.view.attemptId === record.command.id;
    if (record.status === "completed") {
      this.completeAttempt(attempt, { id: record.command.sessionId, generation: record.command.generation });
    } else if (record.status === "rejected") {
      this.clearTimers(attempt);
      this.attempts.delete(record.command.id);
      const message = result.error || "Copilot rejected the account switch.";
      if (current) {
        this.store[1]({ busy: false, attemptId: "" });
        setView("notices", notice, message);
      } else this.context.notify(message);
    } else if (record.status === "delivery_unknown" || record.status === "accepted") {
      if (record.status === "delivery_unknown" && isDisconnectError(result.error)) {
        if (!attempt.awaitingReconnect && !attempt.notified) {
          attempt.awaitingReconnect = true;
          if (current) {
            this.store[1]({ busy: true, attemptId: record.command.id });
            setView("notices", notice, confirming);
          }
          attempt.reconnectTimer = setTimeout(() => this.markUnconfirmed(attempt), RECONNECT_CONFIRM_TIMEOUT_MS);
          attempt.pollTimer = setTimeout(() => {
            if (attempt.awaitingReconnect && attempt.epoch === this.context.state.epoch) this.context.refresh();
          }, RECONNECT_POLL_DELAY_MS);
        }
        this.syncSessions();
        return;
      }
      this.markUnconfirmed(attempt);
    }
  }
}

export function SessionUserSwitchDialog(props: { controller: SessionUserSwitch }) {
  const state = () => props.controller.view;
  const refreshLabel = () => state().loadError ? "Retry" : "Refresh";
  return <Modal id={dialog} title="Switch user" class="confirmation-dialog user-switch-dialog" initialFocus="user-switch-cancel"
    actions={<Button class="button icon-button" aria-label={refreshLabel()} title={refreshLabel()}
      disabled={state().busy || state().loading} onClick={() => void props.controller.refresh()}>
      <Icon name="refresh" />
    </Button>}>
    <div class="user-switch-body">
      <Show when={state().loading}><p class="user-switch-state" role="status">Loading…</p></Show>
      <Show when={state().loadError}><p class="user-switch-state user-switch-error" role="alert">{state().loadError}</p></Show>
      <Show when={!state().loadError && !state().loading && !state().accounts.length}><p class="user-switch-state">No signed-in accounts.</p></Show>
      <Show when={state().accounts.length > 0}>
        <div class="user-switch-list" role="radiogroup" aria-label="Signed-in accounts">
          <For each={state().accounts}>{row => {
            const canSelect = () => selectable(row);
            const selected = () => row.accountId === state().selectedAccountId;
            const disabled = () => state().readOnly || state().loading || Boolean(state().attemptId) || !canSelect();
            const host = () => displayHost(row.host);
            return <label class="user-switch-option" classList={{ active: row.active, selected: selected(), disabled: disabled() }}
              title={!canSelect() ? (row.statusMessage || "Unavailable") : undefined}>
              <input type="radio" class="user-switch-radio" name="user-switch-account" checked={selected()}
                disabled={disabled()} onChange={() => props.controller.select(row.accountId)} />
              <span class="user-switch-main">
                <span class="user-switch-login">{row.login}</span>
                <Show when={host()}>{value => <span class="user-switch-host">{value()}</span>}</Show>
              </span>
              <Show when={row.active}>
                <span class="user-switch-badge"><span class="user-switch-dot" aria-hidden="true" />Active</span>
              </Show>
              <Show when={!row.active && !canSelect()}>
                <span class="user-switch-unavailable">Unavailable</span>
              </Show>
            </label>;
          }}</For>
        </div>
      </Show>
      <Notice id={notice} class={view.notices[notice] === confirming ? "user-switch-state" : "notice danger"} alert={view.notices[notice] !== confirming} />
    </div>
    <div class="dialog-actions">
      <Button class="button secondary" id="user-switch-cancel" onClick={() => closeDialog(dialog)}>Cancel</Button>
      <Button class="button primary" disabled={state().loading || state().busy || Boolean(state().attemptId) || !props.controller.candidate}
        onClick={() => void props.controller.confirm()}>{state().busy ? "Switching…" : "Switch user"}</Button>
    </div>
  </Modal>;
}
