import { sessionSchema, machineSchema, sessionAnnotationsSchema, resultSchema } from "../../../src/protocol.ts";
import type { Session, Machine, SessionAnnotations, CommandResult as Result, Command } from "../../../src/protocol.ts";
import { workspaceReplySchema } from "../../../src/machine-workspace-protocol.ts";
import { RequestFailure, failureMessage, type Request } from "../shared/request.ts";
import type { ApplicationActions } from "./contracts.ts";

export function createMachineRequest(request: Request, disconnect: (message: string) => void): ApplicationActions["machineRequest"] {
  return async (id, query, signal) => {
    try {
      const reply = workspaceReplySchema.parse(await request(`/api/machines/${encodeURIComponent(id)}/workspace`,
        { method: "POST", body: query, signal, ...(["session-open", "session-fork", "session-resume"].includes(query.operation) ? { timeoutMs: 50000 } :
          query.operation === "session-recents" ? { timeoutMs: 25000 } : {}) }));
      if (reply.operation !== query.operation || "id" in query && (!("id" in reply) || reply.id !== query.id)) throw new RequestFailure("protocol");
      return reply;
    } catch (error) {
      if (error instanceof RequestFailure && error.kind === "auth") disconnect(failureMessage(error));
      throw error;
    }
  };
}

export function validSession(value: unknown): value is Session { return sessionSchema.safeParse(value).success; }
export function validMachine(value: unknown): value is Machine { return machineSchema.safeParse(value).success; }
export function validAnnotations(value: unknown): value is SessionAnnotations { return sessionAnnotationsSchema.safeParse(value).success; }
export function validResult(value: unknown, command: Command): value is Result {
  const result = resultSchema.safeParse(value);
  return result.success && result.data.commandId === command.id &&
    result.data.sessionId === command.sessionId && result.data.generation === command.generation;
}
