import { randomUUID } from "node:crypto";
import WebSocket from "ws";
import type { Session } from "./protocol.js";
import { interactionSnapshotSchema, type InteractionReadResult, type InteractionSnapshot } from "./interaction-protocol.js";
import { historyBinding } from "./history-rpc.js";
import { HttpError } from "./http.js";
import { sendWire } from "./transport.js";

export type InteractionRead = (session: Session) => Promise<InteractionSnapshot>;
interface Pending {
  socket: WebSocket;
  session: Session;
  finish(error?: HttpError, snapshot?: InteractionSnapshot): void;
}

export class InteractionProxy {
  private readonly pending = new Map<string, Pending>();
  private readonly coalesced = new Map<string, Promise<InteractionSnapshot>>();
  private callers = 0;
  private closed = false;

  constructor(
    private readonly session: (id: string) => Session | undefined,
    private readonly owner: (session: Session) => WebSocket | undefined,
    private readonly timeoutMs = 8000,
  ) {}

  readonly read: InteractionRead = async target => {
    if (this.closed) throw new HttpError(409, "Interaction reader is shutting down");
    if (this.callers >= 64) throw new HttpError(429, "Too many interaction readers");
    const current = this.session(target.id);
    if (!current?.connected || current.adapter !== "extension" || !current.capabilities.interactions ||
        historyBinding(current) !== historyBinding(target)) throw new HttpError(409, "Interaction binding is unavailable or changed");
    const socket = this.owner(current);
    if (!socket || socket.readyState !== WebSocket.OPEN) throw new HttpError(409, "The owning session is offline");
    const key = historyBinding(current);
    this.callers++;
    try {
      let work = this.coalesced.get(key);
      if (!work) {
        if (this.pending.size >= 32) throw new HttpError(429, "Too many pending interaction reads");
        const requestId = randomUUID();
        work = new Promise<InteractionSnapshot>((resolve, reject) => {
          const timer = setTimeout(() => finish(new HttpError(504, "Timed out reading pending requests")), this.timeoutMs);
          const finish = (error?: HttpError, snapshot?: InteractionSnapshot) => {
            clearTimeout(timer);
            this.pending.delete(requestId);
            if (error) reject(error);
            else if (snapshot) resolve(snapshot);
          };
          this.pending.set(requestId, { socket, session: current, finish });
          if (!sendWire(socket, { type: "interaction-read-request", requestId, sessionId: current.id, generation: current.generation })) {
            finish(new HttpError(409, "Connection closed during interaction read"));
          }
        }).finally(() => { if (this.coalesced.get(key) === work) this.coalesced.delete(key); });
        this.coalesced.set(key, work);
      }
      const snapshot = await work;
      const latest = this.session(current.id);
      if (!latest?.connected || !latest.capabilities.interactions || historyBinding(latest) !== key || this.owner(latest) !== socket || socket.readyState !== WebSocket.OPEN) {
        throw new HttpError(409, "Interaction binding changed during the read");
      }
      return snapshot;
    } finally { this.callers--; }
  };

  receive(socket: WebSocket, result: InteractionReadResult) {
    const waiter = this.pending.get(result.requestId);
    if (!waiter) return;
    if (waiter.socket !== socket || this.owner(waiter.session) !== socket ||
        result.sessionId !== waiter.session.id || result.generation !== waiter.session.generation) {
      throw new Error("Interaction response ownership mismatch");
    }
    if (result.status === "error") waiter.finish(new HttpError(result.httpStatus, result.error));
    else {
      const parsed = interactionSnapshotSchema.safeParse(result.snapshot);
      if (!parsed.success || Buffer.byteLength(JSON.stringify(parsed.data)) > 128 * 1024) waiter.finish(new HttpError(502, "Invalid pending-request response"));
      else waiter.finish(undefined, parsed.data);
    }
  }

  invalidate(socket: WebSocket, sessionId?: string) {
    for (const waiter of this.pending.values()) {
      if (waiter.socket === socket && (sessionId === undefined || sessionId === waiter.session.id)) {
        this.coalesced.delete(historyBinding(waiter.session));
        waiter.finish(new HttpError(409, "Interaction owner disconnected or changed"));
      }
    }
  }

  close() {
    this.closed = true;
    for (const waiter of this.pending.values()) waiter.finish(new HttpError(409, "Interaction reader is shutting down"));
    this.coalesced.clear();
  }
}
