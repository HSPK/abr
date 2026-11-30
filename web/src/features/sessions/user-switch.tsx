import { createEffect, For, onCleanup, Show } from "solid-js";
import { createStore } from "solid-js/store";
import type { CommandResult } from "../../../../src/protocol.ts";
import { inspectionSnapshotSchema, type AccountOption } from "../../../../src/protocol/session-inspection-protocol.ts";
import { postCommand, rejectedCommand } from "../../app/command-response.ts";
import { MAX_PENDING_COMMANDS, pendingCommand, type NamedSession, type PendingCommand, type RuntimeState, type SessionTarget } from "../../app/runtime-state.ts";
import { closeDialog, dialogOpen, onDialogClose, openDialog, setView, view } from "../../app/state.ts";
import { Button, Modal, Notice } from "../../components/index.ts";
import { sessionUserLabel } from "../../domain/model.ts";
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

const dialog = "user-switch-dialog", notice = "user-switch-notice";
const unconfirmed = "Account switch unconfirmed. Nothing was resent.";
const selectable = (row: AccountOption) => row.supportsInference && row.switchable !== false;
const userCommand = (session: NamedSession) => session.capabilities.input?.slashCommands.find(command => command.name === "user");
const initial = () => ({
  target: null as SessionTarget | null, epoch: 0, title: "", user: "", accounts: [] as AccountOption[],
  selectedAccountId: "", readOnly: false, loading: false, loadError: "", busy: false, attemptId: "",
});

export class SessionUserSwitch {
  private readonly context: Context;
  private readonly store = createStore(initial());
  private readonly attempts = new WeakMap<PendingCommand, { login: string; epoch: number; notified?: boolean }>();
  private controller?: AbortController;
  get view() { return this.store[0]; }
  constructor(context: Context) {
    this.context = context;
    const reset = () => {
      this.controller?.abort();
      this.store[1](initial());
      setView("notices", notice, "");
    };
    const unregister = onDialogClose(dialog, reset);
    createEffect(() => { if (!view.signedIn) reset(); });
    onCleanup(() => { this.controller?.abort(); unregister(); });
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
    const pending = [...this.context.state.pendingCommands.values()].find(record =>
      this.attempts.has(record) && record.command.sessionId === target.id && record.command.generation === target.generation);
    this.store[1]({ ...initial(), target: { id: target.id, generation: target.generation }, epoch: this.context.state.epoch,
      title: session.nativeTitle, user: sessionUserLabel(session.user),
      attemptId: pending?.command.id ?? "", readOnly: userCommand(session)?.usage === "/user [list]" });
    setView("notices", notice, pending ? pending.status === "delivery_unknown" ? unconfirmed : "Waiting for switch confirmation…" : "");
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
    this.attempts.set(record, { epoch, login: selected.login });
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
  command(record: PendingCommand, result: Partial<CommandResult>) {
    const attempt = this.attempts.get(record);
    if (!attempt || attempt.epoch !== this.context.state.epoch) return;
    const current = dialogOpen(dialog) && this.view.attemptId === record.command.id;
    if (record.status === "completed") {
      this.attempts.delete(record);
      if (current) closeDialog(dialog);
      this.context.notify(`Switched user: ${attempt.login}`);
      this.context.refresh({ id: record.command.sessionId, generation: record.command.generation });
    } else if (record.status === "rejected" || record.status === "delivery_unknown" || record.status === "accepted") {
      const rejected = record.status === "rejected";
      if (rejected) this.attempts.delete(record);
      const message = rejected ? result.error || "Copilot rejected the account switch." : unconfirmed;
      if (current) {
        this.store[1]({ busy: false, attemptId: rejected ? "" : record.command.id });
        setView("notices", notice, message);
      } else if (rejected || !attempt.notified) this.context.notify(message);
      attempt.notified = true;
    }
  }
}

export function SessionUserSwitchDialog(props: { controller: SessionUserSwitch }) {
  const state = () => props.controller.view;
  const currentUser = () => {
    const active = state().accounts.find(row => row.active);
    if (!active) return state().user;
    return active.host && active.host !== "github.com" ? `${active.login} (${active.host})` : active.login;
  };
  return <Modal id={dialog} title="Switch user" class="confirmation-dialog user-switch-dialog" initialFocus="user-switch-cancel">
    <div class="user-switch-body">
      <p>{state().title}</p><p class="field-help">Current user: {currentUser()}</p>
      <Show when={state().readOnly}><p class="field-help">This session can list accounts but cannot switch users.</p></Show>
      <Show when={state().loading}><p role="status">Loading accounts…</p></Show>
      <Show when={state().loadError}><p role="alert">{state().loadError}</p></Show>
      <Show when={!state().loadError && !state().loading && !state().accounts.length}><p>No signed-in accounts.</p></Show>
      <div role="radiogroup" aria-label="Signed-in accounts">
        <For each={state().accounts}>{row => <label class="teams-account user-switch-option">
          <input type="radio" name="user-switch-account" checked={row.accountId === state().selectedAccountId}
            disabled={state().readOnly || state().loading || Boolean(state().attemptId) || !selectable(row)}
            onChange={() => props.controller.select(row.accountId)} />
          <span class="teams-account-name">{row.login}</span>
          <Show when={row.active}><span class="teams-account-current">Active</span></Show>
          <span class="teams-account-tenant">{[row.host, row.label, row.kind, row.authSource].filter(Boolean).join(" · ")}</span>
          <Show when={!selectable(row)}><span class="teams-account-tenant">{row.statusMessage || "Not available for this session"}</span></Show>
        </label>}</For>
      </div>
      <Notice id={notice} class={view.notices[notice] === "Waiting for switch confirmation…" ? "field-help" : "notice danger"} alert />
    </div>
    <div class="dialog-actions">
      <Button class="button secondary" disabled={state().busy || state().loading} onClick={() => void props.controller.refresh()}>{state().loadError ? "Retry" : "Refresh"}</Button>
      <Button class="button secondary" id="user-switch-cancel" onClick={() => closeDialog(dialog)}>Cancel</Button>
      <Button class="button primary" disabled={state().loading || state().busy || Boolean(state().attemptId) || !props.controller.candidate}
        onClick={() => void props.controller.confirm()}>{state().busy ? "Switching…" : "Switch user"}</Button>
    </div>
  </Modal>;
}
