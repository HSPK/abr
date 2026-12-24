import { HttpError } from "../shared/service.js";
import { inputSyntax } from "../shared/session-input.js";
import { isNativeAdapter } from "./session-visibility.js";
import type { Command, CommandResult, Session } from "../protocol.js";
import { commandFingerprint, type BridgeStore } from "../storage/store.js";
import type { StoreAccess } from "../storage/store-protocol.js";
import { messageControlError, promptModelWaitMs, promptSyntaxError } from "../../extensions/copilot/input.mjs";
import { imageCountLimit, MAX_PENDING_INPUT_BYTES } from "../../extensions/copilot/image-input.mjs";

export const RECEIPT_TIMEOUT_MS = 30_000;

export function receiptDeadline(command: Command, adapter: Session["adapter"], stopDeadline?: number) {
  // Claude acknowledges prompts on entry, which can wait behind a running turn.
  // The Mod heartbeat and pending command IDs govern delivery instead.
  if (adapter === "claude" && command.kind === "prompt") return undefined;
  const deadline = Date.now() + RECEIPT_TIMEOUT_MS + (command.kind === "prompt" && command.model ? promptModelWaitMs : 0);
  return adapter === "claude" && command.kind === "interrupt" && stopDeadline !== undefined
    ? Math.min(deadline, stopDeadline) : deadline;
}

export function scheduleReceiptTimeout(deadline: number | undefined, timers: Set<NodeJS.Timeout>, expire: () => void) {
  if (deadline === undefined) return undefined;
  const timer = setTimeout(() => {
    timers.delete(timer);
    expire();
  }, Math.max(0, deadline - Date.now()));
  timers.add(timer);
  return timer;
}

export function commandResult(command: Command, status: CommandResult["status"], error?: string): CommandResult {
  return {
    commandId: command.id, sessionId: command.sessionId, generation: command.generation, status,
    ...(error === undefined ? {} : { error: error.slice(0, 4096) }),
    ...(command.kind === "prompt" && command.mode !== undefined ? { mode: command.mode } : {}),
  };
}

/** Validate the same canonical replay fingerprint for synchronous and worker reads. */
function checkedReceipt(existing: ReturnType<BridgeStore["commandReceipt"]>, command: Command): CommandResult | undefined {
  if (!existing) return undefined;
  if (existing.fingerprint !== commandFingerprint(command)) throw new HttpError(409, "Command ID was already used with different content");
  return existing.result;
}

export function existingCommand(store: BridgeStore, command: Command): CommandResult | undefined {
  return checkedReceipt(store.commandReceipt(command.id), command);
}

export async function existingCommandAsync(store: StoreAccess, command: Command): Promise<CommandResult | undefined> {
  return checkedReceipt(await store.commandReceipt(command.id), command);
}

export function validateTarget(store: Pick<BridgeStore, "getSession" | "pendingPayloadBytes">, command: Command): Session {
  const session = store.getSession(command.sessionId);
  if (!session) throw new HttpError(404, "Session not found");
  if (!isNativeAdapter(session.adapter)) throw new HttpError(403, "Only native sessions are supported");
  if (!session.connected) throw new HttpError(409, "Session is disconnected");
  if (session.generation !== command.generation) throw new HttpError(409, "Session changed; select it again");
  if (command.kind === "message") {
    const error = messageControlError(command, session.capabilities.input?.messageControls) ||
      (command.action === "edit" && promptSyntaxError(command.text!));
    if (error) throw new HttpError(400, error);
    if (command.action === "rewind" && (session.activity !== "idle" || session.pendingInteractions)) throw new HttpError(409, "Rewind requires an idle session");
    return session;
  }
  if (command.kind === "respond") {
    if (!session.capabilities.interactions) throw new HttpError(403, "This extension does not support web interaction responses");
    return session;
  }
  if (!session.capabilities[command.kind === "interrupt" ? "interrupt" : "prompt"]) throw new HttpError(403, "Session does not support this operation");
  if (command.kind === "prompt") {
    if (command.model && !session.capabilities.input?.promptModel) throw new HttpError(403, "Reload the erga extension to send with a selected model");
    if (!command.text.trim() && !command.attachments?.length) throw new HttpError(400, "Prompt must not be empty");
    if (command.attachments?.length) {
      if (!session.capabilities.input?.images) throw new HttpError(403, "Reload the erga extension to enable image input");
      const limit = imageCountLimit(session.adapter);
      if (command.attachments.length > limit) throw new HttpError(400, `Attach up to ${limit} images.`);
      if (session.models?.find(model => model.id === (command.model?.id ?? session.model))?.supportsImages === false) throw new HttpError(400, "The selected model does not support images");
      if (store.pendingPayloadBytes() + Buffer.byteLength(JSON.stringify(command)) > MAX_PENDING_INPUT_BYTES) {
        throw new HttpError(429, "Too much input is awaiting delivery. Wait before sending more images.");
      }
    }
    if (command.literal && (session.adapter === "extension" || !command.text.trimStart().startsWith("/"))) {
      throw new HttpError(400, "Literal slash input requires a Claude or Codex prompt starting with /");
    }
    const syntaxError = !command.literal && inputSyntax(session.adapter, command.text) !== "literal" && promptSyntaxError(command.text);
    if (syntaxError) throw new HttpError(400, syntaxError);
    if (command.mode !== undefined && command.mode !== "auto" &&
        !session.capabilities.input?.modes.includes(command.mode)) {
      throw new HttpError(403, "This session does not advertise that input mode; update/reload the erga extension locally or use automatic input");
    }
  } else if (command.kind === "slash") {
    const name = /^\/([a-z][a-z0-9-]*)(?:\s|$)/i.exec(command.text.trim())?.[1]?.toLowerCase();
    if (name === "context") throw new HttpError(400, "Open Usage > Context window to view context composition.");
    if (!name) throw new HttpError(400, "Use a slash command such as /help or /model");
    if (session.adapter !== "extension" || !session.capabilities.input?.slashCommands.some((item) => item.name === name)) {
      throw new HttpError(403, name === "extensions"
        ? "This session does not advertise extension reload. Update its erga extension files and reload once in Copilot to enable this control."
        : "Unsupported web slash command; see the session's supported commands or use the local terminal");
    }
    if (name === "extensions") {
      if (!/^\/extensions\s+reload$/i.test(command.text.trim())) throw new HttpError(400, "Use /extensions reload");
      if (session.activity !== "idle" || session.pendingInteractions) {
        throw new HttpError(409, "Extension reload requires an idle session without pending interactions; nothing was sent");
      }
    }
  }
  return session;
}
