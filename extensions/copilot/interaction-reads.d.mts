import type { InteractionSnapshot, InteractionReadRequest, InteractionReadResult } from "../../src/protocol/interaction-protocol.js";
export function createInteractionReads<T = InteractionSnapshot>(
  snapshot: () => Promise<T>,
  options?: { timeoutMs?: number },
): { read(frame: InteractionReadRequest, reply: (result: Exclude<InteractionReadResult, { status: "ok" }> |
  Omit<Extract<InteractionReadResult, { status: "ok" }>, "snapshot"> & { snapshot: T }) => void): void; close(): void };
