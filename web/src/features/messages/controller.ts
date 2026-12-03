import { createEffect } from "solid-js";
import { createStore } from "solid-js/store";
import type { BridgeEvent, Command, CommandResult } from "../../../../src/protocol.ts";
import { inspectionSnapshotSchema } from "../../../../src/protocol/session-inspection-protocol.ts";
import type { RuntimeState, SessionTarget } from "../../app/runtime-state.ts";
import type { createTargetedSubmit } from "../../app/targeted-commands.ts";
import type { TimelineController } from "../timeline/controller.ts";
import { view } from "../../app/state.ts";
import { postCommand, readCommandReceipt } from "../../app/command-response.ts";
import { isRecord } from "../../shared/guards.ts";
import { commandId } from "../../shared/command-id.ts";
import { RequestFailure, failureMessage, type Request } from "../../shared/request.ts";

type MessageCommand = Extract<Command, { kind: "message" }>;
export interface MessageTarget extends SessionTarget { eventId: string; text: string; editable: boolean }
interface Context {
  state: RuntimeState; request: Request; editSubmission: ReturnType<typeof createTargetedSubmit>;
  timeline: TimelineController; notify(message: string): void; disconnect(message: string): void;
  manualRefresh(change: { sessions: true; events: true; commands: true }): void;
}

