import type { SpaceAgentRequest, SpaceAgentResult } from "../protocol/space-agent-protocol.js";
import { AgentRelay, type FrameTarget } from "./agent-tool-relay.js";

export function spaceAgentReply({ callId, sessionId, generation }: FrameTarget, ok: boolean, text: string): SpaceAgentResult {
  return { type: "space-agent-result", callId, sessionId, generation, ok, text };
}
export class SpaceAgentRelay extends AgentRelay<SpaceAgentRequest, SpaceAgentResult> {
  constructor() { super(spaceAgentReply, "Space"); }
}
