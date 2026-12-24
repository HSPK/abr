import { z } from "zod";
import { messageImages, splitImageText } from "../../extensions/copilot/message-images.mjs";

const sequence = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
export const livePreviewSchema = z.object({
  id: z.string().uuid(), text: z.string().max(8192), tool: z.string().max(128).optional(),
  offset: sequence.optional(),
  revision: sequence, timestamp: z.string().datetime(), generation: z.string().min(1).max(128),
}).strict();
export type LivePreview = z.infer<typeof livePreviewSchema>;
export const userMessageEntrySchema = z.object({
  sequence: sequence.min(1), id: z.string().min(1).max(128),
  sessionId: z.string().min(1).max(512), generation: z.string().min(1).max(128),
  timestamp: z.string().datetime(), preview: z.string().max(4096),
  imageIndices: z.array(sequence).optional(),
}).strict();
export const navigationEntrySchema = userMessageEntrySchema.extend({ ordinal: sequence.min(1) });

type NavigationPreview = { preview: string; imageIndices?: number[] };
export function navigationPreview(data: unknown, text: string, limit?: number): NavigationPreview;
export function navigationPreview(data: unknown, text: string, limit: number, query: string): NavigationPreview | undefined;
export function navigationPreview(data: unknown, text: string, limit = 240, query = ""): NavigationPreview | undefined {
  const images = messageImages(data);
  if (images.length) {
    // Remove only references to real attachments, before search and truncation can split a token.
    text = splitImageText(text, images.map(image => image.name))
      .map(part => part.type === "text" ? part.text : " ").join("");
  }
  const match = query ? text.toLocaleLowerCase().indexOf(query) : 0;
  if (match < 0) return;
  const preview = text.slice(Math.max(0, match - 60)).replace(/\s+/g, " ").trim().slice(0, limit);
  return images.length ? { preview, imageIndices: images.map(image => image.index) } : { preview };
}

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
