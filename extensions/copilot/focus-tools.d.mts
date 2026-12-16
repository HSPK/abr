import type { FocusAgentRequest, FocusAgentResult } from "../../src/protocol/focus-agent-protocol.js";
import type { createSpaceTools } from "./space-tools.mjs";

export function createFocusTools(): {
  tools: ReturnType<typeof createSpaceTools>["tools"];
  bind(binding: { nativeSessionId: string; sessionId: string; generation: string; send(frame: FocusAgentRequest): boolean }): void;
  disconnect(): void;
  receive(frame: FocusAgentResult): void;
};
