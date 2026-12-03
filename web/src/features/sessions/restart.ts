import { createEffect, onCleanup } from "solid-js";
import type { Command, CommandResult } from "../../../../src/protocol.ts";
import { isListedSession } from "../../../../src/sessions/session-visibility.ts";
import type { RuntimeState, SessionTarget, NamedSession, PendingCommand } from "../../app/runtime-state.ts";
import { MAX_PENDING_COMMANDS, pendingCommand } from "../../app/runtime-state.ts";
import { postCommand, rejectedCommand } from "../../app/command-response.ts";
import { view } from "../../app/state.ts";
import { commandId, supportsSecureIds } from "../../shared/command-id.ts";
import { requestSessionClose } from "./close-confirmation.tsx";
import { RequestFailure, failureMessage, type Request } from "../../shared/request.ts";

interface RestartContext {
  state: RuntimeState;
  request: Request;
  notify: (message: string) => void;
  disconnect: (message?: string) => void;
  refresh: () => void;
  closeSelection(target: SessionTarget): (() => void) | undefined;
  renderSessions(): void;
  restartChanged(): void;
  updateCommand: (record: PendingCommand, status: PendingCommand["status"], result?: Partial<CommandResult>) => void;
}
interface LifecycleAttempt {
  epoch: number; record: PendingCommand; title: string; action: "restart" | "exit"; hidden: boolean;
  restore?: () => void; timer?: ReturnType<typeof setTimeout>; checkExit?: boolean;
  restartWait?: "check" | "unconfirmed";
}
const RESTART_CHECK_MS = 6000;

export class SessionRestart {
  private readonly context: RestartContext;
  private readonly attempts = new Map<string, LifecycleAttempt>();

  constructor(context: RestartContext) {
    this.context = context;
    const clear = () => { for (const a of this.attempts.values()) clearTimeout(a.timer); this.attempts.clear(); };
    createEffect(() => { if (!view.signedIn) clear(); });
    onCleanup(clear);
  }

  get hasAttempts() { return this.attempts.size > 0; }
  restarting(session: SessionTarget & { connected: boolean }) {
    const attempt = this.attempts.get(session.id);
    return attempt?.action === "restart" && attempt.epoch === this.context.state.epoch &&
      attempt.restartWait !== "unconfirmed" &&
      (!session.connected || attempt.record.command.generation === session.generation);
  }
  hidden(session: SessionTarget) {
    const a = this.attempts.get(session.id);
    return a?.hidden === true && a.record.command.generation === session.generation && a.epoch === this.context.state.epoch;
  }

  reconcile() {
    if (!this.hasAttempts) return;
    const { state } = this.context;
    const inventory = new Map(state.sessions.map(s => [s.id, s]));
    for (const [id, attempt] of this.attempts) {
      const session = inventory.get(id);
      if (!session || attempt.epoch !== state.epoch || (attempt.action === "restart" ? session.connected && session.generation !== attempt.record.command.generation :
        !isListedSession(session) || session.generation !== attempt.record.command.generation)) {
        clearTimeout(attempt.timer); this.attempts.delete(id);
        if (attempt.action === "restart") state.pendingCommands.delete(attempt.record.command.id);
      } else if (attempt.restartWait === "check") {
        // Release the UI lock, not the duplicate guard: a queued restart can still execute later.
        attempt.restartWait = "unconfirmed";
        this.context.restartChanged();
        const queued = ["accepted", "completed"].includes(attempt.record.status);
        this.context.notify(`${attempt.title}: ${queued ? "Copilot queued the restart but has not reconnected." : "Restart is not confirmed."} Check the CLI terminal. Nothing was resent.`);
      } else if (attempt.checkExit && attempt.hidden && session.connected) {
        this.reveal(attempt, "CLI exit is still unconfirmed. Nothing was resent.");
      }
    }
  }
  available(session: NamedSession, name: "restart" | "exit" = "restart") {
    const { state } = this.context;
    return state.authenticated && state.online && state.socketStatus.state === "connected" && !state.authBusy &&
      session.connected && session.capabilities.prompt && supportsSecureIds() &&
      Boolean(session.capabilities.input?.slashCommands.some(command => command.name === name)) &&
      !this.attempts.has(session.id) && this.attempts.size < MAX_PENDING_COMMANDS && state.pendingCommands.size < MAX_PENDING_COMMANDS;
  }

  restart(target: SessionTarget) { return this.submit(target, this.context.state.epoch, "restart"); }
  close(target: SessionTarget) {
    const { state, notify } = this.context, epoch = state.epoch;
    const session = state.sessions.find(item => item.id === target.id && item.generation === target.generation);
    if (!session || !this.available(session, "exit")) { notify("The session or connection changed. Reopen Close session."); return; }
    requestSessionClose(session.title, () => void this.submit(target, epoch, "exit"));
  }

  private reveal(attempt: LifecycleAttempt, message: string) {
    clearTimeout(attempt.timer);
    attempt.hidden = false;
    this.context.renderSessions(); attempt.restore?.(); delete attempt.restore;
    this.context.notify(`${attempt.title}: ${message}`);
  }

  command(record: PendingCommand, result: Partial<CommandResult>) {
    const { state } = this.context, id = record.command.sessionId;
    const a = this.attempts.get(id);
    if (!a || a.record !== record || a.epoch !== state.epoch) return;
    if (a.action === "restart") {
      if (record.status === "rejected") {
        clearTimeout(a.timer);
        this.attempts.delete(id);
        this.context.restartChanged();
        this.context.notify(`${a.title}: Restart rejected: ${result.error || "Copilot rejected the request."}`);
      }
      return;
    }
    if (record.status === "rejected") {
      this.attempts.delete(id);
      this.reveal(a, `Close rejected: ${result.error || "Copilot rejected the request."}`);
    } else if (record.status === "delivery_unknown" && a.hidden) {
      this.reveal(a, "Close unconfirmed; check the session status. Nothing was resent.");
    } else if ((record.status === "accepted" || record.status === "completed") && a.hidden && !a.timer) {
      // An accepted exit is not proof that the CLI has stopped.
      a.timer = setTimeout(() => {
        if (this.attempts.get(id) !== a || state.epoch !== a.epoch) return;
        a.checkExit = true;
        this.context.refresh();
      }, 15000);
    }
  }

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
    const record = pendingCommand(command, { preserveDraft: true });
    const attempt: LifecycleAttempt = { epoch, record, title: session.title, action: name, hidden: name === "exit" };
    this.attempts.set(target.id, attempt);
    state.pendingCommands.set(command.id, record);
    if (name === "exit") {
      attempt.restore = this.context.closeSelection(target);
      this.context.renderSessions();
    } else {
      this.context.restartChanged();
      attempt.timer = setTimeout(() => {
        if (this.attempts.get(target.id) !== attempt || state.epoch !== epoch) return;
        attempt.restartWait = "check";
        refresh();
      }, RESTART_CHECK_MS);
    }
    try {
      const result = await postCommand(request, command);
      if (epoch !== state.epoch) return;
      updateCommand(record, result.status, result);
    } catch (error) {
      if (epoch !== state.epoch) return;
      if (error instanceof RequestFailure && error.kind === "auth") { disconnect(failureMessage(error)); return; }
      const rejected = rejectedCommand(error);
      updateCommand(record, rejected ? "rejected" : "delivery_unknown", { error: failureMessage(error) });
    } finally {
      if (epoch === state.epoch) refresh();
    }
  }
}
