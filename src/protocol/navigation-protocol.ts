import { z } from "zod";

const sequence = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
export const navigationEntrySchema = z.object({
  ordinal: sequence.min(1), sequence: sequence.min(1), id: z.string().min(1).max(128),
  sessionId: z.string().min(1).max(512), generation: z.string().min(1).max(128),
  timestamp: z.string().datetime(), preview: z.string().max(4096),
}).strict();
export const userOverviewSchema = z.object({
  total: sequence, highWatermark: sequence, samples: z.array(navigationEntrySchema).max(48),
  complete: z.boolean().optional(), scannedThrough: sequence.optional(),
}).strict();
export const userWindowSchema = z.object({
  total: sequence, matched: sequence, highWatermark: sequence, offset: sequence,
  hasMore: z.boolean(), entries: z.array(navigationEntrySchema).max(64),
  complete: z.boolean().optional(), scannedThrough: sequence.optional(),
}).strict();
export const userOverviewResponseSchema = userOverviewSchema.extend({
  historyEpoch: z.string().min(1).max(256), window: userWindowSchema.optional(),
});
export const userWindowResponseSchema = userWindowSchema.extend({ historyEpoch: z.string().min(1).max(256) });
export type NavigationEntry = z.infer<typeof navigationEntrySchema>;
export type UserOverview = z.infer<typeof userOverviewSchema>;
export type UserWindow = z.infer<typeof userWindowSchema>;
export interface UserWindowOptions { offset: number; limit?: number; q?: string }
