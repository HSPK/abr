import { resultSchema, type Command, type CommandResult } from "../../../src/protocol.ts";
import { isRecord } from "../shared/guards.ts";
import { RequestFailure, failureMessage, type Request, type RequestOptions } from "../shared/request.ts";

function validResult(value: unknown, command: Command): value is CommandResult {
  const result = resultSchema.safeParse(value);
  return result.success && result.data.commandId === command.id &&
    result.data.sessionId === command.sessionId && result.data.generation === command.generation;
}

export async function postCommand(request: Request, command: Command) {
  try {
    const large = (command.kind === "prompt" && command.attachments?.length) ||
      new TextEncoder().encode(JSON.stringify(command)).byteLength > 32768;
    const data = await request("/api/commands", { method: "POST", body: command, timeoutMs: large ? 30000 : 20000 });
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
