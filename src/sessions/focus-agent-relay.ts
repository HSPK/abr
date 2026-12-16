import { AgentRelay, type FrameTarget } from "./agent-tool-relay.js";
import type { FocusAgentRequest, FocusAgentResult } from "../protocol/focus-agent-protocol.js";

export function focusAgentReply({ callId, sessionId, generation }: FrameTarget,
  ok: boolean, text: string): FocusAgentResult { return { type: "focus-agent-result", callId, sessionId, generation, ok, text }; }
export class FocusAgentRelay extends AgentRelay<FocusAgentRequest, FocusAgentResult> {
  constructor() { super(focusAgentReply, "Focus"); }
}
