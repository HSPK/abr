import { createEffect } from "solid-js";
import { createStore } from "solid-js/store";
import type { Command, CommandResult } from "../../../../src/protocol.ts";
import { inspectionSnapshotSchema, type InspectionSnapshot } from "../../../../src/session-inspection-protocol.ts";
import { draftKey, type RuntimeState, type SessionTarget } from "../../app/runtime-state.ts";
import type { UIElements } from "../../shared/dom.ts";
import type { InputComposer } from "../composer/controller.ts";
import type { ImageDrafts } from "../composer/images.ts";
import type { WorkspaceLayout } from "../../app/workspace.ts";
import type { TimelineController } from "../timeline/controller.ts";
import { openDialog, closeDialog, view, onDialogClose } from "../../app/state.ts";
import { validResult } from "../../app/api.ts";
import { isRecord } from "../../shared/guards.ts";
import { commandId } from "../../shared/command-id.ts";
import { RequestFailure, failureMessage, type Request } from "../../shared/request.ts";

type Snapshot = Extract<InspectionSnapshot, { kind: "messages" }>;
type Row = Snapshot["rows"][number];
type MessageCommand = Extract<Command, { kind: "message" }>;
export interface MessageTarget extends SessionTarget { eventId: string; text: string; editable: boolean }
interface Context {
  state: RuntimeState; ui: UIElements; request: Request; input: InputComposer; images: ImageDrafts; layout: WorkspaceLayout;
  timeline: TimelineController; notify(message: string): void; disconnect(message: string): void;
  storeDraft(): void; persist(): void;
  manualRefresh(change: { sessions: true; events: true; commands: true }): void;
}

