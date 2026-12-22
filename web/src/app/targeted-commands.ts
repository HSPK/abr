import type { CommandResult } from "../../../src/protocol.ts";
import { MAX_PENDING_INPUT_BYTES, type ImageAttachment } from "../../../extensions/copilot/image-input.mjs";
import { promptSyntaxError } from "../../../extensions/copilot/input.mjs";
import { commandId, supportsSecureIds } from "../shared/command-id.ts";
import { failureMessage, RequestFailure, type Request } from "../shared/request.ts";
import { postCommand, rejectedCommand } from "./command-response.ts";
import { MAX_PENDING_COMMANDS, modelChangePending, pendingCommand, pendingInputBytes, type PendingCommand, type RuntimeState, type SessionTarget } from "./runtime-state.ts";
import { isConversationPage } from "./state.ts";
import type { TimelineController } from "../features/timeline/controller.ts";

export function createTargetedSubmit(context: {
  state: RuntimeState; request: Request;
  update(record: PendingCommand, status: PendingCommand["status"], result?: Partial<CommandResult>): void;
  disconnect(message: string): void;
  refresh(): void;
}) {
  function validate(target: SessionTarget, text: string, timeline: TimelineController, issue?: { images?: ImageAttachment[] | undefined }) {
    const { state } = context;
    const session = state.sessions.find(item => item.id === target.id && item.generation === target.generation);
    const active = isConversationPage(state.page) &&
      state.selection?.id === target.id && state.selection.generation === target.generation;
    if (!state.authenticated || !state.viewVisible || !active || !state.online || state.socketStatus.state !== "connected" ||
        state.authBusy || state.sending || !session?.connected || session.restarting || !session.capabilities.prompt || modelChangePending(state, session) ||
        !state.inventory.machineById.get(session.machineId)?.connected ||
        timeline.session?.id !== target.id || timeline.session.generation !== target.generation) {
      throw new Error("This session is not ready to send. Check its connection and generation; nothing was sent.");
    }
    if (!text.trim() || text.length > 65536) throw new Error("Enter a message of at most 65,536 characters.");
    if (/^\s*\//.test(text)) throw new Error("Use the composer to run native slash commands, not a message edit.");
    const syntax = promptSyntaxError(text);
    if (syntax) throw new Error(syntax);
    if (!supportsSecureIds()) throw new Error("Secure randomness is unavailable in this browser.");
    if (state.pendingCommands.size >= MAX_PENDING_COMMANDS || !timeline.outbox.canAdd(text)) throw new Error("Too many messages are awaiting delivery or native history.");
    if (issue?.images?.length && (!session.capabilities.input?.images ||
        session.models?.find(model => model.id === session.model)?.supportsImages === false)) {
      throw new Error("Choose an image-capable model to send this issue.");
    }
    const command = { id: commandId(), sessionId: target.id, generation: target.generation, kind: "prompt" as const, text,
      ...(issue?.images?.length ? { attachments: issue.images.map(image => ({ ...image })) } : {}),
      ...(session.capabilities.input?.modes.includes("immediate") ? { mode: "immediate" as const } : {}) };
    const record = pendingCommand(command, { origin: issue ? "issue" : "message-edit" });
    if (pendingInputBytes(state.pendingCommands, record) > MAX_PENDING_INPUT_BYTES) throw new Error("Too much input is awaiting delivery.");
    return { session, record };
  }
  async function submit(target: SessionTarget, text: string, timeline: TimelineController,
    issue?: { images?: ImageAttachment[] | undefined; started(id: string): void }) {
    const { state } = context;
    const { session, record } = validate(target, text, timeline, issue);
    const { command } = record;
    const epoch = state.epoch;
    state.pendingCommands.set(command.id, record);
    issue?.started(command.id);
    timeline.outbox.add(command, session, timeline.liveCursor, timeline.historyEpoch, timeline.live.newest);
    timeline.showOutgoing();
    try {
      const result = await postCommand(context.request, command);
      if (state.epoch === epoch) context.update(record, result.status, result);
      return result;
    } catch (error) {
      if (state.epoch !== epoch) return;
      if (error instanceof RequestFailure && error.kind === "auth") { context.disconnect(failureMessage(error)); return; }
      const result: CommandResult = { commandId: command.id, sessionId: command.sessionId, generation: command.generation,
        status: rejectedCommand(error) ? "rejected" : "delivery_unknown", error: failureMessage(error) };
      context.update(record, result.status, result);
      return result;
    } finally { if (state.epoch === epoch) context.refresh(); }
  }
  return { validate, submit };
}
