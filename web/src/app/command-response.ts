import type { Command } from "../../../src/protocol.ts";
import { validResult } from "./api.ts";
import { isRecord } from "../shared/guards.ts";
import { RequestFailure, type Request } from "../shared/request.ts";

export async function postCommand(request: Request, command: Command) {
  const data = await request("/api/commands", { method: "POST", body: command });
  if (!isRecord(data) || !validResult(data.result, command)) throw new RequestFailure("protocol");
  return data.result;
}
export function rejectedCommand(error: unknown) {
  return error instanceof RequestFailure && error.kind === "http" && error.status >= 400 && error.status < 500 && error.status !== 408;
}
