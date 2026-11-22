import type { Command, CommandResult as Result } from "../../../src/protocol.ts";
import type { UIElements } from "../shared/dom.ts";
import type { InputComposer } from "../features/composer/controller.ts";
import { slashName } from "../features/composer/controller.ts";
import type { WorkspaceLayout } from "./workspace.ts";
import { MAX_PENDING_COMMANDS, modelChangePending } from "./runtime-state.ts";
import type { RuntimeState, SessionTarget, NamedSession, PendingCommand, ComposerCommand } from "./runtime-state.ts";
import type { Request } from "../shared/request.ts";
import { RequestFailure, failureMessage } from "../shared/request.ts";
import { commandId, supportsSecureIds } from "../shared/command-id.ts";
import { isRecord as object } from "../shared/guards.ts";
import type { SyncChange } from "../shared/connection.ts";
import { validResult } from "./api.ts";
import type { TimelineController } from "../features/timeline/controller.ts";
import type { ImageDrafts } from "../features/composer/images.ts";
import { MAX_PENDING_INPUT_BYTES } from "../../../extensions/copilot/image-input.mjs";
import { postCommand, rejectedCommand } from "./command-response.ts";
interface CommandContext {
  timeline: TimelineController;
  state: RuntimeState;
  ui: UIElements;
  input: InputComposer;
  images: ImageDrafts;
  layout: WorkspaceLayout;
  request: Request;
  safe: (value: unknown) => string;
  notice: (id: string, message?: string) => void;
  notify: (message: string) => void;
  currentSession: () => NamedSession | undefined;
  confirmedTarget: () => NamedSession | null;
  controls: () => void;
  storeDraft: () => void;
  renderDraftIndicator: (id: string) => void;
  requestSync: (change?: SyncChange, delay?: number) => void;
  disconnect: (message?: string) => void;
  refreshBinding: () => void;
  connection: (message: string, tone?: string) => void;
  draftKey: (target: SessionTarget) => string;
  onCommand?: (record: PendingCommand, result: Partial<Result>) => void;
}

