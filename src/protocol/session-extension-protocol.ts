import { z } from "zod";
import { resultSchema } from "../protocol.js";

export const extensionReloadTargetSchema = z.object({
  commandId: z.string().uuid(),
  sessionId: z.string().min(1).max(512),
  generation: z.string().min(1).max(128),
}).strict();
export const extensionReloadRequestSchema = z.object({
  targets: z.array(extensionReloadTargetSchema).min(1).max(64)
    .refine(targets => new Set(targets.map(target => target.commandId.toLowerCase())).size === targets.length, "Duplicate command IDs")
    .refine(targets => new Set(targets.map(target => target.sessionId)).size === targets.length, "Duplicate sessions"),
}).strict();
export const extensionReloadReplySchema = z.object({
  results: z.array(z.discriminatedUnion("status", [
    extensionReloadTargetSchema.extend({ status: z.literal("submitted"), receipt: resultSchema }).strict(),
    extensionReloadTargetSchema.extend({ status: z.literal("not_sent"), error: z.string().max(4096) }).strict(),
    extensionReloadTargetSchema.extend({ status: z.literal("unconfirmed"), error: z.string().max(4096) }).strict(),
  ])).min(1).max(64),
}).strict();
export type ExtensionReloadRequest = z.infer<typeof extensionReloadRequestSchema>;
export type ExtensionReloadReply = z.infer<typeof extensionReloadReplySchema>;
