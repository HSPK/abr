import { resultSchema, type Command, type CommandResult } from "../../../src/protocol.ts";
import { isRecord } from "../shared/guards.ts";
import { RequestFailure, failureMessage, type Request, type RequestOptions } from "../shared/request.ts";

const LARGE_COMMAND_BYTES = 32768;

function isLargeCommand(command: Command) {
  if (command.kind === "prompt" && command.attachments?.length) return true;
  const json = JSON.stringify(command);
  // Each UTF-16 code unit contributes 1–3 UTF-8 bytes, so only encode ambiguous sizes.
  if (json.length * 3 <= LARGE_COMMAND_BYTES) return false;
  if (json.length > LARGE_COMMAND_BYTES) return true;
  return new TextEncoder().encode(json).byteLength > LARGE_COMMAND_BYTES;
}

function validResult(value: unknown, command: Command): value is CommandResult {
  const result = resultSchema.safeParse(value);
  return result.success && result.data.commandId === command.id &&
    result.data.sessionId === command.sessionId && result.data.generation === command.generation;
}

export async function postCommand(request: Request, command: Command, options: { waitForReceipt?: boolean } = {}) {
  try {
    const large = isLargeCommand(command);
    const data = await request("/api/commands", { method: "POST", body: command, timeoutMs: large ? 30000 : 20000,
      ...(options.waitForReceipt && { headers: { "X-Abr-Wait-Receipt": "1" } }) });
    if (!isRecord(data) || !validResult(data.result, command)) throw new RequestFailure("protocol");
    return data.result;
  } catch (error) {
    if (!(error instanceof RequestFailure) || rejectedCommand(error) || error.kind === "auth" || error.kind === "cancelled") throw error;
    try {
      const receipt = await readCommandReceipt(request, command, { timeoutMs: 5000, retry: 1 });
      if (receipt) return receipt;
    } catch (receiptError) {
      if (!(receiptError instanceof RequestFailure) || receiptError.kind === "auth" || receiptError.kind === "protocol" || receiptError.kind === "cancelled") throw receiptError;
      // Neither failed response proves that the original mutation was rejected.
    }
    throw error;
  }
}
export async function readCommandReceipt(request: Request, command: Command, options: Pick<RequestOptions, "signal" | "timeoutMs" | "retry"> = {}) {
  const data = await request(`/api/commands/${encodeURIComponent(command.id)}`, {
    ...options, retry: options.retry ?? 1, allowMissing: true, headers: { "x-abr-receipt-only": "1" },
  });
  if (data === null) return null;
  if (!isRecord(data) || !validResult(data.result, command) || !isRecord(data.command) ||
      data.command.id !== command.id || data.command.sessionId !== command.sessionId ||
      data.command.generation !== command.generation || data.command.kind !== command.kind) throw new RequestFailure("protocol");
  return data.result;
}
export function unconfirmedCommandMessage(error: unknown) {
  const reason = error instanceof RequestFailure && error.code === "storage_unavailable"
    ? "Delivery confirmation is delayed while server storage recovers."
    : error instanceof RequestFailure && (error.kind === "network" || error.status >= 500)
      ? "Delivery confirmation is delayed."
      : `${failureMessage(error)} Delivery is not yet confirmed.`;
  return `${reason} Checking automatically; nothing was resent.`;
}
export function rejectedCommand(error: unknown) {
  return error instanceof RequestFailure && error.kind === "http" && error.status >= 400 && error.status < 500 && error.status !== 408;
}
