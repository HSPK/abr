import type WebSocket from "ws";
import { sendWire } from "../shared/transport.js";
import type { SpaceAgentRequest, SpaceAgentResult } from "../protocol/space-agent-protocol.js";

type FrameTarget = Pick<SpaceAgentRequest, "callId" | "sessionId" | "generation">;
export function spaceAgentReply({ callId, sessionId, generation }: FrameTarget, ok: boolean, text: string): SpaceAgentResult {
  return { type: "space-agent-result", callId, sessionId, generation, ok, text };
}

/** Match both socket identities, not just session/generation: never redirect a late reply on reconnect. */
export class SpaceAgentRelay {
  private readonly pending = new Map<string, {
    target: FrameTarget; client: WebSocket; server: WebSocket; timer: NodeJS.Timeout;
  }>();

  forward(client: WebSocket, server: WebSocket | undefined, request: SpaceAgentRequest): void {
    if (!server || this.pending.size >= 32 || this.pending.has(request.callId)) {
      sendWire(client, spaceAgentReply(request, false, "Space bridge unavailable or busy; nothing was sent."));
      return;
    }
    const { callId, sessionId, generation } = request;
    const target = { callId, sessionId, generation };
    const timer = setTimeout(() => this.fail(callId), 12_000);
    this.pending.set(callId, { target, client, server, timer });
    if (!sendWire(server, request)) this.fail(callId);
  }

  receive(server: WebSocket, result: SpaceAgentResult, current: WebSocket | undefined): void {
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
    sendWire(entry.client, spaceAgentReply(entry.target, false,
      "Space reply unavailable. No automatic retry; read current state before retrying the same write requestId."));
  }
}
