import { z } from "zod";

const target = z.object({
  callId: z.string().uuid(),
  sessionId: z.string().min(1).max(512),
  generation: z.string().min(1).max(128),
});

// Keep application validation at the server: invalid model-generated operations
// must fail a single tool call, not tear down the authenticated daemon transport.
export const spaceAgentRequestSchema = target.extend({
  type: z.literal("space-agent-request"),
  handoffId: z.string().uuid(),
  write: z.string().min(1).max(256 * 1024).optional(),
}).strict();
export const spaceAgentResultSchema = target.extend({
  type: z.literal("space-agent-result"),
  ok: z.boolean(),
  text: z.string().max(1024 * 1024),
}).strict();
export type SpaceAgentRequest = z.infer<typeof spaceAgentRequestSchema>;
export type SpaceAgentResult = z.infer<typeof spaceAgentResultSchema>;
