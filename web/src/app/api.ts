import { sessionSchema, machineSchema, sessionAnnotationsSchema } from "../../../src/protocol.ts";
import type { Session, Machine, SessionAnnotations } from "../../../src/protocol.ts";
import { workspaceReplySchema } from "../../../src/protocol/machine-workspace-protocol.ts";
import { RequestFailure, failureMessage, type Request } from "../shared/request.ts";
import { isRecord } from "../shared/guards.ts";
import type { ApplicationActions } from "./contracts.ts";

export function createBrowserRequests(request: Request): Pick<ApplicationActions, "browserRequest" | "previewSettings"> {
  return {
    browserRequest: body => request("/api/browser", { method: "POST", body }),
    previewSettings: body => request("/api/browser/settings", body ? { method: "PUT", body } : {}),
  };
}

export function createMachineRequest(request: Request, disconnect: (message: string) => void): ApplicationActions["machineRequest"] {
  return async (id, query, signal) => {
    try {
      const { issueId, ...body } = query;
      const reply = workspaceReplySchema.parse(await request(`/api/machines/${encodeURIComponent(id)}/workspace`,
        { method: "POST", body, signal, ...(issueId !== undefined && { headers: { "X-Erga-Issue-Id": String(issueId) } }),
          ...(["session-open", "session-fork", "session-resume"].includes(query.operation) ? { timeoutMs: 50000 } : {}) }));
      if (reply.operation !== query.operation || query.operation === "agent-settings" &&
        (reply.operation !== "agent-settings" || reply.agent !== query.agent) || "id" in query && (!("id" in reply) || reply.id !== query.id) ||
        "nativeSessionId" in query && (!("nativeSessionId" in reply) || reply.nativeSessionId !== query.nativeSessionId)) throw new RequestFailure("protocol");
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

export function inventoryAnnotations(value: unknown) {
  if (!isRecord(value)) throw new RequestFailure("protocol");
  const annotations: Record<string, SessionAnnotations> = {};
  for (const [id, annotation] of Object.entries(value)) {
    if (!validAnnotations(annotation)) throw new RequestFailure("protocol");
    annotations[id] = annotation;
  }
  return annotations;
}
