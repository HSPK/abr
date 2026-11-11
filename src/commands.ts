import { HttpError } from "./http.js";
import type { Command, CommandResult, Session } from "./protocol.js";
import { commandFingerprint, type BridgeStore } from "./store.js";
import type { StoreAccess } from "./store-protocol.js";
import { promptSyntaxError } from "../extensions/copilot/input.mjs";
import { MAX_PENDING_INPUT_BYTES } from "../extensions/copilot/image-input.mjs";

export function commandResult(command: Command, status: CommandResult["status"], error?: string): CommandResult {
  return {
    commandId: command.id, sessionId: command.sessionId, generation: command.generation, status,
    ...(error === undefined ? {} : { error: error.slice(0, 4096) }),
    ...(command.kind === "prompt" && command.mode !== undefined ? { mode: command.mode } : {}),
  };
}

export function existingCommand(store: BridgeStore, command: Command): CommandResult | undefined {
  const existing = store.command(command.id);
  if (!existing) return undefined;
  if (existing.fingerprint !== commandFingerprint(command)) throw new HttpError(409, "Command ID was already used with different content");
  return existing.result;
}

export async function existingCommandAsync(store: StoreAccess, command: Command): Promise<CommandResult | undefined> {
  const existing = await store.command(command.id);
  if (!existing) return undefined;
  if (existing.fingerprint !== commandFingerprint(command)) throw new HttpError(409, "Command ID was already used with different content");
  return existing.result;
}

export function validateTarget(store: Pick<BridgeStore, "getSession" | "pendingPayloadBytes">, command: Command): Session {
  const session = store.getSession(command.sessionId);
  if (!session) throw new HttpError(404, "Session not found");
  if (session.adapter !== "extension") throw new HttpError(403, "Only extension sessions are supported");
  if (!session.connected) throw new HttpError(409, "Session is disconnected");
  if (session.generation !== command.generation) throw new HttpError(409, "Session changed; select it again");
  if (command.kind === "respond") {
    if (!session.capabilities.interactions) throw new HttpError(403, "This extension does not support web interaction responses");
    return session;
  }
  if (!session.capabilities[command.kind === "interrupt" ? "interrupt" : "prompt"]) throw new HttpError(403, "Session does not support this operation");
  if (command.kind === "prompt") {
    if (!command.text.trim() && !command.attachments?.length) throw new HttpError(400, "Prompt must not be empty");
    if (command.attachments?.length) {
      if (!session.capabilities.input?.images) throw new HttpError(403, "Reload the abr extension to enable image input");
      if (session.models?.find(model => model.id === session.model)?.supportsImages === false) throw new HttpError(400, "The selected model does not support images");
      if (store.pendingPayloadBytes() + Buffer.byteLength(JSON.stringify(command)) > MAX_PENDING_INPUT_BYTES) {
        throw new HttpError(429, "Too much input is awaiting delivery. Wait before sending more images.");
      }
    }
    const syntaxError = promptSyntaxError(command.text);
    if (syntaxError) throw new HttpError(400, syntaxError);
    if (command.mode !== undefined && command.mode !== "auto" &&
        !session.capabilities.input?.modes.includes(command.mode)) {
      throw new HttpError(403, "This session does not advertise that input mode; update/reload the abr extension locally or use automatic input");
    }
  } else if (command.kind === "slash") {
    const name = /^\/([a-z][a-z0-9-]*)(?:\s|$)/i.exec(command.text.trim())?.[1]?.toLowerCase();
    if (name === "context") throw new HttpError(400, "Open Usage > Context window to view context composition.");
    if (!name) throw new HttpError(400, "Use a slash command such as /help or /model");
    if (session.adapter !== "extension" || !session.capabilities.input?.slashCommands.some((item) => item.name === name)) {
      throw new HttpError(403, "Unsupported web slash command; see the session's supported commands or use the local Copilot terminal");
    }
  }
  return session;
}
