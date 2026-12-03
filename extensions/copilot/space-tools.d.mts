import type { SpaceAgentRequest, SpaceAgentResult } from "../../src/protocol/space-agent-protocol.js";

export function createSpaceTools(): {
  tools: Array<{
    name: string; description: string; parameters: Record<string, unknown>;
    handler(args: unknown, invocation: { sessionId: string; agentId?: string; signal?: AbortSignal }): Promise<{ resultType: "success" | "failure"; textResultForLlm: string }>;
  }>;
  bind(binding: { nativeSessionId: string; sessionId: string; generation: string; send(frame: SpaceAgentRequest): boolean }): void;
  disconnect(): void;
  receive(frame: SpaceAgentResult): void;
};