export function createCommands(context: CommandContext) {
  const { timeline, state, ui, input, images, layout, request, safe, notice, notify, currentSession, confirmedTarget, controls, storeDraft, renderDraftIndicator, requestSync, disconnect, refreshBinding, connection, draftKey } = context;

  function unresolved(record: PendingCommand) {
    return record.status === "queued" || record.status === "sending" || record.status === "delivery_unknown";
  }

  function updateCommand(record: PendingCommand, status: PendingCommand["status"], result: Partial<Result> = {}) {
    const previousStatus = record.status;
    record.status = status;
    timeline.outbox.update(record.command.id, status, result);
    context.onCommand?.(record, result);
    const lifecycle = record.preserveDraft && record.command.kind === "slash" ? slashName(record.command.text) : null;
    if ((lifecycle === "exit" || lifecycle === "restart") && previousStatus !== status) {
      const label = lifecycle === "exit" ? "Close" : "Restart";
      const title = state.sessions.find(session => session.id === record.command.sessionId)?.title ?? record.command.sessionId;
      const message = status === "rejected" ? `${label} rejected: ${safe(result.error ?? "Copilot rejected the command.")}`
        : status === "delivery_unknown" ? `${label} unconfirmed; nothing was resent`
        : status === "accepted" ? label === "Close" ? "Close requested; CLI exit is not yet confirmed"
          : "Restart queued in Copilot; execution not yet confirmed"
        : status === "completed" ? `${label} command handled`
        : `${label} requested`;
      notify(`${message} — ${title}`);
    }
    const selected = state.selection?.id === record.command.sessionId && state.selection.generation === record.command.generation;
    if (selected && state.feedbackCommandId === record.command.id) {
      const message = status === "delivery_unknown" ? ""
        : status === "rejected" ? safe(result.error ?? "The instruction was rejected. No retry was sent.")
        : record.preserveDraft && record.command.kind === "slash" && slashName(record.command.text) === "model" ? ""
        : safe(result.output ?? "");
      notice("command-feedback", message);
      if (status === "delivery_unknown" && previousStatus !== status && record.command.kind !== "prompt") notify("Delivery unconfirmed");
    }
    if (status === "rejected" && record.origin !== "panel" && !record.preserveDraft && record.clearedVersion === state.inputVersion && record.command.kind !== "interrupt" &&
        selected && !ui.message.value && !images.has({ id: record.command.sessionId, generation: record.command.generation })) {
      ui.message.value = record.command.text;
      if (record.command.kind === "prompt") images.restore({ id: record.command.sessionId, generation: record.command.generation }, record.command.attachments);
      input.update();
      state.inputVersion++;
      storeDraft();
      layout.resizeComposer();
      notice("draft-notice", "Not delivered. Input restored; no retry sent.");
    }
    if (!unresolved(record)) state.pendingCommands.delete(record.command.id);
    if (state.selection?.id === record.command.sessionId) timeline.paint(timeline.mainTail && timeline.list.following);
  }

  async function refreshCommands(epoch: number, signal: AbortSignal) {
    for (const record of state.pendingCommands.values()) {
      if (signal.aborted || epoch !== state.epoch) return;
      if (!unresolved(record) || record.status === "sending") continue;
      const data = await request(`/api/commands/${encodeURIComponent(record.command.id)}`, { signal, allowMissing: true });
      if (epoch !== state.epoch || signal.aborted) return;
      if (data === null) { updateCommand(record, "delivery_unknown"); continue; }
      if (!object(data) || !validResult(data.result, record.command) || !object(data.command) ||
          data.command.id !== record.command.id || data.command.sessionId !== record.command.sessionId ||
          data.command.generation !== record.command.generation || data.command.kind !== record.command.kind) throw new RequestFailure("protocol");
      updateCommand(record, data.result.status, data.result);
    }
  }

  async function sendCommand(kind: ComposerCommand["kind"], expected?: SessionTarget, modelCommand?: string) {
    const session = confirmedTarget();
    const text = modelCommand ?? ui.message.value;
    const preserveDraft = modelCommand !== undefined;
    const attachments = session && !preserveDraft && kind !== "interrupt" ? images.attachments(session, text) : undefined;
    if (kind === "prompt" && slashName(text) !== null) kind = "slash";
    const capability = kind === "slash" ? "prompt" : kind;
    if (!state.viewVisible || state.page !== "sessions" || !session?.connected || !state.online || state.socketStatus.state !== "connected" || state.authBusy || state.sending || !session.capabilities[capability] || state.pendingCommands.size >= MAX_PENDING_COMMANDS ||
        (kind !== "interrupt" && modelChangePending(state, session)) ||
        (expected && (expected.id !== session.id || expected.generation !== session.generation))) {
      notice("action-error", "Submission is unavailable. Check the connection, generation, capabilities and pending requests."); return;
    }
    if (attachments?.length && kind !== "prompt") { notice("action-error", "Remove images before sending a slash command."); return; }
    if (kind !== "interrupt" && !preserveDraft && !images.canSend) { notice("action-error", "Wait for images to finish preparing, or choose an image-capable model."); return; }
    if (kind !== "interrupt" && (!text.trim() && !attachments?.length || text.length > 65536)) { notice("action-error", "Enter a message or attach an image."); return; }
    if (kind !== "interrupt" && !preserveDraft && !input.valid) {
      input.update();
      if (input.incomplete) input.complete(true);
      return;
    }
    if (!supportsSecureIds()) { notice("action-error", "Secure randomness is unavailable in this browser."); return; }
    if (kind === "prompt" && !timeline.outbox.canAdd(text)) { notice("action-error", "Too many messages are awaiting native history. Wait for synchronization before sending more."); return; }
    const target = { id: commandId(), sessionId: session.id, generation: session.generation };
    const command: Command = kind === "interrupt" ? { ...target, kind }
      : kind === "slash" ? { ...target, kind, text }
      : { ...target, kind, text, ...(attachments?.length ? { attachments } : {}), ...(session.capabilities.input ? { mode: input.mode } : {}) };
    const pendingBytes = [...state.pendingCommands.values()].reduce((bytes, item) => bytes + JSON.stringify(item.command).length * 2, JSON.stringify(command).length * 2);
    if (pendingBytes > MAX_PENDING_INPUT_BYTES) { notice("action-error", "Too much input is awaiting delivery. Wait before sending more."); return; }
    const epoch = state.epoch;
    const revision = state.revision;
    state.sending = true;
    clearTimeout(state.timer ?? undefined);
    state.timer = null;
    state.syncController?.abort();
    notice("action-error");
    controls();
    await state.syncPromise;
    if (epoch !== state.epoch) return;
    let record: PendingCommand | undefined;
    try {
      if (revision !== state.revision || !confirmedTarget() || !currentSession()?.connected) { notice("action-error", "The target changed before submission. Nothing was sent."); return; }
      record = { command, status: "sending", ...(preserveDraft ? { preserveDraft: true } : {}) };
      state.pendingCommands.set(command.id, record);
      state.feedbackCommandId = command.id;
      notice("command-feedback");
      if (command.kind === "prompt") {
        timeline.outbox.add(command, session, timeline.liveCursor, timeline.historyEpoch, timeline.live.newest);
        images.take(session);
        ui.message.value = "";
        record.clearedVersion = ++state.inputVersion;
        input.update(); storeDraft(); layout.resizeComposer();
        timeline.showOutgoing();
      }
      const data = { result: await postCommand(request, command) };
      if (epoch !== state.epoch) return;
      if (!object(data) || !validResult(data.result, command)) throw new RequestFailure("protocol");
      updateCommand(record, data.result.status, data.result);
      if (kind === "slash" && !preserveDraft && data.result.status !== "rejected") {
        state.drafts.delete(draftKey({ id: session.id, generation: session.generation }));
        if (revision === state.revision && ui.message.value === text) {
          ui.message.value = "";
          record.clearedVersion = ++state.inputVersion;
          input.update();
          notice("draft-notice");
        }
      }
    } catch (error) {
      if (epoch !== state.epoch) return;
      if (error instanceof RequestFailure && error.kind === "auth") { disconnect(failureMessage(error)); return; }
      const rejected = rejectedCommand(error);
      if (record) updateCommand(record, rejected ? "rejected" : "delivery_unknown", { error: failureMessage(error) });
      if (error instanceof RequestFailure && (error.kind === "network" || error.status === 408 || error.status === 502 || error.status === 503 || error.status === 504)) {
        notice("action-error"); notice("command-feedback");
        notify("Server unreachable");
      } else notice("action-error", failureMessage(error));
      if (error instanceof RequestFailure && error.status === 409) refreshBinding();
      if (!rejected) {
        state.online = false;
        connection("Reconnecting", "bad");
        if (kind === "slash" && !preserveDraft && record) {
          state.drafts.delete(draftKey({ id: session.id, generation: session.generation }));
          if (revision === state.revision && ui.message.value === text) {
            ui.message.value = "";
            record.clearedVersion = ++state.inputVersion;
            input.update();
            notice("draft-notice");
          }
        }
      }
    } finally {
      if (epoch === state.epoch) {
        state.sending = false;
        renderDraftIndicator(session.id);
        layout.resizeComposer();
        controls();
        requestSync({ sessions: true, events: true, commands: true }, 0);
      }
    }
  }

  return { updateCommand, refreshCommands, sendCommand,
    submitModel: (text: string, target: SessionTarget) => sendCommand("slash", target, text) };
}
