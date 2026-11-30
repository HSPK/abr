import type { InteractionResponse, InteractionSnapshot } from "../../src/protocol/interaction-protocol.js";

export interface InteractionRpc {
  permissions?: {
    pendingRequests?: () => Promise<{ items: Array<{ requestId: string; request: unknown; agentId?: string }> }>;
    handlePendingPermissionRequest?: (params: {
      requestId: string;
      result: { kind: "approve-once" } | { kind: "reject" };
    }) => Promise<{ success: boolean }>;
  };
  ui?: {
    handlePendingUserInput?: (params: {
      requestId: string;
      response: { answer: string; wasFreeform: boolean };
    }) => Promise<{ success: boolean }>;
    handlePendingElicitation?: (params: {
      requestId: string;
      result: { action: "accept" | "decline" | "cancel"; content?: Record<string, string | number | boolean | string[]> };
    }) => Promise<{ success: boolean }>;
  };
}

export interface InteractionCommand {
  requestId: string;
  requestFingerprint: string;
  response: InteractionResponse;
}

export interface Interactions {
  readonly supported: boolean;
  readonly pendingCount: number;
  readonly pendingRootActivity: "waiting_permission" | "waiting_input" | undefined;
  observe(event: unknown): boolean;
  snapshot(): Promise<InteractionSnapshot>;
  respond(command: InteractionCommand): Promise<{ status: "completed"; output?: string }>;
  close(): void;
}

export function createInteractions(options: {
  session: { rpc?: InteractionRpc };
  secrets?: string[];
  log?: (message: string) => void;
  onChange?: () => void;
}): Interactions;
