import type { Command, CommandResult as Result } from "../../../src/protocol.ts";
import { inputSyntax, promptDraft, promptInput } from "../../../src/shared/session-input.ts";
import type { UIElements } from "../shared/dom.ts";
import type { InputComposer } from "../features/composer/controller.ts";
import { slashName } from "../features/composer/controller.ts";
import type { WorkspaceLayout } from "./workspace.ts";
import { MAX_PENDING_COMMANDS, draftKey, modelChangePending, pendingCommand, pendingInputBytes } from "./runtime-state.ts";
import { isConversationPage, view, setView } from "./state.ts";
import type { RuntimeState, SessionTarget, NamedSession, PendingCommand, ComposerCommand } from "./runtime-state.ts";
import type { Request } from "../shared/request.ts";
import { RequestFailure, failureMessage } from "../shared/request.ts";
import { commandId, supportsSecureIds } from "../shared/command-id.ts";
import type { SyncChange } from "../shared/connection.ts";
import type { TimelineController } from "../features/timeline/controller.ts";
import { supportsImages, type ImageDrafts } from "../features/composer/images.ts";
import { fitsImageCommand, MAX_PENDING_INPUT_BYTES } from "../../../extensions/copilot/image-input.mjs";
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
  confirmedTarget: () => NamedSession | null;
  controls: () => void;
  storeDraft: () => void;
  renderDraftIndicator: (id: string) => void;
  requestSync: (change?: SyncChange, delay?: number) => void;
  disconnect: (message?: string) => void;
  refreshBinding: () => void;
  onCommand?: (record: PendingCommand, result: Partial<Result>) => void;
}

const MAX_UNCONFIRMED_POLLS = 4;
type Prompt = Extract<Command, { kind: "prompt" }>;

