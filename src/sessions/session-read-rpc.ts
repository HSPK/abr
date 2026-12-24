import { randomUUID } from "node:crypto";
import { isNativeAdapter } from "./session-visibility.js";
import WebSocket from "ws";
import type { Session, WireMessage } from "../protocol.js";
import { interactionSnapshotSchema, type InteractionReadResult, type InteractionSnapshot } from "../protocol/interaction-protocol.js";
import { inspectionSnapshotSchema, matchesInspection, type InspectionQuery, type InspectionResult, type InspectionSnapshot } from "../protocol/session-inspection-protocol.js";
import { historyBinding } from "../history/history-source.js";
import { HttpError } from "../shared/service.js";
import { sendWire } from "../shared/transport.js";

export type InteractionRead = (session: Session) => Promise<InteractionSnapshot>;
export type InspectionRead = (session: Session, query: InspectionQuery) => Promise<InspectionSnapshot>;
type SnapshotResult = { requestId: string; sessionId: string; generation: string } &
  ({ status: "ok"; snapshot: unknown } | { status: "error"; httpStatus: number; error: string });
interface ReadOptions<Q, T, R> {
  supported(session: Session, query: Q): boolean;
  frame(requestId: string, session: Session, query: Q): WireMessage;
  snapshot(value: unknown, query: Q): T;
  matches?(result: R, query: Q): boolean;
}
interface Pending<Q, T> {
  socket: WebSocket; session: Session; key: string; query: Q;
  finish(error?: HttpError, snapshot?: T): void;
}

/** Own bounded, coalesced snapshot reads and their exact session/socket lifecycle. */
class SessionReadProxy<Q, T, R extends SnapshotResult> {
  private readonly pending = new Map<string, Pending<Q, T>>();
  private readonly coalesced = new Map<string, Promise<T>>();
  private callers = 0;
  private closed = false;
  constructor(private readonly session: (id: string) => Session | undefined,
    private readonly owner: (session: Session) => WebSocket | undefined,
    private readonly options: ReadOptions<Q, T, R>, private readonly timeoutMs: number) {}

  /** Coalesce only in-flight reads; revalidate ownership after the response. */
  readonly read = async (target: Session, query: Q): Promise<T> => {
    if (this.closed) throw new HttpError(409, "Session reader is shutting down");
    if (this.callers >= 64) throw new HttpError(429, "Too many session readers");
    const current = this.session(target.id), binding = historyBinding(target);
    if (!current?.connected || !isNativeAdapter(current.adapter) || !this.options.supported(current, query) ||
        historyBinding(current) !== binding) throw new HttpError(409, "Session binding changed or is unavailable");
    const socket = this.owner(current);
    if (!socket || socket.readyState !== WebSocket.OPEN) throw new HttpError(409, "The owning session is offline");
    const key = JSON.stringify([binding, query]);
    this.callers++;
    try {
      let work = this.coalesced.get(key);
      if (!work) {
        if (this.pending.size >= 32) throw new HttpError(429, "Too many pending session reads");
        const requestId = randomUUID();
        work = new Promise<T>((resolve, reject) => {
          const timer = setTimeout(() => finish(new HttpError(504, "Timed out reading session data")), this.timeoutMs);
          const finish = (error?: HttpError, snapshot?: T) => {
            clearTimeout(timer); this.pending.delete(requestId);
            if (error) reject(error); else if (snapshot !== undefined) resolve(snapshot);
          };
          this.pending.set(requestId, { socket, session: current, key, query, finish });
          if (!sendWire(socket, this.options.frame(requestId, current, query))) finish(new HttpError(409, "Session connection closed"));
        }).finally(() => { if (this.coalesced.get(key) === work) this.coalesced.delete(key); });
        this.coalesced.set(key, work);
      }
      const snapshot = await work, latest = this.session(current.id);
      if (!latest?.connected || !this.options.supported(latest, query) || historyBinding(latest) !== binding ||
          this.owner(latest) !== socket || socket.readyState !== WebSocket.OPEN) throw new HttpError(409, "Session binding changed during read");
      return snapshot;
    } finally { this.callers--; }
  };

  /** Accept only the owning socket, generation, operation and bounded schema. */
  receive(socket: WebSocket, result: R): void {
    const waiter = this.pending.get(result.requestId);
    if (!waiter) return;
    if (waiter.socket !== socket || this.owner(waiter.session) !== socket || result.sessionId !== waiter.session.id ||
        result.generation !== waiter.session.generation || this.options.matches?.(result, waiter.query) === false) {
      throw new Error("Session response ownership mismatch");
    }
    if (result.status === "error") { waiter.finish(new HttpError(result.httpStatus, result.error)); return; }
    try {
      const snapshot = this.options.snapshot(result.snapshot, waiter.query);
      if (Buffer.byteLength(JSON.stringify(snapshot)) > 128 * 1024) throw new Error("Oversize snapshot");
      waiter.finish(undefined, snapshot);
    } catch { waiter.finish(new HttpError(502, "Invalid session data response")); }
  }

  /** Invalidate matching reads without disturbing another session's work. */
  invalidate(socket: WebSocket, sessionId?: string): void {
    for (const waiter of this.pending.values()) if (waiter.socket === socket && (sessionId === undefined || sessionId === waiter.session.id)) {
      this.coalesced.delete(waiter.key);
      waiter.finish(new HttpError(409, "Session owner disconnected or changed"));
    }
  }

  /** Reject pending readers before dropping their coalescing entries. */
  close(): void {
    this.closed = true;
    for (const waiter of this.pending.values()) waiter.finish(new HttpError(409, "Session reader is shutting down"));
    this.coalesced.clear();
  }
}

export class InteractionProxy extends SessionReadProxy<void, InteractionSnapshot, InteractionReadResult> {
  constructor(session: (id: string) => Session | undefined, owner: (session: Session) => WebSocket | undefined, timeoutMs = 8000) {
    super(session, owner, {
      supported: session => Boolean(session.capabilities.interactions),
      frame: (requestId, session) => ({ type: "interaction-read-request", requestId, sessionId: session.id, generation: session.generation }),
      snapshot: value => interactionSnapshotSchema.parse(value),
    }, timeoutMs);
  }
}

export class InspectionProxy extends SessionReadProxy<InspectionQuery, InspectionSnapshot, InspectionResult> {
  constructor(session: (id: string) => Session | undefined, owner: (session: Session) => WebSocket | undefined, timeoutMs = 8000) {
    super(session, owner, {
      supported: (session, query) => Boolean(session.capabilities.inspection?.includes(typeof query === "string" ? query : query.kind) &&
        (typeof query === "string" || session.capabilities.shellDetails)),
      frame: (requestId, session, query) => ({ type: "session-inspection-request", requestId, sessionId: session.id, generation: session.generation,
        ...typeof query === "string" ? { kind: query } : query }),
      matches: (result, query) => typeof query === "string" ? result.kind === query && !result.shell :
        result.kind === query.kind && result.shell?.id === query.shell.id && result.shell.startedAt === query.shell.startedAt,
      snapshot: (value, query) => {
        const snapshot = inspectionSnapshotSchema.parse(value);
        if (!matchesInspection(snapshot, query)) throw new Error("Session snapshot target mismatch");
        return snapshot;
      },
    }, timeoutMs);
  }
}
