import { randomUUID } from "node:crypto";
import WebSocket from "ws";
import { HttpError } from "../shared/service.js";
import { sendWire } from "../shared/transport.js";
import { workspaceQuerySchema, type WorkspaceCall, type WorkspaceQuery, type WorkspaceReply, type WorkspaceResult } from "../protocol/machine-workspace-protocol.js";

export class MachineWorkspaceProxy {
  private readonly pending = new Map<string, { socket: WebSocket; machineId: string; query: WorkspaceQuery;
    finish(error?: HttpError, data?: WorkspaceReply): void }>();
  constructor(private readonly owner: (id: string) => WebSocket | undefined,
    private readonly capable: (socket: WebSocket) => boolean, private readonly timeoutMs = 10000) {}
  readonly call: WorkspaceCall = async (machineId, input) => {
    const query = workspaceQuerySchema.parse(input);
    const socket = this.owner(machineId);
    if (!socket || socket.readyState !== WebSocket.OPEN) throw new HttpError(409, "Machine is offline");
    if (!this.capable(socket)) throw new HttpError(409, "Machine workspace is not enabled. Start its updated daemon with --workspace-root <directory>.");
    if (this.pending.size >= 64) throw new HttpError(429, "Too many machine workspace requests");
    const requestId = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish(new HttpError(504, "Machine request timed out; no automatic retry")),
        ["session-open", "session-fork", "session-resume"].includes(query.operation) ? Math.max(this.timeoutMs, 45000) :
          query.operation === "agent-settings" && (query.test || query.checkLaunch) ? Math.max(this.timeoutMs, 15000) :
          query.operation === "file-upload-chunk" ? Math.max(this.timeoutMs, 30000) :
          query.operation === "session-recents" ? Math.max(this.timeoutMs, 20000) : this.timeoutMs);
      const finish = (error?: HttpError, data?: WorkspaceReply) => {
        clearTimeout(timer);
        this.pending.delete(requestId);
        if (error) reject(error); else if (data) resolve(data);
      };
      const target = query.operation === "agent-settings" ? { operation: query.operation, agent: query.agent } : query;
      this.pending.set(requestId, { socket, machineId, query: target, finish });
      if (!sendWire(socket, { type: "machine-workspace-request", requestId, machineId, query })) finish(new HttpError(409, "Machine disconnected; request was not retried"));
    });
  };
  receive(socket: WebSocket, message: WorkspaceResult) {
    const pending = this.pending.get(message.requestId);
    if (!pending) return;
    if (pending.socket !== socket || pending.machineId !== message.machineId || this.owner(message.machineId) !== socket) throw new Error("Machine workspace response ownership mismatch");
    const result = message.result;
    if (result.status === "error") { pending.finish(new HttpError(result.httpStatus, result.error)); return; }
    if (result.data.operation !== pending.query.operation || pending.query.operation === "agent-settings" &&
      (result.data.operation !== "agent-settings" || result.data.agent !== pending.query.agent) || "id" in pending.query &&
      (!("id" in result.data) || result.data.id !== pending.query.id) || "nativeSessionId" in pending.query &&
      (!("nativeSessionId" in result.data) || result.data.nativeSessionId !== pending.query.nativeSessionId)) throw new Error("Machine workspace response target mismatch");
    pending.finish(undefined, result.data);
  }
  invalidate(socket?: WebSocket) {
    for (const pending of this.pending.values()) if (!socket || pending.socket === socket) pending.finish(new HttpError(409, "Machine connection changed; request was not retried"));
  }
}
