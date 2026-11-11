import { randomUUID } from "node:crypto";
import WebSocket from "ws";
import type { Session } from "./protocol.js";
import { inspectionSnapshotSchema, type InspectionKind, type InspectionResult, type InspectionSnapshot } from "./session-inspection-protocol.js";
import { historyBinding } from "./history-rpc.js";
import { HttpError } from "./http.js";
import { sendWire } from "./transport.js";

export type InspectionRead = (session: Session, kind: InspectionKind) => Promise<InspectionSnapshot>;
interface Pending {
  socket: WebSocket; session: Session; kind: InspectionKind; key: string;
  finish(error?: HttpError, snapshot?: InspectionSnapshot): void;
}
export class InspectionProxy {
  private readonly pending = new Map<string, Pending>();
  private readonly coalesced = new Map<string, Promise<InspectionSnapshot>>();
  private callers = 0;
  private closed = false;
  constructor(private readonly session: (id: string) => Session | undefined,
    private readonly owner: (session: Session) => WebSocket | undefined, private readonly timeoutMs = 8000) {}
  readonly read: InspectionRead = async (target, kind) => {
    if (this.closed) throw new HttpError(409, "Session reader is shutting down");
    if (this.callers >= 64) throw new HttpError(429, "Too many session readers");
    const current = this.session(target.id), binding = historyBinding(target);
    if (!current?.connected || current.adapter !== "extension" || !current.capabilities.inspection?.includes(kind) ||
        historyBinding(current) !== binding) throw new HttpError(409, "Session data is unavailable for this binding");
    const socket = this.owner(current);
    if (!socket || socket.readyState !== WebSocket.OPEN) throw new HttpError(409, "The owning session is offline");
    const key = JSON.stringify([binding, kind]);
    this.callers++;
    try {
      let work = this.coalesced.get(key);
      if (!work) {
        if (this.pending.size >= 32) throw new HttpError(429, "Too many pending session reads");
        const requestId = randomUUID();
        work = new Promise<InspectionSnapshot>((resolve, reject) => {
          const timer = setTimeout(() => finish(new HttpError(504, "Session data timed out")), this.timeoutMs);
          const finish = (error?: HttpError, snapshot?: InspectionSnapshot) => {
            clearTimeout(timer); this.pending.delete(requestId);
            if (error) reject(error); else if (snapshot) resolve(snapshot);
          };
          this.pending.set(requestId, { socket, session: current, kind, key, finish });
          if (!sendWire(socket, { type: "session-inspection-request", requestId, sessionId: current.id, generation: current.generation, kind })) {
            finish(new HttpError(409, "Session connection closed"));
          }
        }).finally(() => { if (this.coalesced.get(key) === work) this.coalesced.delete(key); });
        this.coalesced.set(key, work);
      }
      const snapshot = await work, latest = this.session(current.id);
      if (!latest?.connected || !latest.capabilities.inspection?.includes(kind) || historyBinding(latest) !== binding ||
          this.owner(latest) !== socket || socket.readyState !== WebSocket.OPEN) throw new HttpError(409, "Session binding changed during read");
      return snapshot;
    } finally { this.callers--; }
  };
  receive(socket: WebSocket, result: InspectionResult) {
    const waiter = this.pending.get(result.requestId);
    if (!waiter) return;
    if (waiter.socket !== socket || this.owner(waiter.session) !== socket || result.sessionId !== waiter.session.id ||
        result.generation !== waiter.session.generation || result.kind !== waiter.kind) throw new Error("Session inspection ownership mismatch");
    if (result.status === "error") waiter.finish(new HttpError(result.httpStatus, result.error));
    else {
      const parsed = inspectionSnapshotSchema.safeParse(result.snapshot);
      if (!parsed.success || parsed.data.kind !== waiter.kind || Buffer.byteLength(JSON.stringify(parsed.data)) > 128 * 1024) {
        waiter.finish(new HttpError(502, "Invalid session data response"));
      } else waiter.finish(undefined, parsed.data);
    }
  }
  invalidate(socket: WebSocket, sessionId?: string) {
    for (const waiter of this.pending.values()) if (waiter.socket === socket && (sessionId === undefined || sessionId === waiter.session.id)) {
      this.coalesced.delete(waiter.key);
      waiter.finish(new HttpError(409, "Session owner disconnected or changed"));
    }
  }
  close() {
    this.closed = true;
    for (const waiter of this.pending.values()) waiter.finish(new HttpError(409, "Session reader is shutting down"));
    this.coalesced.clear();
  }
}