export class MessageControls {
  private readonly context: Context;
  private target: SessionTarget | null = null;
  private epoch = 0;
  private read: AbortController | null = null;
  private command: MessageCommand | null = null;
  private original: MessageTarget | null = null;
  private row: Row | null = null;
  private readonly store = createStore({
    mode: "queue" as "queue" | "edit" | "withdraw" | "rewind-edit" | "rewind",
    rows: [] as Row[], text: "", historyVersion: "", busy: false, loading: false, error: "", outcome: "",
    unknown: false, truncated: false, supported: false,
  });
  get view() { return this.store[0]; }
  constructor(context: Context) {
    this.context = context;
    onDialogClose("message-controls-dialog", () => { this.read?.abort(); });
    createEffect(() => {
      if (!view.signedIn) {
        this.read?.abort(); this.target = null; this.command = null;
        this.store[1]({ busy: false, loading: false, unknown: false });
        closeDialog("message-controls-dialog");
      }
    });
  }
  private session() {
    return this.epoch === this.context.state.epoch && this.target
      ? this.context.state.sessions.find(item => item.id === this.target!.id && item.generation === this.target!.generation && item.connected)
      : undefined;
  }
  private open(target: SessionTarget) {
    if (this.view.busy) { this.context.notify("A message change is still pending."); return false; }
    if (this.view.unknown && this.command) {
      openDialog("message-controls-dialog");
      this.context.notify("Check the existing message change's receipt before starting another.");
      return false;
    }
    this.read?.abort();
    this.target = { ...target };
    this.epoch = this.context.state.epoch;
    this.command = null; this.original = null; this.row = null;
    this.store[1]({ rows: [], text: "", historyVersion: "", error: "", outcome: "", unknown: false, supported: false });
    openDialog("message-controls-dialog");
    return true;
  }
  openQueue() {
    const target = this.context.state.selection;
    if (!target || !this.open(target)) return;
    this.store[1]("mode", "queue");
    void this.refresh();
  }
  openHistory(target: MessageTarget, edit: boolean) {
    if (edit && (!target.editable || this.context.ui.message.value || this.context.images.has(target))) {
      this.context.notify("Load the full text and clear your current draft before editing. Messages with attachments cannot be restored as text.");
      return;
    }
    if (!this.open(target)) return;
    this.original = { ...target };
    this.store[1]({ mode: edit ? "rewind-edit" : "rewind", text: target.text });
    void this.refresh();
  }
  async refresh() {
    this.read?.abort();
    const controller = new AbortController();
    this.read = controller;
    const session = this.session();
    if (!session?.capabilities.inspection?.includes("messages")) {
      this.store[1]({ loading: false, error: "Update abr and reload this session's extension to enable native message controls." });
      return;
    }
    this.store[1]({ loading: true, error: "" });
    try {
      const query = new URLSearchParams({ kind: "messages", generation: session.generation });
      const reply = await this.context.request(`/api/sessions/${encodeURIComponent(session.id)}/inspect?${query}`, { signal: controller.signal });
      if (controller.signal.aborted || !this.session()) return;
      if (!isRecord(reply) || reply.sessionId !== session.id || reply.generation !== session.generation) throw new RequestFailure("protocol");
      const snapshot = inspectionSnapshotSchema.parse(reply.snapshot);
      if (snapshot.kind !== "messages") throw new RequestFailure("protocol");
      this.store[1]({ rows: snapshot.rows, historyVersion: snapshot.historyVersion ?? "", truncated: snapshot.truncated,
        supported: Boolean(session.capabilities.input?.messageControls?.[this.view.mode.startsWith("rewind") ? "rewind" : "queue"]) });
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof RequestFailure && error.kind === "auth") this.context.disconnect(failureMessage(error));
      else this.store[1]("error", "Could not read native message controls. Reconnect or refresh.");
    } finally { if (this.read === controller) this.store[1]("loading", false); }
  }
  choose(row: Row, edit: boolean) {
    if (this.view.busy || this.view.unknown) return;
    this.row = { ...row };
    this.store[1]({ mode: edit ? "edit" : "withdraw", text: row.text, error: "", outcome: "" });
  }
  setText(text: string) { this.store[1]("text", text); }
  async confirm() {
    const session = this.session();
    if (!session) { this.store[1]("error", "The session disconnected or changed. Reopen message controls."); return; }
    if (this.view.busy || this.view.unknown || this.view.outcome || !this.view.supported || this.view.loading) return;
    const rewind = this.view.mode.startsWith("rewind");
    const { state, ui } = this.context;
    if (rewind && (session.activity !== "idle" || [...state.pendingCommands.values()].some(item => item.command.sessionId === session.id))) {
      this.store[1]("error", "Wait for the session and pending deliveries to become idle."); return;
    }
    if (this.view.mode === "rewind-edit" && (ui.message.value || this.context.images.has(session))) {
      this.store[1]("error", "Your draft changed. Clear it before restoring this message."); return;
    }
    const targetId = rewind ? this.original?.eventId : this.row?.id;
    const expected = rewind ? this.view.historyVersion : this.row?.fingerprint;
    if (!targetId || !expected) { this.store[1]("error", "Refresh native message state before confirming."); return; }
    const epoch = this.epoch;
    const command: MessageCommand = { id: commandId(), sessionId: session.id, generation: session.generation, kind: "message",
      action: rewind ? "rewind" : this.view.mode === "edit" ? "edit" : "withdraw", targetId, expected,
      ...(this.view.mode === "edit" ? { text: this.view.text } : {}) };
    this.command = command;
    this.store[1]({ busy: true, error: "", outcome: "" });
    try {
      const reply = await this.context.request("/api/commands", { method: "POST", body: command });
      if (epoch !== state.epoch || this.command !== command) return;
      if (!isRecord(reply) || !validResult(reply.result, command)) throw new RequestFailure("protocol");
      if (!this.finish(reply.result)) await this.checkOutcome();
    } catch (error) {
      if (epoch !== state.epoch || this.command !== command) return;
      if (error instanceof RequestFailure && error.kind === "auth") this.context.disconnect(failureMessage(error));
      else {
        const rejected = error instanceof RequestFailure && error.kind === "http" && [400, 403, 404, 409, 413, 429].includes(error.status);
        this.store[1]({ unknown: !rejected, error: rejected ? failureMessage(error) : "Outcome unconfirmed. Check the receipt and native history; nothing was resent." });
      }
    } finally { if (epoch === state.epoch) this.store[1]("busy", false); }
  }
  async checkOutcome() {
    const command = this.command, epoch = this.epoch;
    if (!command) return;
    this.store[1]("busy", true);
    try {
      for (let attempt = 0; attempt < 8; attempt++) {
        if (epoch !== this.context.state.epoch || this.command !== command) return;
        const reply = await this.context.request(`/api/commands/${encodeURIComponent(command.id)}`, { timeoutMs: 3000 });
        if (epoch !== this.context.state.epoch || this.command !== command) return;
        if (!isRecord(reply) || !validResult(reply.result, command)) throw new RequestFailure("protocol");
        if (this.finish(reply.result)) return;
        await new Promise(resolve => setTimeout(resolve, 250));
      }
      if (epoch !== this.context.state.epoch || this.command !== command) return;
      this.store[1]({ unknown: true, error: "Change is still pending. Check its receipt; do not resend it." });
    } catch (error) {
      if (epoch !== this.context.state.epoch || this.command !== command) return;
      if (error instanceof RequestFailure && error.kind === "auth") this.context.disconnect(failureMessage(error));
      else this.store[1]({ unknown: true, error: "Receipt unavailable. Nothing was resent; check again after reconnecting." });
    } finally { if (epoch === this.context.state.epoch) this.store[1]("busy", false); }
  }
  private finish(result: CommandResult) {
    const command = this.command;
    if (!command || ["queued", "accepted"].includes(result.status)) return false;
    if (result.status !== "completed") {
      this.store[1]({ unknown: result.status === "delivery_unknown", error: result.error || result.output || "Message change was not confirmed." });
      return true;
    }
    const { state, timeline, ui, input, layout } = this.context;
    if (command.action === "rewind") {
      const session = this.session();
      if (session && timeline.session?.id === session.id) timeline.select({ ...session, lastResponse: undefined }, false);
      if (this.view.mode === "rewind-edit" && this.original) {
        const key = draftKey({ id: command.sessionId, generation: command.generation });
        if (!state.drafts.get(key)?.text) {
          state.drafts.set(key, { text: this.view.text, mode: "immediate" });
          if (state.selection?.id === command.sessionId && state.selection.generation === command.generation && !ui.message.value) {
            ui.message.value = this.view.text; state.inputVersion++; input.update(); layout.resizeComposer(); this.context.storeDraft();
          }
          this.context.persist();
        } else this.context.notify("Conversation rewound. Your newer draft was kept; copy the edited text from this dialog.");
      }
    } else if (this.row?.messageId) timeline.outbox.changeMessage(command.sessionId, command.generation, this.row.messageId, command.action === "edit" ? command.text : undefined);
    this.command = null;
    this.store[1]({ unknown: false, outcome: result.output || "Message updated.", error: "" });
    this.context.manualRefresh({ sessions: true, events: true, commands: true });
    return true;
  }
}
