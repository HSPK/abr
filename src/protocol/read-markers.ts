import { z } from "zod";

const responseId = z.string().min(1).max(128).nullable();
export const readMarkerSchema = z.object({
  revision: z.number().int().nonnegative().safe(), responseId, manualUnread: z.boolean(),
}).strict();
export const readMarkersSchema = z.record(z.string().min(1).max(512), readMarkerSchema);
export const readMarkerMutationSchema = z.object({
  sessionId: z.string().min(1).max(512), generation: z.string().min(1).max(128),
  responseId, manualUnread: z.boolean(), revision: z.number().int().nonnegative().safe(),
}).strict();
export type ReadMarker = z.infer<typeof readMarkerSchema>;
export type ReadMarkerMutation = z.infer<typeof readMarkerMutationSchema>;