export function createCommands(context: CommandContext) {
  const { timeline, state, ui, input, images, layout, request, safe, notice, notify, confirmedTarget, controls, storeDraft, renderDraftIndicator, requestSync, disconnect, refreshBinding } = context;
  let receiptRetry: ReturnType<typeof setTimeout> | undefined;
  let receiptRetryDelay = 1000;
  let receiptReadFailed = false;
  let receiptEpoch = state.epoch;
  let restored: { id: string; version: number } | undefined;

  function resetReceiptRetry(epoch: number) {
    clearTimeout(receiptRetry); receiptRetry = undefined;
    receiptRetryDelay = 1000;
    receiptReadFailed = false;
    receiptEpoch = epoch;
  }

  function unresolved(record: PendingCommand) {
    return record.status === "queued" || record.status === "sending" || record.status === "delivery_unknown";
  }

  let deferredModel: { commandId: string; modelId: string; effort?: string; tier?: string } | undefined;
  function modelWaitMessage(session: NamedSession | null) {
    const id = state.feedbackCommandId;
    if (deferredModel?.commandId !== id) deferredModel = undefined;
    if (!id || !session) return;
    if (deferredModel) {
      if (session.connected && session.activity === "idle" && session.model === deferredModel.modelId &&
        (!deferredModel.effort || session.reasoningEffort === deferredModel.effort) &&
        (!deferredModel.tier || session.contextTier === deferredModel.tier)) {
        deferredModel = undefined;
      } else return "Waiting for the current turn to finish before switching models.";
    }
    const pending = state.pendingCommands.get(id);
    if (pending?.status !== "queued" || pending.command.kind !== "prompt") return;
    const { model, sessionId, generation } = pending.command;
    if (!model || sessionId !== session.id || generation !== session.generation) return;
    if (model.id !== session.model ||
      (model.effort !== undefined && model.effort !== (session.reasoningEffort ?? null)) ||
      (model.tier !== undefined && model.tier !== session.contextTier)) return "Waiting to send with the selected model.";
  }

  function updateCommand(record: PendingCommand, status: PendingCommand["status"], result: Partial<Result> = {}) {
    const previousStatus = record.status;
    record.status = status;
    const selected = state.selection?.id === record.command.sessionId && state.selection.generation === record.command.generation;
    const restoreInput = status === "rejected" && !record.preserveDraft && record.clearedVersion === state.inputVersion && record.command.kind !== "interrupt" &&
      selected && !ui.message.value && !images.has({ id: record.command.sessionId, generation: record.command.generation });
    let keepRejected = status === "rejected" && record.origin !== "message-edit";
    if (record.origin === "session-launch" && record.command.kind === "prompt" && status === "rejected" && !selected) {
      const { sessionId: id, generation, text, mode, attachments } = record.command;
      const target = { id, generation }, key = draftKey(target);
      if (state.selection?.id !== id && !state.drafts.has(key) && !images.has(target) &&
          state.sessions.some(row => row.id === id && row.generation === generation)) {
        state.drafts.set(key, { text, mode });
        images.restore(target, attachments);
        renderDraftIndicator(id);
        keepRejected = false;
      }
      notify("The first message was rejected. Review it in the new session.");
    }
    timeline.outbox.update(record.command.id, status, result, keepRejected && record.command.kind === "prompt"
      ? { command: record.command, inputBytes: record.inputBytes } : undefined);
    context.onCommand?.(record, result);
    if (record.origin === "message-edit" && previousStatus !== status && status === "rejected") {
      notify(`Edited message was not delivered: ${safe(result.error ?? "Copilot rejected it.")}. Nothing was resent.`);
    }
    if (selected && state.feedbackCommandId === record.command.id) {
      const modelApply = record.preserveDraft && record.command.kind === "slash" && slashName(record.command.text) === "model";
      if (modelApply && status === "accepted" && record.command.kind === "slash") {
        const text = record.command.text;
        const modelId = text.trim().split(/\s+/)[1];
        if (modelId) {
          deferredModel = { commandId: record.command.id, modelId,
            effort: /\s--reasoning\s+(\S+)/.exec(text)?.[1], tier: /\s--context\s+(\S+)/.exec(text)?.[1] };
        }
      }
      const message = status === "delivery_unknown" ? ""
        : status === "rejected" ? safe(result.error ?? "The instruction was rejected. No retry was sent.")
        : modelApply || status === "queued" && record.command.kind === "prompt" && record.command.model ? ""
        : safe(result.output ?? "");
      notice("command-feedback", message);
      if (status === "delivery_unknown" && previousStatus !== status && record.command.kind !== "prompt") notify("Delivery unconfirmed");
    }
    if (restoreInput) {
      ui.message.value = record.command.kind === "prompt" ? promptDraft(record.command) : record.command.text;
      if (record.command.kind === "prompt") images.restore({ id: record.command.sessionId, generation: record.command.generation }, record.command.attachments);
      input.update();
      state.inputVersion++;
      restored = { id: record.command.id, version: state.inputVersion };
      storeDraft();
      layout.resizeComposer();
      if (record.command.kind !== "prompt") notice("draft-notice", "Not delivered. Input restored; no retry sent.");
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
        if (record.unconfirmedSettled) continue;
        timeline.outbox.deferConfirmation(record.command.id);
        timeline.schedulePaint();
        if (record.preserveDraft && record.command.kind === "slash" && ["/exit --all-sessions", "/restart"].includes(record.command.text)) {
          updateCommand(record, "delivery_unknown");
        } else if (!receiptReadFailed && record.command.kind !== "prompt") notify(unconfirmedCommandMessage(error));
        receiptReadFailed = true;
        retry = true;
        break;
      }
      if (epoch !== state.epoch || signal.aborted) return;
      if (state.pendingCommands.get(record.command.id) !== record) continue;
      if (result === null || result.status === "delivery_unknown") {
        record.unconfirmedChecks = (record.unconfirmedChecks ?? 0) + 1;
        updateCommand(record, "delivery_unknown", result ?? {});
        if (record.unconfirmedChecks >= MAX_UNCONFIRMED_POLLS) {
          record.unconfirmedSettled = true;
          timeline.outbox.settleUnconfirmed(record.command.id, result?.error);
          context.onCommand?.(record, result ?? {});
          const selected = state.selection?.id === record.command.sessionId && state.selection.generation === record.command.generation;
          if (selected && state.feedbackCommandId === record.command.id && record.command.kind !== "prompt" && result?.error) {
            notice("command-feedback", safe(result.error));
          }
          if (state.selection?.id === record.command.sessionId) timeline.schedulePaint();
        } else retry = true;
      } else {
        record.unconfirmedChecks = 0;
        record.unconfirmedSettled = false;
        updateCommand(record, result.status, result);
      }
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

  function dismissCommand(id: string) {
    const record = state.pendingCommands.get(id);
    const dismissed = timeline.outbox.dismiss(id);
    if (record && (record.status === "delivery_unknown" || record.unconfirmedSettled)) {
      state.pendingCommands.delete(id);
      context.onCommand?.(record, {});
    } else if (!dismissed) return;
    if (state.feedbackCommandId === id) { state.feedbackCommandId = null; notice("command-feedback"); }
    if (restored?.id === id) { restored = undefined; notice("draft-notice"); }
    controls();
    timeline.schedulePaint();
  }

  function retryCommand(id: string, delivery: "rejected" | "unconfirmed") {
    const session = confirmedTarget();
    const pending = state.pendingCommands.get(id);
    const command = delivery === "unconfirmed" ? pending?.command : timeline.outbox.rejectedPrompt(id);
    if (!session || !command || command.kind !== "prompt" || session.id !== command.sessionId || session.generation !== command.generation) {
      notice("action-error", "The original message or session is no longer available. Nothing was sent.");
      return;
    }
    if (delivery === "unconfirmed") {
      if (!pending?.unconfirmedSettled || pending.status !== "delivery_unknown") return;
      // A missing receipt is not a rejection. Only check the original command ID.
      pending.unconfirmedChecks = 0;
      pending.unconfirmedSettled = false;
      timeline.outbox.deferConfirmation(id);
      timeline.schedulePaint();
      requestSync({ commands: true }, 0);
      return;
    }
    void sendCommand("prompt", session, undefined, command);
  }

  async function deliver(record: PendingCommand, epoch: number) {
    const background = record.origin === "session-launch";
    try {
      const result = await postCommand(request, record.command);
      if (epoch !== state.epoch) return;
      updateCommand(record, result.status, result);
      if (background && result.status === "delivery_unknown") notify("First message delivery unconfirmed. Nothing was resent.");
    } catch (error) {
      if (epoch !== state.epoch) return;
      if (error instanceof RequestFailure && error.kind === "auth") { disconnect(failureMessage(error)); return; }
      const rejected = rejectedCommand(error);
      updateCommand(record, rejected ? "rejected" : "delivery_unknown", { error: failureMessage(error) });
      if (!rejected) {
        if (!background) { notice("action-error"); notice("command-feedback"); }
        receiptReadFailed = true;
        if (background || record.command.kind !== "prompt") notify(unconfirmedCommandMessage(error));
      } else if (!background && record.command.kind !== "prompt") notice("action-error", failureMessage(error));
      if (error instanceof RequestFailure && error.status === 409) refreshBinding();
    }
  }

  // The composer may already contain a follow-up, even for this same session.
  function sendFirst(session: NamedSession, draft: SessionTarget & { text: string; queued?: boolean }) {
    if (modelChangePending(state, session) || !timeline.outbox.canAdd(draft.text)) return;
    const attachments = images.attachments(draft, draft.text);
    if (attachments?.length && !supportsImages(session)) return;
    const modes = session.capabilities.input?.modes;
    const mode = draft.queued ? "enqueue" : modes?.includes("immediate") ? "immediate" : "auto";
    if (modes && !modes.includes(mode)) return;
    const command: Command = { id: commandId(), sessionId: session.id, generation: session.generation, kind: "prompt",
      ...promptInput(session.adapter, draft.text), ...(modes ? { mode } : {}), ...(attachments?.length ? { attachments } : {}) };
    const record = pendingCommand(command, { origin: "session-launch" });
    if (pendingInputBytes(state.pendingCommands, record) > MAX_PENDING_INPUT_BYTES) return;
    const epoch = state.epoch;
    state.pendingCommands.set(command.id, record);
    if (timeline.session?.id === session.id && timeline.session.generation === session.generation) {
      timeline.outbox.add(command, session, timeline.liveCursor, timeline.historyEpoch, timeline.live.newest);
      timeline.schedulePaint();
    } else timeline.outbox.add(command, session);
    images.take(draft);
    void deliver(record, epoch).finally(() => {
      if (epoch === state.epoch) requestSync({ sessions: true, commands: true }, 0);
    });
    return record;
  }

  async function sendCommand(kind: ComposerCommand["kind"], expected?: SessionTarget, modelCommand?: string, retry?: Prompt) {
    const session = confirmedTarget();
    const text = retry ? promptDraft(retry) : modelCommand ?? (kind === "interrupt" ? "" : ui.message.value);
    const preserveDraft = modelCommand !== undefined;
    if (!retry && kind === "prompt" && inputSyntax(session?.adapter, text) === "slash") kind = "slash";
    const capability = kind === "slash" ? "prompt" : kind;
    if (!state.viewVisible || !isConversationPage(state.page) || !session?.connected || session.restarting || !state.online || state.socketStatus.state !== "connected" || state.authBusy || state.sending || !session.capabilities[capability] || state.pendingCommands.size >= MAX_PENDING_COMMANDS ||
        (kind !== "interrupt" && modelChangePending(state, session)) ||
        (expected && (expected.id !== session.id || expected.generation !== session.generation))) {
      notice("action-error", "Submission is unavailable. Check the connection, generation, capabilities and pending requests."); return;
    }
    const attachments = retry ? retry.attachments : !preserveDraft && kind !== "interrupt" ? images.attachments(session, text) : undefined;
    if (attachments?.length && kind !== "prompt") { notice("action-error", "Remove images before sending a slash command."); return; }
    if (retry && (retry.mode && !session.capabilities.input?.modes.includes(retry.mode) ||
        attachments?.length && !supportsImages(session, retry.model?.id ?? session.model))) {
      notice("action-error", "The original message settings are no longer supported. Nothing was sent."); return;
    }
    if (!retry && kind !== "interrupt" && !preserveDraft && !images.canSend) { notice("action-error", "Wait for images to finish preparing, or choose an image-capable model."); return; }
    if (kind !== "interrupt" && (text.length > 65536 || !attachments?.length && !text.trim())) { notice("action-error", "Enter a message or attach an image."); return; }
    if (!retry && kind !== "interrupt" && !preserveDraft && !input.valid) {
      input.update();
      if (input.incomplete) input.complete(true);
      return;
    }
    if (!supportsSecureIds()) { notice("action-error", "Secure randomness is unavailable in this browser."); return; }
    const model = retry ? retry.model : kind === "prompt" ? state.promptModels.get(draftKey(session))?.model : undefined;
    if (model && !session.capabilities.input?.promptModel) { notice("action-error", "Reload the extension before sending with the selected model."); return; }
    if (!retry && kind === "prompt" && !timeline.outbox.canAdd(text)) { notice("action-error", "Too many messages are awaiting native history. Wait for synchronization before sending more."); return; }
    const target = { id: commandId(), sessionId: session.id, generation: session.generation };
    const command: Command = retry ? { ...retry, ...target } : kind === "interrupt" ? { ...target, kind }
      : kind === "slash" ? { ...target, kind, text }
      : { ...target, kind, ...promptInput(session.adapter, text), ...(model ? { model } : {}), ...(attachments?.length ? { attachments } : {}), ...(session.capabilities.input ? { mode: input.mode } : {}) };
    if (command.kind === "prompt" && !fitsImageCommand(command)) {
      notice("action-error", "Message too large. Remove some images or send them separately."); return;
    }
    const prepared = pendingCommand(command, preserveDraft ? { preserveDraft: true } : {});
    if (pendingInputBytes(state.pendingCommands, prepared) > MAX_PENDING_INPUT_BYTES) { notice("action-error", "Too much input is awaiting delivery. Wait before sending more."); return; }
    const epoch = state.epoch;
    const revision = state.revision;
    state.sending = prepared;
    clearTimeout(state.timer ?? undefined);
    state.timer = null;
    state.syncController?.abort();
    notice("action-error");
    controls();
    await state.syncPromise;
    if (epoch !== state.epoch) return;
    let record: PendingCommand | undefined;
    try {
      const current = confirmedTarget();
      if (revision !== state.revision || !isConversationPage(state.page) || !current?.connected || current.restarting ||
          current.id !== command.sessionId || current.generation !== command.generation ||
          retry && timeline.outbox.rejectedPrompt(retry.id) !== retry) { notice("action-error", "The target changed before submission. Nothing was sent."); return; }
      record = prepared;
      state.pendingCommands.set(command.id, record);
      state.feedbackCommandId = command.id;
      notice("command-feedback");
      if (command.kind === "prompt") {
        const original = restored?.version === state.inputVersion && ui.message.value === text ? restored.id : undefined;
        const replaced = retry?.id ?? original;
        if (replaced) timeline.outbox.dismiss(replaced);
        timeline.outbox.add(command, session, timeline.liveCursor, timeline.historyEpoch, timeline.live.newest);
        if (!retry || retry.id === original) {
          restored = undefined;
          notice("draft-notice");
          ui.message.value = "";
          record.clearedVersion = ++state.inputVersion;
          // Unlock the next draft before removing the last image hands focus back to the textarea.
          controls();
          images.take(session);
          input.update(); storeDraft(); layout.resizeComposer();
        }
        timeline.showOutgoing();
      }
      await deliver(record, epoch);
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
        state.sending = null;
        renderDraftIndicator(session.id);
        layout.resizeComposer();
        controls();
        requestSync({ sessions: true, events: true, commands: true }, 0);
      }
    }
  }

  return { updateCommand, refreshCommands, dismissCommand, retryCommand, sendCommand, sendFirst, modelWaitMessage,
    submitModel: (text: string, target: SessionTarget) => sendCommand("slash", target, text) };
}
