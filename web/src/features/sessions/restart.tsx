import { createStore } from "solid-js/store";
import { createEffect } from "solid-js";
import type { Command, CommandResult } from "../../../../src/protocol.ts";
import type { RuntimeState, SessionTarget, NamedSession, PendingCommand } from "../../app/runtime-state.ts";
import { MAX_PENDING_COMMANDS } from "../../app/runtime-state.ts";
import { validResult } from "../../app/api.ts";
import { view, openDialog, closeDialog, onDialogClose } from "../../app/state.ts";
import { commandId, supportsSecureIds } from "../../shared/command-id.ts";
import { isRecord } from "../../shared/guards.ts";
import { RequestFailure, failureMessage, type Request } from "../../shared/request.ts";
import { Modal, Button } from "../../components/index.tsx";

interface RestartContext {
  state: RuntimeState;
  request: Request;
  notify: (message: string) => void;
  disconnect: (message?: string) => void;
  refresh: () => void;
  updateCommand: (record: PendingCommand, status: PendingCommand["status"], result?: Partial<CommandResult>) => void;
}

export class SessionRestart {
  private readonly context: RestartContext;
  private readonly store = createStore<{ target: SessionTarget | null; title: string; epoch: number; busy: boolean; action: "restart" | "exit" }>({
    target: null, title: "", epoch: 0, busy: false, action: "restart",
  });
  private readonly attempts = new Map<string, { epoch: number; record: PendingCommand }>();
  get view() { return this.store[0]; }

  constructor(context: RestartContext) {
    this.context = context;
    onDialogClose("restart-dialog", () => this.store[1]({ target: null, title: "", busy: false }));
    createEffect(() => { if (!view.signedIn) this.attempts.clear(); });
  }

  available(session: NamedSession, name: "restart" | "exit" = "restart") {
    const { state } = this.context;
    for (const [id, attempt] of this.attempts) {
      if (attempt.epoch !== state.epoch || attempt.record.status === "rejected" ||
          state.sessions.some(item => item.id === id && item.generation !== attempt.record.command.generation)) this.attempts.delete(id);
    }
    return state.authenticated && state.online && state.socketStatus.state === "connected" && !state.authBusy &&
      session.connected && session.capabilities.prompt && supportsSecureIds() &&
      Boolean(session.capabilities.input?.slashCommands.some(command => command.name === name)) &&
      !this.attempts.has(session.id) && this.attempts.size < MAX_PENDING_COMMANDS && state.pendingCommands.size < MAX_PENDING_COMMANDS;
  }

  open(target: SessionTarget, action: "restart" | "exit" = "restart") {
    const session = this.context.state.sessions.find(item => item.id === target.id && item.generation === target.generation);
    if (!session || !this.available(session, action)) { this.context.notify("The session or connection changed. Reopen the session menu."); return; }
    this.store[1]({ target: { ...target }, title: session.nativeTitle, epoch: this.context.state.epoch, busy: false, action });
    openDialog("restart-dialog");
  }

  async confirm() {
    const { target, epoch, busy, action } = this.view;
    if (!target || busy || epoch !== this.context.state.epoch) return;
    this.store[1]("busy", true);
    try { await this.submit(target, epoch, action); }
    finally {
      if (epoch === this.context.state.epoch && this.view.target === target) closeDialog("restart-dialog");
    }
  }

  close(target: SessionTarget) { this.open(target, "exit"); }

  private async submit(target: SessionTarget, epoch: number, name: "restart" | "exit") {
    const { state, request, notify, disconnect, refresh, updateCommand } = this.context;
    const label = name === "exit" ? "Close" : "Restart";
    if (epoch !== state.epoch) return;
    const session = state.sessions.find(item => item.id === target.id && item.generation === target.generation);
    if (!session || !this.available(session, name)) {
      notify(`The session or connection changed. Reopen ${label}.`);
      return;
    }
    const command: Command = { id: commandId(), sessionId: target.id, generation: target.generation, kind: "slash",
      text: name === "exit" ? "/exit --all-sessions" : "/restart" };
    const record: PendingCommand = { command, status: "sending", preserveDraft: true };
    this.attempts.set(target.id, { epoch, record });
    state.pendingCommands.set(command.id, record);
    try {
      const data = await request("/api/commands", { method: "POST", body: command });
      if (epoch !== state.epoch) return;
      if (!isRecord(data) || !validResult(data.result, command)) throw new RequestFailure("protocol");
      updateCommand(record, data.result.status, data.result);
    } catch (error) {
      if (epoch !== state.epoch) return;
      if (error instanceof RequestFailure && error.kind === "auth") { disconnect(failureMessage(error)); return; }
      const rejected = error instanceof RequestFailure && error.kind === "http" && error.status >= 400 && error.status < 500 && error.status !== 408;
      record.status = rejected ? "rejected" : "delivery_unknown";
      if (rejected) state.pendingCommands.delete(command.id);
      notify(error instanceof RequestFailure && (error.kind === "network" || [408, 502, 503, 504].includes(error.status))
        ? "Server unreachable" : rejected ? failureMessage(error) : `${label} unconfirmed`);
    } finally {
      if (epoch === state.epoch) refresh();
    }
  }
}

export function SessionRestartDialog(props: { controller: SessionRestart }) {
  const label = () => props.controller.view.action === "exit" ? "Close" : "Restart";
  return <Modal id="restart-dialog" class="confirmation-dialog" title={`${label()} session`} initialFocus="restart-cancel">
    <p>{props.controller.view.title}</p>
    {props.controller.view.action === "exit" && <p>All sessions in the same CLI process will close. Saved history is kept.</p>}
    <div class="dialog-actions">
      <Button id="restart-cancel" class="button" onClick={() => closeDialog("restart-dialog")}>Cancel</Button>
      <Button class="button primary" disabled={props.controller.view.busy} onClick={() => void props.controller.confirm()}>{label()}</Button>
    </div>
  </Modal>;
}
