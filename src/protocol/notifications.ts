import { z } from "zod";
import type { Session } from "../protocol.js";

export const notificationPreferences = z.object({
  enabled: z.boolean(),
  overrides: z.array(z.tuple([z.string().min(1).max(512), z.union([z.boolean(), z.literal("agent")])])).max(2000),
}).strict();
export type NotificationPreferences = z.infer<typeof notificationPreferences>;
export const notificationTarget = z.object({
  sessionId: z.string().min(1).max(512), generation: z.string().min(1).max(128), responseId: z.string().min(1).max(128),
}).strict();
export type NotificationTarget = z.infer<typeof notificationTarget>;
export const agentNotification = notificationTarget.omit({ responseId: true }).extend({
  id: z.uuid(), title: z.string().trim().min(1).max(160).optional(), body: z.string().trim().min(1).max(1024),
});
export type AgentNotification = z.infer<typeof agentNotification>;
export const agentNotificationReceipt = z.object({ id: z.uuid(), queued: z.number().int().nonnegative(), recorded: z.boolean().optional() });
export const notificationPreview = z.object({ title: z.string(), body: z.string().optional() });

type Observation = Pick<Session, "generation" | "connected" | "lastResponse">;
export function completedResponse(prior: Observation | undefined, session: Observation) {
  const response = session.lastResponse;
  if (!prior?.connected || !session.connected || prior.generation !== session.generation || !response?.completed ||
      prior.lastResponse?.completed && prior.lastResponse.id === response.id) return;
  return response.id;
}
