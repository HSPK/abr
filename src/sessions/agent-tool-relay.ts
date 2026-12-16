import type WebSocket from "ws";
import { sendWire } from "../shared/transport.js";
import type { WireMessage } from "../protocol.js";

type Request = Extract<WireMessage, { type: `${string}-agent-request` }>;
type Result = Extract<WireMessage, { type: `${string}-agent-result` }>;
export type FrameTarget = Pick<Request, "callId" | "sessionId" | "generation">;

/** Match both socket identities, not just session/generation: never redirect a late reply on reconnect. */
export class AgentRelay<Q extends Request, R extends Result> {
  constructor(private readonly reply: (target: FrameTarget, ok: boolean, text: string) => R, private readonly name: string) {}
  private readonly pending = new Map<string, {
    target: FrameTarget; client: WebSocket; server: WebSocket; timer: NodeJS.Timeout;
  }>();

  forward(client: WebSocket, server: WebSocket | undefined, request: Q): void {
    if (!server || this.pending.size >= 32 || this.pending.has(request.callId)) {
      sendWire(client, this.reply(request, false, `${this.name} bridge unavailable or busy; nothing was sent.`));
      return;
    }
    const { callId, sessionId, generation } = request;
    const target = { callId, sessionId, generation };
    const timer = setTimeout(() => this.fail(callId), 12_000);
    this.pending.set(callId, { target, client, server, timer });
    if (!sendWire(server, request)) this.fail(callId);
  }

  receive(server: WebSocket, result: R, current: WebSocket | undefined): void {
    const entry = this.pending.get(result.callId);
    if (!entry || entry.server !== server || entry.client !== current ||
        entry.target.sessionId !== result.sessionId || entry.target.generation !== result.generation) return;
    clearTimeout(entry.timer);
    this.pending.delete(result.callId);
    sendWire(entry.client, result);
  }

  invalidate(socket: WebSocket): void {
    for (const [id, entry] of this.pending) {
      if (entry.client === socket || entry.server === socket) this.fail(id);
    }
  }

  private fail(id: string): void {
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    clearTimeout(entry.timer);
    sendWire(entry.client, this.reply(entry.target, false,
      `${this.name} reply unavailable. No automatic retry; read current state before retrying the same write requestId.`));
  }
}