export class MessageControls {
  private readonly context: Context;
  private target: SessionTarget | null = null;
  private epoch = 0;
  private read: AbortController | null = null;
  private command: MessageCommand | null = null;
  private original: MessageTarget | null = null;
  private readonly store = createStore({
    mode: "rewind" as "rewind-edit" | "rewind",
    text: "", historyVersion: "", busy: false, loading: false, error: "", outcome: "",
    unknown: false, supported: false, recovery: false, sessionTitle: "",
    inline: null as MessageTarget | null,
  });
  get view() { return this.store[0]; }
  constructor(context: Context) {
    this.context = context;
    createEffect(() => {
      if (!view.signedIn) {
        this.read?.abort(); this.target = null; this.command = null;
        this.original = null;
        this.store[1]({ busy: false, loading: false, unknown: false, inline: null, text: "", recovery: false, sessionTitle: "" });
      }
    });
  }
  private session() {
    return this.epoch === this.context.state.epoch && this.target
      ? this.context.state.sessions.find(item => item.id === this.target!.id && item.generation === this.target!.generation && item.connected && !item.restarting)
      : undefined;
  }
  private open(target: SessionTarget) {
    if (this.view.busy) { this.context.notify("A message change is still pending."); return false; }
    if (this.view.unknown && this.command) {
      this.store[1]({ recovery: true, inline: null });
      this.context.notify("Check the existing message change's receipt before starting another.");
      return false;
    }
    if (this.view.recovery || this.view.inline && !this.view.outcome) {
      this.context.notify("Finish or dismiss the previous message action first.");
      return false;
    }
    this.read?.abort();
    this.target = { ...target };
    this.epoch = this.context.state.epoch;
    this.command = null; this.original = null;
    this.store[1]({ text: "", historyVersion: "", error: "", outcome: "", unknown: false, supported: false, inline: null,
      recovery: false, sessionTitle: this.context.state.sessions.find(session => session.id === target.id)?.title ?? target.id });
    return true;
  }
  openHistory(target: MessageTarget, edit: boolean) {
    if (edit && !target.editable) {
      this.context.notify("Load the full text before editing. Messages with attachments cannot be edited as text.");
      return;
    }
    if (!this.open(target)) return;
    this.original = { ...target };
    this.store[1]({ mode: edit ? "rewind-edit" : "rewind", text: target.text, inline: { ...target } });
  }
  editing(event: BridgeEvent) {
    const target = this.view.inline;
    return Boolean(target && target.id === event.sessionId && target.eventId === event.id);
  }
  cancelHistory() {
    if (this.view.busy || this.view.unknown) return;
    this.read?.abort();
    this.original = null;
    this.command = null;
    this.store[1]({ inline: null, text: "", error: "", outcome: "", recovery: false });
  }
  private async refresh() {
    this.read?.abort();
    const controller = new AbortController();
    this.read = controller;
    const session = this.session();
    if (!session?.capabilities.inspection?.includes("messages")) {
      this.store[1]({ loading: false, error: "Update abr and reload this session's extension to enable native message controls." });
      return false;
    }
    this.store[1]({ loading: true, error: "" });
    try {
      const query = new URLSearchParams({ kind: "messages", generation: session.generation });
      const reply = await this.context.request(`/api/sessions/${encodeURIComponent(session.id)}/inspect?${query}`, { signal: controller.signal });
      if (controller.signal.aborted) return;
      if (!this.session()) throw new Error("Session changed");
      if (!isRecord(reply) || reply.sessionId !== session.id || reply.generation !== session.generation) throw new RequestFailure("protocol");
      const snapshot = inspectionSnapshotSchema.parse(reply.snapshot);
      if (snapshot.kind !== "messages") throw new RequestFailure("protocol");
      this.store[1]({ historyVersion: snapshot.historyVersion ?? "",
        supported: Boolean(session.capabilities.input?.messageControls?.rewind) });
      return true;
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof RequestFailure && error.kind === "auth") this.context.disconnect(failureMessage(error));
      else this.store[1]("error", "Could not read native message controls. Reconnect or refresh.");
      return false;
    } finally { if (this.read === controller) this.store[1]("loading", false); }
  }
  setText(text: string) {
    if (!this.view.busy && !this.view.unknown) this.store[1]("text", text);
  }
  async confirm() {
    if (this.view.busy || this.view.unknown || this.view.outcome || this.view.loading) return;
    const session = this.session();
    if (!session) { this.store[1]("error", "The session disconnected or changed. Reopen the message action."); return; }
    const { state } = this.context;
    if (session.activity !== "idle" || [...state.pendingCommands.values()].some(item => item.command.sessionId === session.id)) {
      this.store[1]("error", "Wait for the session and pending deliveries to become idle."); return;
    }
    const epoch = this.epoch;
    const original = this.original;
    this.command = null;
    this.store[1]({ busy: true, error: "", outcome: "" });
    try {
      if (this.view.mode === "rewind-edit") this.context.editSubmission.validate(session, this.view.text, this.context.timeline);
      if (!await this.refresh()) return;
      if (epoch !== state.epoch || this.original !== original) return;
      if (!this.session()) { this.store[1]("error", "The session disconnected or changed. Nothing was sent."); return; }
      if (!this.view.supported) { this.store[1]("error", "This session does not support native message changes. Reload its extension."); return; }
      const targetId = original?.eventId;
      const expected = this.view.historyVersion;
      if (!targetId || !expected) { this.store[1]("error", "Refresh native message state before confirming."); return; }
      const command: MessageCommand = { id: commandId(), sessionId: session.id, generation: session.generation, kind: "message",
        action: "rewind", targetId, expected };
      this.command = command;
      const result = await postCommand(this.context.request, command);
      if (epoch !== state.epoch || this.command !== command) return;
      if (!await this.finish(result)) await this.pollOutcome();
    } catch (error) {
      if (epoch !== state.epoch || this.original !== original) return;
      if (error instanceof RequestFailure && error.kind === "auth") this.context.disconnect(failureMessage(error));
      else {
        const rejected = !this.command || error instanceof RequestFailure && error.kind === "http" && [400, 403, 404, 409, 413, 429].includes(error.status);
        this.store[1]({ unknown: !rejected, error: rejected ? error instanceof Error ? error.message : failureMessage(error)
          : "Outcome unconfirmed. Check the receipt and native history; nothing was resent." });
      }
    } finally { if (epoch === state.epoch) this.settled(); }
  }
  async checkOutcome() {
    if (this.view.busy) return;
    await this.pollOutcome();
  }
  private async pollOutcome() {
    const command = this.command, epoch = this.epoch;
    if (!command) return;
    this.store[1]("busy", true);
    try {
      for (let attempt = 0; attempt < 8; attempt++) {
        if (epoch !== this.context.state.epoch || this.command !== command) return;
        const result = await readCommandReceipt(this.context.request, command, { timeoutMs: 3000 });
        if (epoch !== this.context.state.epoch || this.command !== command) return;
        if (!result) throw new RequestFailure("http", 404);
        if (await this.finish(result)) return;
        await new Promise(resolve => setTimeout(resolve, 250));
      }
      if (epoch !== this.context.state.epoch || this.command !== command) return;
      this.store[1]({ unknown: true, error: "Change is still pending. Check its receipt; do not resend it." });
    } catch (error) {
      if (epoch !== this.context.state.epoch || this.command !== command) return;
      if (error instanceof RequestFailure && error.kind === "auth") this.context.disconnect(failureMessage(error));
      else this.store[1]({ unknown: true, error: "Receipt unavailable. Nothing was resent; check again after reconnecting." });
    } finally { if (epoch === this.context.state.epoch) this.settled(); }
  }
  private settled() {
    this.store[1]("busy", false);
    if (this.original && this.view.error && (this.view.unknown ||
        !this.context.timeline.list.items.some(item => item.event.id === this.original!.eventId))) {
      this.store[1]({ recovery: true, inline: null });
    }
  }
  private async finish(result: CommandResult) {
    const command = this.command;
    if (!command || ["queued", "accepted"].includes(result.status)) return false;
    if (result.status !== "completed") {
      this.store[1]({ unknown: result.status === "delivery_unknown", error: result.error || result.output || "Message change was not confirmed." });
      return true;
    }
    const { timeline } = this.context;
    this.command = null;
    if (command.action === "rewind") {
      const session = this.session();
      if (session && timeline.session?.id === session.id) timeline.select({ ...session, lastResponse: undefined }, false);
      if (this.view.mode === "rewind-edit" && this.original) {
        const epoch = this.epoch;
        try {
          const sent = await this.context.editSubmission.submit({ id: command.sessionId, generation: command.generation }, this.view.text, timeline);
          if (epoch !== this.context.state.epoch) return true;
          if (!sent || sent.status === "rejected" || sent.status === "delivery_unknown") {
            this.recoverEdit(sent?.status === "delivery_unknown" ? "Edited message delivery is unconfirmed. Nothing was resent; check native history."
              : `Conversation rewound, but the edit was not delivered: ${sent?.error || "Session changed"}.`);
            return true;
          }
        } catch (error) {
          if (epoch !== this.context.state.epoch) return true;
          this.recoverEdit(`Conversation rewound, but the edit was not sent: ${error instanceof Error ? error.message : failureMessage(error)}`);
          return true;
        }
      }
    }
    this.store[1]({ unknown: false, outcome: result.output || "Message updated.", error: "", inline: null, recovery: false });
    this.context.manualRefresh({ sessions: true, events: true, commands: true });
    return true;
  }
  private recoverEdit(error: string) {
    this.store[1]({ inline: null, unknown: false, outcome: "Edited text kept below. Copy it before dismissing.", error, recovery: true });
    this.context.manualRefresh({ sessions: true, events: true, commands: true });
  }
}
