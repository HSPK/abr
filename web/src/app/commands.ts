import type { Command, CommandResult as Result } from "../../../src/protocol.ts";
import type { UIElements } from "../shared/dom.ts";
import type { InputComposer } from "../features/composer/controller.ts";
import { slashName } from "../features/composer/controller.ts";
import type { WorkspaceLayout } from "./workspace.ts";
import { MAX_PENDING_COMMANDS, draftKey, modelChangePending, pendingCommand, pendingInputBytes } from "./runtime-state.ts";
import type { RuntimeState, SessionTarget, NamedSession, PendingCommand, ComposerCommand } from "./runtime-state.ts";
import type { Request } from "../shared/request.ts";
import { RequestFailure, failureMessage } from "../shared/request.ts";
import { commandId, supportsSecureIds } from "../shared/command-id.ts";
import type { SyncChange } from "../shared/connection.ts";
import type { TimelineController } from "../features/timeline/controller.ts";
import type { ImageDrafts } from "../features/composer/images.ts";
import { MAX_PENDING_INPUT_BYTES } from "../../../extensions/copilot/image-input.mjs";
import { postCommand, readCommandReceipt, rejectedCommand, unconfirmedCommandMessage } from "./command-response.ts";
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
  onCommand?: (record: PendingCommand, result: Partial<Result>) => void;
}

export function createCommands(context: CommandContext) {
  const { timeline, state, ui, input, images, layout, request, safe, notice, notify, currentSession, confirmedTarget, controls, storeDraft, renderDraftIndicator, requestSync, disconnect, refreshBinding } = context;
  let receiptRetry: ReturnType<typeof setTimeout> | undefined;
  let receiptRetryDelay = 2000;
  let receiptReadFailed = false;
  let receiptEpoch = state.epoch;

  function resetReceiptRetry(epoch: number) {
    clearTimeout(receiptRetry); receiptRetry = undefined;
    receiptRetryDelay = 2000;
    receiptReadFailed = false;
    receiptEpoch = epoch;
  }

  function unresolved(record: PendingCommand) {
    return record.status === "queued" || record.status === "sending" || record.status === "delivery_unknown";
  }

  function updateCommand(record: PendingCommand, status: PendingCommand["status"], result: Partial<Result> = {}) {
    const previousStatus = record.status;
    record.status = status;
    timeline.outbox.update(record.command.id, status, result);
    context.onCommand?.(record, result);
    if (record.origin === "message-edit" && previousStatus !== status && status === "rejected") {
      notify(`Edited message was not delivered: ${safe(result.error ?? "Copilot rejected it.")}. Nothing was resent.`);
    }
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
    if (state.selection?.id === record.command.sessionId) timeline.schedulePaint();
  }

  async function refreshCommands(epoch: number, signal: AbortSignal) {
    if (receiptEpoch !== epoch) resetReceiptRetry(epoch);
    let retry = false;
    for (const record of state.pendingCommands.values()) {
      if (signal.aborted || epoch !== state.epoch) return;
      if (!unresolved(record) || record.status === "sending") continue;
      let result: Result | null;
      try { result = await readCommandReceipt(request, record.command, { signal }); }
      catch (error) {
        if (!(error instanceof RequestFailure) || error.kind === "auth" || error.kind === "cancelled" ||
            error.kind === "protocol" || error.kind === "http" && error.status < 500 && ![408, 429].includes(error.status)) throw error;
        if (epoch !== state.epoch || signal.aborted) return;
        timeline.outbox.deferConfirmation(record.command.id);
        timeline.schedulePaint();
        if (!receiptReadFailed) notify(unconfirmedCommandMessage(error));
        receiptReadFailed = true;
        retry = true;
        break;
      }
      if (epoch !== state.epoch || signal.aborted) return;
      updateCommand(record, result?.status ?? "delivery_unknown", result ?? {});
      retry ||= result === null || result.status === "delivery_unknown";
    }
    if (retry && state.pendingCommands.size) {
      if (!receiptRetry) {
        receiptRetry = setTimeout(() => {
          receiptRetry = undefined;
          if (epoch === state.epoch && state.authenticated) requestSync({ commands: true }, 0);
        }, receiptRetryDelay);
        receiptRetryDelay = Math.min(30000, receiptRetryDelay * 2);
      }
    } else resetReceiptRetry(epoch);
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
    const prepared = pendingCommand(command, preserveDraft ? { preserveDraft: true } : {});
    if (pendingInputBytes(state.pendingCommands, prepared) > MAX_PENDING_INPUT_BYTES) { notice("action-error", "Too much input is awaiting delivery. Wait before sending more."); return; }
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
      record = prepared;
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
      const result = await postCommand(request, command);
      if (epoch !== state.epoch) return;
      updateCommand(record, result.status, result);
    } catch (error) {
      if (epoch !== state.epoch) return;
      if (error instanceof RequestFailure && error.kind === "auth") { disconnect(failureMessage(error)); return; }
      const rejected = rejectedCommand(error);
      if (record) updateCommand(record, rejected ? "rejected" : "delivery_unknown", { error: failureMessage(error) });
      if (!rejected) {
        notice("action-error"); notice("command-feedback");
        receiptReadFailed = true;
        notify(unconfirmedCommandMessage(error));
      } else notice("action-error", failureMessage(error));
      if (error instanceof RequestFailure && error.status === 409) refreshBinding();
    } finally {
      if (epoch === state.epoch) {
        if (kind === "slash" && !preserveDraft && record && record.status !== "rejected") {
          state.drafts.delete(draftKey({ id: session.id, generation: session.generation }));
          if (revision === state.revision && ui.message.value === text) {
            ui.message.value = "";
            record.clearedVersion = ++state.inputVersion;
            input.update();
            notice("draft-notice");
          }
        }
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
